import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import {
  MarketCollectorDO,
  type CollectorDoEnv,
} from '../server/collectorDo.ts';
import { exportD1ArchiveToR2 } from '../server/d1ArchiveExporter.ts';
import {
  GROUND_TRUTH_MANIFEST_KEY,
  writeArchiveBatch,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
  type R2ObjectHeadLike,
} from '../server/r2Archive.ts';
import {
  compactRawStreamsToR2,
  loadRawCompactionState,
  writeGroundTruthManifest,
} from '../server/r2Compactor.ts';
import { reconcileD1WithR2, rehydrateD1FromR2 } from '../server/r2Rehydrator.ts';
import { createR2S3Client } from '../server/r2S3Client.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../server/store/d1Store.ts';
import { SqliteHeatmapStore } from '../server/store/heatmapSqliteStore.ts';
import { createSqliteD1Adapter } from '../server/store/sqliteD1Adapter.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import type { CollectorStatusResponse } from '../shared/types.ts';

function createMemoryR2Full(): {
  bucket: R2BucketLike;
  stored: Map<
    string,
    {
      bytes: Uint8Array;
      uploaded: Date;
      httpMetadata?: { contentType?: string; contentEncoding?: string };
      customMetadata: Record<string, string>;
    }
  >;
} {
  const stored = new Map<
    string,
    {
      bytes: Uint8Array;
      uploaded: Date;
      httpMetadata?: { contentType?: string; contentEncoding?: string };
      customMetadata: Record<string, string>;
    }
  >();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (value instanceof Uint8Array) bytes = value;
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else if (typeof value === 'string') bytes = new TextEncoder().encode(value);
      else throw new Error('Unexpected stream body');
      stored.set(key, {
        bytes,
        uploaded: new Date(),
        httpMetadata: options?.httpMetadata ? { ...options.httpMetadata } : undefined,
        customMetadata: { ...(options?.customMetadata ?? {}) },
      });
    },
    async get(key): Promise<R2ObjectBodyLike | null> {
      const hit = stored.get(key);
      if (!hit) return null;
      return {
        key,
        size: hit.bytes.byteLength,
        uploaded: hit.uploaded,
        httpMetadata: hit.httpMetadata,
        customMetadata: { ...hit.customMetadata },
        async arrayBuffer() {
          return hit.bytes.slice().buffer;
        },
      };
    },
    async head(key): Promise<R2ObjectHeadLike | null> {
      const hit = stored.get(key);
      if (!hit) return null;
      return {
        key,
        size: hit.bytes.byteLength,
        uploaded: hit.uploaded,
        httpMetadata: hit.httpMetadata,
        customMetadata: { ...hit.customMetadata },
      };
    },
    async list(opts): Promise<R2ListResultLike> {
      const prefix = opts?.prefix ?? '';
      const keys = Array.from(stored.keys())
        .filter((k) => !prefix || k.startsWith(prefix))
        .sort();
      const limit = opts?.limit ?? 1000;
      const startIdx = opts?.cursor ? Number(opts.cursor) : 0;
      const slice = keys.slice(startIdx, startIdx + limit);
      const truncated = startIdx + limit < keys.length;
      const includeMeta = opts?.include?.includes('customMetadata');
      return {
        objects: slice.map((key) => {
          const hit = stored.get(key)!;
          return {
            key,
            size: hit.bytes.byteLength,
            uploaded: hit.uploaded,
            ...(includeMeta ? { customMetadata: { ...hit.customMetadata } } : {}),
          };
        }),
        truncated,
        ...(truncated ? { cursor: String(startIdx + limit) } : {}),
      };
    },
    async delete(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) {
        stored.delete(k);
      }
    },
  };
  return { bucket, stored };
}

class SqliteD1Wrapper implements D1DatabaseLike {
  readonly db: DatabaseSync;
  private readonly inner: D1DatabaseLike;

  constructor(db: DatabaseSync) {
    this.db = db;
    this.inner = createSqliteD1Adapter(db);
  }

  prepare(sql: string): D1PreparedStatementLike {
    return this.inner.prepare(sql);
  }

  batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
    return this.inner.batch(statements);
  }

  exec(sql: string): Promise<unknown> {
    return this.inner.exec!(sql);
  }
}

describe('R2 ground truth end-to-end (9 streams export -> rehydrate -> reconcile -> SHA-256)', () => {
  it('losslessly exports all 9 streams, rehydrates an empty SQLite DB identically, reconciles 100%, and detects SHA-256 tampering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-r2-roundtrip-'));
    try {
      // Source stores
      const srcMarket = new SqliteMarketStore(join(dir, 'src-market.db'));
      const srcHeatmap = new SqliteHeatmapStore(join(dir, 'src-heatmap.db'));
      await srcMarket.init();
      await srcHeatmap.init();
      const srcDb = srcMarket.getD1Adapter();
      const srcHmDb = srcHeatmap.getD1Adapter();

      const nowMs = Math.max(Date.now() + 5_000, Date.UTC(2026, 11, 5, 2, 0, 0)); // Strictly >= SQLite updated_at timestamps and >= Dec 5 ET
      const bar1mSec = Math.floor(Date.UTC(2026, 11, 4, 15, 0, 0) / 1000);
      const bar1dSec = Math.floor(Date.UTC(2026, 11, 4, 5, 0, 0) / 1000);

      await srcMarket.upsertBars(
        'US..SPX',
        1,
        [{ time: bar1mSec, open: 6040, high: 6045, low: 6039, close: 6044, volume: 12345, recvTsMs: nowMs - 5000 }],
        'futu-hist-1m',
      );
      await srcMarket.upsertBars(
        'US..SPX',
        2,
        [{ time: bar1dSec, open: 6010, high: 6060, low: 6005, close: 6050, volume: 500000, recvTsMs: nowMs - 4000 }],
        'futu-1d',
      );
      await srcMarket.upsertDailyMappings('US..SPX', [
        {
          date: '2026-12-04',
          basis: 19.5,
          ratio: 10.012345,
          basisSource: 'live-aligned',
          ratioSource: 'live-aligned',
        },
      ]);
      await srcMarket.upsertStraddlePoints([
        {
          ticker: 'SPX',
          timeSec: bar1mSec,
          sessionDate: '2026-12-04',
          strike: 6045,
          spot: 6044,
          callPrice: 12.1,
          putPrice: 11.9,
          straddle: 24.0,
          callIv: 0.145,
          putIv: 0.148,
          source: 'futu-live',
          eventTsMs: bar1mSec * 1000,
          recvTsMs: nowMs - 3000,
        },
      ]);
      await srcMarket.upsertSkewbotPoints([
        {
          sessionDate: '2026-12-04',
          frontExpiry: '2026-12-04',
          timeSec: bar1mSec,
          spot: 6044,
          payloadJson: JSON.stringify({ t: bar1mSec, spot: 6044, flexD: 1.42 }),
          eventTsMs: bar1mSec * 1000,
          recvTsMs: nowMs - 2000,
        },
      ]);
      await srcMarket.saveKeyLevels(
        'US..SPX',
        [
          {
            symbol: 'US..SPX',
            tradeDate: '2026-12-04',
            price: 6050,
            role: 'Resistance',
            strength: 'Major',
            direction: 'upside',
            kind: 'test',
          },
        ],
        'replace',
      );
      await srcHeatmap.upsertOpeningDealerGex([
        {
          ticker: 'SPX',
          sessionDate: '2026-12-04',
          snapshotAt: '2026-12-04T14:31:00Z',
          snapshotTimeEt: '09:31:00',
          totalGexUsd: 210000000,
          spotUsd: 6035,
          gammaFlipUsd: 6020,
          kingStrikeUsd: 6050,
          callWallStrikeUsd: 6075,
          putWallStrikeUsd: 6000,
          regime: 'POS_GAMMA',
          source: 'yehangshe-1m-live',
          recvTsMs: nowMs - 6000,
          closeSnapshotAt: '2026-12-04T21:00:00Z',
          closeSnapshotTimeEt: '16:00:00',
          closeTotalGexUsd: 230000000,
          closeSpotUsd: 6050,
          closeRegime: 'POS_GAMMA',
          closeSource: 'yehangshe-live',
          closeRecvTsMs: nowMs - 1000,
        },
      ]);
      await srcHeatmap.upsertBuckets([
        {
          ticker: 'SPX',
          intervalSec: 300,
          timeSec: bar1mSec,
          sessionDate: '2026-12-04',
          expiration: '2026-12-04',
          dteTd: 0,
          spotUsd: 6044,
          source: 'yehangshe-5m-live',
          publishedTsMs: bar1mSec * 1000,
          recvTsMs: nowMs - 2500,
          cells: [
            { strike: 6040, gex: -1250000 },
            { strike: 6045, gex: 3400000 },
            { strike: 6050, gex: 8200000 },
          ],
        },
      ]);

      const { bucket, stored } = createMemoryR2Full();
      const expRes = await exportD1ArchiveToR2(
        { db: srcDb, heatmapDb: srcHmDb, bucket },
        { mode: 'full', nowMs },
      );
      assert.equal(expRes.ok, true);
      assert.equal(expRes.done, true);
      assert.equal(expRes.partitionsWritten, 9);

      // Reconcile source DB <-> R2
      const srcReconcile = await reconcileD1WithR2(
        { db: srcDb, heatmapDb: srcHmDb, bucket },
        { nowMs, persistState: true },
      );
      assert.equal(srcReconcile.ok, true);
      assert.equal(srcReconcile.matchedPartitions, 9);
      assert.equal(srcReconcile.missingInR2, 0);
      assert.equal(srcReconcile.mismatchedPartitions, 0);
      assert.equal(srcReconcile.missingSha256, 0);
      assert.equal(srcReconcile.unfinalizedHistorical, 0);

      // Rehydrate into completely empty destination SQLite databases
      const dstMarket = new SqliteMarketStore(join(dir, 'dst-market.db'));
      const dstHeatmap = new SqliteHeatmapStore(join(dir, 'dst-heatmap.db'));
      await dstMarket.init();
      await dstHeatmap.init();
      const dstDb = dstMarket.getD1Adapter();
      const dstHmDb = dstHeatmap.getD1Adapter();
      // Wipe seeded instruments from dst to prove full restore even for instruments
      await dstDb.prepare('DELETE FROM instruments').run();

      const rehRes = await rehydrateD1FromR2(
        { db: dstDb, heatmapDb: dstHmDb, bucket },
        { verifySha256: true },
      );
      assert.equal(rehRes.ok, true);
      assert.equal(rehRes.objectsProcessed, 9);
      assert.equal(rehRes.verifiedSha256Count, 9);

      // Reconcile destination DB against R2
      const dstReconcile = await reconcileD1WithR2(
        { db: dstDb, heatmapDb: dstHmDb, bucket },
        { nowMs, persistState: false },
      );
      assert.equal(dstReconcile.ok, true);
      assert.equal(dstReconcile.matchedPartitions, 9);
      assert.equal(dstReconcile.missingInR2, 0);
      assert.equal(dstReconcile.mismatchedPartitions, 0);

      // Verify actual decoded data parity
      const dstBars = await dstMarket.getBarsRange('US..SPX', 1, {
        startDate: '2026-12-04',
        endDate: '2026-12-04',
      });
      assert.equal(dstBars.length, 1);
      assert.equal(dstBars[0]!.volume, 12345);
      const dstHm = await dstHeatmap.getBucketsRange({
        ticker: 'SPX',
        intervalSec: 300,
        fromSec: bar1mSec - 60,
        toSec: bar1mSec + 60,
      });
      assert.equal(dstHm.length, 1);
      assert.equal(dstHm[0]!.cells.length, 3);
      assert.equal(dstHm[0]!.cells[2]!.strike, 6050);
      assert.equal(dstHm[0]!.cells[2]!.gex, 8200000);
      const dstSkewbot = await dstMarket.getSkewbotSession('2026-12-04');
      assert.equal(dstSkewbot.points.length, 1);
      assert.equal(JSON.parse(dstSkewbot.points[0]!.payloadJson).flexD, 1.42);
      const dstStats = await dstMarket.getStats(false, null);
      assert.equal(dstStats.instruments.length, 6);

      // Tamper with an R2 object's SHA-256 -> rehydrate must reject
      const barsKey = 'bars_1m/SPX/2026-12-04/bars_1m-SPX-20261204.ndjson.gz';
      stored.get(barsKey)!.customMetadata.sha256 = '0'.repeat(64);
      await assert.rejects(
        () => rehydrateD1FromR2({ db: dstDb, heatmapDb: dstHmDb, bucket }, { streams: ['bars_1m'] }),
        /SHA-256 mismatch/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R2 raw stream compactor & ground-truth manifest', () => {
  it('deduplicates and sorts multi-shard nbbo/flow/ticks into curated/, keeps raw shards intact, and stays idempotent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-r2-compact-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const db = store.getD1Adapter();
      const { bucket, stored } = createMemoryR2Full();

      const tBase = Date.UTC(2026, 11, 4, 15, 0, 0); // 10:00 ET 2026-12-04
      // Shard 1 & Shard 2 with duplicate NBBO + out-of-order timestamps + later recvTsMs on duplicate
      await writeArchiveBatch(
        bucket,
        'nbbo',
        [
          {
            ticker: 'SPX',
            eventTsMs: tBase + 2000,
            recvTsMs: tBase + 2050,
            line: JSON.stringify({ c: 'SPXW261204C06050000', b: 10.1, a: 10.3, bs: 5, as: 6, event_ts_ms: tBase + 2000, recv_ts_ms: tBase + 2050 }),
          },
          {
            ticker: 'SPX',
            eventTsMs: tBase + 1000,
            recvTsMs: tBase + 1050,
            line: JSON.stringify({ c: 'SPXW261204C06050000', b: 10.0, a: 10.2, bs: 4, as: 5, event_ts_ms: tBase + 1000, recv_ts_ms: tBase + 1050 }),
          },
        ],
        tBase + 3000,
        'SPX',
      );
      await writeArchiveBatch(
        bucket,
        'nbbo',
        [
          // Duplicate of eventTsMs = tBase + 1000 with later recvTsMs -> must keep earlier recvTsMs=1050
          {
            ticker: 'SPX',
            eventTsMs: tBase + 1000,
            recvTsMs: tBase + 4000,
            line: JSON.stringify({ c: 'SPXW261204C06050000', b: 10.0, a: 10.2, bs: 4, as: 5, event_ts_ms: tBase + 1000, recv_ts_ms: tBase + 4000 }),
          },
        ],
        tBase + 5000,
        'SPX',
      );

      await writeArchiveBatch(
        bucket,
        'ticks',
        [
          {
            ticker: 'SPX',
            eventTsMs: tBase + 500,
            recvTsMs: tBase + 510,
            line: JSON.stringify({ symbol: 'US..SPX', price: 6045.5, size: 10, event_ts_ms: tBase + 500, recv_ts_ms: tBase + 510 }),
          },
        ],
        tBase + 1000,
        'SPX',
      );

      const rawCountBefore = stored.size;
      assert.equal(rawCountBefore, 3);

      const compactNow = Date.UTC(2026, 11, 5, 2, 0, 0); //Dec 4 21:00 ET (finalized)
      const res1 = await compactRawStreamsToR2({ db, bucket }, { nowMs: compactNow });
      assert.equal(res1.ok, true);
      assert.equal(res1.done, true);
      assert.equal(res1.partitionsCompacted, 2);
      assert.equal(res1.rowsCompacted, 3); // 2 deduped nbbo + 1 tick

      // Raw shards were preserved untouched
      const nbboCuratedKey = 'curated/nbbo/SPX/2026-12-04/nbbo-SPX-20261204.ndjson.gz';
      const ticksCuratedKey = 'curated/ticks/SPX/2026-12-04/ticks-SPX-20261204.ndjson.gz';
      assert.ok(stored.has(nbboCuratedKey));
      assert.ok(stored.has(ticksCuratedKey));
      assert.equal(stored.get(nbboCuratedKey)!.customMetadata.finalized, 'true');
      assert.equal(stored.get(nbboCuratedKey)!.customMetadata.source_objects, '2');
      assert.ok(stored.get(nbboCuratedKey)!.customMetadata.sha256);

      const rows = gunzipSync(stored.get(nbboCuratedKey)!.bytes)
        .toString('utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(rows.length, 2);
      assert.equal(rows[0]!.event_ts_ms, tBase + 1000);
      assert.equal(rows[0]!.recv_ts_ms, tBase + 1050); // earliest recv_ts_ms kept
      assert.equal(rows[1]!.event_ts_ms, tBase + 2000);

      // Idempotent second run -> 0 compacted
      const res2 = await compactRawStreamsToR2({ db, bucket }, { nowMs: compactNow + 60_000 });
      assert.equal(res2.partitionsCompacted, 0);
      assert.equal(res2.done, true);

      const manifestRes = await writeGroundTruthManifest({ db, bucket }, { nowMs: compactNow });
      assert.equal(manifestRes.key, GROUND_TRUTH_MANIFEST_KEY);
      assert.ok(stored.has(GROUND_TRUTH_MANIFEST_KEY));
      const state = await loadRawCompactionState(db);
      assert.equal(Object.keys(state.partitions).length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('R2 S3 SigV4 client (Node VPS compatibility)', () => {
  it('signs requests with AWS4-HMAC-SHA256 and supports put/get/head/list/delete round-trip', async () => {
    const origFetch = globalThis.fetch;
    const objects = new Map<
      string,
      { body: Uint8Array; headers: Record<string, string> }
    >();
    const seenAuthHeaders: string[] = [];

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(urlStr);
      const method = (init?.method ?? 'GET').toUpperCase();
      const hdrs = new Headers(init?.headers);
      const auth = hdrs.get('authorization') ?? '';
      assert.ok(auth.startsWith('AWS4-HMAC-SHA256 Credential=AKIA_TEST/'));
      assert.ok(hdrs.get('x-amz-date'));
      assert.ok(hdrs.get('x-amz-content-sha256'));
      seenAuthHeaders.push(auth);

      // Path format: /my-bucket or /my-bucket/key...
      const prefix = '/my-bucket';
      const rawKey = decodeURIComponent(u.pathname.slice(prefix.length).replace(/^\/+/, ''));

      if (method === 'PUT') {
        const buf = new Uint8Array(init?.body as ArrayBuffer);
        const savedHdrs: Record<string, string> = {};
        hdrs.forEach((v, k) => {
          savedHdrs[k.toLowerCase()] = v;
        });
        objects.set(rawKey, { body: buf, headers: savedHdrs });
        return new Response('', { status: 200 });
      }

      if (method === 'GET' && !rawKey && u.searchParams.get('list-type') === '2') {
        const listPrefix = u.searchParams.get('prefix') ?? '';
        const matching = Array.from(objects.entries())
          .filter(([k]) => !listPrefix || k.startsWith(listPrefix))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
        const contentsXml = matching
          .map(
            ([k, v]) =>
              `<Contents><Key>${k}</Key><LastModified>2026-12-05T00:00:00.000Z</LastModified><Size>${v.body.byteLength}</Size></Contents>`,
          )
          .join('');
        return new Response(
          `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contentsXml}</ListBucketResult>`,
          { status: 200, headers: { 'content-type': 'application/xml' } },
        );
      }

      if (method === 'HEAD' || method === 'GET') {
        const hit = objects.get(rawKey);
        if (!hit) return new Response('Not Found', { status: 404 });
        const outHdrs = new Headers(hit.headers);
        outHdrs.set('content-length', String(hit.body.byteLength));
        outHdrs.set('last-modified', 'Sat, 05 Dec 2026 00:00:00 GMT');
        return new Response(method === 'HEAD' ? null : hit.body.slice().buffer, {
          status: 200,
          headers: outHdrs,
        });
      }

      if (method === 'DELETE') {
        objects.delete(rawKey);
        return new Response(null, { status: 204 });
      }

      return new Response('Bad Request', { status: 400 });
    }) as typeof fetch;

    try {
      const client = createR2S3Client({
        accountId: 'testacct123',
        bucketName: 'my-bucket',
        accessKeyId: 'AKIA_TEST',
        secretAccessKey: 'SECRET_KEY_TEST',
      });

      const key = 'bars_1m/SPX/2026-12-05/bars_1m-SPX-20261205.ndjson.gz';
      await client.put(key, new Uint8Array([1, 2, 3, 4]), {
        httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
        customMetadata: { sha256: 'abc123', finalized: 'true' },
      });

      const head = await client.head!(key);
      assert.ok(head);
      assert.equal(head.size, 4);
      assert.equal(head.customMetadata?.sha256, 'abc123');
      assert.equal(head.customMetadata?.finalized, 'true');

      const got = await client.get(key);
      assert.ok(got);
      const ab = await got.arrayBuffer();
      assert.deepEqual(Array.from(new Uint8Array(ab)), [1, 2, 3, 4]);
      assert.equal(got.customMetadata?.sha256, 'abc123');

      const listed = await client.list({ prefix: 'bars_1m/' });
      assert.equal(listed.truncated, false);
      assert.equal(listed.objects.length, 1);
      assert.equal(listed.objects[0]!.key, key);
      assert.equal(listed.objects[0]!.size, 4);

      await client.delete!([key]);
      assert.equal(await client.head!(key), null);
      assert.ok(seenAuthHeaders.length >= 6);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('MarketCollectorDO R2 retry retention (> 1,000 entries without silent truncation)', () => {
  it('retains all 1,500 failed archive entries across R2 failure and flushes cleanly once recovered', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-r2-retry-'));
    const sqlite = new DatabaseSync(join(dir, 'do.db'));
    const d1 = new SqliteD1Wrapper(sqlite);
    const storageMap = new Map<string, unknown>();
    let blockPromise: Promise<unknown> = Promise.resolve();
    const ctx = {
      id: { toString: () => 'do-r2-retry-test' },
      storage: {
        async get<T = unknown>(k: string) {
          return storageMap.get(k) as T | undefined;
        },
        async put(k: string, v: unknown) {
          storageMap.set(k, v);
        },
        async setAlarm() {},
        async getAlarm() {
          return null;
        },
        async deleteAlarm() {},
      },
      acceptWebSocket() {},
      getWebSockets() {
        return [];
      },
      blockConcurrencyWhile<T>(fn: () => Promise<T>) {
        const next = blockPromise.then(fn, fn);
        blockPromise = next.catch(() => undefined);
        return next;
      },
    };

    let shouldFailPut = true;
    const { bucket, stored } = createMemoryR2Full();
    const flakyBucket: R2BucketLike = {
      ...bucket,
      async put(key, value, options) {
        if (shouldFailPut) {
          throw new Error('Simulated transient R2 outage');
        }
        return bucket.put(key, value, options);
      },
    };

    try {
      const doInst = new MarketCollectorDO(ctx, {
        DB: d1,
        ARCHIVE_R2: flakyBucket,
        ACCOUNT_SECRET: 'retry-test-secret',
      } as CollectorDoEnv);
      await blockPromise;

      // Enqueue 1,500 flow entries (> legacy slice(-1000) truncation limit)
      const nowMs = Date.UTC(2026, 11, 5, 16, 0, 0);
      const internal = doInst as unknown as {
        pushArchiveEntry: (
          stream: 'flow',
          ticker: string,
          obj: Record<string, unknown>,
          eventTsMs: number,
          recvTsMs: number,
        ) => void;
        flushArchiveBuffers: (force?: boolean) => Promise<void>;
      };

      for (let i = 0; i < 1500; i++) {
        internal.pushArchiveEntry(
          'flow',
          'SPX',
          { seq: i, prem: 1000 + i },
          nowMs + i,
          nowMs + i,
        );
      }

      // First forced flush fails -> all 1,500 entries retained, r2DroppedEntries === 0
      await internal.flushArchiveBuffers(true);
      const stFailRes = await doInst.fetch(new Request('https://collector/internal/status'));
      const stFail = (await stFailRes.json()) as CollectorStatusResponse;
      assert.equal(stFail.buffered.flow, 1500);
      assert.equal(stFail.dailyStats.r2DroppedEntries, 0);
      assert.equal(stored.size, 0);

      // Recover R2 -> forced flush persists all 1,500 lines intact!
      shouldFailPut = false;
      await internal.flushArchiveBuffers(true);
      const stOkRes = await doInst.fetch(new Request('https://collector/internal/status'));
      const stOk = (await stOkRes.json()) as CollectorStatusResponse;
      assert.equal(stOk.buffered.flow, 0);
      assert.equal(stOk.dailyStats.r2DroppedEntries, 0);

      const flowKeys = Array.from(stored.keys()).filter((k) => k.startsWith('flow/SPX/'));
      assert.equal(flowKeys.length, 1);
      const lines = gunzipSync(stored.get(flowKeys[0]!)!.bytes)
        .toString('utf8')
        .trim()
        .split('\n');
      assert.equal(lines.length, 1500);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

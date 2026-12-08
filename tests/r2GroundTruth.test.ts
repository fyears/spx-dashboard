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
  StreamingSha256,
  forEachGunzipLine,
  gzipUtf8,
  sha256Hex,
  writeArchiveBatch,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
  type R2ObjectHeadLike,
} from '../server/r2Archive.ts';
import {
  R2_RAW_COMPACTION_STATE_KV_KEY,
  compactRawStreamsToR2,
  loadRawCompactionState,
  runRawCompactionIfDue,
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
      await srcMarket.upsertHiroPoints([
        {
          ticker: 'SPX',
          sessionDate: '2026-12-04',
          timeSec: bar1mSec,
          spot: 6044,
          hiroAll: 88_500_000,
          hiro0dte: 64_200_000,
          payloadJson: JSON.stringify({
            timeMs: bar1mSec * 1000,
            spot: 6044,
            hiroAll: 88_500_000,
            hiro0dte: 64_200_000,
          }),
          source: 'do-flow',
          eventTsMs: bar1mSec * 1000,
          recvTsMs: nowMs - 1800,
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
      assert.equal(expRes.partitionsWritten, 10);

      // Reconcile source DB <-> R2
      const srcReconcile = await reconcileD1WithR2(
        { db: srcDb, heatmapDb: srcHmDb, bucket },
        { nowMs, persistState: true },
      );
      assert.equal(srcReconcile.ok, true);
      assert.equal(srcReconcile.matchedPartitions, 10);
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
      assert.equal(rehRes.objectsProcessed, 10);
      assert.equal(rehRes.verifiedSha256Count, 10);

      // Reconcile destination DB against R2
      const dstReconcile = await reconcileD1WithR2(
        { db: dstDb, heatmapDb: dstHmDb, bucket },
        { nowMs, persistState: false },
      );
      assert.equal(dstReconcile.ok, true);
      assert.equal(dstReconcile.matchedPartitions, 10);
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
      const dstHiro = await dstMarket.getHiroSession('SPX', '2026-12-04');
      assert.equal(dstHiro.length, 1);
      assert.equal(dstHiro[0]!.hiroAll, 88_500_000);
      assert.equal(dstHiro[0]!.hiro0dte, 64_200_000);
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
      const nbboCuratedKey = 'curated/nbbo/SPX/2026-12-04/10/nbbo-SPX-20261204T10.ndjson.gz';
      const ticksCuratedKey = 'curated/ticks/SPX/2026-12-04/10/ticks-SPX-20261204T10.ndjson.gz';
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

  it('StreamingSha256 matches Web Crypto SHA-256 bit-for-bit across boundary lengths and irregular UTF-8 chunks', async () => {
    const encoder = new TextEncoder();
    const boundaryLengths = [0, 3, 55, 56, 63, 64, 65];
    for (const len of boundaryLengths) {
      const payload = new Uint8Array(len);
      for (let i = 0; i < len; i++) {
        payload[i] = (i * 31 + 7) & 0xff;
      }
      const expected = await sha256Hex(payload);
      const hasher = new StreamingSha256();
      hasher.update(payload);
      assert.equal(hasher.digestHex(), expected, `length ${len} mismatch`);
    }

    let text = '';
    for (let i = 0; i < 7000; i++) {
      text += `line-${i}-αβγ-SPXW-${i % 97}\n`;
    }
    const bigBytes = encoder.encode(text);
    assert.ok(bigBytes.byteLength >= 150 * 1024);
    const expectedBig = await sha256Hex(bigBytes);
    const chunkSizes = [1, 7, 63, 64, 65, 513, 4099];
    const hasher = new StreamingSha256();
    let offset = 0;
    let step = 0;
    while (offset < bigBytes.byteLength) {
      const sz = chunkSizes[step++ % chunkSizes.length]!;
      const end = Math.min(offset + sz, bigBytes.byteLength);
      hasher.update(bigBytes.subarray(offset, end));
      offset = end;
    }
    assert.equal(hasher.digestHex(), expectedBig);
    // Calling digestHex repeatedly does not mutate internal state
    assert.equal(hasher.digestHex(), expectedBig);
  });

  it('forEachGunzipLine decodes gzipped body streams, arrayBuffer fallbacks, and plain UTF-8 streams identically', async () => {
    const sampleText = '{"a":1}\r\n\n{"b":2}\n{"c":3}';
    const { bytes: gz } = await gzipUtf8(sampleText);
    const plain = new TextEncoder().encode(sampleText);

    const makeBodyStream = (bytes: Uint8Array, chunkSize: number): ReadableStream<Uint8Array> => {
      let off = 0;
      return new ReadableStream<Uint8Array>({
        pull(controller) {
          if (off >= bytes.byteLength) {
            controller.close();
            return;
          }
          const end = Math.min(off + chunkSize, bytes.byteLength);
          controller.enqueue(bytes.slice(off, end));
          off = end;
        },
      });
    };

    const collectedStreamed: string[] = [];
    await forEachGunzipLine(
      {
        key: 'test-stream.ndjson.gz',
        size: gz.byteLength,
        body: makeBodyStream(gz, 3),
        async arrayBuffer() {
          throw new Error('should read from body stream');
        },
      },
      (line) => collectedStreamed.push(line),
    );
    assert.deepEqual(collectedStreamed, ['{"a":1}', '{"b":2}', '{"c":3}']);

    const collectedFallback: string[] = [];
    await forEachGunzipLine(
      {
        key: 'test-ab.ndjson.gz',
        size: gz.byteLength,
        async arrayBuffer() {
          return gz.slice().buffer;
        },
      },
      (line) => collectedFallback.push(line),
    );
    assert.deepEqual(collectedFallback, ['{"a":1}', '{"b":2}', '{"c":3}']);

    const collectedPlain: string[] = [];
    await forEachGunzipLine(
      {
        key: 'test-plain.ndjson',
        size: plain.byteLength,
        body: makeBodyStream(plain, 5),
        async arrayBuffer() {
          return plain.slice().buffer;
        },
      },
      (line) => collectedPlain.push(line),
    );
    assert.deepEqual(collectedPlain, ['{"a":1}', '{"b":2}', '{"c":3}']);
  });

  it('multi-slice compaction yields bit-for-bit identical curated output and sha256 with or without shard customMetadata', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-r2-multislice-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const db = store.getD1Adapter();
      const { bucket, stored } = createMemoryR2Full();

      const tBase = Date.UTC(2026, 11, 4, 15, 5, 0); // 10:05 ET 2026-12-04
      // Include earlier eventTsMs (< hourStart), multiple in-hour timestamps, duplicate, and late recvTsMs
      await writeArchiveBatch(
        bucket,
        'flow',
        [
          {
            ticker: 'NVDA',
            eventTsMs: tBase - 12 * 60_000, // 09:53 ET (before hourStartMs)
            recvTsMs: tBase + 100,
            line: JSON.stringify({ id: 'tr-early', ticker: 'NVDA', price: 140.1, size: 10, event_ts_ms: tBase - 12 * 60_000, recv_ts_ms: tBase + 100 }),
          },
          {
            ticker: 'NVDA',
            eventTsMs: tBase + 40 * 60_000, // 10:45 ET
            recvTsMs: tBase + 40 * 60_000 + 20,
            line: JSON.stringify({ id: 'tr-late', ticker: 'NVDA', price: 141.5, size: 20, event_ts_ms: tBase + 40 * 60_000, recv_ts_ms: tBase + 40 * 60_000 + 20 }),
          },
          {
            ticker: 'NVDA',
            eventTsMs: tBase + 15 * 60_000, // 10:20 ET
            recvTsMs: tBase + 15 * 60_000 + 999,
            line: JSON.stringify({ id: 'tr-mid', ticker: 'NVDA', price: 140.8, size: 15, event_ts_ms: tBase + 15 * 60_000, recv_ts_ms: tBase + 15 * 60_000 + 999 }),
          },
        ],
        tBase + 100, // minRecvTs in 10 ET hour
        'NVDA',
      );
      await writeArchiveBatch(
        bucket,
        'flow',
        [
          // Duplicate of tr-mid with earlier recv_ts_ms -> must win in both single & multi-slice
          {
            ticker: 'NVDA',
            eventTsMs: tBase + 15 * 60_000,
            recvTsMs: tBase + 15 * 60_000 + 100,
            line: JSON.stringify({ id: 'tr-mid', ticker: 'NVDA', price: 140.8, size: 15, event_ts_ms: tBase + 15 * 60_000, recv_ts_ms: tBase + 15 * 60_000 + 100 }),
          },
          {
            ticker: 'NVDA',
            eventTsMs: tBase + 60 * 60_000, // >= hourEndMs (11:05 ET)
            recvTsMs: tBase + 58 * 60_000, // still received in 10 ET hour
            line: JSON.stringify({ id: 'tr-edge', ticker: 'NVDA', price: 142.0, size: 5, event_ts_ms: tBase + 60 * 60_000, recv_ts_ms: tBase + 58 * 60_000 }),
          },
        ],
        tBase + 58 * 60_000,
        'NVDA',
      );

      const compactNow = Date.UTC(2026, 11, 5, 2, 0, 0);
      const curatedKey = 'curated/flow/NVDA/2026-12-04/10/flow-NVDA-20261204T10.ndjson.gz';

      // 1) Single-pass reference
      const resSingle = await compactRawStreamsToR2(
        { db, bucket },
        { nowMs: compactNow, singlePassMaxGzBytes: 10 * 1024 * 1024, force: true },
      );
      assert.equal(resSingle.partitionsCompacted, 1);
      const singleObj = stored.get(curatedKey)!;
      const singleRaw = gunzipSync(singleObj.bytes).toString('utf8');
      const singleSha = singleObj.customMetadata.sha256;

      // 2) Multi-slice with customMetadata present
      const resMultiMeta = await compactRawStreamsToR2(
        { db, bucket },
        { nowMs: compactNow + 1000, singlePassMaxGzBytes: 1, force: true },
      );
      assert.equal(resMultiMeta.partitionsCompacted, 1);
      const multiMetaObj = stored.get(curatedKey)!;
      assert.equal(gunzipSync(multiMetaObj.bytes).toString('utf8'), singleRaw);
      assert.equal(multiMetaObj.customMetadata.sha256, singleSha);

      // 3) Multi-slice with customMetadata omitted in list() (S3 ListObjectsV2 fallback)
      const s3ListBucket: R2BucketLike = {
        ...bucket,
        async list(opts) {
          const res = await bucket.list({ ...opts, include: undefined });
          return {
            ...res,
            objects: res.objects.map((o) => ({ key: o.key, size: o.size, uploaded: o.uploaded })),
          };
        },
      };
      const resMultiNoMeta = await compactRawStreamsToR2(
        { db, bucket: s3ListBucket },
        { nowMs: compactNow + 2000, singlePassMaxGzBytes: 1, force: true },
      );
      assert.equal(resMultiNoMeta.partitionsCompacted, 1);
      const multiNoMetaObj = stored.get(curatedKey)!;
      assert.equal(gunzipSync(multiNoMetaObj.bytes).toString('utf8'), singleRaw);
      assert.equal(multiNoMetaObj.customMetadata.sha256, singleSha);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-cleans legacy pre-hourly daily curated objects from bucket and state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-r2-legacy-clean-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const db = store.getD1Adapter();
      const { bucket, stored } = createMemoryR2Full();

      const tBase = Date.UTC(2026, 11, 4, 15, 10, 0); // 10:10 ET
      await writeArchiveBatch(
        bucket,
        'nbbo',
        [
          {
            ticker: 'SPX',
            eventTsMs: tBase,
            recvTsMs: tBase + 5,
            line: JSON.stringify({ c: 'SPXW261204C06050000', b: 11.1, a: 11.3, bs: 3, as: 4, event_ts_ms: tBase, recv_ts_ms: tBase + 5 }),
          },
        ],
        tBase + 10,
        'SPX',
      );

      // Seed legacy daily curated object & kv_store entry
      const legacyKey = 'curated/nbbo/SPX/2026-12-04/nbbo-SPX-20261204.ndjson.gz';
      await bucket.put(legacyKey, new Uint8Array([1, 2, 3]), {});
      await db
        .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
        .bind(
          R2_RAW_COMPACTION_STATE_KV_KEY,
          JSON.stringify({
            version: 2,
            lastRunAtMs: tBase,
            lastHourlyCronSlot: null,
            lastEodFinalizedDate: null,
            pendingBacklog: false,
            partitions: {
              'nbbo|SPX|2026-12-04': {
                sourceDigest: 'old',
                compactedAtMs: tBase,
                rows: 1,
                sha256: 'deadbeef',
                finalized: true,
                key: legacyKey,
              },
            },
          }),
          tBase,
        )
        .run();

      const compactNow = Date.UTC(2026, 11, 5, 2, 0, 0);
      const res = await compactRawStreamsToR2({ db, bucket }, { nowMs: compactNow });
      assert.equal(res.done, true);
      assert.equal(res.partitionsCompacted, 1);
      assert.equal(stored.has(legacyKey), false);
      assert.ok(stored.has('curated/nbbo/SPX/2026-12-04/10/nbbo-SPX-20261204T10.ndjson.gz'));

      const state = await loadRawCompactionState(db);
      assert.equal(state.partitions['nbbo|SPX|2026-12-04'], undefined);
      assert.ok(state.partitions['nbbo|SPX|2026-12-04|10']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates flow by aggregate_id (keeping latest print_count/contracts), avoids strike/contract collisions, and preserves anti-starvation scheduling', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-r2-flow-dedupe-order-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const db = store.getD1Adapter();
      const { bucket, stored } = createMemoryR2Full();

      const closedHourMs = Date.UTC(2026, 11, 7, 14, 30, 0); // 09:30 ET 2026-12-07
      const openHourMs = Date.UTC(2026, 11, 7, 15, 30, 0); // 10:30 ET 2026-12-07

      // 1. Flow cumulative aggregate_id updates + distinct contract fallback collision check
      await writeArchiveBatch(
        bucket,
        'flow',
        [
          {
            ticker: 'AAPL',
            eventTsMs: closedHourMs + 544,
            recvTsMs: closedHourMs + 877,
            line: JSON.stringify({
              aggregate_id: 'agg-aapl-1',
              contract_symbol: 'O:AAPL261207C00350000',
              right: 'C',
              side: 'at_bid',
              contracts: 2,
              premium_usd: 200,
              print_count: 1,
              event_ts_ms: closedHourMs + 544,
              recv_ts_ms: closedHourMs + 877,
            }),
          },
          {
            ticker: 'AAPL',
            eventTsMs: closedHourMs + 1000,
            recvTsMs: closedHourMs + 1100,
            line: JSON.stringify({
              contract_symbol: 'O:AAPL261207C00350000',
              min_strike_usd: 350,
              max_strike_usd: 350,
              avg_fill_usd: 1.5,
              contracts: 10,
              right: 'C',
              side: 'at_ask',
              premium_usd: 1500,
              event_ts_ms: closedHourMs + 1000,
              recv_ts_ms: closedHourMs + 1100,
            }),
          },
          {
            ticker: 'AAPL',
            eventTsMs: closedHourMs + 1000,
            recvTsMs: closedHourMs + 1105,
            line: JSON.stringify({
              contract_symbol: 'O:AAPL261207C00355000',
              min_strike_usd: 355,
              max_strike_usd: 355,
              avg_fill_usd: 1.5,
              contracts: 10,
              right: 'C',
              side: 'at_ask',
              premium_usd: 1500,
              event_ts_ms: closedHourMs + 1000,
              recv_ts_ms: closedHourMs + 1105,
            }),
          },
          // Identical payload re-delivery for agg-aapl-same: earlier recv_ts_ms must win
          {
            ticker: 'AAPL',
            eventTsMs: closedHourMs + 2000,
            recvTsMs: closedHourMs + 2500,
            line: JSON.stringify({
              aggregate_id: 'agg-aapl-same',
              contract_symbol: 'O:AAPL261207P00340000',
              right: 'P',
              side: 'at_ask',
              contracts: 5,
              premium_usd: 800,
              print_count: 1,
              event_ts_ms: closedHourMs + 2000,
              recv_ts_ms: closedHourMs + 2500,
            }),
          },
        ],
        closedHourMs + 500,
        'AAPL',
      );
      await writeArchiveBatch(
        bucket,
        'flow',
        [
          {
            ticker: 'AAPL',
            eventTsMs: closedHourMs + 745,
            recvTsMs: closedHourMs + 1573,
            line: JSON.stringify({
              aggregate_id: 'agg-aapl-1',
              contract_symbol: 'O:AAPL261207C00350000',
              right: 'C',
              side: 'at_bid',
              contracts: 16,
              premium_usd: 1600,
              print_count: 5,
              event_ts_ms: closedHourMs + 745,
              recv_ts_ms: closedHourMs + 1573,
            }),
          },
          {
            ticker: 'AAPL',
            eventTsMs: closedHourMs + 2000,
            recvTsMs: closedHourMs + 2100,
            line: JSON.stringify({
              aggregate_id: 'agg-aapl-same',
              contract_symbol: 'O:AAPL261207P00340000',
              right: 'P',
              side: 'at_ask',
              contracts: 5,
              premium_usd: 800,
              print_count: 1,
              event_ts_ms: closedHourMs + 2000,
              recv_ts_ms: closedHourMs + 2100,
            }),
          },
        ],
        closedHourMs + 2000,
        'AAPL',
      );

      // 2. Closed hour NVDA (finalized) vs open hour AAPL & ZZTOP (non-finalized) + seed recently compacted AAPL in open hour
      await writeArchiveBatch(
        bucket,
        'flow',
        [
          {
            ticker: 'NVDA',
            eventTsMs: closedHourMs + 100,
            recvTsMs: closedHourMs + 120,
            line: JSON.stringify({
              aggregate_id: 'nvda-closed-1',
              ticker: 'NVDA',
              event_ts_ms: closedHourMs + 100,
              recv_ts_ms: closedHourMs + 120,
            }),
          },
        ],
        closedHourMs + 100,
        'NVDA',
      );
      // 3 shards in open-hour AAPL (seed state so AAPL has higher compactedAtMs AND > remaining shard budget after NVDA+closedAAPL+ticks+nbbo)
      for (let s = 0; s < 3; s++) {
        await writeArchiveBatch(
          bucket,
          'flow',
          [
            {
              ticker: 'AAPL',
              eventTsMs: openHourMs + s * 1000,
              recvTsMs: openHourMs + s * 1000 + 10,
              line: JSON.stringify({
                aggregate_id: `aapl-open-${s}`,
                ticker: 'AAPL',
                event_ts_ms: openHourMs + s * 1000,
                recv_ts_ms: openHourMs + s * 1000 + 10,
              }),
            },
          ],
          openHourMs + s * 1000,
          'AAPL',
        );
      }
      await writeArchiveBatch(
        bucket,
        'flow',
        [
          {
            ticker: 'VIX',
            eventTsMs: openHourMs + 200,
            recvTsMs: openHourMs + 210,
            line: JSON.stringify({
              aggregate_id: 'vix-open-1',
              ticker: 'VIX',
              event_ts_ms: openHourMs + 200,
              recv_ts_ms: openHourMs + 210,
            }),
          },
        ],
        openHourMs + 200,
        'VIX',
      );

      // Seed state so open-hour AAPL was compacted recently, while open-hour VIX has never been compacted (compactedAtMs = 0)
      await db
        .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
        .bind(
          R2_RAW_COMPACTION_STATE_KV_KEY,
          JSON.stringify({
            version: 2,
            lastRunAtMs: openHourMs + 500,
            lastHourlyCronSlot: null,
            lastEodFinalizedDate: null,
            pendingBacklog: true,
            partitions: {
              'flow|AAPL|2026-12-07|10': {
                sourceDigest: 'stale-digest',
                compactedAtMs: openHourMs + 500,
                rows: 1,
                sha256: 'abc',
                finalized: false,
                key: 'curated/flow/AAPL/2026-12-07/10/flow-AAPL-20261207T10.ndjson.gz',
              },
            },
          }),
          openHourMs + 500,
        )
        .run();

      // nowMs = 10:35 ET -> hour 09 finalized (since mins=635 >= 610), hour 10 NOT finalized
      // maxShardReads = 4:
      //   1. flow|AAPL|09 (2 shards, finalized) -> shardsRead = 2
      //   2. flow|NVDA|09 (1 shard, finalized)  -> shardsRead = 3
      //   3. Next unfinalized order has VIX (compactedAtMs=0, 1 shard) BEFORE AAPL (compactedAtMs>0, 3 shards)!
      // Even if maxShardReads = 5 and we also test deferral: here budget runs 3 or 4 partitions cleanly!
      const compactNow = Date.UTC(2026, 11, 7, 15, 35, 0);
      const res = await compactRawStreamsToR2(
        { db, bucket },
        { nowMs: compactNow, maxShardReads: 5, maxPartitions: 10 },
      );
      assert.equal(res.ok, true);
      // 2 (AAPL 09) + 1 (NVDA 09) + 1 (VIX 10, oldest/never-compacted) = 4 shards; then AAPL 10 (3 shards) exceeds 5 -> deferred (done: false)
      assert.equal(res.done, false);
      assert.deepEqual(res.keys, [
        'curated/flow/AAPL/2026-12-07/09/flow-AAPL-20261207T09.ndjson.gz',
        'curated/flow/NVDA/2026-12-07/09/flow-NVDA-20261207T09.ndjson.gz',
        'curated/flow/VIX/2026-12-07/10/flow-VIX-20261207T10.ndjson.gz',
      ]);

      // Verify flow/AAPL/09 dedupe kept updated print_count=5 contracts=16, kept both 350 & 355 strikes, and earliest recv_ts_ms on identical dup
      const aapl09Obj = stored.get('curated/flow/AAPL/2026-12-07/09/flow-AAPL-20261207T09.ndjson.gz')!;
      const aaplRows = gunzipSync(aapl09Obj.bytes)
        .toString('utf8')
        .trim()
        .split('\n')
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      assert.equal(aaplRows.length, 4);
      const agg1 = aaplRows.find((r) => r.aggregate_id === 'agg-aapl-1');
      assert.ok(agg1);
      assert.equal(agg1.print_count, 5);
      assert.equal(agg1.contracts, 16);
      assert.equal(agg1.premium_usd, 1600);
      const sameAgg = aaplRows.find((r) => r.aggregate_id === 'agg-aapl-same');
      assert.ok(sameAgg);
      assert.equal(sameAgg.recv_ts_ms, closedHourMs + 2100);
      assert.ok(aaplRows.some((r) => r.contract_symbol === 'O:AAPL261207C00350000' && r.contracts === 10));
      assert.ok(aaplRows.some((r) => r.contract_symbol === 'O:AAPL261207C00355000' && r.contracts === 10));

      // Verify head-of-line deferral: if VIX shard were after a 3-shard SPY in hour 10 and maxShardReads=4 after hour 09 (3 shards),
      // SPY (3 shards -> 3+3=6 > 4) is deferred and VIX (1 shard -> 3+1=4) still finishes in the same run!
      await writeArchiveBatch(
        bucket,
        'flow',
        [{ ticker: 'TSLA', eventTsMs: openHourMs + 300, recvTsMs: openHourMs + 310, line: JSON.stringify({ aggregate_id: 'tsla-open-1', ticker: 'TSLA', event_ts_ms: openHourMs + 300, recv_ts_ms: openHourMs + 310 }) }],
        openHourMs + 300,
        'TSLA',
      );
      // Force AAPL 10 to appear BEFORE TSLA 10 by setting TSLA compactedAtMs > AAPL compactedAtMs, then run with maxShardReads = 1 -> first partition (AAPL 10, 3 shards) runs? No:
      // Reset state so NVDA 09 (1 shard) is already synced, AAPL 09 (2 shards) runs first (shardsRead=2), AAPL 10 (3 shards, > maxShardReads=3!) is deferred while VIX/TSLA (1 shard each) run!
      await db
        .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
        .bind(
          R2_RAW_COMPACTION_STATE_KV_KEY,
          JSON.stringify({
            version: 2,
            lastRunAtMs: openHourMs + 600,
            lastHourlyCronSlot: null,
            lastEodFinalizedDate: null,
            pendingBacklog: true,
            partitions: {},
          }),
          openHourMs + 600,
        )
        .run();
      // With empty state: AAPL|09 (2 shards) + NVDA|09 (1 shard) => shardsRead=3.
      // Next alphabetically in hour 10 is AAPL|10 (3 shards -> 3+3=6 > 4) -> deferred! TSLA|10 (1 shard -> 3+1=4 <= 4) still compacts!
      const resDefer = await compactRawStreamsToR2(
        { db, bucket },
        { nowMs: compactNow + 1000, maxShardReads: 4, maxPartitions: 10 },
      );
      assert.equal(resDefer.done, false);
      assert.ok(
        resDefer.keys.includes('curated/flow/TSLA/2026-12-07/10/flow-TSLA-20261207T10.ndjson.gz'),
        'small partition after oversized shard-budget partition must not be head-of-line starved',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists compact compaction wire state, skips open hours in cron, and prunes >10d finalized partitions into archivedSummary', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-r2-compact-prune-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const db = store.getD1Adapter();
      const { bucket, stored } = createMemoryR2Full();

      // Seed >10-day-old partition (2026-11-20 10:00 ET), recent closed hour (2026-12-08 08:00 ET), and open hour (2026-12-08 11:00 ET)
      const oldMs = Date.UTC(2026, 10, 20, 15, 10, 0);
      const closedMs = Date.UTC(2026, 11, 8, 13, 10, 0); // 08:10 ET
      const openMs = Date.UTC(2026, 11, 8, 16, 10, 0); // 11:10 ET
      const nowMs = Date.UTC(2026, 11, 8, 16, 30, 0); // 11:30 ET (hour 08 finalized, hour 11 open)

      await writeArchiveBatch(
        bucket,
        'nbbo',
        [{ ticker: 'SPX', eventTsMs: oldMs, recvTsMs: oldMs + 5, line: JSON.stringify({ c: 'SPXW261120C06000000', b: 10, a: 10.2, bs: 1, as: 1, event_ts_ms: oldMs, recv_ts_ms: oldMs + 5 }) }],
        oldMs + 5,
        'SPX',
      );
      await writeArchiveBatch(
        bucket,
        'ticks',
        [{ ticker: 'SPX', eventTsMs: closedMs, recvTsMs: closedMs + 5, line: JSON.stringify({ symbol: 'US..SPX', price: 6050, size: 1, event_ts_ms: closedMs, recv_ts_ms: closedMs + 5 }) }],
        closedMs + 5,
        'SPX',
      );
      await writeArchiveBatch(
        bucket,
        'ticks',
        [{ ticker: 'SPX', eventTsMs: openMs, recvTsMs: openMs + 5, line: JSON.stringify({ symbol: 'US..SPX', price: 6055, size: 1, event_ts_ms: openMs, recv_ts_ms: openMs + 5 }) }],
        openMs + 5,
        'SPX',
      );

      // Cron run skips open hour 11, compacts old 11-20 & closed 08, then prunes 2026-11-20 into archivedSummary
      const cronRes = await runRawCompactionIfDue({ db, bucket }, nowMs);
      assert.equal(cronRes.skipped, false);
      assert.equal(cronRes.result?.done, true);
      assert.equal(cronRes.result?.partitionsCompacted, 2);
      assert.equal(
        stored.has('curated/ticks/SPX/2026-12-08/11/ticks-SPX-20261208T11.ndjson.gz'),
        false,
        'cron must skip in-progress unfinalized hour',
      );

      const loaded = await loadRawCompactionState(db);
      assert.equal(loaded.partitions['nbbo|SPX|2026-11-20|10'], undefined, '>10d partition pruned from hot kv map');
      assert.ok(loaded.partitions['ticks|SPX|2026-12-08|08']);
      assert.ok(loaded.archivedSummary);
      assert.equal(loaded.archivedSummary.beforeDate, '2026-11-28');
      assert.equal(loaded.archivedSummary.partitions, 1);
      assert.equal(loaded.archivedSummary.finalized, 1);
      assert.equal(loaded.archivedSummary.rows, 1);

      // Verify compact wire keys in kv_store
      const rawKv = await db
        .prepare('SELECT value FROM kv_store WHERE key = ? LIMIT 1')
        .bind(R2_RAW_COMPACTION_STATE_KV_KEY)
        .first<{ value: string }>();
      const rawJson = JSON.parse(rawKv!.value) as { partitions: Record<string, Record<string, unknown>> };
      const hotWire = rawJson.partitions['ticks|SPX|2026-12-08|08']!;
      assert.equal('key' in hotWire, false);
      assert.equal('d' in hotWire, true);
      assert.equal(hotWire.f, 1);

      // Manifest counts retain archivedSummary totals
      await writeGroundTruthManifest({ db, bucket }, { nowMs });
      const manJson = JSON.parse(new TextDecoder().decode(stored.get(GROUND_TRUTH_MANIFEST_KEY)!.bytes)) as {
        curatedRaw: { partitionCount: number; finalizedCount: number; archivedSummary?: { beforeDate: string } };
      };
      assert.equal(manJson.curatedRaw.partitionCount, 2);
      assert.equal(manJson.curatedRaw.finalizedCount, 2);
      assert.equal(manJson.curatedRaw.archivedSummary?.beforeDate, '2026-11-28');

      // Second cron run in same slot / later slot must NOT re-compact pruned 2026-11-20!
      const resAgain = await compactRawStreamsToR2({ db, bucket }, { nowMs: nowMs + 60_000, onlyFinalized: true });
      assert.equal(resAgain.partitionsCompacted, 0);
      assert.equal(resAgain.done, true);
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

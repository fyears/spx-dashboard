import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  GROUND_TRUTH_MANIFEST_KEY,
  buildCuratedRawKey,
  buildD1ArchiveKey,
  isLegacyArchiveKey,
  isValidCuratedRawKey,
  isValidD1ArchiveKey,
  isValidGroundTruthManifestKey,
  isValidPartitionedArchiveKey,
  sanitizeArchiveTicker,
  sha256Hex,
  writeDeterministicArchiveBatch,
  writePartitionedArchiveBatch,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
} from '../server/r2Archive.ts';
import { createD1BindingStore, type D1DatabaseLike, type D1PreparedStatementLike } from '../server/store/d1Store.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';

function createMemoryR2Bucket(): {
  bucket: R2BucketLike;
  stored: Map<
    string,
    {
      bytes: Uint8Array;
      httpMetadata?: { contentType?: string; contentEncoding?: string };
      customMetadata: Record<string, string>;
    }
  >;
} {
  const stored = new Map<
    string,
    {
      bytes: Uint8Array;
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
      else throw new Error('Stream input not expected in test');
      stored.set(key, {
        bytes,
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
        customMetadata: hit.customMetadata,
        async arrayBuffer() {
          return hit.bytes.slice().buffer;
        },
      };
    },
    async list(): Promise<R2ListResultLike> {
      return {
        objects: Array.from(stored.entries()).map(([key, v]) => ({
          key,
          size: v.bytes.byteLength,
          customMetadata: v.customMetadata,
        })),
        truncated: false,
      };
    },
  };
  return { bucket, stored };
}

describe('storage stats unregistered symbols & ticker-partitioned R2 archive', () => {
  it('includes unregistered stock symbols from bars in getStats()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-storage-stats-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();

      const t1 = Math.floor(Date.UTC(2026, 11, 4, 15, 0) / 1000);
      const t2 = t1 + 60;
      await store.upsertBars(
        'US.AAPL',
        1,
        [
          { time: t1, open: 230, high: 231, low: 229.5, close: 230.5, volume: 1200 },
          { time: t2, open: 230.5, high: 231.2, low: 230.1, close: 231, volume: 900 },
        ],
        'yehangshe-1m',
      );
      await store.upsertBars(
        'US.TSLA',
        1,
        [{ time: t1, open: 350, high: 352, low: 349, close: 351, volume: 5000 }],
        'yehangshe-1m',
      );

      const stats = await store.getStats(false, null);
      const syms = stats.instruments.map((i) => i.symbol);
      assert.ok(syms.includes('US..SPX'));
      assert.ok(syms.includes('US.AAPL'), 'unregistered US.AAPL bars must appear in storage stats');
      assert.ok(syms.includes('US.TSLA'), 'unregistered US.TSLA bars must appear in storage stats');

      const aapl = stats.instruments.find((i) => i.symbol === 'US.AAPL')!;
      assert.equal(aapl.name, 'AAPL');
      assert.equal(aapl.assetClass, 'stock');
      assert.equal(aapl.bar1mCount, 2);
      assert.equal(aapl.earliest1mSec, t1);
      assert.equal(aapl.latest1mSec, t2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('partitions R2 archive batches cleanly by sanitized ticker with bi-temporal metadata', async () => {
    const { bucket, stored } = createMemoryR2Bucket();
    assert.equal(sanitizeArchiveTicker('US.NVDA'), 'NVDA');
    assert.equal(sanitizeArchiveTicker('US..SPX'), 'SPX');
    assert.equal(sanitizeArchiveTicker(''), 'ALL');

    const baseMs = Date.UTC(2026, 11, 4, 20, 15, 0); // 15:15 ET (2026-12-04)
    const res = await writePartitionedArchiveBatch(
      bucket,
      'flow',
      [
        {
          ticker: 'NVDA',
          eventTsMs: baseMs - 100,
          recvTsMs: baseMs,
          line: JSON.stringify({ ticker: 'NVDA', prem: 10000 }),
        },
        {
          ticker: 'NVDA',
          eventTsMs: baseMs + 50,
          recvTsMs: baseMs + 120,
          line: JSON.stringify({ ticker: 'NVDA', prem: 20000 }),
        },
        {
          ticker: 'SPXW',
          eventTsMs: baseMs + 10,
          recvTsMs: baseMs + 80,
          line: JSON.stringify({ ticker: 'SPXW', prem: 55000 }),
        },
      ],
      baseMs,
    );

    assert.equal(res.puts, 2);
    assert.equal(res.count, 3);
    assert.equal(res.keys.length, 2);

    const nvdaKey = res.keys.find((k) => k.startsWith('flow/NVDA/2026-12-04/15/flow-NVDA-'));
    const spxwKey = res.keys.find((k) => k.startsWith('flow/SPXW/2026-12-04/15/flow-SPXW-'));
    assert.ok(nvdaKey, `Expected flow/NVDA/... key, got ${res.keys.join(', ')}`);
    assert.ok(spxwKey, `Expected flow/SPXW/... key, got ${res.keys.join(', ')}`);

    const nvdaObj = stored.get(nvdaKey)!;
    assert.equal(nvdaObj.customMetadata.ticker, 'NVDA');
    assert.equal(nvdaObj.customMetadata.count, '2');
    assert.equal(nvdaObj.customMetadata.min_event_ts_ms, String(baseMs - 100));
    assert.equal(nvdaObj.customMetadata.max_recv_ts_ms, String(baseMs + 120));

    const lines = gunzipSync(nvdaObj.bytes).toString('utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[0]!).ticker, 'NVDA');
  });

  it('validates partitioned vs legacy R2 keys strictly and mutually exclusively', () => {
    const validPartitioned = [
      'nbbo/SPX/2026-12-04/15/nbbo-SPX-20261204T152516ET-4000-25abbc.ndjson.gz',
      'flow/NVDA/2026-12-04/15/flow-NVDA-20261204T152516ET-1026-ddee9f.ndjson.gz',
      'ticks/SNDK/2026-12-04/15/ticks-SNDK-20261204T152516ET-732-a2e4ae.ndjson.gz',
      'heatmap/BRK.B/2026-12-04/15/heatmap-BRK.B-20261204T152200ET-12-74eb42.ndjson.gz',
      'skewbot/SPX/2026-12-04/09/skewbot-SPX-20261204T093100ET-30-a1b2c3.ndjson.gz',
    ];
    const validLegacy = [
      'nbbo/2026-12-04/15/nbbo-20261204T152516ET-4000-25abbc.ndjson.gz',
      'flow/2026-12-04/15/flow-20261204T152516ET-1026-ddee9f.ndjson.gz',
      'ticks/2026-12-04/15/ticks-20261204T152516ET-732-a2e4ae.ndjson.gz',
      'heatmap/2026-12-04/15/heatmap-20261204T152200ET-12-74eb42.ndjson.gz',
      'skewbot/2026-12-04/15/skewbot-20261204T152519ET-1-2a88e0.ndjson.gz',
    ];

    for (const k of validPartitioned) {
      assert.equal(isValidPartitionedArchiveKey(k), true, `expected valid partitioned key: ${k}`);
      assert.equal(isLegacyArchiveKey(k), false, `partitioned key must NOT match legacy: ${k}`);
    }
    for (const k of validLegacy) {
      assert.equal(isLegacyArchiveKey(k), true, `expected valid legacy key: ${k}`);
      assert.equal(isValidPartitionedArchiveKey(k), false, `legacy key must NOT match partitioned: ${k}`);
    }

    const invalidBoth = [
      '',
      '../secret/2026-12-04/15/nbbo-SPX-20261204T152516ET-1-abcdef.ndjson.gz',
      'nbbo/SPX/2026-12-04/15/flow-SPX-20261204T152516ET-1-abcdef.ndjson.gz',
      'nbbo/SPX/2026-12-04/15/nbbo-NVDA-20261204T152516ET-1-abcdef.ndjson.gz',
      'nbbo/2026-12-04/15/flow-20261204T152516ET-1-abcdef.ndjson.gz',
      'other/SPX/2026-12-04/15/other-SPX-20261204T152516ET-1-abcdef.ndjson.gz',
    ];
    for (const k of invalidBoth) {
      assert.equal(isValidPartitionedArchiveKey(k), false, `expected invalid partitioned key: ${k}`);
      assert.equal(isLegacyArchiveKey(k), false, `expected invalid legacy key: ${k}`);
    }
  });

  it('builds, validates, and writes deterministic D1 archive keys cleanly without colliding with streaming keys', async () => {
    const validD1Keys = [
      buildD1ArchiveKey('bars_1m', 'US..SPX', '2026-12-04'),
      buildD1ArchiveKey('atm_straddle_1m', 'SPX', '2026-12-04'),
      buildD1ArchiveKey('heatmap_buckets', 'SPX', '2026-12-04'),
      buildD1ArchiveKey('skewbot_points', 'SPX', '2026-12-04'),
      buildD1ArchiveKey('bars_1d', 'US.ESmain', '2026'),
      buildD1ArchiveKey('daily_mappings', 'US..NDX', '2026'),
      buildD1ArchiveKey('opening_dealer_gex', 'QQQ', '2026'),
      buildD1ArchiveKey('key_levels', 'US..SPX', '2026'),
      buildD1ArchiveKey('instruments', 'ALL', 'snapshot'),
    ];
    assert.deepEqual(validD1Keys, [
      'bars_1m/SPX/2026-12-04/bars_1m-SPX-20261204.ndjson.gz',
      'atm_straddle_1m/SPX/2026-12-04/atm_straddle_1m-SPX-20261204.ndjson.gz',
      'heatmap_buckets/SPX/2026-12-04/heatmap_buckets-SPX-20261204.ndjson.gz',
      'skewbot_points/SPX/2026-12-04/skewbot_points-SPX-20261204.ndjson.gz',
      'bars_1d/ESMAIN/2026/bars_1d-ESMAIN-2026.ndjson.gz',
      'daily_mappings/NDX/2026/daily_mappings-NDX-2026.ndjson.gz',
      'opening_dealer_gex/QQQ/2026/opening_dealer_gex-QQQ-2026.ndjson.gz',
      'key_levels/SPX/2026/key_levels-SPX-2026.ndjson.gz',
      'instruments/ALL/snapshot/instruments-ALL-snapshot.ndjson.gz',
    ]);

    const curatedKeys = [
      buildCuratedRawKey('nbbo', 'US..SPX', '2026-12-04', '10'),
      buildCuratedRawKey('flow', 'NVDA', '2026-12-04', '15'),
      buildCuratedRawKey('ticks', 'SPX', '2026-12-04', '00'),
    ];
    assert.deepEqual(curatedKeys, [
      'curated/nbbo/SPX/2026-12-04/10/nbbo-SPX-20261204T10.ndjson.gz',
      'curated/flow/NVDA/2026-12-04/15/flow-NVDA-20261204T15.ndjson.gz',
      'curated/ticks/SPX/2026-12-04/00/ticks-SPX-20261204T00.ndjson.gz',
    ]);
    for (const k of curatedKeys) {
      assert.equal(isValidCuratedRawKey(k), true);
      assert.equal(isValidD1ArchiveKey(k), false);
      assert.equal(isValidPartitionedArchiveKey(k), false);
    }
    const invalidCuratedKeys = [
      'curated/nbbo/SPX/2026-12-04/nbbo-SPX-20261204.ndjson.gz',
      'curated/flow/NVDA/2026-12-04/flow-NVDA-20261204.ndjson.gz',
      'curated/nbbo/SPX/2026-12-04/24/nbbo-SPX-20261204T24.ndjson.gz',
      'curated/nbbo/SPX/2026-12-04/10/nbbo-SPX-20261204T11.ndjson.gz',
    ];
    for (const k of invalidCuratedKeys) {
      assert.equal(isValidCuratedRawKey(k), false, `expected invalid curated key: ${k}`);
    }
    assert.equal(isValidGroundTruthManifestKey(GROUND_TRUTH_MANIFEST_KEY), true);
    assert.equal(isValidGroundTruthManifestKey('_manifests/daily/2026-12-04.json'), true);
    assert.equal(isValidGroundTruthManifestKey('../evil.json'), false);

    for (const k of validD1Keys) {
      assert.equal(isValidD1ArchiveKey(k), true, `expected valid D1 archive key: ${k}`);
      assert.equal(isValidPartitionedArchiveKey(k), false, `D1 key must NOT match streaming key: ${k}`);
      assert.equal(isLegacyArchiveKey(k), false, `D1 key must NOT match legacy key: ${k}`);
    }

    const streamingKey = 'nbbo/SPX/2026-12-04/15/nbbo-SPX-20261204T152516ET-4000-25abbc.ndjson.gz';
    assert.equal(isValidD1ArchiveKey(streamingKey), false);

    const invalidD1Keys = [
      '',
      'bars_1m/SPX/2026-12-04/bars_1m-SPX-20261205.ndjson.gz',
      'bars_1m/SPX/2026-12-04/bars_1d-SPX-20261204.ndjson.gz',
      'bars_1m/SPX/2026/bars_1m-SPX-2026.ndjson.gz',
      'bars_1d/SPX/2026-12-04/bars_1d-SPX-20261204.ndjson.gz',
      'key_levels/SPX/2026/key_levels-SPY-2026.ndjson.gz',
    ];
    for (const k of invalidD1Keys) {
      assert.equal(isValidD1ArchiveKey(k), false, `expected invalid D1 archive key: ${k}`);
    }

    assert.throws(() => buildD1ArchiveKey('bars_1m', 'SPX', '2026'));
    assert.throws(() => buildD1ArchiveKey('bars_1d', 'SPX', '2026-12-04'));

    const { bucket, stored } = createMemoryR2Bucket();
    const emptyRes = await writeDeterministicArchiveBatch(bucket, 'bars_1m', 'US..SPX', '2026-12-04', []);
    assert.equal(emptyRes.count, 0);
    assert.equal(stored.size, 0);

    const res = await writeDeterministicArchiveBatch(
      bucket,
      'bars_1m',
      'US..SPX',
      '2026-12-04',
      [
        {
          ticker: 'SPX',
          eventTsMs: 1764858600000,
          recvTsMs: 1764858660500,
          line: JSON.stringify({ ticker: 'SPX', close: 6050.25 }),
        },
        {
          ticker: 'SPX',
          eventTsMs: 1764858660000,
          recvTsMs: 1764858720500,
          line: JSON.stringify({ ticker: 'SPX', close: 6051.5 }),
        },
      ],
      { nowMs: 1764860000000, source: 'd1-hourly-archive' },
    );

    assert.equal(res.key, 'bars_1m/SPX/2026-12-04/bars_1m-SPX-20261204.ndjson.gz');
    assert.equal(res.count, 2);
    const obj = stored.get(res.key)!;
    assert.deepEqual(obj.httpMetadata, {
      contentType: 'application/x-ndjson',
      contentEncoding: 'gzip',
    });
    assert.equal(obj.customMetadata.schema_version, '2');
    assert.equal(obj.customMetadata.layer, 'curated');
    assert.equal(obj.customMetadata.finalized, 'false');
    assert.equal(obj.customMetadata.stream, 'bars_1m');
    assert.equal(obj.customMetadata.ticker, 'SPX');
    assert.equal(obj.customMetadata.partition, '2026-12-04');
    assert.equal(obj.customMetadata.count, '2');
    assert.equal(obj.customMetadata.min_event_ts_ms, '1764858600000');
    assert.equal(obj.customMetadata.max_event_ts_ms, '1764858660000');
    assert.equal(obj.customMetadata.min_recv_ts_ms, '1764858660500');
    assert.equal(obj.customMetadata.max_recv_ts_ms, '1764858720500');
    assert.equal(obj.customMetadata.source, 'd1-hourly-archive');
    assert.equal(obj.customMetadata.exported_at_ms, '1764860000000');

    const plainBuf = gunzipSync(obj.bytes);
    assert.equal(obj.customMetadata.sha256, await sha256Hex(new Uint8Array(plainBuf)));
    const lines = plainBuf.toString('utf8').trim().split('\n');
    assert.equal(lines.length, 2);
    assert.equal(JSON.parse(lines[1]!).close, 6051.5);
  });

  it('runs D1 store DDL init once per store instance without duplicate queries', async () => {
    let prepareCalls = 0;
    const mkStmt = (): D1PreparedStatementLike => ({
      bind() {
        return this;
      },
      async all() {
        return { results: [] };
      },
      async first() {
        return null;
      },
      async run() {
        return {};
      },
    });
    const mockDb: D1DatabaseLike = {
      prepare() {
        prepareCalls += 1;
        return mkStmt();
      },
      async batch() {
        return [];
      },
    };
    const store = createD1BindingStore(mockDb, 'test-d1');
    await store.init();
    const firstPassCalls = prepareCalls;
    assert.ok(firstPassCalls > 0);
    await store.init();
    assert.equal(prepareCalls, firstPassCalls);
  });
});

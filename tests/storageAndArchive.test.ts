import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
  isLegacyArchiveKey,
  isValidPartitionedArchiveKey,
  sanitizeArchiveTicker,
  writePartitionedArchiveBatch,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
} from '../server/r2Archive.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';

function createMemoryR2Bucket(): {
  bucket: R2BucketLike;
  stored: Map<string, { bytes: Uint8Array; customMetadata: Record<string, string> }>;
} {
  const stored = new Map<string, { bytes: Uint8Array; customMetadata: Record<string, string> }>();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (value instanceof Uint8Array) bytes = value;
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else if (typeof value === 'string') bytes = new TextEncoder().encode(value);
      else throw new Error('Stream input not expected in test');
      stored.set(key, { bytes, customMetadata: { ...(options?.customMetadata ?? {}) } });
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
});

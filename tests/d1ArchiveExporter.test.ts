import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { gunzipSync } from 'node:zlib';
import { encodeHeatmapPayload } from '../shared/heatmapCodec.ts';
import {
  exportD1ArchiveToR2,
  loadD1ArchiveState,
  runHourlyD1ArchiveIfDue,
} from '../server/d1ArchiveExporter.ts';
import type { R2BucketLike, R2ListResultLike, R2ObjectBodyLike } from '../server/r2Archive.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../server/store/d1Store.ts';
import { SqliteHeatmapStore } from '../server/store/heatmapSqliteStore.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';

class SqliteD1Adapter implements D1DatabaseLike {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  prepare(sql: string): D1PreparedStatementLike {
    const stmt = this.db.prepare(sql);
    let bound: SQLInputValue[] = [];
    const wrapper: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        bound = values.map((v) => (v === undefined ? null : (v as SQLInputValue)));
        return wrapper;
      },
      async all<T = Record<string, unknown>>() {
        const rows = stmt.all(...bound) as T[];
        return { results: rows };
      },
      async first<T = Record<string, unknown>>() {
        const row = stmt.get(...bound) as T | undefined;
        return row ?? null;
      },
      async run() {
        return stmt.run(...bound);
      },
    };
    return wrapper;
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const s of statements) {
      out.push(await s.run());
    }
    return out;
  }

  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return {};
  }

  close(): void {
    this.db.close();
  }
}

interface StoredR2Entry {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string; contentEncoding?: string };
  customMetadata: Record<string, string>;
}

function createMemoryR2WithCounters(): {
  bucket: R2BucketLike;
  stored: Map<string, StoredR2Entry>;
  counters: { puts: number; deletes: number };
  resetCounters: () => void;
} {
  const stored = new Map<string, StoredR2Entry>();
  const counters = { puts: 0, deletes: 0 };
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      let bytes: Uint8Array;
      if (value instanceof Uint8Array) bytes = value;
      else if (value instanceof ArrayBuffer) bytes = new Uint8Array(value);
      else if (typeof value === 'string') bytes = new TextEncoder().encode(value);
      else throw new Error('Unexpected stream body in test');
      counters.puts += 1;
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
        httpMetadata: hit.httpMetadata,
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
    async delete(keys: string | string[]) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        if (stored.delete(k)) counters.deletes += 1;
      }
    },
  };
  return {
    bucket,
    stored,
    counters,
    resetCounters() {
      counters.puts = 0;
      counters.deletes = 0;
    },
  };
}

function parseNdjsonGz(entry: StoredR2Entry): Array<Record<string, unknown>> {
  const text = gunzipSync(entry.bytes).toString('utf8').trim();
  if (!text) return [];
  return text.split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function setupStores(dir: string): Promise<{
  marketPath: string;
  heatmapPath: string;
  db: SqliteD1Adapter;
  heatmapDb: SqliteD1Adapter;
}> {
  const marketPath = join(dir, 'market.db');
  const heatmapPath = join(dir, 'heatmap.db');
  const mStore = new SqliteMarketStore(marketPath);
  await mStore.init();
  const hStore = new SqliteHeatmapStore(heatmapPath);
  await hStore.init();
  return {
    marketPath,
    heatmapPath,
    db: new SqliteD1Adapter(marketPath),
    heatmapDb: new SqliteD1Adapter(heatmapPath),
  };
}

describe('D1 -> R2 hourly incremental archive exporter', () => {
  it('exports all 10 D1 streams with deterministic keys, v2 SHA-256 metadata, and partial/open bar filtering', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-export-all-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      const r2 = createMemoryR2WithCounters();

      const nowMs = Date.UTC(2026, 11, 4, 20, 15, 30); // 2026-12-04T20:15:30Z -> 15:15:30 ET (open minute = 20:15:00Z)
      const closedTimeSec = Math.floor(Date.UTC(2026, 11, 4, 20, 14, 0) / 1000);
      const openTimeSec = Math.floor(Date.UTC(2026, 11, 4, 20, 15, 0) / 1000);
      const dailyTimeSec = Math.floor(Date.UTC(2026, 11, 4, 5, 0, 0) / 1000);

      // Seed bars_1m (1 closed real bar, 1 partial bar, 1 currently-open minute bar)
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, closedTimeSec, '2026-12-04', 6050, 6052, 6049, 6051, 12000, 'futu-cur-1m', nowMs - 20_000, nowMs - 19_500);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, closedTimeSec - 60, '2026-12-04', 6048, 6050, 6047, 6049, 0, 'yehangshe-ws-1m-partial', nowMs - 25_000, nowMs - 25_000);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, openTimeSec, '2026-12-04', 6051, 6053, 6050, 6052, 500, 'futu-cur-1m', nowMs - 5_000, nowMs - 5_000);

      // Seed bars_1d
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 2, dailyTimeSec, '2026-12-04', 6040, 6060, 6035, 6051, 900000, 'futu-1d', nowMs - 20_000, null);

      // Seed daily_mappings
      await db.db
        .prepare(
          `INSERT INTO daily_mappings (index_symbol, trade_date, future_symbol, etf_symbol, basis, ratio, basis_source, ratio_source, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', '2026-12-04', 'US.ESmain', 'US.SPY', 9.37, 10.0166, 'live-aligned', 'live-aligned', nowMs - 20_000);

      // Seed atm_straddle_1m
      await db.db
        .prepare(
          `INSERT INTO atm_straddle_1m (ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, updated_at, event_ts_ms, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('SPX', closedTimeSec, '2026-12-04', 6050, 6051, 11.2, 10.8, 22.0, 0.12, 0.13, 'do-nbbo', nowMs - 20_000, closedTimeSec * 1000, nowMs - 19_000);

      // Seed skewbot_points
      await db.db
        .prepare(
          `INSERT INTO skewbot_points (session_date, front_expiry, time_sec, spot, payload_json, updated_at, event_ts_ms, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('2026-12-04', '2026-12-04', closedTimeSec, 6051, JSON.stringify({ t: closedTimeSec, spot: 6051, flexD: 1.55 }), nowMs - 20_000, closedTimeSec * 1000, nowMs - 19_500);

      // Seed hiro_points
      await db.db
        .prepare(
          `INSERT INTO hiro_points (ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, updated_at, event_ts_ms, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'SPX',
          '2026-12-04',
          closedTimeSec,
          6051,
          125_000_000,
          95_000_000,
          JSON.stringify({ timeMs: closedTimeSec * 1000, spot: 6051, hiroAll: 125_000_000, hiro0dte: 95_000_000 }),
          'do-flow',
          nowMs - 20_000,
          closedTimeSec * 1000,
          nowMs - 19_400,
        );

      // Seed key_levels
      await db.db
        .prepare(
          `INSERT INTO key_levels (symbol, trade_date, price, role, strength, direction, kind, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', '2026-12-04', 6050, 'Pivot', 'Strong', 'neutral', 'test', nowMs - 20_000);

      // Seed opening_dealer_gex & heatmap_buckets in separate heatmapDb
      await heatmapDb.db
        .prepare(
          `INSERT INTO opening_dealer_gex (ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd, spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd, put_wall_strike_usd, regime, source, recv_ts_ms, close_snapshot_at, close_snapshot_time_et, close_total_gex_usd, close_spot_usd, close_regime, close_source, close_recv_ts_ms, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'SPX',
          '2026-12-04',
          '2026-12-04T14:31:00Z',
          '09:31:00',
          125000000,
          6042.5,
          6030,
          6050,
          6075,
          6025,
          'POS_GAMMA',
          'yehangshe-1m-live',
          nowMs - 30_000,
          '2026-12-04T21:00:00Z',
          '16:00:00',
          140000000,
          6051.0,
          'POS_GAMMA',
          'yehangshe-live',
          nowMs - 15_000,
          nowMs - 15_000,
        );

      const packedHm = await encodeHeatmapPayload([
        { strike: 6045, gex: -500000 },
        { strike: 6050, gex: 2500000 },
      ]);
      await heatmapDb.db
        .prepare(
          `INSERT INTO heatmap_buckets (ticker, interval_sec, time_sec, session_date, expiration, dte_td, spot_usd, cell_count, codec, payload, source, published_ts_ms, recv_ts_ms, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'SPX',
          300,
          closedTimeSec,
          '2026-12-04',
          '2026-12-04',
          0,
          6051,
          packedHm.cellCount,
          packedHm.codec,
          packedHm.payload,
          'yehangshe-5m-live',
          closedTimeSec * 1000,
          nowMs - 19_000,
          nowMs - 19_000,
        );

      const res = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'full', maxPartitions: 80, nowMs },
      );

      assert.equal(res.ok, true);
      assert.equal(res.done, true);
      assert.equal(res.partitionsWritten, 10);
      assert.equal(res.partitionsDeleted, 0);
      assert.equal(r2.counters.puts, 10);

      const expectedSpxKeys = [
        'bars_1m/SPX/2026-12-04/bars_1m-SPX-20261204.ndjson.gz',
        'bars_1d/SPX/2026/bars_1d-SPX-2026.ndjson.gz',
        'daily_mappings/SPX/2026/daily_mappings-SPX-2026.ndjson.gz',
        'atm_straddle_1m/SPX/2026-12-04/atm_straddle_1m-SPX-20261204.ndjson.gz',
        'opening_dealer_gex/SPX/2026/opening_dealer_gex-SPX-2026.ndjson.gz',
        'key_levels/SPX/2026/key_levels-SPX-2026.ndjson.gz',
        'heatmap_buckets/SPX/2026-12-04/heatmap_buckets-SPX-20261204.ndjson.gz',
        'skewbot_points/SPX/2026-12-04/skewbot_points-SPX-20261204.ndjson.gz',
        'hiro_points/SPX/2026-12-04/hiro_points-SPX-20261204.ndjson.gz',
      ];
      for (const k of expectedSpxKeys) {
        const obj = r2.stored.get(k);
        assert.ok(obj, `Missing R2 archive object ${k}`);
        assert.equal(obj.httpMetadata?.contentType, 'application/x-ndjson');
        assert.equal(obj.httpMetadata?.contentEncoding, 'gzip');
        assert.equal(obj.customMetadata.schema_version, '2');
        assert.equal(obj.customMetadata.layer, 'curated');
        assert.equal(obj.customMetadata.finalized, 'false');
        assert.match(obj.customMetadata.sha256, /^[a-f0-9]{64}$/);
        assert.equal(obj.customMetadata.ticker, 'SPX');
        assert.equal(obj.customMetadata.source, 'd1-backfill-archive');
        assert.equal(obj.customMetadata.exported_at_ms, String(nowMs));
        assert.ok(Number(obj.customMetadata.min_event_ts_ms) > 0);
        assert.ok(Number(obj.customMetadata.max_event_ts_ms) >= Number(obj.customMetadata.min_event_ts_ms));
        assert.ok(Number(obj.customMetadata.min_recv_ts_ms) > 0);
        assert.ok(Number(obj.customMetadata.max_recv_ts_ms) >= Number(obj.customMetadata.min_recv_ts_ms));

        const rows = parseNdjsonGz(obj);
        assert.ok(rows.length >= 1);
        for (const row of rows) {
          assert.equal(row.ticker, 'SPX');
          assert.equal(typeof row.event_ts_ms, 'number');
          assert.equal(typeof row.recv_ts_ms, 'number');
        }
      }

      const instObj = r2.stored.get('instruments/ALL/snapshot/instruments-ALL-snapshot.ndjson.gz');
      assert.ok(instObj);
      assert.equal(instObj.customMetadata.finalized, 'true');
      assert.equal(instObj.customMetadata.schema_version, '2');
      assert.equal(parseNdjsonGz(instObj).length, 6);

      // bars_1m must exclude both the partial row and the currently open minute row
      const bars1mRows = parseNdjsonGz(r2.stored.get(expectedSpxKeys[0]!)!);
      assert.equal(bars1mRows.length, 1);
      assert.equal(bars1mRows[0]!.time_sec, closedTimeSec);
      assert.equal(bars1mRows[0]!.source, 'futu-cur-1m');

      const gexRows = parseNdjsonGz(r2.stored.get(expectedSpxKeys[4]!)!);
      assert.equal(gexRows[0]!.event_ts_ms, Date.parse('2026-12-04T14:31:00Z'));
      assert.equal(gexRows[0]!.total_gex_usd, 125000000);
      assert.equal(gexRows[0]!.close_total_gex_usd, 140000000);

      // heatmap_buckets must decode compressed binary cells to canonical plain JSON array
      const hmRows = parseNdjsonGz(r2.stored.get(expectedSpxKeys[6]!)!);
      assert.equal(hmRows.length, 1);
      assert.deepEqual(hmRows[0]!.cells, [
        { strike: 6045, gex: -500000 },
        { strike: 6050, gex: 2500000 },
      ]);

      // skewbot_points must deserialize payload JSON cleanly
      const sbRows = parseNdjsonGz(r2.stored.get(expectedSpxKeys[7]!)!);
      assert.equal(sbRows.length, 1);
      assert.equal((sbRows[0]!.payload as { flexD: number }).flexD, 1.55);

      // hiro_points must deserialize payload JSON cleanly
      const hiroRows = parseNdjsonGz(r2.stored.get(expectedSpxKeys[8]!)!);
      assert.equal(hiroRows.length, 1);
      assert.equal(hiroRows[0]!.hiro_all, 125_000_000);
      assert.equal((hiroRows[0]!.payload as { hiro0dte: number }).hiro0dte, 95_000_000);
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('performs 0 R2 puts when idle, re-exports only dirty dates, and deletes emptied key_levels objects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-export-inc-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      const r2 = createMemoryR2WithCounters();

      const t0 = Date.UTC(2026, 11, 4, 20, 0, 0);
      const tDec03 = Math.floor(Date.UTC(2026, 11, 3, 15, 0, 0) / 1000);
      const tDec04 = Math.floor(Date.UTC(2026, 11, 4, 15, 0, 0) / 1000);

      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, tDec03, '2026-12-03', 6000, 6001, 5999, 6000.5, 100, 'futu-hist-1m', t0 - 20_000, t0 - 20_000);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, tDec04, '2026-12-04', 6010, 6012, 6009, 6011, 200, 'futu-hist-1m', t0 - 20_000, t0 - 20_000);
      await db.db
        .prepare(
          `INSERT INTO key_levels (symbol, trade_date, price, role, strength, direction, kind, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', '2026-12-03', 6000, 'Support', 'Major', 'down', 'test', t0 - 20_000);

      const first = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', nowMs: t0 },
      );
      assert.equal(first.partitionsWritten, 4); // 2 bars_1m + 1 key_levels + 1 instruments
      assert.equal(r2.counters.puts, 4);

      // Nothing changed -> 0 R2 PUTs and 0 DELETEs
      r2.resetCounters();
      const t1 = t0 + 3600_000;
      const idle = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', nowMs: t1 },
      );
      assert.equal(idle.partitionsWritten, 0);
      assert.equal(idle.partitionsDeleted, 0);
      assert.equal(r2.counters.puts, 0);
      assert.equal(r2.counters.deletes, 0);

      // Update only 2026-12-03 bar (e.g. zero-volume repair) and delete all 2026 key_levels
      r2.resetCounters();
      const t2 = t1 + 3600_000;
      await db.db
        .prepare(`UPDATE bars SET volume = 9876, updated_at = ? WHERE symbol = ? AND trade_date = ?`)
        .run(t2 - 20_000, 'US..SPX', '2026-12-03');
      await db.db.prepare(`DELETE FROM key_levels WHERE symbol = 'US..SPX'`).run();

      const dirty = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', nowMs: t2 },
      );
      assert.equal(dirty.partitionsWritten, 1);
      assert.equal(dirty.partitionsDeleted, 1);
      assert.equal(r2.counters.puts, 1);
      assert.equal(r2.counters.deletes, 1);
      assert.deepEqual(dirty.streams.bars_1m.keys, [
        'bars_1m/SPX/2026-12-03/bars_1m-SPX-20261203.ndjson.gz',
      ]);
      assert.equal(
        r2.stored.has('key_levels/SPX/2026/key_levels-SPX-2026.ndjson.gz'),
        false,
      );
      const repairedRows = parseNdjsonGz(
        r2.stored.get('bars_1m/SPX/2026-12-03/bars_1m-SPX-20261203.ndjson.gz')!,
      );
      assert.equal(repairedRows[0]!.volume, 9876);
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('paginates deterministically with resumeCursor across identical updated_at timestamps without skipping or duplicating', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-export-cursor-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      const r2 = createMemoryR2WithCounters();

      const sharedUpdatedAt = Date.UTC(2026, 11, 1, 10, 0, 0);
      const dates = ['2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04', '2026-12-05'];
      const symbols = ['US..SPX', 'US.SPY'];
      const insertStmt = db.db.prepare(
        `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const sym of symbols) {
        for (const d of dates) {
          const ts = Math.floor(Date.parse(`${d}T15:00:00Z`) / 1000);
          insertStmt.run(sym, 1, ts, d, 100, 101, 99, 100.5, 1000, 'futu-hist-1m', sharedUpdatedAt, sharedUpdatedAt);
        }
      }

      const nowMs = Date.UTC(2026, 11, 5, 20, 15, 0);
      const seenExportedKeys: string[] = [];
      let calls = 0;
      let done = false;

      while (!done && calls < 10) {
        calls += 1;
        const step = await exportD1ArchiveToR2(
          { db, heatmapDb, bucket: r2.bucket },
          { mode: 'full', streams: ['bars_1m'], maxPartitions: 3, nowMs },
        );
        seenExportedKeys.push(...step.streams.bars_1m.keys);
        done = step.done;
      }

      assert.equal(done, true);
      assert.equal(calls, 4); // 10 partitions / maxPartitions=3 => 3 + 3 + 3 + 1
      assert.equal(seenExportedKeys.length, 10);
      assert.equal(new Set(seenExportedKeys).size, 10, 'no duplicate exports across cursor steps');
      assert.equal(r2.stored.size, 10);

      const finalState = await loadD1ArchiveState(db);
      assert.equal(finalState.fullRunActive, false);
      assert.equal(finalState.streams.bars_1m.resumeCursor, null);
      assert.equal(finalState.streams.bars_1m.watermarkMs, nowMs);
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces :15 hourly cron window, skips :00/:30/:45 when caught up, and drains backlog on :30', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-export-cron-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      const r2 = createMemoryR2WithCounters();

      const insertMs = Date.UTC(2026, 11, 4, 18, 50, 0);
      const barSec = Math.floor(Date.UTC(2026, 11, 4, 18, 49, 0) / 1000);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, barSec, '2026-12-04', 6050, 6051, 6049, 6050.5, 500, 'futu-cur-1m', insertMs, insertMs);

      // 1) 19:00 UTC -> skipped because utcMin < 15 and no backlog
      const t1900 = Date.UTC(2026, 11, 4, 19, 0, 0);
      const r1900 = await runHourlyD1ArchiveIfDue({ db, heatmapDb, bucket: r2.bucket }, t1900);
      assert.equal(r1900.skipped, true);
      assert.equal(r2.counters.puts, 0);

      // 2) 19:15 UTC -> executes and records slot '2026-12-04T19'
      const t1915 = Date.UTC(2026, 11, 4, 19, 15, 0);
      const r1915 = await runHourlyD1ArchiveIfDue({ db, heatmapDb, bucket: r2.bucket }, t1915);
      assert.equal(r1915.skipped, false);
      assert.equal(r1915.result?.done, true);
      assert.equal(r1915.result?.partitionsWritten, 2); // 1 bars_1m + 1 instruments
      assert.equal(r1915.result?.state.lastHourlyCronSlot, '2026-12-04T19');

      // 3) 19:30 and 19:45 UTC -> skipped for same hour slot
      const r1930 = await runHourlyD1ArchiveIfDue(
        { db, heatmapDb, bucket: r2.bucket },
        Date.UTC(2026, 11, 4, 19, 30, 0),
      );
      const r1945 = await runHourlyD1ArchiveIfDue(
        { db, heatmapDb, bucket: r2.bucket },
        Date.UTC(2026, 11, 4, 19, 45, 0),
      );
      assert.equal(r1930.skipped, true);
      assert.equal(r1945.skipped, true);

      // 4) Simulate an interrupted full run backlog -> :30 must drain it instead of skipping!
      const t1950 = Date.UTC(2026, 11, 4, 19, 50, 0);
      const barSec2 = Math.floor(Date.UTC(2026, 11, 3, 15, 0, 0) / 1000);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US.SPY', 1, barSec2, '2026-12-03', 604, 605, 603, 604.5, 900, 'futu-hist-1m', t1950, t1950);

      // Cap at 1 partition so full run stops with done=false and fullRunActive=true
      const capped = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'full', maxPartitions: 1, nowMs: Date.UTC(2026, 11, 4, 20, 15, 0) },
      );
      assert.equal(capped.done, false);
      assert.equal(capped.state.fullRunActive, true);

      // Now :30 in hour 20 should drain the backlog and mark slot '2026-12-04T20' done!
      r2.resetCounters();
      const r2030 = await runHourlyD1ArchiveIfDue(
        { db, heatmapDb, bucket: r2.bucket },
        Date.UTC(2026, 11, 4, 20, 30, 0),
      );
      assert.equal(r2030.skipped, false);
      assert.equal(r2030.result?.done, true);
      assert.equal(r2030.result?.state.fullRunActive, false);
      assert.equal(r2030.result?.state.lastHourlyCronSlot, '2026-12-04T20');
      assert.ok(r2.counters.puts >= 1);

      // 5) 21:15 UTC -> next hour runs again cleanly
      r2.resetCounters();
      const r2115 = await runHourlyD1ArchiveIfDue(
        { db, heatmapDb, bucket: r2.bucket },
        Date.UTC(2026, 11, 4, 21, 15, 0),
      );
      assert.equal(r2115.skipped, false);
      assert.equal(r2115.result?.partitionsWritten, 0);
      assert.equal(r2.counters.puts, 0);
      assert.equal(r2115.result?.state.lastHourlyCronSlot, '2026-12-04T21');
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('defers bars_1m partitions containing skipped open/-partial bars and finalizes daily streams after 20:30 ET', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-export-defer-eod-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      const r2 = createMemoryR2WithCounters();

      const tClosedSec = Math.floor(Date.UTC(2026, 11, 4, 20, 14, 0) / 1000);
      const tOpenSec = Math.floor(Date.UTC(2026, 11, 4, 20, 15, 0) / 1000); // 15:15:00 ET
      const tExp1 = Date.UTC(2026, 11, 4, 20, 15, 20); // 15:15:20 ET -> open minute 20:15:00Z skipped!

      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, tClosedSec, '2026-12-04', 6049, 6050, 6048, 6049.5, 800, 'futu-cur-1m', tExp1 - 20_000, tExp1 - 20_000);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US..SPX', 1, tOpenSec, '2026-12-04', 6050, 6051, 6049, 6050.5, 900, 'futu-cur-1m', tExp1 - 12_000, tExp1 - 12_000);

      // Export 1 skips tOpenSec, exports 1 row, advances watermark past tExp1 - 12_000, but defers partition!
      const res1 = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', streams: ['bars_1m'], nowMs: tExp1 },
      );
      assert.equal(res1.partitionsWritten, 1);
      assert.equal(res1.rowsWritten, 1);
      assert.deepEqual(res1.state.streams.bars_1m.deferredPartitions, [
        { rawSym: 'US..SPX', part: '2026-12-04' },
      ]);

      // Export 2 at 16:15 ET with zero new DB writes must still drain deferredPartitions and emit tOpenSec!
      const tExp2 = Date.UTC(2026, 11, 4, 21, 15, 0);
      const res2 = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', streams: ['bars_1m'], nowMs: tExp2 },
      );
      assert.equal(res2.partitionsWritten, 1);
      assert.equal(res2.rowsWritten, 2);
      assert.deepEqual(res2.state.streams.bars_1m.deferredPartitions, []);
      const objBeforeEod = r2.stored.get('bars_1m/SPX/2026-12-04/bars_1m-SPX-20261204.ndjson.gz')!;
      assert.equal(objBeforeEod.customMetadata.finalized, 'false');

      // Cron at 20:35 ET (2026-12-05T01:35Z) must run EOD finalizer sweep and flip finalized='true'
      const tEod = Date.UTC(2026, 11, 5, 1, 35, 0);
      const eodCron = await runHourlyD1ArchiveIfDue({ db, heatmapDb, bucket: r2.bucket }, tEod);
      assert.equal(eodCron.skipped, false);
      assert.equal(eodCron.eodSweepTriggered, true);
      assert.equal(eodCron.result?.state.lastEodFinalizedDate, '2026-12-04');
      const objAfterEod = r2.stored.get('bars_1m/SPX/2026-12-04/bars_1m-SPX-20261204.ndjson.gz')!;
      assert.equal(objAfterEod.customMetadata.finalized, 'true');
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-upgrades legacy version 1 kv_store state to version 2 with fullRunActive=true', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-upgrade-v1-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      await db.db
        .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
        .run(
          'r2_d1_archive_state_v1',
          JSON.stringify({ version: 1, lastHourlyCronSlot: '2026-12-05T16', fullRunActive: false, streams: {} }),
          Date.now(),
        );
      const loaded = await loadD1ArchiveState(db);
      assert.equal(loaded.version, 2);
      assert.equal(loaded.fullRunActive, true);
      assert.ok('heatmap_buckets' in loaded.streams);
      assert.ok('skewbot_points' in loaded.streams);
      assert.ok('hiro_points' in loaded.streams);
      assert.ok('instruments' in loaded.streams);
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never re-defers finalized historical bars_1m partitions that contain residual -partial bars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-d1-finalized-partial-'));
    let db: SqliteD1Adapter | null = null;
    let heatmapDb: SqliteD1Adapter | null = null;
    try {
      const setup = await setupStores(dir);
      db = setup.db;
      heatmapDb = setup.heatmapDb;
      const r2 = createMemoryR2WithCounters();

      const tHistGood = Math.floor(Date.UTC(2026, 11, 3, 15, 0, 0) / 1000);
      const tHistPartial = Math.floor(Date.UTC(2026, 11, 3, 15, 1, 0) / 1000);
      const tSeed = Date.UTC(2026, 11, 3, 21, 0, 0);

      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US.AAPL', 1, tHistGood, '2026-12-03', 240, 241, 239, 240.5, 5000, 'yehangshe-ws-1m', tSeed, tSeed);
      await db.db
        .prepare(
          `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('US.AAPL', 1, tHistPartial, '2026-12-03', 240.5, 241, 240, 240.8, 300, 'yehangshe-ws-1m-partial', tSeed, tSeed);

      // Run incremental export on 2026-12-04 (2026-12-03 is finalized historical date)
      const nowMs = Date.UTC(2026, 11, 4, 15, 15, 0);
      const res1 = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', streams: ['bars_1m'], nowMs },
      );
      assert.equal(res1.partitionsWritten, 1);
      assert.equal(res1.rowsWritten, 1);
      assert.deepEqual(res1.state.streams.bars_1m.deferredPartitions, []);
      const obj = r2.stored.get('bars_1m/AAPL/2026-12-03/bars_1m-AAPL-20261203.ndjson.gz')!;
      assert.equal(obj.customMetadata.finalized, 'true');

      // Subsequent run with no changes performs 0 R2 PUTs
      r2.resetCounters();
      const res2 = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket: r2.bucket },
        { mode: 'incremental', streams: ['bars_1m'], nowMs: nowMs + 3600_000 },
      );
      assert.equal(res2.partitionsWritten, 0);
      assert.equal(r2.counters.puts, 0);
      assert.deepEqual(res2.state.streams.bars_1m.deferredPartitions, []);
    } finally {
      db?.close();
      heatmapDb?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

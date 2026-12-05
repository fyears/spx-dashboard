import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeHeatmapPayload, encodeHeatmapPayload } from '../../shared/heatmapCodec.ts';
import type {
  GammaRegime,
  HeatmapBucketRecord,
  HeatmapIntervalSec,
  HeatmapStatsResponse,
  HeatmapTicker,
  HeatmapTickerStat,
  OpeningDealerGexRecord,
} from '../../shared/types.ts';
import type { HeatmapRangeQuery, HeatmapStore } from './heatmapTypes.ts';
import type { D1DatabaseLike } from './d1Store.ts';
import { createSqliteD1Adapter } from './sqliteD1Adapter.ts';

const TRACKED_HEATMAP_TICKERS: readonly HeatmapTicker[] = ['SPX', 'SPY', 'QQQ'];

interface RawBucketRow {
  ticker: HeatmapTicker;
  interval_sec: number;
  time_sec: number;
  session_date: string;
  expiration: string;
  dte_td: number;
  spot_usd: number | null;
  codec: number;
  payload: string;
  source: string;
  published_ts_ms: number | null;
  recv_ts_ms: number | null;
}

/**
 * Dedicated SQLite storage (`data/heatmap.db`) for compressed 1m/5m Dealer Heatmap snapshots.
 * Uses WAL + compact binary/deflate Base64 payload per `(ticker, interval_sec, time_sec, expiration)`.
 */
export class SqliteHeatmapStore implements HeatmapStore {
  readonly backendName = 'node:sqlite (heatmap.db)';
  readonly locationLabel: string;
  private readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath = resolve(process.cwd(), 'data', 'heatmap.db')) {
    this.dbPath = dbPath;
    this.locationLabel = dbPath;
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 8000;');
    this.db.exec('PRAGMA cache_size = -16384;');
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS heatmap_buckets (
        ticker TEXT NOT NULL,
        interval_sec INTEGER NOT NULL,
        time_sec INTEGER NOT NULL,
        session_date TEXT NOT NULL,
        expiration TEXT NOT NULL,
        dte_td INTEGER NOT NULL,
        spot_usd REAL,
        cell_count INTEGER NOT NULL DEFAULT 0,
        codec INTEGER NOT NULL DEFAULT 1,
        payload TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'yehangshe-5m',
        updated_at INTEGER NOT NULL,
        published_ts_ms INTEGER,
        recv_ts_ms INTEGER,
        PRIMARY KEY (ticker, interval_sec, time_sec, expiration)
      );

      CREATE INDEX IF NOT EXISTS idx_hm_buckets_lookup
        ON heatmap_buckets(ticker, interval_sec, session_date, time_sec);

      CREATE INDEX IF NOT EXISTS idx_hm_buckets_dte
        ON heatmap_buckets(ticker, interval_sec, dte_td, time_sec);

      CREATE INDEX IF NOT EXISTS idx_hm_buckets_updated_at
        ON heatmap_buckets(updated_at, ticker, session_date);

      CREATE TABLE IF NOT EXISTS opening_dealer_gex (
        ticker TEXT NOT NULL,
        session_date TEXT NOT NULL,
        snapshot_at TEXT,
        snapshot_time_et TEXT,
        total_gex_usd REAL,
        spot_usd REAL,
        gamma_flip_usd REAL,
        king_strike_usd REAL,
        call_wall_strike_usd REAL,
        put_wall_strike_usd REAL,
        regime TEXT NOT NULL DEFAULT 'UNKNOWN',
        source TEXT NOT NULL DEFAULT 'yehangshe-1m',
        recv_ts_ms INTEGER,
        close_snapshot_at TEXT,
        close_snapshot_time_et TEXT,
        close_total_gex_usd REAL,
        close_spot_usd REAL,
        close_regime TEXT,
        close_source TEXT,
        close_recv_ts_ms INTEGER,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (ticker, session_date)
      );

      CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_lookup
        ON opening_dealer_gex(ticker, session_date);

      CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_updated_at
        ON opening_dealer_gex(updated_at, ticker, session_date);
    `);
    this.ensureTableColumns('heatmap_buckets', [
      ['published_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);
    this.ensureTableColumns('opening_dealer_gex', [
      ['recv_ts_ms', 'INTEGER'],
      ['close_snapshot_at', 'TEXT'],
      ['close_snapshot_time_et', 'TEXT'],
      ['close_total_gex_usd', 'REAL'],
      ['close_spot_usd', 'REAL'],
      ['close_regime', 'TEXT'],
      ['close_source', 'TEXT'],
      ['close_recv_ts_ms', 'INTEGER'],
    ]);
  }

  private ensureTableColumns(table: string, missing: ReadonlyArray<readonly [string, string]>): void {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    for (const [col, colType] of missing) {
      if (!names.has(col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${colType};`);
      }
    }
  }

  async upsertBuckets(buckets: readonly HeatmapBucketRecord[]): Promise<number> {
    if (buckets.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO heatmap_buckets (
        ticker, interval_sec, time_sec, session_date, expiration, dte_td,
        spot_usd, cell_count, codec, payload, source, updated_at,
        published_ts_ms, recv_ts_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticker, interval_sec, time_sec, expiration) DO UPDATE SET
        session_date = excluded.session_date,
        dte_td = excluded.dte_td,
        spot_usd = COALESCE(excluded.spot_usd, heatmap_buckets.spot_usd),
        cell_count = excluded.cell_count,
        codec = excluded.codec,
        payload = excluded.payload,
        source = excluded.source,
        updated_at = excluded.updated_at,
        published_ts_ms = COALESCE(excluded.published_ts_ms, heatmap_buckets.published_ts_ms),
        recv_ts_ms = COALESCE(heatmap_buckets.recv_ts_ms, excluded.recv_ts_ms)
    `);

    const chunkSize = 24;
    let totalWritten = 0;

    for (let i = 0; i < buckets.length; i += chunkSize) {
      const slice = buckets.slice(i, i + chunkSize);
      const encoded = await Promise.all(
        slice.map(async (b) => ({
          b,
          packed: await encodeHeatmapPayload(b.cells),
        })),
      );

      const now = Date.now();
      this.db.exec('BEGIN');
      try {
        for (const { b, packed } of encoded) {
          stmt.run(
            b.ticker,
            b.intervalSec,
            b.timeSec,
            b.sessionDate,
            b.expiration,
            b.dteTd,
            b.spotUsd,
            packed.cellCount,
            packed.codec,
            packed.payload,
            b.source,
            now,
            b.publishedTsMs ?? null,
            b.recvTsMs ?? now,
          );
        }
        this.db.exec('COMMIT');
        totalWritten += encoded.length;
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }

      if (i + chunkSize < buckets.length) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    return totalWritten;
  }

  async getBucketsRange(query: HeatmapRangeQuery): Promise<HeatmapBucketRecord[]> {
    const clauses: string[] = [
      'ticker = ?',
      'interval_sec = ?',
      'time_sec >= ?',
      'time_sec <= ?',
    ];
    const params: Array<string | number> = [
      query.ticker,
      query.intervalSec,
      query.fromSec,
      query.toSec,
    ];

    if (query.expiration) {
      clauses.push('expiration = ?');
      params.push(query.expiration);
    } else if (query.dteFilter === '0' || query.dteFilter === '1' || query.dteFilter === '2') {
      clauses.push('dte_td = ?');
      params.push(Number(query.dteFilter));
    } else if (query.dteFilter === '012') {
      clauses.push('dte_td IN (0, 1, 2)');
    }

    const sql = `
      SELECT ticker, interval_sec, time_sec, session_date, expiration, dte_td, spot_usd, codec, payload, source, published_ts_ms, recv_ts_ms
      FROM heatmap_buckets
      WHERE ${clauses.join(' AND ')}
      ORDER BY time_sec ASC, dte_td ASC, expiration ASC
    `;
    const rows = this.db.prepare(sql).all(...params) as unknown as RawBucketRow[];
    return Promise.all(
      rows.map(async (r) => ({
        ticker: r.ticker,
        intervalSec: (r.interval_sec === 60 ? 60 : 300) as HeatmapIntervalSec,
        timeSec: r.time_sec,
        sessionDate: r.session_date,
        expiration: r.expiration,
        dteTd: r.dte_td,
        spotUsd: r.spot_usd,
        source: r.source,
        publishedTsMs: r.published_ts_ms !== null ? Number(r.published_ts_ms) : null,
        recvTsMs: r.recv_ts_ms !== null ? Number(r.recv_ts_ms) : null,
        cells: await decodeHeatmapPayload(r.codec, r.payload),
      })),
    );
  }

  async getLatestBucketTimeSec(
    ticker: HeatmapTicker,
    intervalSec: HeatmapIntervalSec,
  ): Promise<number | null> {
    const row = this.db
      .prepare('SELECT MAX(time_sec) AS max_t FROM heatmap_buckets WHERE ticker = ? AND interval_sec = ?')
      .get(ticker, intervalSec) as { max_t: number | null } | undefined;
    return row?.max_t ?? null;
  }

  async getExistingDates(
    ticker: HeatmapTicker,
    intervalSec: HeatmapIntervalSec,
    startDate: string,
    endDate: string,
    minBucketsPerDay = 40,
  ): Promise<Set<string>> {
    const rows = this.db
      .prepare(
        `SELECT session_date, COUNT(DISTINCT time_sec) AS cnt
         FROM heatmap_buckets
         WHERE ticker = ? AND interval_sec = ? AND session_date >= ? AND session_date <= ?
         GROUP BY session_date
         HAVING cnt >= ?`,
      )
      .all(ticker, intervalSec, startDate, endDate, minBucketsPerDay) as Array<{
      session_date: string;
      cnt: number;
    }>;
    return new Set(rows.map((r) => r.session_date));
  }

  async getStats(
    backfillRunning: boolean,
    backfillProgress: string | null,
  ): Promise<HeatmapStatsResponse> {
    let dbSizeBytes = 0;
    try {
      dbSizeBytes = statSync(this.dbPath).size;
      const walPath = `${this.dbPath}-wal`;
      if (existsSync(walPath)) dbSizeBytes += statSync(walPath).size;
    } catch {
      // ignore
    }

    const rows = this.db
      .prepare(
        `SELECT ticker,
                interval_sec,
                COUNT(DISTINCT time_sec) AS bucket_cnt,
                COUNT(DISTINCT session_date) AS date_cnt,
                MIN(session_date) AS min_d,
                MAX(session_date) AS max_d,
                MAX(time_sec) AS max_t
         FROM heatmap_buckets
         GROUP BY ticker, interval_sec`,
      )
      .all() as Array<{
      ticker: HeatmapTicker;
      interval_sec: number;
      bucket_cnt: number;
      date_cnt: number;
      min_d: string | null;
      max_d: string | null;
      max_t: number | null;
    }>;

    const byTicker = new Map<HeatmapTicker, HeatmapTickerStat>();
    for (const t of TRACKED_HEATMAP_TICKERS) {
      byTicker.set(t, {
        ticker: t,
        bucket5mCount: 0,
        bucket1mCount: 0,
        dateCount5m: 0,
        dateCount1m: 0,
        minDate: null,
        maxDate: null,
        latestTimeSec: null,
      });
    }

    for (const r of rows) {
      let stat = byTicker.get(r.ticker);
      if (!stat) {
        stat = {
          ticker: r.ticker,
          bucket5mCount: 0,
          bucket1mCount: 0,
          dateCount5m: 0,
          dateCount1m: 0,
          minDate: null,
          maxDate: null,
          latestTimeSec: null,
        };
        byTicker.set(r.ticker, stat);
      }
      if (r.interval_sec === 60) {
        stat.bucket1mCount = r.bucket_cnt;
        stat.dateCount1m = r.date_cnt;
      } else {
        stat.bucket5mCount = r.bucket_cnt;
        stat.dateCount5m = r.date_cnt;
      }
      if (r.min_d && (!stat.minDate || r.min_d < stat.minDate)) stat.minDate = r.min_d;
      if (r.max_d && (!stat.maxDate || r.max_d > stat.maxDate)) stat.maxDate = r.max_d;
      if (r.max_t !== null && (stat.latestTimeSec === null || r.max_t > stat.latestTimeSec)) {
        stat.latestTimeSec = r.max_t;
      }
    }

    return {
      backendName: this.backendName,
      dbSizeBytes,
      backfillRunning,
      backfillProgress,
      tickers: Array.from(byTicker.values()),
    };
  }

  async upsertOpeningDealerGex(records: readonly OpeningDealerGexRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    const stmt = this.db.prepare(`
      INSERT INTO opening_dealer_gex (
        ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
        spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
        put_wall_strike_usd, regime, source, recv_ts_ms,
        close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
        close_spot_usd, close_regime, close_source, close_recv_ts_ms, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticker, session_date) DO UPDATE SET
        snapshot_at = COALESCE(excluded.snapshot_at, opening_dealer_gex.snapshot_at),
        snapshot_time_et = COALESCE(excluded.snapshot_time_et, opening_dealer_gex.snapshot_time_et),
        total_gex_usd = COALESCE(excluded.total_gex_usd, opening_dealer_gex.total_gex_usd),
        spot_usd = COALESCE(excluded.spot_usd, opening_dealer_gex.spot_usd),
        gamma_flip_usd = COALESCE(excluded.gamma_flip_usd, opening_dealer_gex.gamma_flip_usd),
        king_strike_usd = COALESCE(excluded.king_strike_usd, opening_dealer_gex.king_strike_usd),
        call_wall_strike_usd = COALESCE(excluded.call_wall_strike_usd, opening_dealer_gex.call_wall_strike_usd),
        put_wall_strike_usd = COALESCE(excluded.put_wall_strike_usd, opening_dealer_gex.put_wall_strike_usd),
        regime = CASE
          WHEN excluded.total_gex_usd IS NOT NULL THEN excluded.regime
          ELSE opening_dealer_gex.regime
        END,
        source = CASE
          WHEN excluded.total_gex_usd IS NOT NULL THEN excluded.source
          ELSE opening_dealer_gex.source
        END,
        recv_ts_ms = COALESCE(opening_dealer_gex.recv_ts_ms, excluded.recv_ts_ms),
        close_snapshot_at = COALESCE(excluded.close_snapshot_at, opening_dealer_gex.close_snapshot_at),
        close_snapshot_time_et = COALESCE(excluded.close_snapshot_time_et, opening_dealer_gex.close_snapshot_time_et),
        close_total_gex_usd = COALESCE(excluded.close_total_gex_usd, opening_dealer_gex.close_total_gex_usd),
        close_spot_usd = COALESCE(excluded.close_spot_usd, opening_dealer_gex.close_spot_usd),
        close_regime = COALESCE(excluded.close_regime, opening_dealer_gex.close_regime),
        close_source = COALESCE(excluded.close_source, opening_dealer_gex.close_source),
        close_recv_ts_ms = COALESCE(opening_dealer_gex.close_recv_ts_ms, excluded.close_recv_ts_ms),
        updated_at = excluded.updated_at
    `);
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const r of records) {
        stmt.run(
          r.ticker,
          r.sessionDate,
          r.snapshotAt,
          r.snapshotTimeEt,
          r.totalGexUsd,
          r.spotUsd,
          r.gammaFlipUsd,
          r.kingStrikeUsd,
          r.callWallStrikeUsd,
          r.putWallStrikeUsd,
          r.regime,
          r.source,
          r.recvTsMs ?? null,
          r.closeSnapshotAt,
          r.closeSnapshotTimeEt,
          r.closeTotalGexUsd,
          r.closeSpotUsd,
          r.closeRegime,
          r.closeSource,
          r.closeRecvTsMs ?? null,
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return records.length;
  }

  private mapOpeningGexRow(row: {
    ticker: HeatmapTicker;
    session_date: string;
    snapshot_at: string | null;
    snapshot_time_et: string | null;
    total_gex_usd: number | null;
    spot_usd: number | null;
    gamma_flip_usd: number | null;
    king_strike_usd: number | null;
    call_wall_strike_usd: number | null;
    put_wall_strike_usd: number | null;
    regime: string;
    source: string;
    recv_ts_ms: number | null;
    close_snapshot_at: string | null;
    close_snapshot_time_et: string | null;
    close_total_gex_usd: number | null;
    close_spot_usd: number | null;
    close_regime: string | null;
    close_source: string | null;
    close_recv_ts_ms: number | null;
  }): OpeningDealerGexRecord {
    const parseRegime = (val: string | null): GammaRegime =>
      val === 'POS_GAMMA' || val === 'NEG_GAMMA' ? val : 'UNKNOWN';
    return {
      ticker: row.ticker,
      sessionDate: row.session_date,
      snapshotAt: row.snapshot_at,
      snapshotTimeEt: row.snapshot_time_et,
      totalGexUsd: row.total_gex_usd,
      spotUsd: row.spot_usd,
      gammaFlipUsd: row.gamma_flip_usd,
      kingStrikeUsd: row.king_strike_usd,
      callWallStrikeUsd: row.call_wall_strike_usd,
      putWallStrikeUsd: row.put_wall_strike_usd,
      regime: parseRegime(row.regime),
      source: row.source,
      recvTsMs: row.recv_ts_ms !== null ? Number(row.recv_ts_ms) : null,
      closeSnapshotAt: row.close_snapshot_at,
      closeSnapshotTimeEt: row.close_snapshot_time_et,
      closeTotalGexUsd: row.close_total_gex_usd,
      closeSpotUsd: row.close_spot_usd,
      closeRegime: row.close_regime ? parseRegime(row.close_regime) : null,
      closeSource: row.close_source,
      closeRecvTsMs: row.close_recv_ts_ms !== null ? Number(row.close_recv_ts_ms) : null,
    };
  }

  async getOpeningDealerGex(
    ticker: HeatmapTicker,
    sessionDate: string,
  ): Promise<OpeningDealerGexRecord | null> {
    const row = this.db
      .prepare(
        `SELECT ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
                spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
                put_wall_strike_usd, regime, source, recv_ts_ms,
                close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
                close_spot_usd, close_regime, close_source, close_recv_ts_ms
         FROM opening_dealer_gex
         WHERE ticker = ? AND session_date = ?
         LIMIT 1`,
      )
      .get(ticker, sessionDate) as
      | {
          ticker: HeatmapTicker;
          session_date: string;
          snapshot_at: string | null;
          snapshot_time_et: string | null;
          total_gex_usd: number | null;
          spot_usd: number | null;
          gamma_flip_usd: number | null;
          king_strike_usd: number | null;
          call_wall_strike_usd: number | null;
          put_wall_strike_usd: number | null;
          regime: string;
          source: string;
          recv_ts_ms: number | null;
          close_snapshot_at: string | null;
          close_snapshot_time_et: string | null;
          close_total_gex_usd: number | null;
          close_spot_usd: number | null;
          close_regime: string | null;
          close_source: string | null;
          close_recv_ts_ms: number | null;
        }
      | undefined;
    return row ? this.mapOpeningGexRow(row) : null;
  }

  async getOpeningDealerGexRange(
    ticker: HeatmapTicker,
    startDate?: string,
    endDate?: string,
  ): Promise<OpeningDealerGexRecord[]> {
    const conds: string[] = ['ticker = ?'];
    const params: unknown[] = [ticker];
    if (startDate) {
      conds.push('session_date >= ?');
      params.push(startDate);
    }
    if (endDate) {
      conds.push('session_date <= ?');
      params.push(endDate);
    }
    const rows = this.db
      .prepare(
        `SELECT ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
                spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
                put_wall_strike_usd, regime, source, recv_ts_ms,
                close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
                close_spot_usd, close_regime, close_source, close_recv_ts_ms
         FROM opening_dealer_gex
         WHERE ${conds.join(' AND ')}
         ORDER BY session_date ASC`,
      )
      .all(...(params as string[])) as Array<{
      ticker: HeatmapTicker;
      session_date: string;
      snapshot_at: string | null;
      snapshot_time_et: string | null;
      total_gex_usd: number | null;
      spot_usd: number | null;
      gamma_flip_usd: number | null;
      king_strike_usd: number | null;
      call_wall_strike_usd: number | null;
      put_wall_strike_usd: number | null;
      regime: string;
      source: string;
      recv_ts_ms: number | null;
      close_snapshot_at: string | null;
      close_snapshot_time_et: string | null;
      close_total_gex_usd: number | null;
      close_spot_usd: number | null;
      close_regime: string | null;
      close_source: string | null;
      close_recv_ts_ms: number | null;
    }>;
    return rows.map((r) => this.mapOpeningGexRow(r));
  }

  getD1Adapter(): D1DatabaseLike {
    return createSqliteD1Adapter(this.db);
  }
}

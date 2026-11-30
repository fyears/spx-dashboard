import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { decodeHeatmapPayload, encodeHeatmapPayload } from '../../shared/heatmapCodec.ts';
import type {
  HeatmapBucketRecord,
  HeatmapIntervalSec,
  HeatmapStatsResponse,
  HeatmapTicker,
  HeatmapTickerStat,
} from '../../shared/types.ts';
import type { HeatmapRangeQuery, HeatmapStore } from './heatmapTypes.ts';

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
        PRIMARY KEY (ticker, interval_sec, time_sec, expiration)
      );

      CREATE INDEX IF NOT EXISTS idx_hm_buckets_lookup
        ON heatmap_buckets(ticker, interval_sec, session_date, time_sec);

      CREATE INDEX IF NOT EXISTS idx_hm_buckets_dte
        ON heatmap_buckets(ticker, interval_sec, dte_td, time_sec);
    `);
  }

  async upsertBuckets(buckets: readonly HeatmapBucketRecord[]): Promise<number> {
    if (buckets.length === 0) return 0;

    const stmt = this.db.prepare(`
      INSERT INTO heatmap_buckets (
        ticker, interval_sec, time_sec, session_date, expiration, dte_td,
        spot_usd, cell_count, codec, payload, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ticker, interval_sec, time_sec, expiration) DO UPDATE SET
        session_date = excluded.session_date,
        dte_td = excluded.dte_td,
        spot_usd = COALESCE(excluded.spot_usd, heatmap_buckets.spot_usd),
        cell_count = excluded.cell_count,
        codec = excluded.codec,
        payload = excluded.payload,
        source = excluded.source,
        updated_at = excluded.updated_at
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
      SELECT ticker, interval_sec, time_sec, session_date, expiration, dte_td, spot_usd, codec, payload, source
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
      const stat = byTicker.get(r.ticker);
      if (!stat) continue;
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
}

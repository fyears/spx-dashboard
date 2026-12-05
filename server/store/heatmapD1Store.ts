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
import type { D1DatabaseLike, D1HttpConfig } from './d1Store.ts';
import type { HeatmapRangeQuery, HeatmapStore } from './heatmapTypes.ts';

const TRACKED_HEATMAP_TICKERS: readonly HeatmapTicker[] = ['SPX', 'SPY', 'QQQ'];

interface SqlExecutor {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  batch(stmts: Array<{ sql: string; params: unknown[] }>): Promise<void>;
}

class D1BindingExec implements SqlExecutor {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.db.prepare(sql).bind(...params).all<T>();
    return res.results ?? [];
  }

  async run(sql: string, params: unknown[] = []): Promise<void> {
    await this.db.prepare(sql).bind(...params).run();
  }

  async batch(stmts: Array<{ sql: string; params: unknown[] }>): Promise<void> {
    const chunkSize = 80;
    for (let i = 0; i < stmts.length; i += chunkSize) {
      const slice = stmts.slice(i, i + chunkSize);
      await this.db.batch(slice.map((s) => this.db.prepare(s.sql).bind(...s.params)));
    }
  }
}

class D1HttpExec implements SqlExecutor {
  private readonly endpoint: string;
  private readonly apiToken: string;

  constructor(cfg: D1HttpConfig) {
    this.endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/d1/database/${encodeURIComponent(cfg.databaseId)}/query`;
    this.apiToken = cfg.apiToken;
  }

  async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    });
    const json = (await res.json()) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result?: Array<{ results?: T[] }>;
    };
    if (!res.ok || json.success === false) {
      const msg = json.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
      throw new Error(`Cloudflare D1 HTTP error: ${msg}`);
    }
    return json.result?.[0]?.results ?? [];
  }

  async run(sql: string, params: unknown[] = []): Promise<void> {
    await this.queryAll(sql, params);
  }

  async batch(stmts: Array<{ sql: string; params: unknown[] }>): Promise<void> {
    for (const s of stmts) {
      await this.queryAll(s.sql, s.params);
    }
  }
}

interface RawD1BucketRow {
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

class BaseD1HeatmapStore implements HeatmapStore {
  readonly backendName: string;
  readonly locationLabel: string;
  private readonly exec: SqlExecutor;

  constructor(backendName: string, locationLabel: string, exec: SqlExecutor) {
    this.backendName = backendName;
    this.locationLabel = locationLabel;
    this.exec = exec;
  }

  async init(): Promise<void> {
    const ddls = [
      `CREATE TABLE IF NOT EXISTS heatmap_buckets (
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
      )`,
      `CREATE INDEX IF NOT EXISTS idx_hm_buckets_lookup ON heatmap_buckets(ticker, interval_sec, session_date, time_sec)`,
      `CREATE INDEX IF NOT EXISTS idx_hm_buckets_dte ON heatmap_buckets(ticker, interval_sec, dte_td, time_sec)`,
      `CREATE INDEX IF NOT EXISTS idx_hm_buckets_updated_at ON heatmap_buckets(updated_at, ticker, session_date)`,
      `CREATE TABLE IF NOT EXISTS opening_dealer_gex (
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
      )`,
      `CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_lookup ON opening_dealer_gex(ticker, session_date)`,
      `CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_updated_at ON opening_dealer_gex(updated_at, ticker, session_date)`,
    ];
    for (const sql of ddls) {
      await this.exec.run(sql);
    }
    await this.ensureColumns('heatmap_buckets', [
      ['published_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);
    await this.ensureColumns('opening_dealer_gex', [
      ['recv_ts_ms', 'INTEGER'],
      ['close_recv_ts_ms', 'INTEGER'],
    ]);
  }

  private async ensureColumns(
    table: string,
    cols: ReadonlyArray<readonly [string, string]>,
  ): Promise<void> {
    try {
      const existing = await this.exec.queryAll<{ name: string }>(`PRAGMA table_info(${table})`);
      const names = new Set(existing.map((c) => c.name));
      for (const [col, colType] of cols) {
        if (!names.has(col)) {
          try {
            await this.exec.run(`ALTER TABLE ${table} ADD COLUMN ${col} ${colType}`);
          } catch {
            // Ignore duplicate column races
          }
        }
      }
    } catch {
      // Ignore if PRAGMA unsupported
    }
  }

  async upsertBuckets(buckets: readonly HeatmapBucketRecord[]): Promise<number> {
    if (buckets.length === 0) return 0;
    const encoded = await Promise.all(
      buckets.map(async (b) => ({
        b,
        packed: await encodeHeatmapPayload(b.cells),
      })),
    );

    const now = Date.now();
    // 7 rows * 14 params = 98 params (strictly under D1's 100-parameter limit)
    const rowsPerStmt = 7;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];

    for (let i = 0; i < encoded.length; i += rowsPerStmt) {
      const slice = encoded.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const { b, packed } of slice) {
        params.push(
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
      stmts.push({
        sql: `INSERT INTO heatmap_buckets (
                ticker, interval_sec, time_sec, session_date, expiration, dte_td,
                spot_usd, cell_count, codec, payload, source, updated_at,
                published_ts_ms, recv_ts_ms
              ) VALUES ${placeholders}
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
                recv_ts_ms = COALESCE(heatmap_buckets.recv_ts_ms, excluded.recv_ts_ms)`,
        params,
      });
    }

    await this.exec.batch(stmts);
    return encoded.length;
  }

  async getBucketsRange(query: HeatmapRangeQuery): Promise<HeatmapBucketRecord[]> {
    const clauses: string[] = [
      'ticker = ?',
      'interval_sec = ?',
      'time_sec >= ?',
      'time_sec <= ?',
    ];
    const params: unknown[] = [query.ticker, query.intervalSec, query.fromSec, query.toSec];

    if (query.expiration) {
      clauses.push('expiration = ?');
      params.push(query.expiration);
    } else if (query.dteFilter === '0' || query.dteFilter === '1' || query.dteFilter === '2') {
      clauses.push('dte_td = ?');
      params.push(Number(query.dteFilter));
    } else if (query.dteFilter === '012') {
      clauses.push('dte_td IN (0, 1, 2)');
    }

    const rows = await this.exec.queryAll<RawD1BucketRow>(
      `SELECT ticker, interval_sec, time_sec, session_date, expiration, dte_td, spot_usd, codec, payload, source, published_ts_ms, recv_ts_ms
       FROM heatmap_buckets
       WHERE ${clauses.join(' AND ')}
       ORDER BY time_sec ASC, dte_td ASC, expiration ASC`,
      params,
    );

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
    const rows = await this.exec.queryAll<{ max_t: number | null }>(
      'SELECT MAX(time_sec) AS max_t FROM heatmap_buckets WHERE ticker = ? AND interval_sec = ?',
      [ticker, intervalSec],
    );
    return rows[0]?.max_t ?? null;
  }

  async getExistingDates(
    ticker: HeatmapTicker,
    intervalSec: HeatmapIntervalSec,
    startDate: string,
    endDate: string,
    minBucketsPerDay = 40,
  ): Promise<Set<string>> {
    const rows = await this.exec.queryAll<{ session_date: string; cnt: number }>(
      `SELECT session_date, COUNT(DISTINCT time_sec) AS cnt
       FROM heatmap_buckets
       WHERE ticker = ? AND interval_sec = ? AND session_date >= ? AND session_date <= ?
       GROUP BY session_date
       HAVING cnt >= ?`,
      [ticker, intervalSec, startDate, endDate, minBucketsPerDay],
    );
    return new Set(rows.map((r) => r.session_date));
  }

  async getStats(
    backfillRunning: boolean,
    backfillProgress: string | null,
  ): Promise<HeatmapStatsResponse> {
    const rows = await this.exec.queryAll<{
      ticker: HeatmapTicker;
      interval_sec: number;
      bucket_cnt: number;
      date_cnt: number;
      min_d: string | null;
      max_d: string | null;
      max_t: number | null;
    }>(
      `SELECT ticker,
              interval_sec,
              COUNT(DISTINCT time_sec) AS bucket_cnt,
              COUNT(DISTINCT session_date) AS date_cnt,
              MIN(session_date) AS min_d,
              MAX(session_date) AS max_d,
              MAX(time_sec) AS max_t
       FROM heatmap_buckets
       GROUP BY ticker, interval_sec`,
    );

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
      dbSizeBytes: 0,
      backfillRunning,
      backfillProgress,
      tickers: Array.from(byTicker.values()),
    };
  }

  async upsertOpeningDealerGex(records: readonly OpeningDealerGexRecord[]): Promise<number> {
    if (records.length === 0) return 0;
    const now = Date.now();
    // 4 rows * 21 params = 84 params (< D1 100-param limit)
    const rowsPerStmt = 4;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    for (let i = 0; i < records.length; i += rowsPerStmt) {
      const slice = records.slice(i, i + rowsPerStmt);
      const placeholders = slice
        .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        params.push(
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
      stmts.push({
        sql: `INSERT INTO opening_dealer_gex (
          ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
          spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
          put_wall_strike_usd, regime, source, recv_ts_ms,
          close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
          close_spot_usd, close_regime, close_source, close_recv_ts_ms, updated_at
        ) VALUES ${placeholders}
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
          updated_at = excluded.updated_at`,
        params,
      });
    }
    await this.exec.batch(stmts);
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
    const rows = await this.exec.queryAll<{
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
    }>(
      `SELECT ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
              spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
              put_wall_strike_usd, regime, source, recv_ts_ms,
              close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
              close_spot_usd, close_regime, close_source, close_recv_ts_ms
       FROM opening_dealer_gex
       WHERE ticker = ? AND session_date = ?
       LIMIT 1`,
      [ticker, sessionDate],
    );
    return rows[0] ? this.mapOpeningGexRow(rows[0]) : null;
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
    const rows = await this.exec.queryAll<{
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
    }>(
      `SELECT ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
              spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
              put_wall_strike_usd, regime, source, recv_ts_ms,
              close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
              close_spot_usd, close_regime, close_source, close_recv_ts_ms
       FROM opening_dealer_gex
       WHERE ${conds.join(' AND ')}
       ORDER BY session_date ASC`,
      params,
    );
    return rows.map((r) => this.mapOpeningGexRow(r));
  }
}

export function createD1BindingHeatmapStore(
  db: D1DatabaseLike,
  name = 'Cloudflare D1',
): HeatmapStore {
  return new BaseD1HeatmapStore('cloudflare-d1', name, new D1BindingExec(db));
}

export function createD1HttpHeatmapStore(cfg: D1HttpConfig): HeatmapStore {
  return new BaseD1HeatmapStore(
    'cloudflare-d1-http',
    `D1(${cfg.databaseId.slice(0, 8)}...)`,
    new D1HttpExec(cfg),
  );
}

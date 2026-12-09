import type {
  AtmStraddlePoint,
  CandleBar,
  DailyMapping,
  HiroHistoryDateInfo,
  SkewbotHistoryDateInfo,
  StorageInstrument,
  StorageStatsResponse,
  StoredHiroPoint,
  StoredKeyLevel,
  StoredSkewbotPoint,
  StraddleTicker,
} from '../../shared/types.ts';
import {
  DEFAULT_INSTRUMENTS,
  STORAGE_STATS_BY_SYMBOL_SQL,
  computeTradeDate,
  mergeStorageSymbolStats,
} from './types.ts';
import type {
  AccountCredentialsPatch,
  Aligned1mSample,
  BarsRangeOptions,
  LatestBarMeta,
  MarketStore,
  RawBarStatRow,
  StoredAccountRecord,
} from './types.ts';

/** Minimal structural typing for Cloudflare Workers D1Database binding (zero extra npm deps). */
export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  run(): Promise<unknown>;
}

export interface D1DatabaseLike {
  prepare(sql: string): D1PreparedStatementLike;
  batch(statements: D1PreparedStatementLike[]): Promise<unknown[]>;
  exec?(sql: string): Promise<unknown>;
}

interface SqlExecutor {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  batch(stmts: Array<{ sql: string; params: unknown[] }>): Promise<void>;
}

class D1BindingExecutor implements SqlExecutor {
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

export interface D1HttpConfig {
  accountId: string;
  apiToken: string;
  databaseId: string;
}

class D1HttpExecutor implements SqlExecutor {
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
    // D1 HTTP API accepts single multi-row INSERTs cleanly; execute chunked sequential statements
    for (const s of stmts) {
      await this.queryAll(s.sql, s.params);
    }
  }
}

class BaseD1MarketStore implements MarketStore {
  readonly backendName: string;
  readonly locationLabel: string;
  private readonly exec: SqlExecutor;
  private initDone = false;

  constructor(backendName: string, locationLabel: string, exec: SqlExecutor) {
    this.backendName = backendName;
    this.locationLabel = locationLabel;
    this.exec = exec;
  }

  async init(): Promise<void> {
    if (this.initDone) return;
    const ddlStatements = [
      `CREATE TABLE IF NOT EXISTS instruments (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        underlying TEXT,
        extended_time INTEGER NOT NULL DEFAULT 0,
        tick_size REAL NOT NULL DEFAULT 0.01,
        created_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS bars (
        symbol TEXT NOT NULL,
        ktype INTEGER NOT NULL,
        time_sec INTEGER NOT NULL,
        trade_date TEXT NOT NULL,
        open REAL NOT NULL,
        high REAL NOT NULL,
        low REAL NOT NULL,
        close REAL NOT NULL,
        volume REAL NOT NULL DEFAULT 0,
        source TEXT NOT NULL DEFAULT 'futu',
        updated_at INTEGER NOT NULL,
        recv_ts_ms INTEGER,
        PRIMARY KEY (symbol, ktype, time_sec)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_bars_sym_ktype_date ON bars(symbol, ktype, trade_date)`,
      `CREATE INDEX IF NOT EXISTS idx_bars_ktype_updated_at ON bars(ktype, updated_at, symbol, trade_date)`,
      `CREATE TABLE IF NOT EXISTS daily_mappings (
        index_symbol TEXT NOT NULL,
        trade_date TEXT NOT NULL,
        future_symbol TEXT,
        etf_symbol TEXT,
        basis REAL,
        ratio REAL,
        basis_source TEXT NOT NULL DEFAULT 'carried',
        ratio_source TEXT NOT NULL DEFAULT 'carried',
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (index_symbol, trade_date)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_daily_mappings_updated_at ON daily_mappings(updated_at, index_symbol, trade_date)`,
      `CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS key_levels (
        symbol TEXT NOT NULL DEFAULT 'US..SPX',
        trade_date TEXT NOT NULL,
        price REAL NOT NULL,
        role TEXT NOT NULL,
        strength TEXT,
        direction TEXT NOT NULL,
        kind TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (symbol, trade_date, price)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_key_levels_sym_date ON key_levels(symbol, trade_date)`,
      `CREATE INDEX IF NOT EXISTS idx_key_levels_updated_at ON key_levels(updated_at, symbol, trade_date)`,
      `CREATE TABLE IF NOT EXISTS atm_straddle_1m (
        ticker TEXT NOT NULL,
        time_sec INTEGER NOT NULL,
        session_date TEXT NOT NULL,
        strike REAL NOT NULL,
        spot REAL NOT NULL,
        call_price REAL NOT NULL,
        put_price REAL NOT NULL,
        straddle REAL NOT NULL,
        call_iv REAL,
        put_iv REAL,
        source TEXT NOT NULL DEFAULT 'futu-1m',
        updated_at INTEGER NOT NULL,
        event_ts_ms INTEGER,
        recv_ts_ms INTEGER,
        PRIMARY KEY (ticker, time_sec)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_atm_straddle_lookup ON atm_straddle_1m(ticker, session_date, time_sec)`,
      `CREATE INDEX IF NOT EXISTS idx_atm_straddle_updated_at ON atm_straddle_1m(updated_at, ticker, session_date)`,
      `CREATE TABLE IF NOT EXISTS skewbot_points (
        session_date TEXT NOT NULL,
        front_expiry TEXT NOT NULL,
        time_sec INTEGER NOT NULL,
        spot REAL NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        event_ts_ms INTEGER,
        recv_ts_ms INTEGER,
        PRIMARY KEY (session_date, front_expiry, time_sec)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_skewbot_points_date ON skewbot_points(session_date, time_sec)`,
      `CREATE INDEX IF NOT EXISTS idx_skewbot_points_updated_at ON skewbot_points(updated_at, session_date)`,
      `CREATE TABLE IF NOT EXISTS hiro_points (
        ticker TEXT NOT NULL DEFAULT 'SPX',
        session_date TEXT NOT NULL,
        time_sec INTEGER NOT NULL,
        spot REAL NOT NULL,
        hiro_all REAL NOT NULL,
        hiro_0dte REAL NOT NULL,
        payload_json TEXT NOT NULL,
        source TEXT NOT NULL DEFAULT 'do-flow',
        updated_at INTEGER NOT NULL,
        event_ts_ms INTEGER,
        recv_ts_ms INTEGER,
        PRIMARY KEY (ticker, session_date, time_sec)
      )`,
      `CREATE INDEX IF NOT EXISTS idx_hiro_points_lookup ON hiro_points(ticker, session_date, time_sec)`,
      `CREATE INDEX IF NOT EXISTS idx_hiro_points_updated_at ON hiro_points(updated_at, ticker, session_date)`,
      `CREATE TABLE IF NOT EXISTS accounts (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        yehangshe_key_enc TEXT,
        yehangshe_heatmap_key_enc TEXT,
        futu_oauth_enc TEXT,
        settings_json TEXT,
        updated_at INTEGER NOT NULL
      )`,
    ];
    for (const sql of ddlStatements) {
      await this.exec.run(sql);
    }

    await this.ensureColumns('bars', [['recv_ts_ms', 'INTEGER']]);
    await this.ensureColumns('atm_straddle_1m', [
      ['event_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);
    await this.ensureColumns('skewbot_points', [
      ['event_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);
    await this.ensureColumns('hiro_points', [
      ['event_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);

    const now = Date.now();
    await this.exec.batch(
      DEFAULT_INSTRUMENTS.map((inst) => ({
        sql: `INSERT OR IGNORE INTO instruments (symbol, name, asset_class, underlying, extended_time, tick_size, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`,
        params: [
          inst.symbol,
          inst.name,
          inst.assetClass,
          inst.underlying,
          inst.extendedTime,
          inst.tickSize,
          now,
        ],
      })),
    );
    await this.exec.run(`UPDATE instruments SET extended_time = 1 WHERE symbol IN ('US.SPY', 'US.QQQ')`);
    await this.exec.run(`DELETE FROM bars WHERE source IN ('live-tick', 'es-synth', 'spy-synth', 'synthetic')`);
    this.initDone = true;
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
            // Ignore concurrent / already-exists column additions
          }
        }
      }
    } catch {
      // Ignore if PRAGMA unsupported
    }
  }

  async registerInstrument(inst: StorageInstrument): Promise<void> {
    await this.exec.run(
      `INSERT OR REPLACE INTO instruments (symbol, name, asset_class, underlying, extended_time, tick_size, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [inst.symbol, inst.name, inst.assetClass, inst.underlying, inst.extendedTime, inst.tickSize, Date.now()],
    );
  }

  async listInstruments(): Promise<StorageInstrument[]> {
    const rows = await this.exec.queryAll<{
      symbol: string;
      name: string;
      asset_class: StorageInstrument['assetClass'];
      underlying: string | null;
      extended_time: number;
      tick_size: number;
    }>(
      'SELECT symbol, name, asset_class, underlying, extended_time, tick_size FROM instruments ORDER BY created_at ASC, symbol ASC',
    );
    return rows.map((r) => ({
      symbol: r.symbol,
      name: r.name,
      assetClass: r.asset_class,
      underlying: r.underlying,
      extendedTime: r.extended_time,
      tickSize: r.tick_size,
    }));
  }

  async upsertBars(
    symbol: string,
    ktype: number,
    bars: readonly CandleBar[],
    source = 'futu',
  ): Promise<number> {
    // Strictly persist ONLY real official exchange bars (never synthesized/fitted bars)
    const realBars = bars.filter((b) => !b.synthetic && b.source !== 'es-synth' && b.source !== 'spy-synth');
    if (realBars.length === 0) return 0;

    const isIndex = symbol.startsWith('US..');
    const now = Date.now();
    // Multi-row INSERT chunks (8 bars * 12 params = 96 params, safely under D1's 100-param limit)
    const rowsPerStmt = 8;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];

    const curRank = `CASE WHEN bars.source LIKE '%-partial' THEN 1 WHEN bars.source LIKE '%-ws-1m' THEN 2 ELSE 3 END`;
    const incRank = `CASE WHEN excluded.source LIKE '%-partial' THEN 1 WHEN excluded.source LIKE '%-ws-1m' THEN 2 ELSE 3 END`;

    for (let i = 0; i < realBars.length; i += rowsPerStmt) {
      const slice = realBars.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const b of slice) {
        const tradeDate = computeTradeDate(b.time, !isIndex && ktype === 1);
        params.push(
          symbol,
          ktype,
          b.time,
          tradeDate,
          b.open,
          b.high,
          b.low,
          b.close,
          b.volume ?? 0,
          source,
          now,
          b.recvTsMs ?? now,
        );
      }
      stmts.push({
        sql: `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
              VALUES ${placeholders}
              ON CONFLICT(symbol, ktype, time_sec) DO UPDATE SET
                open = CASE
                  WHEN (${incRank}) < (${curRank}) THEN bars.open
                  WHEN (${incRank}) = 1 AND (${curRank}) = 1 THEN bars.open
                  ELSE excluded.open
                END,
                high = CASE
                  WHEN (${incRank}) < (${curRank}) THEN bars.high
                  WHEN (${incRank}) = 1 AND (${curRank}) = 1 THEN MAX(bars.high, excluded.high)
                  ELSE excluded.high
                END,
                low = CASE
                  WHEN (${incRank}) < (${curRank}) THEN bars.low
                  WHEN (${incRank}) = 1 AND (${curRank}) = 1 THEN MIN(bars.low, excluded.low)
                  ELSE excluded.low
                END,
                close = CASE
                  WHEN (${incRank}) < (${curRank}) THEN bars.close
                  ELSE excluded.close
                END,
                volume = CASE
                  WHEN (${incRank}) < (${curRank}) THEN
                    CASE WHEN bars.volume = 0 AND excluded.volume > 0 THEN excluded.volume ELSE bars.volume END
                  WHEN (${incRank}) = 1 AND (${curRank}) = 1 THEN MAX(bars.volume, excluded.volume)
                  WHEN excluded.volume > 0 THEN excluded.volume
                  ELSE bars.volume
                END,
                source = CASE
                  WHEN (${incRank}) < (${curRank}) THEN bars.source
                  WHEN (${incRank}) = 1 AND (${curRank}) = 1 THEN
                    CASE WHEN excluded.volume = 0 AND bars.volume > 0 THEN bars.source ELSE excluded.source END
                  WHEN excluded.volume = 0 AND bars.volume > 0 AND (${curRank}) = (${incRank}) THEN bars.source
                  ELSE excluded.source
                END,
                updated_at = CASE
                  WHEN (${incRank}) < (${curRank}) THEN
                    CASE WHEN bars.volume = 0 AND excluded.volume > 0 THEN excluded.updated_at ELSE bars.updated_at END
                  ELSE excluded.updated_at
                END,
                recv_ts_ms = CASE
                  WHEN (${incRank}) < (${curRank}) THEN bars.recv_ts_ms
                  ELSE COALESCE(excluded.recv_ts_ms, bars.recv_ts_ms)
                END`,
        params,
      });
    }

    await this.exec.batch(stmts);
    return realBars.length;
  }

  async findZeroVolumeDates(symbol: string, ktype: number, limit = 15): Promise<string[]> {
    const rows = await this.exec.queryAll<{ trade_date: string }>(
      `SELECT trade_date
       FROM bars
       WHERE symbol = ? AND ktype = ?
       GROUP BY trade_date
       HAVING COALESCE(SUM(volume), 0) = 0
       ORDER BY trade_date DESC
       LIMIT ?`,
      [symbol, ktype, limit],
    );
    return rows.map((r) => r.trade_date);
  }

  async getLatestBarMeta(symbol: string, ktype: number): Promise<LatestBarMeta | null> {
    const rows = await this.exec.queryAll<{ time_sec: number; source: string }>(
      `SELECT time_sec, source
       FROM bars
       WHERE symbol = ? AND ktype = ?
       ORDER BY time_sec DESC
       LIMIT 1`,
      [symbol, ktype],
    );
    const row = rows[0];
    if (!row) return null;
    const source = String(row.source);
    return {
      time: Number(row.time_sec),
      source,
      isPartial: source.endsWith('-partial'),
    };
  }

  async getLatestBars(symbol: string, ktype: number, limit = 1500): Promise<CandleBar[]> {
    const rows = await this.exec.queryAll<{
      time_sec: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>(
      `SELECT time_sec, open, high, low, close, volume
       FROM bars
       WHERE symbol = ? AND ktype = ?
       ORDER BY time_sec DESC
       LIMIT ?`,
      [symbol, ktype, limit],
    );
    return rows.reverse().map((r) => ({
      time: Number(r.time_sec),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
    }));
  }

  async getBarsBefore(
    symbol: string,
    ktype: number,
    beforeSec: number,
    limit = 360,
  ): Promise<CandleBar[]> {
    const rows = await this.exec.queryAll<{
      time_sec: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>(
      `SELECT time_sec, open, high, low, close, volume
       FROM bars
       WHERE symbol = ? AND ktype = ? AND time_sec < ?
       ORDER BY time_sec DESC
       LIMIT ?`,
      [symbol, ktype, beforeSec, limit],
    );
    return rows.reverse().map((r) => ({
      time: Number(r.time_sec),
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
    }));
  }

  async getBarsRange(
    symbol: string,
    ktype: number,
    opts?: BarsRangeOptions,
  ): Promise<Array<CandleBar & { tradeDate: string }>> {
    const clauses = ['symbol = ?', 'ktype = ?'];
    const params: Array<string | number> = [symbol, ktype];
    if (opts?.startDate) {
      clauses.push('trade_date >= ?');
      params.push(opts.startDate);
    }
    if (opts?.endDate) {
      clauses.push('trade_date <= ?');
      params.push(opts.endDate);
    }
    if (typeof opts?.startSec === 'number') {
      clauses.push('time_sec >= ?');
      params.push(opts.startSec);
    }
    if (typeof opts?.endSec === 'number') {
      clauses.push('time_sec <= ?');
      params.push(opts.endSec);
    }
    const limit = Math.max(1, Math.min(50_000, opts?.limit ?? 10_000));
    params.push(limit);

    const rows = await this.exec.queryAll<{
      time_sec: number;
      trade_date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>(
      `SELECT time_sec, trade_date, open, high, low, close, volume
       FROM bars
       WHERE ${clauses.join(' AND ')}
       ORDER BY time_sec ASC
       LIMIT ?`,
      params,
    );
    return rows.map((r) => ({
      time: Number(r.time_sec),
      tradeDate: r.trade_date,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
    }));
  }

  async upsertDailyMapping(
    indexSymbol: string,
    mapping: DailyMapping,
    futureSymbol = 'US.ESmain',
    etfSymbol = 'US.SPY',
  ): Promise<void> {
    await this.upsertDailyMappings(indexSymbol, [mapping], futureSymbol, etfSymbol);
  }

  async upsertDailyMappings(
    indexSymbol: string,
    mappings: readonly DailyMapping[],
    futureSymbol = 'US.ESmain',
    etfSymbol = 'US.SPY',
  ): Promise<void> {
    if (mappings.length === 0) return;
    const now = Date.now();
    const sql = `INSERT INTO daily_mappings (index_symbol, trade_date, future_symbol, etf_symbol, basis, ratio, basis_source, ratio_source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(index_symbol, trade_date) DO UPDATE SET
         basis = excluded.basis,
         ratio = excluded.ratio,
         basis_source = excluded.basis_source,
         ratio_source = excluded.ratio_source,
         updated_at = excluded.updated_at`;
    await this.exec.batch(
      mappings.map((mapping) => ({
        sql,
        params: [
          indexSymbol,
          mapping.date,
          futureSymbol,
          etfSymbol,
          mapping.basis,
          mapping.ratio,
          mapping.basisSource,
          mapping.ratioSource,
          now,
        ],
      })),
    );
  }

  async findUnaligned1mDates(
    indexSymbol: string,
    futureSymbol: string,
    etfSymbol: string,
  ): Promise<string[]> {
    const rows = await this.exec.queryAll<{ trade_date: string }>(
      `SELECT DISTINCT s.trade_date
       FROM bars s
       LEFT JOIN daily_mappings dm
         ON dm.index_symbol = s.symbol AND dm.trade_date = s.trade_date
       WHERE s.symbol = ? AND s.ktype = 1
         AND (
           (
             (dm.basis_source IS NULL OR dm.basis_source != 'live-aligned')
             AND EXISTS (
               SELECT 1 FROM bars e
               WHERE e.symbol = ? AND e.ktype = 1 AND e.time_sec = s.time_sec
             )
           )
           OR (
             (dm.ratio_source IS NULL OR dm.ratio_source != 'live-aligned')
             AND EXISTS (
               SELECT 1 FROM bars t
               WHERE t.symbol = ? AND t.ktype = 1 AND t.time_sec = s.time_sec
             )
           )
         )
       ORDER BY s.trade_date ASC`,
      [indexSymbol, futureSymbol, etfSymbol],
    );
    return rows.map((r) => r.trade_date);
  }

  async getAligned1mDailySamples(
    indexSymbol: string,
    futureSymbol: string,
    etfSymbol: string,
    onlyDates?: readonly string[],
  ): Promise<Aligned1mSample[]> {
    if (onlyDates && onlyDates.length === 0) return [];
    const out: Aligned1mSample[] = [];
    const batches: Array<readonly string[] | null> = [];
    if (onlyDates) {
      for (let i = 0; i < onlyDates.length; i += 25) {
        batches.push(onlyDates.slice(i, i + 25));
      }
    } else {
      batches.push(null);
    }

    for (const batch of batches) {
      const dateFilter = batch ? `AND s.trade_date IN (${batch.map(() => '?').join(', ')})` : '';
      const params: unknown[] = batch
        ? [futureSymbol, etfSymbol, indexSymbol, ...batch]
        : [futureSymbol, etfSymbol, indexSymbol];
      const rows = await this.exec.queryAll<{
        trade_date: string;
        time_sec: number;
        idx_close: number;
        fut_close: number | null;
        etf_close: number | null;
      }>(
        `SELECT s.trade_date, s.time_sec, s.close AS idx_close, e.close AS fut_close, t.close AS etf_close
         FROM bars s
         LEFT JOIN bars e ON e.symbol = ? AND e.ktype = 1 AND e.time_sec = s.time_sec
         LEFT JOIN bars t ON t.symbol = ? AND t.ktype = 1 AND t.time_sec = s.time_sec
         WHERE s.symbol = ? AND s.ktype = 1 ${dateFilter}
         ORDER BY s.time_sec ASC`,
        params,
      );
      for (const r of rows) {
        out.push({
          tradeDate: r.trade_date,
          timeSec: Number(r.time_sec),
          idxClose: Number(r.idx_close),
          futClose: r.fut_close !== null ? Number(r.fut_close) : null,
          etfClose: r.etf_close !== null ? Number(r.etf_close) : null,
        });
      }
    }
    return out;
  }

  async getAllDailyMappings(indexSymbol: string): Promise<Record<string, DailyMapping>> {
    const rows = await this.exec.queryAll<{
      trade_date: string;
      basis: number | null;
      ratio: number | null;
      basis_source: DailyMapping['basisSource'];
      ratio_source: DailyMapping['ratioSource'];
    }>(
      `SELECT trade_date, basis, ratio, basis_source, ratio_source
       FROM daily_mappings
       WHERE index_symbol = ?
       ORDER BY trade_date ASC`,
      [indexSymbol],
    );
    const out: Record<string, DailyMapping> = {};
    for (const r of rows) {
      out[r.trade_date] = {
        date: r.trade_date,
        basis: r.basis !== null ? Number(r.basis) : null,
        ratio: r.ratio !== null ? Number(r.ratio) : null,
        basisSource: r.basis_source,
        ratioSource: r.ratio_source,
      };
    }
    return out;
  }

  async getStats(
    backfillRunning: boolean,
    backfillProgress: string | null,
  ): Promise<StorageStatsResponse> {
    const instruments = await this.listInstruments();
    const rows = await this.exec.queryAll<RawBarStatRow>(STORAGE_STATS_BY_SYMBOL_SQL);
    const stats = mergeStorageSymbolStats(instruments, rows);

    return {
      dbPath: this.locationLabel,
      dbSizeBytes: 0,
      backfillRunning,
      backfillProgress,
      instruments: stats,
    };
  }

  async getKv(key: string): Promise<string | null> {
    const rows = await this.exec.queryAll<{ value: string }>(
      'SELECT value FROM kv_store WHERE key = ? LIMIT 1',
      [key],
    );
    return rows[0]?.value ?? null;
  }

  async setKv(key: string, value: string): Promise<void> {
    await this.exec.run(
      'INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)',
      [key, value, Date.now()],
    );
  }

  async deleteKv(key: string): Promise<void> {
    await this.exec.run('DELETE FROM kv_store WHERE key = ?', [key]);
  }

  async listKeyLevels(
    symbol: string,
    opts?: { startDate?: string; endDate?: string },
  ): Promise<StoredKeyLevel[]> {
    const clauses = ['symbol = ?'];
    const params: unknown[] = [symbol];
    if (opts?.startDate) {
      clauses.push('trade_date >= ?');
      params.push(opts.startDate);
    }
    if (opts?.endDate) {
      clauses.push('trade_date <= ?');
      params.push(opts.endDate);
    }
    const rows = await this.exec.queryAll<{
      symbol: string;
      trade_date: string;
      price: number;
      role: string;
      strength: string | null;
      direction: StoredKeyLevel['direction'];
      kind: StoredKeyLevel['kind'];
    }>(
      `SELECT symbol, trade_date, price, role, strength, direction, kind
       FROM key_levels
       WHERE ${clauses.join(' AND ')}
       ORDER BY trade_date DESC, price DESC`,
      params,
    );
    return rows.map((r) => ({
      symbol: r.symbol,
      tradeDate: r.trade_date,
      price: Number(r.price),
      role: r.role,
      strength: r.strength,
      direction: r.direction,
      kind: r.kind,
    }));
  }

  async saveKeyLevels(
    symbol: string,
    levels: readonly StoredKeyLevel[],
    mode: 'merge' | 'replace',
  ): Promise<{ inserted: number; dateCount: number }> {
    const now = Date.now();
    const dates = Array.from(new Set(levels.map((l) => l.tradeDate)));
    const stmts: Array<{ sql: string; params: unknown[] }> = [];

    if (mode === 'replace') {
      stmts.push({ sql: 'DELETE FROM key_levels WHERE symbol = ?', params: [symbol] });
    } else {
      for (const d of dates) {
        stmts.push({
          sql: 'DELETE FROM key_levels WHERE symbol = ? AND trade_date = ?',
          params: [symbol, d],
        });
      }
    }

    // 10 rows * 8 params = 80 params per statement (safe under D1's 100-param bound)
    const rowsPerStmt = 10;
    for (let i = 0; i < levels.length; i += rowsPerStmt) {
      const slice = levels.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const lv of slice) {
        params.push(
          symbol,
          lv.tradeDate,
          lv.price,
          lv.role,
          lv.strength,
          lv.direction,
          lv.kind,
          now,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO key_levels
                (symbol, trade_date, price, role, strength, direction, kind, updated_at)
              VALUES ${placeholders}`,
        params,
      });
    }

    if (stmts.length > 0) {
      await this.exec.batch(stmts);
    }
    return { inserted: levels.length, dateCount: dates.length };
  }

  async deleteKeyLevels(symbol: string, tradeDate?: string): Promise<number> {
    if (tradeDate) {
      await this.exec.run('DELETE FROM key_levels WHERE symbol = ? AND trade_date = ?', [
        symbol,
        tradeDate,
      ]);
      return 1;
    }
    await this.exec.run('DELETE FROM key_levels WHERE symbol = ?', [symbol]);
    return 1;
  }

  async upsertStraddlePoints(points: readonly AtmStraddlePoint[]): Promise<number> {
    if (points.length === 0) return 0;
    const now = Date.now();
    // 7 rows * 14 params = 98 params per statement (safe under D1's 100-param bound)
    const rowsPerStmt = 7;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    for (let i = 0; i < points.length; i += rowsPerStmt) {
      const slice = points.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const p of slice) {
        const timeSec = Math.floor(p.timeSec);
        params.push(
          p.ticker,
          timeSec,
          p.sessionDate,
          p.strike,
          p.spot,
          p.callPrice,
          p.putPrice,
          p.straddle,
          p.callIv,
          p.putIv,
          p.source ?? 'futu-1m',
          now,
          p.eventTsMs ?? timeSec * 1000,
          p.recvTsMs ?? now,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO atm_straddle_1m
                (ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, updated_at, event_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    if (stmts.length > 0) {
      await this.exec.batch(stmts);
    }
    return points.length;
  }

  async getStraddleRange(
    ticker: StraddleTicker,
    fromSec: number,
    toSec: number,
  ): Promise<AtmStraddlePoint[]> {
    const rows = await this.exec.queryAll<{
      ticker: StraddleTicker;
      time_sec: number;
      session_date: string;
      strike: number;
      spot: number;
      call_price: number;
      put_price: number;
      straddle: number;
      call_iv: number | null;
      put_iv: number | null;
      source: string;
      event_ts_ms: number | null;
      recv_ts_ms: number | null;
    }>(
      `SELECT ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, event_ts_ms, recv_ts_ms
       FROM atm_straddle_1m
       WHERE ticker = ? AND time_sec >= ? AND time_sec <= ?
       ORDER BY time_sec ASC`,
      [ticker, Math.floor(fromSec), Math.ceil(toSec)],
    );
    return rows.map((r) => ({
      ticker: r.ticker,
      timeSec: Number(r.time_sec),
      sessionDate: r.session_date,
      strike: Number(r.strike),
      spot: Number(r.spot),
      callPrice: Number(r.call_price),
      putPrice: Number(r.put_price),
      straddle: Number(r.straddle),
      callIv: r.call_iv !== null ? Number(r.call_iv) : null,
      putIv: r.put_iv !== null ? Number(r.put_iv) : null,
      source: r.source,
      eventTsMs: r.event_ts_ms !== null ? Number(r.event_ts_ms) : null,
      recvTsMs: r.recv_ts_ms !== null ? Number(r.recv_ts_ms) : null,
    }));
  }

  async upsertSkewbotPoints(points: readonly StoredSkewbotPoint[]): Promise<number> {
    if (points.length === 0) return 0;
    const now = Date.now();
    const rowsPerStmt = 12; // 12 * 8 params = 96 < 100 D1 bound
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    for (let i = 0; i < points.length; i += rowsPerStmt) {
      const slice = points.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const p of slice) {
        const timeSec = Math.floor(p.timeSec);
        params.push(
          p.sessionDate,
          p.frontExpiry,
          timeSec,
          p.spot,
          p.payloadJson,
          now,
          p.eventTsMs ?? timeSec * 1000,
          p.recvTsMs ?? now,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO skewbot_points
                (session_date, front_expiry, time_sec, spot, payload_json, updated_at, event_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    if (stmts.length > 0) await this.exec.batch(stmts);
    return points.length;
  }

  async getSkewbotSession(
    sessionDate: string,
    frontExpiry?: string,
  ): Promise<{ frontExpiry: string; points: StoredSkewbotPoint[] }> {
    let targetFront = frontExpiry?.trim() ?? '';
    if (!targetFront) {
      const latest = await this.exec.queryAll<{ front_expiry: string }>(
        `SELECT front_expiry FROM skewbot_points WHERE session_date = ? ORDER BY time_sec DESC LIMIT 1`,
        [sessionDate],
      );
      targetFront = latest[0]?.front_expiry ?? '';
    }
    if (!targetFront) return { frontExpiry: '', points: [] };
    const rows = await this.exec.queryAll<{
      session_date: string;
      front_expiry: string;
      time_sec: number;
      spot: number;
      payload_json: string;
      event_ts_ms: number | null;
      recv_ts_ms: number | null;
    }>(
      `SELECT session_date, front_expiry, time_sec, spot, payload_json, event_ts_ms, recv_ts_ms
       FROM skewbot_points
       WHERE session_date = ? AND front_expiry = ?
       ORDER BY time_sec ASC`,
      [sessionDate, targetFront],
    );
    return {
      frontExpiry: targetFront,
      points: rows.map((r) => ({
        sessionDate: r.session_date,
        frontExpiry: r.front_expiry,
        timeSec: Number(r.time_sec),
        spot: Number(r.spot),
        payloadJson: r.payload_json,
        eventTsMs: r.event_ts_ms !== null ? Number(r.event_ts_ms) : null,
        recvTsMs: r.recv_ts_ms !== null ? Number(r.recv_ts_ms) : null,
      })),
    };
  }

  async listSkewbotDates(limit = 30): Promise<SkewbotHistoryDateInfo[]> {
    const rows = await this.exec.queryAll<{
      session_date: string;
      front_expiry: string;
      point_count: number;
      last_time_sec: number;
    }>(
      `SELECT session_date, MAX(front_expiry) AS front_expiry, COUNT(*) AS point_count, MAX(time_sec) AS last_time_sec
       FROM skewbot_points
       GROUP BY session_date
       ORDER BY session_date DESC
       LIMIT ?`,
      [Math.max(1, Math.min(90, limit))],
    );
    return rows.map((r) => ({
      sessionDate: r.session_date,
      frontExpiry: r.front_expiry,
      pointCount: Number(r.point_count),
      lastTimeSec: Number(r.last_time_sec),
    }));
  }

  async upsertHiroPoints(points: readonly StoredHiroPoint[]): Promise<number> {
    if (points.length === 0) return 0;
    const now = Date.now();
    const rowsPerStmt = 8; // 8 * 11 params = 88 <= 100 D1 bound param limit
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    for (let i = 0; i < points.length; i += rowsPerStmt) {
      const slice = points.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const p of slice) {
        const timeSec = Math.floor(p.timeSec);
        const ticker = (p.ticker || 'SPX').trim().toUpperCase();
        params.push(
          ticker,
          p.sessionDate,
          timeSec,
          p.spot,
          p.hiroAll,
          p.hiro0dte,
          p.payloadJson,
          p.source || 'do-flow',
          now,
          p.eventTsMs ?? timeSec * 1000,
          p.recvTsMs ?? now,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO hiro_points
                (ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, updated_at, event_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    if (stmts.length > 0) await this.exec.batch(stmts);
    return points.length;
  }

  async getHiroSession(ticker: string, sessionDate: string): Promise<StoredHiroPoint[]> {
    const cleanTicker = (ticker || 'SPX').trim().toUpperCase();
    const rows = await this.exec.queryAll<{
      ticker: string;
      session_date: string;
      time_sec: number;
      spot: number;
      hiro_all: number;
      hiro_0dte: number;
      payload_json: string;
      source: string;
      event_ts_ms: number | null;
      recv_ts_ms: number | null;
    }>(
      `SELECT ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, event_ts_ms, recv_ts_ms
       FROM hiro_points
       WHERE ticker = ? AND session_date = ?
       ORDER BY time_sec ASC`,
      [cleanTicker, sessionDate],
    );
    return rows.map((r) => ({
      ticker: r.ticker,
      sessionDate: r.session_date,
      timeSec: Number(r.time_sec),
      spot: Number(r.spot),
      hiroAll: Number(r.hiro_all),
      hiro0dte: Number(r.hiro_0dte),
      payloadJson: r.payload_json,
      source: r.source,
      eventTsMs: r.event_ts_ms !== null ? Number(r.event_ts_ms) : null,
      recvTsMs: r.recv_ts_ms !== null ? Number(r.recv_ts_ms) : null,
    }));
  }

  async listHiroDates(ticker: string, limit = 60): Promise<HiroHistoryDateInfo[]> {
    const cleanTicker = (ticker || 'SPX').trim().toUpperCase();
    const rows = await this.exec.queryAll<{
      session_date: string;
      point_count: number;
      last_time_sec: number;
      source: string;
    }>(
      `SELECT session_date, COUNT(*) AS point_count, MAX(time_sec) AS last_time_sec, MAX(source) AS source
       FROM hiro_points
       WHERE ticker = ?
       GROUP BY session_date
       ORDER BY session_date DESC
       LIMIT ?`,
      [cleanTicker, Math.max(1, Math.min(120, limit))],
    );
    return rows.map((r) => ({
      sessionDate: r.session_date,
      pointCount: Number(r.point_count),
      lastTimeSec: Number(r.last_time_sec),
      source: r.source,
    }));
  }

  async getAccount(username: string): Promise<StoredAccountRecord | null> {
    const rows = await this.exec.queryAll<{
      username: string;
      password_hash: string;
      yehangshe_key_enc: string | null;
      yehangshe_heatmap_key_enc: string | null;
      futu_oauth_enc: string | null;
      settings_json: string | null;
      updated_at: number;
    }>(
      `SELECT username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at
       FROM accounts WHERE username = ? LIMIT 1`,
      [username],
    );
    const r = rows[0];
    if (!r) return null;
    return {
      username: r.username,
      passwordHash: r.password_hash,
      yehangsheKeyEnc: r.yehangshe_key_enc,
      yehangsheHeatmapKeyEnc: r.yehangshe_heatmap_key_enc,
      futuOAuthEnc: r.futu_oauth_enc,
      settingsJson: r.settings_json,
      updatedAt: Number(r.updated_at),
    };
  }

  async listAccountUsernames(): Promise<string[]> {
    const rows = await this.exec.queryAll<{ username: string }>(
      `SELECT username FROM accounts ORDER BY username ASC`,
    );
    return rows.map((r) => r.username);
  }

  async upsertAccount(account: StoredAccountRecord): Promise<void> {
    await this.exec.run(
      `INSERT INTO accounts (username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(username) DO UPDATE SET
         password_hash = excluded.password_hash,
         yehangshe_key_enc = COALESCE(excluded.yehangshe_key_enc, accounts.yehangshe_key_enc),
         yehangshe_heatmap_key_enc = COALESCE(excluded.yehangshe_heatmap_key_enc, accounts.yehangshe_heatmap_key_enc),
         futu_oauth_enc = COALESCE(excluded.futu_oauth_enc, accounts.futu_oauth_enc),
         settings_json = COALESCE(excluded.settings_json, accounts.settings_json),
         updated_at = excluded.updated_at`,
      [
        account.username,
        account.passwordHash,
        account.yehangsheKeyEnc,
        account.yehangsheHeatmapKeyEnc,
        account.futuOAuthEnc,
        account.settingsJson,
        account.updatedAt || Date.now(),
      ],
    );
  }

  async updateAccountCredentials(username: string, patch: AccountCredentialsPatch): Promise<void> {
    const sets: string[] = [];
    const params: unknown[] = [];
    if ('yehangsheKeyEnc' in patch) {
      sets.push('yehangshe_key_enc = ?');
      params.push(patch.yehangsheKeyEnc ?? null);
    }
    if ('yehangsheHeatmapKeyEnc' in patch) {
      sets.push('yehangshe_heatmap_key_enc = ?');
      params.push(patch.yehangsheHeatmapKeyEnc ?? null);
    }
    if ('futuOAuthEnc' in patch) {
      sets.push('futu_oauth_enc = ?');
      params.push(patch.futuOAuthEnc ?? null);
    }
    if ('settingsJson' in patch) {
      sets.push('settings_json = ?');
      params.push(patch.settingsJson ?? null);
    }
    if ('passwordHash' in patch && patch.passwordHash) {
      sets.push('password_hash = ?');
      params.push(patch.passwordHash);
    }
    if (sets.length === 0) return;
    sets.push('updated_at = ?');
    params.push(Date.now());
    params.push(username);
    await this.exec.run(`UPDATE accounts SET ${sets.join(', ')} WHERE username = ?`, params);
  }
}

export function createD1BindingStore(db: D1DatabaseLike, name = 'cloudflare-d1'): MarketStore {
  return new BaseD1MarketStore('cloudflare-d1', `D1 (${name})`, new D1BindingExecutor(db));
}

export function createD1HttpStore(cfg: D1HttpConfig): MarketStore {
  return new BaseD1MarketStore(
    'cloudflare-d1-http',
    `D1 HTTP (${cfg.databaseId.slice(0, 8)}...)`,
    new D1HttpExecutor(cfg),
  );
}

/** Exposes a Cloudflare D1 HTTP API target behind the `D1DatabaseLike` interface for Node archive jobs. */
export function createD1HttpDatabaseLike(cfg: D1HttpConfig): D1DatabaseLike {
  const exec = new D1HttpExecutor(cfg);
  interface BoundHttpStmt extends D1PreparedStatementLike {
    readonly sqlText: string;
    getParams(): unknown[];
  }
  const isBoundHttpStmt = (s: D1PreparedStatementLike): s is BoundHttpStmt =>
    'sqlText' in s && 'getParams' in s;

  return {
    prepare(sql: string): D1PreparedStatementLike {
      let bound: unknown[] = [];
      const stmt: BoundHttpStmt = {
        sqlText: sql,
        getParams: () => bound,
        bind(...values: unknown[]) {
          bound = values.map((v) => (v === undefined ? null : v));
          return stmt;
        },
        async all<T = Record<string, unknown>>() {
          const results = await exec.queryAll<T>(sql, bound);
          return { results };
        },
        async first<T = Record<string, unknown>>() {
          const rows = await exec.queryAll<T>(sql, bound);
          return rows[0] ?? null;
        },
        async run() {
          await exec.run(sql, bound);
          return {};
        },
      };
      return stmt;
    },
    async batch(statements: D1PreparedStatementLike[]) {
      const items = statements.map((s) =>
        isBoundHttpStmt(s)
          ? { sql: s.sqlText, params: s.getParams() }
          : null,
      );
      if (items.some((x) => x === null)) {
        const out: unknown[] = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        return out;
      }
      await exec.batch(items as Array<{ sql: string; params: unknown[] }>);
      return items.map(() => ({}));
    },
    async exec(sql: string) {
      await exec.run(sql);
      return {};
    },
  };
}

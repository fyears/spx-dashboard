import { existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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
import { createSqliteD1Adapter } from './sqliteD1Adapter.ts';
import type { D1DatabaseLike } from './d1Store.ts';
import type {
  AccountCredentialsPatch,
  Aligned1mSample,
  BarsRangeOptions,
  LatestBarMeta,
  MarketStore,
  RawBarStatRow,
  StoredAccountRecord,
} from './types.ts';

export class SqliteMarketStore implements MarketStore {
  readonly backendName = 'node:sqlite';
  readonly locationLabel: string;
  private readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath = resolve(process.cwd(), 'data', 'market.db')) {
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
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS instruments (
        symbol TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        asset_class TEXT NOT NULL,
        underlying TEXT,
        extended_time INTEGER NOT NULL DEFAULT 0,
        tick_size REAL NOT NULL DEFAULT 0.01,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS bars (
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
      );

      CREATE INDEX IF NOT EXISTS idx_bars_sym_ktype_date
        ON bars(symbol, ktype, trade_date);

      CREATE INDEX IF NOT EXISTS idx_bars_ktype_updated_at
        ON bars(ktype, updated_at, symbol, trade_date);

      CREATE TABLE IF NOT EXISTS daily_mappings (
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
      );

      CREATE INDEX IF NOT EXISTS idx_daily_mappings_updated_at
        ON daily_mappings(updated_at, index_symbol, trade_date);

      CREATE TABLE IF NOT EXISTS kv_store (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS key_levels (
        symbol TEXT NOT NULL DEFAULT 'US..SPX',
        trade_date TEXT NOT NULL,
        price REAL NOT NULL,
        role TEXT NOT NULL,
        strength TEXT,
        direction TEXT NOT NULL,
        kind TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (symbol, trade_date, price)
      );

      CREATE INDEX IF NOT EXISTS idx_key_levels_sym_date
        ON key_levels(symbol, trade_date);

      CREATE INDEX IF NOT EXISTS idx_key_levels_updated_at
        ON key_levels(updated_at, symbol, trade_date);

      CREATE TABLE IF NOT EXISTS atm_straddle_1m (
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
      );

      CREATE INDEX IF NOT EXISTS idx_atm_straddle_lookup
        ON atm_straddle_1m(ticker, session_date, time_sec);

      CREATE INDEX IF NOT EXISTS idx_atm_straddle_updated_at
        ON atm_straddle_1m(updated_at, ticker, session_date);

      CREATE TABLE IF NOT EXISTS skewbot_points (
        session_date TEXT NOT NULL,
        front_expiry TEXT NOT NULL,
        time_sec INTEGER NOT NULL,
        spot REAL NOT NULL,
        payload_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        event_ts_ms INTEGER,
        recv_ts_ms INTEGER,
        PRIMARY KEY (session_date, front_expiry, time_sec)
      );

      CREATE INDEX IF NOT EXISTS idx_skewbot_points_date
        ON skewbot_points(session_date, time_sec);

      CREATE INDEX IF NOT EXISTS idx_skewbot_points_updated_at
        ON skewbot_points(updated_at, session_date);

      CREATE TABLE IF NOT EXISTS hiro_points (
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
      );

      CREATE INDEX IF NOT EXISTS idx_hiro_points_lookup
        ON hiro_points(ticker, session_date, time_sec);

      CREATE INDEX IF NOT EXISTS idx_hiro_points_updated_at
        ON hiro_points(updated_at, ticker, session_date);

      CREATE TABLE IF NOT EXISTS accounts (
        username TEXT PRIMARY KEY,
        password_hash TEXT NOT NULL,
        yehangshe_key_enc TEXT,
        yehangshe_heatmap_key_enc TEXT,
        futu_oauth_enc TEXT,
        settings_json TEXT,
        updated_at INTEGER NOT NULL
      );
    `);

    this.ensureColumns('bars', [['recv_ts_ms', 'INTEGER']]);
    this.ensureColumns('atm_straddle_1m', [
      ['event_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);
    this.ensureColumns('skewbot_points', [
      ['event_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);
    this.ensureColumns('hiro_points', [
      ['event_ts_ms', 'INTEGER'],
      ['recv_ts_ms', 'INTEGER'],
    ]);

    const seedStmt = this.db.prepare(`
      INSERT OR IGNORE INTO instruments (symbol, name, asset_class, underlying, extended_time, tick_size, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const now = Date.now();
    for (const inst of DEFAULT_INSTRUMENTS) {
      seedStmt.run(
        inst.symbol,
        inst.name,
        inst.assetClass,
        inst.underlying,
        inst.extendedTime,
        inst.tickSize,
        now,
      );
    }

    // Ensure SPY & QQQ use Futu's real extended_time=1 enum and purge any legacy synthetic/tick rows
    this.db.exec(`
      UPDATE instruments SET extended_time = 1 WHERE symbol IN ('US.SPY', 'US.QQQ');
      DELETE FROM bars WHERE source IN ('live-tick', 'es-synth', 'spy-synth', 'synthetic');
    `);
  }

  private ensureColumns(table: string, cols: ReadonlyArray<readonly [string, string]>): void {
    const existing = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    const names = new Set(existing.map((c) => c.name));
    for (const [col, colType] of cols) {
      if (!names.has(col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${colType};`);
      }
    }
  }

  async registerInstrument(inst: StorageInstrument): Promise<void> {
    this.db
      .prepare(`
        INSERT OR REPLACE INTO instruments (symbol, name, asset_class, underlying, extended_time, tick_size, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        inst.symbol,
        inst.name,
        inst.assetClass,
        inst.underlying,
        inst.extendedTime,
        inst.tickSize,
        Date.now(),
      );
  }

  async listInstruments(): Promise<StorageInstrument[]> {
    const rows = this.db
      .prepare(
        'SELECT symbol, name, asset_class, underlying, extended_time, tick_size FROM instruments ORDER BY created_at ASC, symbol ASC',
      )
      .all() as Array<{
      symbol: string;
      name: string;
      asset_class: StorageInstrument['assetClass'];
      underlying: string | null;
      extended_time: number;
      tick_size: number;
    }>;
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
    // Strictly refuse synthesized/fitted bars — SQLite stores ONLY real official bars
    const realBars = bars.filter((b) => !b.synthetic && b.source !== 'es-synth' && b.source !== 'spy-synth');
    if (realBars.length === 0) return 0;

    const isIndex = symbol.startsWith('US..');
    const curRank = `CASE WHEN bars.source LIKE '%-partial' THEN 1 WHEN bars.source LIKE '%-ws-1m' THEN 2 ELSE 3 END`;
    const incRank = `CASE WHEN excluded.source LIKE '%-partial' THEN 1 WHEN excluded.source LIKE '%-ws-1m' THEN 2 ELSE 3 END`;
    const stmt = this.db.prepare(`
      INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
        END
    `);
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const b of realBars) {
        const tradeDate = computeTradeDate(b.time, !isIndex && ktype === 1);
        stmt.run(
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
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return realBars.length;
  }

  async findZeroVolumeDates(symbol: string, ktype: number, limit = 15): Promise<string[]> {
    const rows = this.db
      .prepare(
        `SELECT trade_date
         FROM bars
         WHERE symbol = ? AND ktype = ?
         GROUP BY trade_date
         HAVING COALESCE(SUM(volume), 0) = 0
         ORDER BY trade_date DESC
         LIMIT ?`,
      )
      .all(symbol, ktype, limit) as Array<{ trade_date: string }>;
    return rows.map((r) => r.trade_date);
  }

  async getLatestBarMeta(symbol: string, ktype: number): Promise<LatestBarMeta | null> {
    const row = this.db
      .prepare(
        `SELECT time_sec, source
         FROM bars
         WHERE symbol = ? AND ktype = ?
         ORDER BY time_sec DESC
         LIMIT 1`,
      )
      .get(symbol, ktype) as { time_sec: number; source: string } | undefined;
    if (!row) return null;
    return {
      time: row.time_sec,
      source: row.source,
      isPartial: row.source.endsWith('-partial'),
    };
  }

  async getLatestBars(symbol: string, ktype: number, limit = 1500): Promise<CandleBar[]> {
    const rows = this.db
      .prepare(
        `SELECT time_sec, open, high, low, close, volume
         FROM bars
         WHERE symbol = ? AND ktype = ?
         ORDER BY time_sec DESC
         LIMIT ?`,
      )
      .all(symbol, ktype, limit) as Array<{
      time_sec: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>;
    return rows.reverse().map((r) => ({
      time: r.time_sec,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
    }));
  }

  async getBarsBefore(
    symbol: string,
    ktype: number,
    beforeSec: number,
    limit = 360,
  ): Promise<CandleBar[]> {
    const rows = this.db
      .prepare(
        `SELECT time_sec, open, high, low, close, volume
         FROM bars
         WHERE symbol = ? AND ktype = ? AND time_sec < ?
         ORDER BY time_sec DESC
         LIMIT ?`,
      )
      .all(symbol, ktype, beforeSec, limit) as Array<{
      time_sec: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>;
    return rows.reverse().map((r) => ({
      time: r.time_sec,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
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

    const rows = this.db
      .prepare(
        `SELECT time_sec, trade_date, open, high, low, close, volume
         FROM bars
         WHERE ${clauses.join(' AND ')}
         ORDER BY time_sec ASC
         LIMIT ?`,
      )
      .all(...params) as Array<{
      time_sec: number;
      trade_date: string;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
    }>;
    return rows.map((r) => ({
      time: r.time_sec,
      tradeDate: r.trade_date,
      open: r.open,
      high: r.high,
      low: r.low,
      close: r.close,
      volume: r.volume,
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
    const stmt = this.db.prepare(`
      INSERT INTO daily_mappings (index_symbol, trade_date, future_symbol, etf_symbol, basis, ratio, basis_source, ratio_source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(index_symbol, trade_date) DO UPDATE SET
        basis = excluded.basis,
        ratio = excluded.ratio,
        basis_source = excluded.basis_source,
        ratio_source = excluded.ratio_source,
        updated_at = excluded.updated_at
    `);
    const now = Date.now();
    this.db.exec('BEGIN');
    try {
      for (const mapping of mappings) {
        stmt.run(
          indexSymbol,
          mapping.date,
          futureSymbol,
          etfSymbol,
          mapping.basis,
          mapping.ratio,
          mapping.basisSource,
          mapping.ratioSource,
          now,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  async findUnaligned1mDates(
    indexSymbol: string,
    futureSymbol: string,
    etfSymbol: string,
  ): Promise<string[]> {
    const rows = this.db
      .prepare(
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
      )
      .all(indexSymbol, futureSymbol, etfSymbol) as Array<{ trade_date: string }>;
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
      const rows = this.db
        .prepare(
          `SELECT s.trade_date, s.time_sec, s.close AS idx_close, e.close AS fut_close, t.close AS etf_close
           FROM bars s
           LEFT JOIN bars e ON e.symbol = ? AND e.ktype = 1 AND e.time_sec = s.time_sec
           LEFT JOIN bars t ON t.symbol = ? AND t.ktype = 1 AND t.time_sec = s.time_sec
           WHERE s.symbol = ? AND s.ktype = 1 ${dateFilter}
           ORDER BY s.time_sec ASC`,
        )
        .all(...(params as string[])) as Array<{
        trade_date: string;
        time_sec: number;
        idx_close: number;
        fut_close: number | null;
        etf_close: number | null;
      }>;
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
    const rows = this.db
      .prepare(
        `SELECT trade_date, basis, ratio, basis_source, ratio_source
         FROM daily_mappings
         WHERE index_symbol = ?
         ORDER BY trade_date ASC`,
      )
      .all(indexSymbol) as Array<{
      trade_date: string;
      basis: number | null;
      ratio: number | null;
      basis_source: DailyMapping['basisSource'];
      ratio_source: DailyMapping['ratioSource'];
    }>;
    const out: Record<string, DailyMapping> = {};
    for (const r of rows) {
      out[r.trade_date] = {
        date: r.trade_date,
        basis: r.basis,
        ratio: r.ratio,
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
    const rows = this.db
      .prepare(STORAGE_STATS_BY_SYMBOL_SQL)
      .all() as unknown as RawBarStatRow[];
    const stats = mergeStorageSymbolStats(instruments, rows);

    let dbSizeBytes = 0;
    try {
      dbSizeBytes = statSync(this.dbPath).size;
      const walPath = `${this.dbPath}-wal`;
      if (existsSync(walPath)) {
        dbSizeBytes += statSync(walPath).size;
      }
    } catch {
      dbSizeBytes = 0;
    }

    return {
      dbPath: this.dbPath,
      dbSizeBytes,
      backfillRunning,
      backfillProgress,
      instruments: stats,
    };
  }

  async getKv(key: string): Promise<string | null> {
    const row = this.db.prepare('SELECT value FROM kv_store WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value ?? null;
  }

  async setKv(key: string, value: string): Promise<void> {
    this.db
      .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
      .run(key, value, Date.now());
  }

  async deleteKv(key: string): Promise<void> {
    this.db.prepare('DELETE FROM kv_store WHERE key = ?').run(key);
  }

  async listKeyLevels(
    symbol: string,
    opts?: { startDate?: string; endDate?: string },
  ): Promise<StoredKeyLevel[]> {
    const clauses = ['symbol = ?'];
    const params: string[] = [symbol];
    if (opts?.startDate) {
      clauses.push('trade_date >= ?');
      params.push(opts.startDate);
    }
    if (opts?.endDate) {
      clauses.push('trade_date <= ?');
      params.push(opts.endDate);
    }
    const rows = this.db
      .prepare(
        `SELECT symbol, trade_date, price, role, strength, direction, kind
         FROM key_levels
         WHERE ${clauses.join(' AND ')}
         ORDER BY trade_date DESC, price DESC`,
      )
      .all(...params) as Array<{
      symbol: string;
      trade_date: string;
      price: number;
      role: string;
      strength: string | null;
      direction: StoredKeyLevel['direction'];
      kind: StoredKeyLevel['kind'];
    }>;
    return rows.map((r) => ({
      symbol: r.symbol,
      tradeDate: r.trade_date,
      price: r.price,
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

    this.db.exec('BEGIN');
    try {
      if (mode === 'replace') {
        this.db.prepare('DELETE FROM key_levels WHERE symbol = ?').run(symbol);
      } else if (dates.length > 0) {
        const delStmt = this.db.prepare(
          'DELETE FROM key_levels WHERE symbol = ? AND trade_date = ?',
        );
        for (const d of dates) {
          delStmt.run(symbol, d);
        }
      }

      const insStmt = this.db.prepare(`
        INSERT OR REPLACE INTO key_levels
          (symbol, trade_date, price, role, strength, direction, kind, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const lv of levels) {
        insStmt.run(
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
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return { inserted: levels.length, dateCount: dates.length };
  }

  async deleteKeyLevels(symbol: string, tradeDate?: string): Promise<number> {
    if (tradeDate) {
      const res = this.db
        .prepare('DELETE FROM key_levels WHERE symbol = ? AND trade_date = ?')
        .run(symbol, tradeDate);
      return Number(res.changes ?? 0);
    }
    const res = this.db.prepare('DELETE FROM key_levels WHERE symbol = ?').run(symbol);
    return Number(res.changes ?? 0);
  }

  async upsertStraddlePoints(points: readonly AtmStraddlePoint[]): Promise<number> {
    if (points.length === 0) return 0;
    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO atm_straddle_1m
        (ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, updated_at, event_ts_ms, recv_ts_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec('BEGIN');
    try {
      for (const p of points) {
        const timeSec = Math.floor(p.timeSec);
        stmt.run(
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
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return points.length;
  }

  async getStraddleRange(
    ticker: StraddleTicker,
    fromSec: number,
    toSec: number,
  ): Promise<AtmStraddlePoint[]> {
    const rows = this.db
      .prepare(
        `SELECT ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, event_ts_ms, recv_ts_ms
         FROM atm_straddle_1m
         WHERE ticker = ? AND time_sec >= ? AND time_sec <= ?
         ORDER BY time_sec ASC`,
      )
      .all(ticker, Math.floor(fromSec), Math.ceil(toSec)) as Array<{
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
    }>;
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
    const stmt = this.db.prepare(`
      INSERT INTO skewbot_points (session_date, front_expiry, time_sec, spot, payload_json, updated_at, event_ts_ms, recv_ts_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_date, front_expiry, time_sec) DO UPDATE SET
        spot = excluded.spot,
        payload_json = excluded.payload_json,
        updated_at = excluded.updated_at,
        event_ts_ms = excluded.event_ts_ms,
        recv_ts_ms = COALESCE(excluded.recv_ts_ms, skewbot_points.recv_ts_ms)
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of points) {
        const timeSec = Math.floor(p.timeSec);
        stmt.run(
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
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return points.length;
  }

  async getSkewbotSession(
    sessionDate: string,
    frontExpiry?: string,
  ): Promise<{ frontExpiry: string; points: StoredSkewbotPoint[] }> {
    let targetFront = frontExpiry?.trim() ?? '';
    if (!targetFront) {
      const latest = this.db
        .prepare(
          `SELECT front_expiry FROM skewbot_points WHERE session_date = ? ORDER BY time_sec DESC LIMIT 1`,
        )
        .get(sessionDate) as { front_expiry?: string } | undefined;
      targetFront = latest?.front_expiry ?? '';
    }
    if (!targetFront) return { frontExpiry: '', points: [] };
    const rows = this.db
      .prepare(
        `SELECT session_date, front_expiry, time_sec, spot, payload_json, event_ts_ms, recv_ts_ms
         FROM skewbot_points
         WHERE session_date = ? AND front_expiry = ?
         ORDER BY time_sec ASC`,
      )
      .all(sessionDate, targetFront) as Array<{
      session_date: string;
      front_expiry: string;
      time_sec: number;
      spot: number;
      payload_json: string;
      event_ts_ms: number | null;
      recv_ts_ms: number | null;
    }>;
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
    const rows = this.db
      .prepare(
        `SELECT session_date, MAX(front_expiry) AS front_expiry, COUNT(*) AS point_count, MAX(time_sec) AS last_time_sec
         FROM skewbot_points
         GROUP BY session_date
         ORDER BY session_date DESC
         LIMIT ?`,
      )
      .all(Math.max(1, Math.min(90, limit))) as Array<{
      session_date: string;
      front_expiry: string;
      point_count: number;
      last_time_sec: number;
    }>;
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
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO hiro_points
        (ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, updated_at, event_ts_ms, recv_ts_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const p of points) {
        const timeSec = Math.floor(p.timeSec);
        const ticker = (p.ticker || 'SPX').trim().toUpperCase();
        stmt.run(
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
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return points.length;
  }

  async getHiroSession(ticker: string, sessionDate: string): Promise<StoredHiroPoint[]> {
    const cleanTicker = (ticker || 'SPX').trim().toUpperCase();
    const rows = this.db
      .prepare(
        `SELECT ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, event_ts_ms, recv_ts_ms
         FROM hiro_points
         WHERE ticker = ? AND session_date = ?
         ORDER BY time_sec ASC`,
      )
      .all(cleanTicker, sessionDate) as Array<{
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
    }>;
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
    const rows = this.db
      .prepare(
        `SELECT session_date, COUNT(*) AS point_count, MAX(time_sec) AS last_time_sec, MAX(source) AS source
         FROM hiro_points
         WHERE ticker = ?
         GROUP BY session_date
         ORDER BY session_date DESC
         LIMIT ?`,
      )
      .all(cleanTicker, Math.max(1, Math.min(120, limit))) as Array<{
      session_date: string;
      point_count: number;
      last_time_sec: number;
      source: string;
    }>;
    return rows.map((r) => ({
      sessionDate: r.session_date,
      pointCount: Number(r.point_count),
      lastTimeSec: Number(r.last_time_sec),
      source: r.source,
    }));
  }

  async getAccount(username: string): Promise<StoredAccountRecord | null> {
    const row = this.db
      .prepare(
        `SELECT username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at
         FROM accounts WHERE username = ? LIMIT 1`,
      )
      .get(username) as
      | {
          username: string;
          password_hash: string;
          yehangshe_key_enc: string | null;
          yehangshe_heatmap_key_enc: string | null;
          futu_oauth_enc: string | null;
          settings_json: string | null;
          updated_at: number;
        }
      | undefined;
    if (!row) return null;
    return {
      username: row.username,
      passwordHash: row.password_hash,
      yehangsheKeyEnc: row.yehangshe_key_enc,
      yehangsheHeatmapKeyEnc: row.yehangshe_heatmap_key_enc,
      futuOAuthEnc: row.futu_oauth_enc,
      settingsJson: row.settings_json,
      updatedAt: Number(row.updated_at),
    };
  }

  async listAccountUsernames(): Promise<string[]> {
    const rows = this.db
      .prepare(`SELECT username FROM accounts ORDER BY username ASC`)
      .all() as Array<{ username: string }>;
    return rows.map((r) => r.username);
  }

  async upsertAccount(account: StoredAccountRecord): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO accounts (username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(username) DO UPDATE SET
           password_hash = excluded.password_hash,
           yehangshe_key_enc = COALESCE(excluded.yehangshe_key_enc, accounts.yehangshe_key_enc),
           yehangshe_heatmap_key_enc = COALESCE(excluded.yehangshe_heatmap_key_enc, accounts.yehangshe_heatmap_key_enc),
           futu_oauth_enc = COALESCE(excluded.futu_oauth_enc, accounts.futu_oauth_enc),
           settings_json = COALESCE(excluded.settings_json, accounts.settings_json),
           updated_at = excluded.updated_at`,
      )
      .run(
        account.username,
        account.passwordHash,
        account.yehangsheKeyEnc,
        account.yehangsheHeatmapKeyEnc,
        account.futuOAuthEnc,
        account.settingsJson,
        account.updatedAt || Date.now(),
      );
  }

  async updateAccountCredentials(username: string, patch: AccountCredentialsPatch): Promise<void> {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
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
    this.db.prepare(`UPDATE accounts SET ${sets.join(', ')} WHERE username = ?`).run(...params);
  }

  getD1Adapter(): D1DatabaseLike {
    return createSqliteD1Adapter(this.db);
  }
}

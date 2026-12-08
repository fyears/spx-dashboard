import type {
  AtmStraddlePoint,
  CandleBar,
  DailyMapping,
  HiroHistoryDateInfo,
  SkewbotHistoryDateInfo,
  StorageInstrument,
  StorageStatsResponse,
  StorageSymbolStat,
  StoredHiroPoint,
  StoredKeyLevel,
  StoredSkewbotPoint,
  StraddleTicker,
} from '../../shared/types.ts';

/**
 * Futu `extended_time` enum (verified live against webapi.futunn.com):
 * - 0: regular session only
 * - 1: full extended hours (pre-market + regular + after-hours + overnight)
 */
export const DEFAULT_INSTRUMENTS: StorageInstrument[] = [
  {
    symbol: 'US..SPX',
    name: 'S&P 500 Index',
    assetClass: 'index',
    underlying: null,
    extendedTime: 0,
    tickSize: 0.01,
  },
  {
    symbol: 'US.ESmain',
    name: 'E-mini S&P 500 Futures',
    assetClass: 'future',
    underlying: 'US..SPX',
    extendedTime: 0,
    tickSize: 0.25,
  },
  {
    symbol: 'US.SPY',
    name: 'SPDR S&P 500 ETF',
    assetClass: 'etf',
    underlying: 'US..SPX',
    extendedTime: 1,
    tickSize: 0.01,
  },
  {
    symbol: 'US..NDX',
    name: 'Nasdaq-100 Index',
    assetClass: 'index',
    underlying: null,
    extendedTime: 0,
    tickSize: 0.01,
  },
  {
    symbol: 'US.NQmain',
    name: 'E-mini Nasdaq-100 Futures',
    assetClass: 'future',
    underlying: 'US..NDX',
    extendedTime: 0,
    tickSize: 0.25,
  },
  {
    symbol: 'US.QQQ',
    name: 'Invesco QQQ Trust ETF',
    assetClass: 'etf',
    underlying: 'US..NDX',
    extendedTime: 1,
    tickSize: 0.01,
  },
];

export const STORAGE_STATS_BY_SYMBOL_SQL = `
  SELECT
    symbol,
    SUM(CASE WHEN ktype = 1 THEN 1 ELSE 0 END) AS c1m,
    SUM(CASE WHEN ktype = 2 THEN 1 ELSE 0 END) AS c1d,
    MIN(CASE WHEN ktype = 1 THEN time_sec ELSE NULL END) AS min1m,
    MAX(CASE WHEN ktype = 1 THEN time_sec ELSE NULL END) AS max1m
  FROM bars
  GROUP BY symbol
`;

export interface RawBarStatRow {
  symbol: string;
  c1m: number | null;
  c1d: number | null;
  min1m: number | null;
  max1m: number | null;
}

export function buildFallbackInstrument(symbol: string): StorageInstrument {
  const isIndex = symbol.startsWith('US..');
  const cleanName = symbol.replace(/^US\.\.?/, '') || symbol;
  return {
    symbol,
    name: cleanName,
    assetClass: isIndex ? 'index' : 'stock',
    underlying: null,
    extendedTime: isIndex ? 0 : 1,
    tickSize: 0.01,
  };
}

export function mergeStorageSymbolStats(
  instruments: readonly StorageInstrument[],
  rows: readonly RawBarStatRow[],
): StorageSymbolStat[] {
  const bySym = new Map(rows.map((r) => [r.symbol, r]));
  const seen = new Set<string>();
  const stats: StorageSymbolStat[] = [];

  for (const inst of instruments) {
    seen.add(inst.symbol);
    const row = bySym.get(inst.symbol);
    stats.push({
      ...inst,
      bar1mCount: Number(row?.c1m ?? 0),
      bar1dCount: Number(row?.c1d ?? 0),
      earliest1mSec: row?.min1m ? Number(row.min1m) : null,
      latest1mSec: row?.max1m ? Number(row.max1m) : null,
    });
  }

  const extraRows = rows
    .filter((r) => !seen.has(r.symbol))
    .sort((a, b) => a.symbol.localeCompare(b.symbol));
  for (const row of extraRows) {
    stats.push({
      ...buildFallbackInstrument(row.symbol),
      bar1mCount: Number(row.c1m ?? 0),
      bar1dCount: Number(row.c1d ?? 0),
      earliest1mSec: row.min1m ? Number(row.min1m) : null,
      latest1mSec: row.max1m ? Number(row.max1m) : null,
    });
  }

  return stats;
}

const etDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function computeTradeDate(timeSec: number, shiftGlobex = true): string {
  const shiftedMs = (shiftGlobex ? timeSec + 6 * 3600 : timeSec) * 1000;
  const dateStr = etDateFmt.format(new Date(shiftedMs));
  if (shiftGlobex) {
    const [y, m, d] = dateStr.split('-').map(Number);
    if (y && m && d) {
      const dt = new Date(Date.UTC(y, m - 1, d));
      if (dt.getUTCDay() === 6) {
        dt.setUTCDate(dt.getUTCDate() - 1);
        return dt.toISOString().slice(0, 10);
      }
    }
  }
  return dateStr;
}

export interface Aligned1mSample {
  tradeDate: string;
  timeSec: number;
  idxClose: number;
  futClose: number | null;
  etfClose: number | null;
}

export interface BarsRangeOptions {
  startDate?: string;
  endDate?: string;
  startSec?: number;
  endSec?: number;
  limit?: number;
}

export interface LatestBarMeta {
  time: number;
  source: string;
  isPartial: boolean;
}

export interface StoredAccountRecord {
  username: string;
  passwordHash: string;
  yehangsheKeyEnc: string | null;
  yehangsheHeatmapKeyEnc: string | null;
  futuOAuthEnc: string | null;
  settingsJson: string | null;
  updatedAt: number;
}

export interface AccountCredentialsPatch {
  yehangsheKeyEnc?: string | null;
  yehangsheHeatmapKeyEnc?: string | null;
  futuOAuthEnc?: string | null;
  settingsJson?: string | null;
  passwordHash?: string;
}

/**
 * Runtime-agnostic async MarketStore interface.
 * Implemented by:
 * - SqliteMarketStore (local / VPS Node 26 `node:sqlite`)
 * - D1BindingStore (Cloudflare Workers native `env.DB`)
 * - D1HttpStore (VPS Node + remote Cloudflare D1 REST API)
 *
 * INVARIANT: `upsertBars` strictly persists REAL official exchange bars or live WS bars (filters out synthetic bars).
 */
export interface MarketStore {
  readonly backendName: string;
  readonly locationLabel: string;

  init(): Promise<void>;
  listInstruments(): Promise<StorageInstrument[]>;
  registerInstrument(inst: StorageInstrument): Promise<void>;
  upsertBars(symbol: string, ktype: number, bars: readonly CandleBar[], source?: string): Promise<number>;
  getLatestBarMeta(symbol: string, ktype: number): Promise<LatestBarMeta | null>;
  getLatestBars(symbol: string, ktype: number, limit?: number): Promise<CandleBar[]>;
  getBarsBefore(symbol: string, ktype: number, beforeSec: number, limit?: number): Promise<CandleBar[]>;
  getBarsRange(
    symbol: string,
    ktype: number,
    opts?: BarsRangeOptions,
  ): Promise<Array<CandleBar & { tradeDate: string }>>;
  findZeroVolumeDates(symbol: string, ktype: number, limit?: number): Promise<string[]>;
  upsertDailyMapping(
    indexSymbol: string,
    mapping: DailyMapping,
    futureSymbol?: string,
    etfSymbol?: string,
  ): Promise<void>;
  upsertDailyMappings(
    indexSymbol: string,
    mappings: readonly DailyMapping[],
    futureSymbol?: string,
    etfSymbol?: string,
  ): Promise<void>;
  getAllDailyMappings(indexSymbol: string): Promise<Record<string, DailyMapping>>;
  findUnaligned1mDates(
    indexSymbol: string,
    futureSymbol: string,
    etfSymbol: string,
  ): Promise<string[]>;
  getAligned1mDailySamples(
    indexSymbol: string,
    futureSymbol: string,
    etfSymbol: string,
    onlyDates?: readonly string[],
  ): Promise<Aligned1mSample[]>;
  getStats(backfillRunning: boolean, backfillProgress: string | null): Promise<StorageStatsResponse>;

  getKv(key: string): Promise<string | null>;
  setKv(key: string, value: string): Promise<void>;
  deleteKv(key: string): Promise<void>;

  listKeyLevels(
    symbol: string,
    opts?: { startDate?: string; endDate?: string },
  ): Promise<StoredKeyLevel[]>;
  saveKeyLevels(
    symbol: string,
    levels: readonly StoredKeyLevel[],
    mode: 'merge' | 'replace',
  ): Promise<{ inserted: number; dateCount: number }>;
  deleteKeyLevels(symbol: string, tradeDate?: string): Promise<number>;

  upsertStraddlePoints(points: readonly AtmStraddlePoint[]): Promise<number>;
  getStraddleRange(
    ticker: StraddleTicker,
    fromSec: number,
    toSec: number,
  ): Promise<AtmStraddlePoint[]>;

  upsertSkewbotPoints(points: readonly StoredSkewbotPoint[]): Promise<number>;
  getSkewbotSession(
    sessionDate: string,
    frontExpiry?: string,
  ): Promise<{ frontExpiry: string; points: StoredSkewbotPoint[] }>;
  listSkewbotDates(limit?: number): Promise<SkewbotHistoryDateInfo[]>;

  upsertHiroPoints(points: readonly StoredHiroPoint[]): Promise<number>;
  getHiroSession(ticker: string, sessionDate: string): Promise<StoredHiroPoint[]>;
  listHiroDates(ticker: string, limit?: number): Promise<HiroHistoryDateInfo[]>;

  getAccount(username: string): Promise<StoredAccountRecord | null>;
  listAccountUsernames(): Promise<string[]>;
  upsertAccount(account: StoredAccountRecord): Promise<void>;
  updateAccountCredentials(username: string, patch: AccountCredentialsPatch): Promise<void>;
}

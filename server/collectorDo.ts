import {
  calculate_flow_pulse,
  type FlowGeneration,
  type FlowPulseResult,
  type FlowStrikeRecord,
} from '../shared/flowPulse/index.ts';
import {
  HiroAccumulator,
  isSpxFlowSessionEtTimestamp,
  type HiroNbboSample,
  type HiroSeriesPoint,
} from '../shared/hiroMath.ts';
import {
  bsPrice,
  computeSkewbotFrame,
  createEmptySessionState,
  expiryToYears,
  solveImpliedVol,
  type SkewbotComputedFrame,
  type SkewbotFlowStrikeSample,
  type SkewbotFlowTradeSample,
  type SkewbotFlowWindowInput,
  type SkewbotSessionState,
} from '../shared/skewbotMath.ts';
import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  isStockSymbol,
  normalizeStockTicker,
  type AtmStraddlePoint,
  type CandleBar,
  type ChartSymbol,
  type CollectorFutuRestSyncStatus,
  type CollectorStatusResponse,
  type CollectorWsStatus,
  type HeatmapBucketRecord,
  type HeatmapTicker,
  type OpeningDealerGexRecord,
  type SkewbotOptionContract,
  type SkewbotSpxSnapshotResponse,
  type StoredHiroPoint,
  type StoredSkewbotPoint,
} from '../shared/types.ts';
import { WsBarAggregator, isUsRegularTradingHour } from '../shared/wsBarAggregator.ts';
import { decryptSecret, encryptSecret } from './accountCrypto.ts';
import { normalizeWatchlist } from './apiCore.ts';
import {
  buildSpxw0dteContracts,
  computeNextCollectorWakeMs,
  getEtClockSnapshot,
  getUsMarketWindowState,
  isCmeFuturesSyncWindow,
  isFutuEodSyncWindow,
  isFutuIndexSyncWindow,
  isFutuOvernightStocksSyncWindow,
  parseOccContract,
  resolveCollectorFutuWsMode,
  type CollectorFutuWsMode,
  type EtClockSnapshot,
  type UsMarketWindowState,
} from './marketSchedule.ts';
import {
  createFutuCollectorSyncCursor,
  syncFutuEodDailyAndMappings,
  syncFutuIntradayBars,
  syncFutuOvernightStocks,
} from './futuCollectorSync.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import {
  FutuOAuthManager,
  type FutuOAuthRefreshBrokerResult,
  type OAuthTokenPersistence,
  type StoredOAuthData,
} from './oauth.ts';
import {
  sanitizeArchiveTicker,
  writeArchiveBatch,
  type ArchiveStreamName,
  type BiTemporalArchiveEntry,
  type R2BucketLike,
} from './r2Archive.ts';
import { createD1BindingStore, type D1DatabaseLike } from './store/d1Store.ts';
import { createD1BindingHeatmapStore } from './store/heatmapD1Store.ts';
import { computeTradingDaysDte } from './store/heatmapTypes.ts';
import {
  buildFallbackInstrument,
  type MarketStore,
  type StoredAccountRecord,
} from './store/types.ts';
import { classifyGammaRegime, formatEtDate, YehangsheRestClient } from './yehangsheRest.ts';

export interface CollectorDoEnv {
  DB: D1DatabaseLike;
  HEATMAP_DB?: D1DatabaseLike;
  ARCHIVE_R2?: R2BucketLike;
  ACCOUNT_SECRET?: string;
  SITE_PASSWORD?: string;
  COLLECTOR_ACCOUNT?: string;
}

interface CfWebSocket {
  accept(): void;
  send(data: string | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, listener: (ev: unknown) => void): void;
  serializeAttachment?(data: unknown): void;
  deserializeAttachment?(): unknown;
}

interface DurableObjectStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  setAlarm(scheduledTimeMs: number | Date): Promise<void>;
  getAlarm(): Promise<number | null>;
  deleteAlarm(): Promise<void>;
}

interface DurableObjectStateLike {
  id: { toString(): string };
  storage: DurableObjectStorageLike;
  acceptWebSocket(ws: WebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): WebSocket[];
  setWebSocketAutoResponse?(pair: unknown): void;
  blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T>;
  abort?(reason?: string): void;
}

interface NbboQuote {
  occNoPrefix: string;
  expiry: string;
  right: 'CALL' | 'PUT';
  strike: number;
  bid: number;
  ask: number;
  mid: number;
  bidSize: number;
  askSize: number;
  eventTsMs: number;
  recvTsMs: number;
  spotAtRecv?: number;
}

interface FlowRecentEvent {
  aggregateId?: string;
  strike: number;
  right: 'CALL' | 'PUT';
  buyUsd: number;
  sellUsd: number;
  size: number;
  ivDecimal: number | null;
  eventTsMs: number;
  recvTsMs: number;
}

interface SeenSpx0dteFlowAgg {
  contractKey: string;
  buyUsd: number;
  sellUsd: number;
  buyVol: number;
  sellVol: number;
  contracts: number;
  printCount: number;
  recvTsMs: number;
}

interface TickerArchiveQueue {
  entries: BiTemporalArchiveEntry[];
  bytes: number;
}

interface CumFlowStrikeState {
  strike: number;
  right: 'C' | 'P';
  cumBuyUsd: number;
  cumSellUsd: number;
  cumBuyVol: number;
  cumSellVol: number;
  askSweep: boolean;
  bidSweep: boolean;
}

export const COLLECTOR_DAILY_STATS_HISTORY_KV_KEY = 'collector_daily_stats_history_v1';

interface DailyCollectorStats {
  date: string;
  activeSec: number;
  estEgressBytes: number;
  flowEgressBytes: number;
  d1RowsWritten: number;
  r2Puts: number;
  r2BytesWritten: number;
  nbboRowsArchived: number;
  flowRowsArchived: number;
  tickRowsArchived: number;
  futuBarsWritten: number;
  heatmapCreditsUsed: number;
  r2DroppedEntries: number;
  capTrippedReason: string | null;
}

const DAILY_LIMITS = {
  activeSecLimit: 90_000,
  estEgressLimitBytes: 0, // Observational telemetry only; upstream /v1/stream 20 GB/day compressed quota is enforced authoritatively via code 4009
  d1RowsLimit: 300_000,
  r2PutsLimit: 40_000,
} as const;

const VALID_CHANNELS = new Set(['ticks', 'skewbot', 'flow', 'hiro', 'heatmap', 'straddle', 'status']);
const FUTU_WS_HTTP = 'https://webapi-quote.futunn.com/ws';
const FUTU_WS_ENDPOINT = 'wss://webapi-quote.futunn.com/ws';
const FUTU_RTH_INDEX_SYMBOLS: readonly ChartSymbol[] = ['US..SPX', 'US..NDX'];
const YEHANGSHE_STREAM_HTTP = 'https://stream.yehangshe.com/v1/stream';
const YEHANGSHE_FLOW_HTTP = 'https://stream.yehangshe.com/v1/flow/stream';
const R2_FLUSH_INTERVAL_MS = 5 * 60_000;
const FUTU_REST_SYNC_INTERVAL_MS = 5 * 60_000;
const R2_RETRY_BACKOFF_MS = 15_000;
const MAX_R2_RETRY_ENTRIES = 100_000;
const MAX_R2_RETRY_BYTES = 16 * 1024 * 1024;
const R2_EARLY_FLUSH_STREAM_ENTRIES = 60_000;
const R2_EARLY_FLUSH_STREAM_BYTES = 10 * 1024 * 1024;
const R2_EARLY_FLUSH_TICKER_ENTRIES = 40_000;
const R2_EARLY_FLUSH_TICKER_BYTES = 3 * 1024 * 1024;
const R2_EARLY_FLUSH_TARGET_STREAM_BYTES = 6 * 1024 * 1024;
const SPX0DTE_FLOW_DEDUPE_TTL_MS = 5 * 60_000;
const SPX0DTE_FLOW_DEDUPE_MAX_ENTRIES = 15_000;
const STOCK_TRADES_UNACKED_RETRY_MS = 15_000;
const STOCK_TRADES_MAX_UNACKED_RETRIES = 2;
const STREAM_SUB_ERROR_BACKOFF_MS = 15_000;
const STOCK_TRADES_SILENT_RTH_MS = 90_000;
const STOCK_TRADES_SILENT_EXT_MS = 180_000;
const STOCK_TRADES_RESUB_GRACE_MS = 60_000;
const STOCK_TRADES_ESCALATED_COOLDOWN_MS = 5 * 60_000;
const LIQUID_STOCK_WATCHDOG_TICKERS = new Set([
  'SPY',
  'QQQ',
  'NVDA',
  'TSLA',
  'AAPL',
  'MSFT',
  'GOOGL',
  'AMZN',
  'META',
]);
const NON_OHLC_SIP_CONDITIONS = new Set([
  'W',
  'P',
  'Z',
  'U',
  '4',
  '7',
  'V',
  'B',
  'G',
  'H',
  'C',
  'N',
  'R',
  'M',
  'Q',
  '6',
  '9',
]);

/**
 * Filters canceled prints and SIP non-OHLC-eligible string sale conditions from Yehangshe
 * `stock-trades` rows (numeric codes like `1` or `115` are normal extended/odd-lot prints).
 */
export function isNonOhlcStockTradeRow(row: Record<string, unknown>): boolean {
  if (row.canceled === true || row.cancelled === true) return true;
  for (const field of [row.conditions, row.sale_conditions, row.trade_conditions]) {
    if (Array.isArray(field)) {
      for (const c of field) {
        if (typeof c === 'string' && NON_OHLC_SIP_CONDITIONS.has(c.trim().toUpperCase())) {
          return true;
        }
      }
    }
  }
  if (typeof row.condition === 'string' && NON_OHLC_SIP_CONDITIONS.has(row.condition.trim().toUpperCase())) {
    return true;
  }
  return false;
}

export const FLOW_CORE_TICKERS = ['SPX', 'SPXW', 'SPXO', 'VIX', 'VIXW', 'SPY', 'QQQ'] as const;
const MAX_FLOW_FILTER_TICKERS = 50;
const FLOW_TICKER_RE = /^[A-Z][A-Z0-9.-]{0,9}$/;

/**
 * Builds the deduplicated `filter.tickers` list for Yehangshe `/v1/flow/stream`
 * (core index/volatility/ETF roots plus account `spotWatchlist`, capped at 50 items).
 */
export function buildYehangsheFlowFilterTickers(spotWatchlist: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const clean = raw.trim().toUpperCase();
    if (!clean || !FLOW_TICKER_RE.test(clean) || seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  for (const core of FLOW_CORE_TICKERS) add(core);
  for (const tk of spotWatchlist) add(tk);
  return out.slice(0, MAX_FLOW_FILTER_TICKERS);
}

/**
 * Builds the Yehangshe `/v1/flow/stream` subscription message using `filter: { tickers }`
 * (without `expirations` or `kind` filters so all expirations and multi-leg packages are archived).
 */
export function buildYehangsheFlowSubscribeMessage(
  spotWatchlist: readonly string[],
  id = 'do-flow',
): {
  type: 'subscribe';
  id: string;
  channel: 'flow';
  filter: { tickers: string[] };
} {
  return {
    type: 'subscribe',
    id,
    channel: 'flow',
    filter: {
      tickers: buildYehangsheFlowFilterTickers(spotWatchlist),
    },
  };
}

/**
 * Expands subscribed filter tickers into the upstream `row.ticker` / OCC root lookup set
 * (e.g. `SPXW` flow rows report `ticker: "SPX"` and `VIXW` rows report `ticker: "VIX"`).
 */
export function buildYehangsheFlowWatchedSet(filterTickers: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const raw of filterTickers) {
    const clean = raw.trim().toUpperCase();
    if (clean) set.add(clean);
  }
  if (set.has('SPXW')) set.add('SPX');
  if (set.has('VIXW')) set.add('VIX');
  return set;
}

export interface ClassifiedYehangsheFlowRow {
  watched: boolean;
  archiveTicker: string;
  occParsed: ReturnType<typeof parseOccContract>;
  entersSpx0dteAnalytics: boolean;
}

/**
 * Classifies an incoming `/v1/flow/stream` row using exact ticker and OCC root matching
 * (avoiding substring matches such as `SPXL`/`SPXS`/`SPXT`/`SPXU`) and gates Skewbot /
 * Flow Pulse accumulation strictly to clean single-leg `SPXW` 0DTE orders.
 */
export function classifyYehangsheFlowRow(
  row: Record<string, unknown>,
  activeDate: string,
  watchedSet: ReadonlySet<string>,
): ClassifiedYehangsheFlowRow {
  const rowTicker = String(row.ticker ?? '').trim().toUpperCase();
  const contractSym = String(row.contract_symbol ?? '').trim().toUpperCase();
  const occParsed = contractSym ? parseOccContract(contractSym) : null;
  const occRoot = occParsed?.root ?? '';

  const watched =
    (rowTicker !== '' && watchedSet.has(rowTicker)) ||
    (occRoot !== '' && watchedSet.has(occRoot));

  let archiveTicker: string;
  if (rowTicker === 'SPX' || rowTicker === 'SPXW' || occRoot === 'SPX' || occRoot === 'SPXW') {
    archiveTicker = 'SPX';
  } else if (rowTicker === 'SPXO' || occRoot === 'SPXO') {
    archiveTicker = 'SPXO';
  } else if (rowTicker === 'VIX' || rowTicker === 'VIXW' || occRoot === 'VIX' || occRoot === 'VIXW') {
    archiveTicker = 'VIX';
  } else {
    archiveTicker = rowTicker || occRoot || 'ALL';
  }

  const isSpxwRoot = occParsed ? occParsed.root === 'SPXW' : rowTicker === 'SPXW';
  const rowExp = String(row.expiration ?? occParsed?.expiry ?? '').trim();
  const kindLower = String(row.kind ?? '').trim().toLowerCase();
  const stratLower = String(row.strategy ?? '').trim().toLowerCase();
  const isDirtyMultileg =
    kindLower === 'package' ||
    Number(row.leg_count ?? 0) > 1 ||
    (stratLower !== '' && stratLower !== 'single') ||
    Boolean(row.contains_stock_leg);

  const entersSpx0dteAnalytics =
    watched && isSpxwRoot && rowExp !== '' && rowExp === activeDate && !isDirtyMultileg;

  return {
    watched,
    archiveTicker,
    occParsed,
    entersSpx0dteAnalytics,
  };
}

function emptyDailyStats(date: string): DailyCollectorStats {
  return {
    date,
    activeSec: 0,
    estEgressBytes: 0,
    flowEgressBytes: 0,
    d1RowsWritten: 0,
    r2Puts: 0,
    r2BytesWritten: 0,
    nbboRowsArchived: 0,
    flowRowsArchived: 0,
    tickRowsArchived: 0,
    futuBarsWritten: 0,
    heatmapCreditsUsed: 0,
    r2DroppedEntries: 0,
    capTrippedReason: null,
  };
}

function toChartSymbolFromTicker(ticker: string): ChartSymbol | null {
  const clean = ticker.trim().toUpperCase();
  if (!clean) return null;
  if (clean === 'SPX') return 'US..SPX';
  if (clean === 'NDX') return 'US..NDX';
  if (clean === 'SPY') return 'US.SPY';
  if (clean === 'QQQ') return 'US.QQQ';
  if (clean === 'ESMAIN' || clean === 'ES') return 'US.ESmain';
  if (clean === 'NQMAIN' || clean === 'NQ') return 'US.NQmain';
  const stock = normalizeStockTicker(clean);
  if (stock) return `US.${stock}`;
  return null;
}

function toTickerFromChartSymbol(sym: string): string {
  if (sym.startsWith('US..')) return sym.slice(4);
  if (sym.startsWith('US.')) return sym.slice(3);
  return sym;
}

function addCalendarDaysIso(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export interface FlowNbboQuote {
  ticker: string;
  expiry: string;
  right: 'CALL' | 'PUT';
  strike: number;
  bid: number;
  ask: number;
  mid: number;
  spotAtRecv: number | null;
  ivDecimal: number | null;
  eventTsMs: number;
  recvTsMs: number;
  quoteQuality?: 'nbbo' | 'fill';
}

const STANDARD_EQUITY_STRIKE_STEPS = [0.5, 1, 2.5, 5, 10] as const;

function defaultApproxStrikeStep(ticker: string, spot: number): number {
  if (ticker === 'SPX') return 5;
  if (ticker === 'SPY' || ticker === 'QQQ') return 1;
  if (spot < 25) return 0.5;
  if (spot < 200) return 1;
  if (spot < 500) return 2.5;
  return 5;
}

export function inferFlowStrikeStep(
  ticker: string,
  spot: number,
  strikes: readonly number[],
): number {
  const nearby = strikes
    .filter((k) => Number.isFinite(k) && k >= spot * 0.85 && k <= spot * 1.15)
    .sort((a, b) => a - b);
  let minDiff = Infinity;
  for (let i = 1; i < nearby.length; i++) {
    const diff = nearby[i]! - nearby[i - 1]!;
    if (diff > 1e-4 && diff < minDiff) {
      minDiff = diff;
    }
  }
  if (Number.isFinite(minDiff)) {
    for (const step of STANDARD_EQUITY_STRIKE_STEPS) {
      if (Math.abs(minDiff - step) < 1e-4) return step;
    }
  }
  return defaultApproxStrikeStep(ticker, spot);
}

export function selectApproxAtmStrike(
  ticker: string,
  spot: number,
  knownStrikes: readonly number[],
): number {
  const step = inferFlowStrikeStep(ticker, spot, knownStrikes);
  const rounded = Math.round(spot / step) * step;
  const roundedDist = Math.abs(rounded - spot);
  let bestK = 0;
  let bestDist = Infinity;
  for (const k of knownStrikes) {
    if (!Number.isFinite(k) || k <= 0) continue;
    const dist = Math.abs(k - spot);
    if (dist < bestDist) {
      bestDist = dist;
      bestK = k;
    }
  }
  if (bestK > 0 && bestDist <= step * 0.55 && bestDist <= roundedDist + 1e-6) {
    return bestK;
  }
  return rounded;
}

function computeTier1FlowNbboStraddle(opts: {
  ticker: string;
  etDate: string;
  nowMs: number;
  minSec: number;
  allQuotes: readonly FlowNbboQuote[];
  latestSpot: number | null;
  requireExact0dte: boolean;
  maxQuoteAgeMs: number;
  maxPairTimeGapMs: number;
  maxSpotDriftPct: number;
  maxAtmDistPct: number;
  maxAtmDistAbs?: number;
  validPinnedExpiry: string | null;
  checkLiveSpotDrift: boolean;
}): AtmStraddlePoint | null {
  const {
    ticker,
    etDate,
    nowMs,
    minSec,
    allQuotes,
    latestSpot,
    requireExact0dte,
    maxQuoteAgeMs,
    maxPairTimeGapMs,
    maxSpotDriftPct,
    maxAtmDistPct,
    maxAtmDistAbs,
    validPinnedExpiry,
    checkLiveSpotDrift,
  } = opts;

  const byExp = new Map<string, Map<number, { call?: FlowNbboQuote; put?: FlowNbboQuote }>>();
  for (const q of allQuotes) {
    if (requireExact0dte ? q.expiry !== etDate : q.expiry < etDate) continue;
    if (validPinnedExpiry && q.expiry !== validPinnedExpiry) continue;
    if (nowMs - q.recvTsMs > maxQuoteAgeMs) continue;
    if (q.quoteQuality === 'fill' || !(q.bid > 0 && q.ask > 0 && q.ask >= q.bid && q.mid > 0)) continue;
    let byStrike = byExp.get(q.expiry);
    if (!byStrike) {
      byStrike = new Map();
      byExp.set(q.expiry, byStrike);
    }
    const entry = byStrike.get(q.strike) ?? {};
    if (q.right === 'CALL') {
      if (!entry.call || q.eventTsMs >= entry.call.eventTsMs) entry.call = q;
    } else {
      if (!entry.put || q.eventTsMs >= entry.put.eventTsMs) entry.put = q;
    }
    byStrike.set(q.strike, entry);
  }

  const sortedExps = Array.from(byExp.keys()).sort();
  let chosenExpiry: string | null = null;
  let chosenPairs: Array<[number, { call: FlowNbboQuote; put: FlowNbboQuote }]> = [];
  for (const exp of sortedExps) {
    const pairs: Array<[number, { call: FlowNbboQuote; put: FlowNbboQuote }]> = [];
    for (const [k, pair] of byExp.get(exp)!.entries()) {
      if (pair.call && pair.put) {
        pairs.push([k, { call: pair.call, put: pair.put }]);
      }
    }
    if (pairs.length > 0) {
      chosenExpiry = exp;
      chosenPairs = pairs;
      break;
    }
  }
  if (!chosenExpiry || chosenPairs.length === 0) return null;

  let spot =
    typeof latestSpot === 'number' && Number.isFinite(latestSpot) && latestSpot > 0
      ? latestSpot
      : 0;
  if (!(spot > 0)) {
    let freshestTs = -1;
    for (const [, pair] of chosenPairs) {
      for (const leg of [pair.call, pair.put]) {
        if (leg.spotAtRecv !== null && leg.spotAtRecv > 0 && leg.recvTsMs > freshestTs) {
          freshestTs = leg.recvTsMs;
          spot = leg.spotAtRecv;
        }
      }
    }
  }
  if (!(spot > 0)) {
    let bestPcpDiff = Infinity;
    for (const [k, pair] of chosenPairs) {
      const diff = Math.abs(pair.call.mid - pair.put.mid);
      if (diff < bestPcpDiff) {
        bestPcpDiff = diff;
        const paritySpot = k + (pair.call.mid - pair.put.mid);
        if (Number.isFinite(paritySpot) && paritySpot > 0) {
          spot = paritySpot;
        }
      }
    }
  }
  if (!(spot > 0)) return null;

  let bestStrike = 0;
  let bestDist = Infinity;
  let bestPair: { call: FlowNbboQuote; put: FlowNbboQuote } | null = null;
  for (const [k, pair] of chosenPairs) {
    const dist = Math.abs(k - spot);
    if (dist < bestDist) {
      bestDist = dist;
      bestStrike = k;
      bestPair = pair;
    }
  }
  if (!bestPair) return null;

  if (Math.abs(bestPair.call.eventTsMs - bestPair.put.eventTsMs) > maxPairTimeGapMs) {
    return null;
  }
  if (maxAtmDistAbs !== undefined) {
    if (bestDist > maxAtmDistAbs) return null;
  } else if (bestDist / spot > maxAtmDistPct) {
    return null;
  }
  if (
    bestPair.call.spotAtRecv !== null &&
    bestPair.call.spotAtRecv > 0 &&
    bestPair.put.spotAtRecv !== null &&
    bestPair.put.spotAtRecv > 0 &&
    Math.abs(bestPair.call.spotAtRecv - bestPair.put.spotAtRecv) / spot > maxSpotDriftPct
  ) {
    return null;
  }

  const effectiveSpot =
    bestPair.call.spotAtRecv !== null &&
    bestPair.call.spotAtRecv > 0 &&
    bestPair.put.spotAtRecv !== null &&
    bestPair.put.spotAtRecv > 0
      ? (bestPair.call.spotAtRecv + bestPair.put.spotAtRecv) / 2
      : spot;

  if (
    checkLiveSpotDrift &&
    typeof latestSpot === 'number' &&
    Number.isFinite(latestSpot) &&
    latestSpot > 0 &&
    Math.abs(effectiveSpot - latestSpot) / latestSpot > maxSpotDriftPct
  ) {
    return null;
  }

  const tYears = expiryToYears(chosenExpiry, nowMs, 0);
  const callIv =
    solveImpliedVol(bestPair.call.mid, effectiveSpot, bestStrike, tYears, 'CALL') ??
    bestPair.call.ivDecimal;
  const putIv =
    solveImpliedVol(bestPair.put.mid, effectiveSpot, bestStrike, tYears, 'PUT') ??
    bestPair.put.ivDecimal;

  return {
    ticker,
    timeSec: minSec,
    sessionDate: etDate,
    strike: bestStrike,
    spot: +effectiveSpot.toFixed(4),
    callPrice: +bestPair.call.mid.toFixed(4),
    putPrice: +bestPair.put.mid.toFixed(4),
    straddle: +(bestPair.call.mid + bestPair.put.mid).toFixed(4),
    callIv: callIv !== null && Number.isFinite(callIv) ? +callIv.toFixed(6) : null,
    putIv: putIv !== null && Number.isFinite(putIv) ? +putIv.toFixed(6) : null,
    eventTsMs: Math.max(bestPair.call.eventTsMs, bestPair.put.eventTsMs),
    recvTsMs: nowMs,
    source: 'do-flow-nbbo',
  };
}

/**
 * Computes a causal 1-minute ATM Straddle snapshot from single-leg `/v1/flow/stream`
 * quotes: Tier 1 (`do-flow-nbbo`) uses paired same-strike NBBO quotes (`nbbo_bid_usd`/`nbbo_ask_usd`),
 * and optional Tier 2 (`do-flow-approx`) infers a causal weighted ATM IV from recent single-sided /
 * fill-only flow and re-marks the ATM straddle at live `spot` via Black-Scholes.
 */
export function computeAtmStraddleFromFlowQuotes(opts: {
  ticker: string;
  etDate: string;
  nowMs: number;
  minSec: number;
  quotes: Iterable<FlowNbboQuote>;
  latestSpot: number | null;
  requireExact0dte?: boolean;
  maxQuoteAgeMs?: number;
  maxPairTimeGapMs?: number;
  maxSpotDriftPct?: number;
  maxAtmDistPct?: number;
  maxAtmDistAbs?: number;
  allowApprox?: boolean;
  pinnedExpiry?: string | null;
  observedStrikes?: Iterable<number>;
  approxMaxQuoteAgeMs?: number;
  approxMaxMoneynessPct?: number;
}): AtmStraddlePoint | null {
  const {
    ticker,
    etDate,
    nowMs,
    minSec,
    quotes,
    latestSpot,
    requireExact0dte = false,
    maxQuoteAgeMs = 180_000,
    maxPairTimeGapMs = 180_000,
    maxSpotDriftPct = 0.0035,
    maxAtmDistPct = 0.03,
    maxAtmDistAbs,
    allowApprox = false,
    pinnedExpiry = null,
    observedStrikes,
    approxMaxQuoteAgeMs = 900_000,
    approxMaxMoneynessPct = 0.10,
  } = opts;

  const allQuotes = Array.from(quotes);
  const validPinnedExpiry =
    typeof pinnedExpiry === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(pinnedExpiry) &&
    (requireExact0dte ? pinnedExpiry === etDate : pinnedExpiry >= etDate)
      ? pinnedExpiry
      : null;

  const tier1 = computeTier1FlowNbboStraddle({
    ticker,
    etDate,
    nowMs,
    minSec,
    allQuotes,
    latestSpot,
    requireExact0dte,
    maxQuoteAgeMs,
    maxPairTimeGapMs,
    maxSpotDriftPct,
    maxAtmDistPct,
    maxAtmDistAbs,
    validPinnedExpiry,
    checkLiveSpotDrift: allowApprox,
  });
  if (tier1 || !allowApprox) return tier1;

  // Tier 2 (`do-flow-approx`): causal single-sided / fill-only flow -> weighted ATM IV -> BS straddle
  const approxByExp = new Map<string, FlowNbboQuote[]>();
  for (const q of allQuotes) {
    if (requireExact0dte ? q.expiry !== etDate : q.expiry < etDate) continue;
    if (validPinnedExpiry && q.expiry !== validPinnedExpiry) continue;
    if (nowMs - q.recvTsMs > approxMaxQuoteAgeMs) continue;
    if (!(q.mid > 0)) continue;
    let arr = approxByExp.get(q.expiry);
    if (!arr) {
      arr = [];
      approxByExp.set(q.expiry, arr);
    }
    arr.push(q);
  }
  if (approxByExp.size === 0) return null;

  const sortedApproxExps = Array.from(approxByExp.keys()).sort();
  const targetExpiry = sortedApproxExps[0]!;
  const expQuotes = approxByExp.get(targetExpiry)!;

  let spot =
    typeof latestSpot === 'number' && Number.isFinite(latestSpot) && latestSpot > 0
      ? latestSpot
      : 0;
  if (!(spot > 0)) {
    let freshestTs = -1;
    for (const q of expQuotes) {
      if (q.spotAtRecv !== null && q.spotAtRecv > 0 && q.recvTsMs > freshestTs) {
        freshestTs = q.recvTsMs;
        spot = q.spotAtRecv;
      }
    }
  }
  if (!(spot > 0)) return null;

  interface ApproxIvSample {
    iv: number;
    weight: number;
    eventTsMs: number;
  }
  const samples: ApproxIvSample[] = [];
  const strikeSet = new Set<number>();
  if (observedStrikes) {
    for (const k of observedStrikes) {
      if (Number.isFinite(k) && k > 0) strikeSet.add(k);
    }
  }

  for (const q of expQuotes) {
    if (Number.isFinite(q.strike) && q.strike > 0) strikeSet.add(q.strike);
    const obsSpot =
      q.spotAtRecv !== null && q.spotAtRecv > 0
        ? q.spotAtRecv
        : nowMs - q.recvTsMs <= 180_000
          ? spot
          : 0;
    if (obsSpot > 0 && Math.abs(q.strike - obsSpot) / obsSpot > approxMaxMoneynessPct) {
      continue;
    }
    if (Math.abs(q.strike - spot) / spot > 0.15) {
      continue;
    }

    const qTimeMs = q.eventTsMs > 0 ? q.eventTsMs : q.recvTsMs;
    const tObs = expiryToYears(targetExpiry, qTimeMs, 0);
    const solvedIv =
      obsSpot > 0 ? solveImpliedVol(q.mid, obsSpot, q.strike, tObs, q.right) : null;
    const iv =
      solvedIv !== null && Number.isFinite(solvedIv) && solvedIv >= 0.03 && solvedIv <= 2.95
        ? solvedIv
        : q.ivDecimal !== null &&
            Number.isFinite(q.ivDecimal) &&
            q.ivDecimal >= 0.03 &&
            q.ivDecimal <= 2.95
          ? q.ivDecimal
          : null;
    if (iv === null) continue;

    const wTime = Math.exp(-Math.max(0, nowMs - q.recvTsMs) / 120_000);
    const logM = Math.abs(Math.log(q.strike / spot));
    const wMoney = Math.exp(-Math.pow(logM / 0.035, 2));
    const wQual = q.quoteQuality === 'fill' ? 0.6 : 1.0;
    const isDeepItm =
      obsSpot > 0 &&
      ((q.right === 'CALL' && q.strike < obsSpot * 0.97) ||
        (q.right === 'PUT' && q.strike > obsSpot * 1.03));
    const wSide = isDeepItm ? 0.25 : 1.0;
    const weight = wTime * wMoney * wQual * wSide;
    if (!(weight > 0) || !Number.isFinite(weight)) continue;

    samples.push({ iv, weight, eventTsMs: q.eventTsMs });
  }
  if (samples.length === 0) return null;

  let finalSamples = samples;
  if (samples.length >= 3) {
    const sortedIvs = samples.map((s) => s.iv).sort((a, b) => a - b);
    const midIdx = Math.floor(sortedIvs.length / 2);
    const medIv =
      sortedIvs.length % 2 === 1
        ? sortedIvs[midIdx]!
        : 0.5 * (sortedIvs[midIdx - 1]! + sortedIvs[midIdx]!);
    const filtered = samples.filter((s) => s.iv >= medIv * 0.5 && s.iv <= medIv * 1.6);
    if (filtered.length > 0) finalSamples = filtered;
  }

  let wSum = 0;
  let wIvSum = 0;
  let maxSampleEventTsMs = 0;
  for (const s of finalSamples) {
    wSum += s.weight;
    wIvSum += s.weight * s.iv;
    if (s.eventTsMs > maxSampleEventTsMs) maxSampleEventTsMs = s.eventTsMs;
  }
  if (!(wSum > 0)) return null;
  const atmIv = wIvSum / wSum;
  if (!Number.isFinite(atmIv) || atmIv < 0.03 || atmIv > 2.95) return null;

  const knownStrikes = Array.from(strikeSet).sort((a, b) => a - b);
  const atmStrike = selectApproxAtmStrike(ticker, spot, knownStrikes);
  if (!(atmStrike > 0)) return null;

  const tNow = expiryToYears(targetExpiry, nowMs, 0);
  const callPrice = bsPrice(spot, atmStrike, tNow, atmIv, 'CALL');
  const putPrice = bsPrice(spot, atmStrike, tNow, atmIv, 'PUT');
  const straddle = callPrice + putPrice;
  if (
    !Number.isFinite(callPrice) ||
    !Number.isFinite(putPrice) ||
    !Number.isFinite(straddle) ||
    !(callPrice > 0 && putPrice > 0 && straddle > 0)
  ) {
    return null;
  }

  return {
    ticker,
    timeSec: minSec,
    sessionDate: etDate,
    strike: +atmStrike.toFixed(4),
    spot: +spot.toFixed(4),
    callPrice: +callPrice.toFixed(4),
    putPrice: +putPrice.toFixed(4),
    straddle: +straddle.toFixed(4),
    callIv: +atmIv.toFixed(6),
    putIv: +atmIv.toFixed(6),
    eventTsMs: maxSampleEventTsMs > 0 ? maxSampleEventTsMs : nowMs,
    recvTsMs: nowMs,
    source: 'do-flow-approx',
  };
}

function normalizeWsEventTimeMs(raw: unknown, fallbackMs: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return raw < 10_000_000_000 ? raw * 1000 : raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return num < 10_000_000_000 ? num * 1000 : num;
    }
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return fallbackMs;
}

function normalizeHeatmapTickerList(rawList: readonly string[]): HeatmapTicker[] {
  const out: HeatmapTicker[] = [];
  const seen = new Set<string>();
  for (const item of rawList) {
    const clean = item.trim().toUpperCase();
    if (!clean || seen.has(clean)) continue;
    if (clean === 'SPX' || clean === 'SPY' || clean === 'QQQ' || /^[A-Z][A-Z0-9.-]{0,9}$/.test(clean)) {
      seen.add(clean);
      out.push(clean as HeatmapTicker);
    }
  }
  return out.length > 0 ? out : ([...DEFAULT_HEATMAP_WATCHLIST] as HeatmapTicker[]);
}

class AccountFutuTokenPersistence implements OAuthTokenPersistence {
  private readonly getAccountUsername: () => string | null;
  private readonly getStore: () => MarketStore;
  private readonly getMasterSecret: () => string;

  constructor(
    getAccountUsername: () => string | null,
    getStore: () => MarketStore,
    getMasterSecret: () => string,
  ) {
    this.getAccountUsername = getAccountUsername;
    this.getStore = getStore;
    this.getMasterSecret = getMasterSecret;
  }

  async load(): Promise<StoredOAuthData | null> {
    const username = this.getAccountUsername();
    if (!username) return null;
    const acc = await this.getStore().getAccount(username);
    if (!acc?.futuOAuthEnc) return null;
    const plain = await decryptSecret(acc.futuOAuthEnc, this.getMasterSecret());
    if (!plain) return null;
    try {
      const parsed = JSON.parse(plain) as Partial<StoredOAuthData>;
      if (parsed && parsed.accessToken && parsed.refreshToken) {
        return parsed as StoredOAuthData;
      }
    } catch {
      // ignore invalid payload
    }
    return null;
  }

  async save(data: StoredOAuthData): Promise<void> {
    const username = this.getAccountUsername();
    if (!username) return;
    const enc = await encryptSecret(JSON.stringify(data), this.getMasterSecret());
    await this.getStore().updateAccountCredentials(username, { futuOAuthEnc: enc });
  }

  async clear(): Promise<void> {
    const username = this.getAccountUsername();
    if (!username) return;
    await this.getStore().updateAccountCredentials(username, { futuOAuthEnc: null });
  }
}

export class MarketCollectorDO {
  private readonly ctx: DurableObjectStateLike;
  private readonly env: CollectorDoEnv;
  private readonly store: MarketStore;
  private readonly heatmapStore: ReturnType<typeof createD1BindingHeatmapStore>;
  private readonly yehangshe = new YehangsheRestClient();
  private readonly futuOAuth: FutuOAuthManager;
  private readonly futuRest: FutuCloudRestClient;
  private readonly futuSyncCursor = createFutuCollectorSyncCursor();

  // Credentials & Watchlists
  private accountUsername: string | null = null;
  private accountLoadedAtMs = 0;
  private yehangsheApiKey: string | null = null;
  private yehangsheHeatmapKey: string | null = null;
  private hasFutuOAuth = false;
  private spotWatchlist: string[] = [...DEFAULT_SPOT_WATCHLIST];
  private heatmapWatchlist: HeatmapTicker[] = [...DEFAULT_HEATMAP_WATCHLIST];

  // Futu scheduled REST sync & token broker state
  private futuRestSyncState: CollectorFutuRestSyncStatus = 'idle';
  private futuRestSyncDetail = 'Idle';
  private lastFutuRestSyncAtMs: number | null = null;
  private futuRestCooldownUntilMs = 0;
  private futuRestSyncInFlight = false;
  private readonly tokenRefreshInFlight = new Map<string, Promise<FutuOAuthRefreshBrokerResult>>();

  // Runtime state
  private forceWakeUntilMs = 0;
  private loopRunning = false;
  private nextAlarmMs: number | null = null;
  private activeTickTimer: ReturnType<typeof setInterval> | null = null;
  private d1FlushTimer: ReturnType<typeof setInterval> | null = null;
  private slowFlushTimer: ReturnType<typeof setInterval> | null = null;
  private activeLoopTickAtMs = 0;
  private dailyStats: DailyCollectorStats = emptyDailyStats(formatEtDate(Date.now()));
  private streamCapTrippedReason: string | null = null;

  // Outbound WS handles
  private streamWs: WebSocket | null = null;
  private streamWsState: CollectorWsStatus = 'sleeping';
  private streamWsDetail = 'Idle';
  private streamConnectAttempt = 0;
  private streamRetryAfterMs = 0;
  private streamConnecting = false;

  private flowWs: WebSocket | null = null;
  private flowWsState: CollectorWsStatus = 'sleeping';
  private flowWsDetail = 'Idle';
  private flowConnectAttempt = 0;
  private flowRetryAfterMs = 0;
  private flowConnecting = false;

  private futuWs: WebSocket | null = null;
  private futuWsMode: CollectorFutuWsMode | null = null;
  private futuWsState: CollectorWsStatus = 'sleeping';
  private futuWsDetail = 'Idle';
  private futuAuthed = false;
  private futuRetryAfterMs = 0;
  private futuConnecting = false;

  private streamReadyForSub = false;
  private streamEquitiesSubscribed = false;
  private streamSubIndexTickers: string[] = [];
  private streamSubStockTickers: string[] = [];
  private streamSubEtDate = '';
  private flowSubEtDate = '';
  private streamConnectedAtMs = 0;
  private streamEquitiesSubSentAtMs = 0;
  private streamEquitiesSubAcked = false;
  private streamEquitiesSubUnackedRetries = 0;
  private streamEquitiesSubRetryAfterMs = 0;
  private streamIndexSubRetryAfterMs = 0;
  private streamOptionsSubRetryAfterMs = 0;
  private lastStockTradeRecvAtMs = 0;
  private stockTradeSilentStage: 0 | 1 = 0;
  private stockTradeConsecutiveReconnects = 0;
  private stockTradeReconnectCooldownUntilMs = 0;

  // Market data & Skewbot accumulators
  private readonly barAggregator = new WsBarAggregator({ graceMs: 3000, lateTickWindowMs: 10_000 });
  private readonly futuBarAggregator = new WsBarAggregator({ graceMs: 3000, lateTickWindowMs: 10_000 });
  private readonly futuWsCumVol = new Map<string, { sessionKey: string; volume: number }>();
  private readonly nbboBook = new Map<string, NbboQuote>();
  private readonly nbboLastArchived = new Map<string, { bid: number; ask: number; atMs: number }>();
  private latestSpxNetGexUsd = 0;
  private streamEgressBytes = 0;
  private flowEgressBytes = 0;
  private subscribedContracts: string[] = [];
  private subscribedCenterStrike: number | null = null;
  private frontExpiry: string | null = null;
  private latestSpot: number | null = null;
  private latestSpxCashTickAtMs = 0;
  private latestSpxRefSpot: number | null = null;
  private latestSpxRefSpotAtMs = 0;
  private spxPrevClose = 0;
  private spxLatestBasis: number | null = null;
  private spxLatestRatio: number | null = null;
  private prevCloseLoadedDate = '';
  private lastEventTsMs: number | null = null;
  private lastRecvTsMs: number | null = null;
  private lastTickBroadcastAt = new Map<string, number>();
  private pendingBroadcastVol = new Map<string, { minuteSec: number; vol: number }>();

  private skewbotSession: SkewbotSessionState | null = null;
  private latestSkewbotFrame: SkewbotComputedFrame | null = null;
  private skewbotHydratedDate = '';
  private lastSkewbotAtMs: number | null = null;
  private lastSkewbotNbboRecvMs = 0;
  private pendingD1Skewbot: StoredSkewbotPoint[] = [];

  private hiroAccumulator: HiroAccumulator | null = null;
  private hiroSessionDate = '';
  private hiroHydratedDate = '';
  private latestHiroPoint: HiroSeriesPoint | null = null;
  private lastHiroAtMs: number | null = null;
  private pendingD1Hiro: StoredHiroPoint[] = [];

  private recentFlowEvents: FlowRecentEvent[] = [];
  private readonly cumFlowByContract = new Map<string, CumFlowStrikeState>();
  private readonly seenSpx0dteFlowByAggId = new Map<string, SeenSpx0dteFlowAgg>();
  private flowPulseGenerations: FlowGeneration[] = [];
  private flowEventsSinceLastGen = 0;
  private latestFlowPulseResult: FlowPulseResult | null = null;
  private subscribedFlowTickers: string[] = buildYehangsheFlowFilterTickers(DEFAULT_SPOT_WATCHLIST);
  private subscribedFlowWatchedSet: Set<string> = buildYehangsheFlowWatchedSet(
    this.subscribedFlowTickers,
  );

  // 1m Straddle & Heatmap & GEX state
  private lastStraddleMinuteSec = 0;
  private straddleRecordInFlight = false;
  private readonly latestStraddleByTicker = new Map<string, AtmStraddlePoint>();
  private lastSpxLiveStraddleBroadcastMs = 0;
  private lastSpxLiveStraddleBroadcastMinSec = 0;
  private lastFlowLiveStraddleBroadcastMs = 0;
  private lastFlowLiveStraddleBroadcastMinSec = 0;
  private readonly flowNbboBook = new Map<string, Map<string, FlowNbboQuote>>();
  private readonly frontFlowExpiryByTicker = new Map<string, string>();
  private readonly flowObservedStrikesByTickerExp = new Map<string, Set<number>>();
  private readonly lastSpotByTicker = new Map<string, { price: number; tsMs: number }>();
  private readonly lastStraddleMinuteByTicker = new Map<string, number>();
  private lastHeatmapBucketPolledSec = 0;
  private lastHeatmapAtMs: number | null = null;
  private readonly heatmapEtags = new Map<string, string>();
  private readonly heatmapSlotDoneByTicker = new Map<HeatmapTicker, number>();
  private readonly heatmapSlotAttempts = new Map<string, number>();
  private readonly latestHeatmapByTicker = new Map<
    HeatmapTicker,
    {
      bucketTimeSec: number;
      buckets: HeatmapBucketRecord[];
      eventTsMs: number;
      recvTsMs: number;
      sessionDate: string;
    }
  >();
  private readonly openingGexChecked = new Set<string>();
  private readonly closingGexChecked = new Set<string>();
  private readonly openingGexAttempts = new Map<string, { attempts: number; nextRetryAtMs: number }>();
  private readonly closingGexAttempts = new Map<string, { attempts: number; nextRetryAtMs: number }>();

  // Bi-temporal R2 archive buffers (per-ticker queues allow selective early flush without fragmenting quiet tickers)
  private readonly archiveQueues: Record<ArchiveStreamName, Map<string, TickerArchiveQueue>> = {
    nbbo: new Map(),
    flow: new Map(),
    ticks: new Map(),
    heatmap: new Map(),
    skewbot: new Map(),
  };
  private readonly archiveBufferCounts: Record<ArchiveStreamName, number> = {
    nbbo: 0,
    flow: 0,
    ticks: 0,
    heatmap: 0,
    skewbot: 0,
  };
  private readonly archiveBufferBytes: Record<ArchiveStreamName, number> = {
    nbbo: 0,
    flow: 0,
    ticks: 0,
    heatmap: 0,
    skewbot: 0,
  };
  private lastFlushAtMs: number | null = null;
  private lastArchiveFlushAtMs = 0;
  private flushInFlight: Promise<void> | null = null;
  private readonly streamFlushPromises: Partial<Record<ArchiveStreamName, Promise<void>>> = {};
  private readonly streamFlushRetryAfterMs: Record<ArchiveStreamName, number> = {
    nbbo: 0,
    flow: 0,
    ticks: 0,
    heatmap: 0,
    skewbot: 0,
  };
  private readonly registeredInstruments = new Set<string>([
    'US..SPX',
    'US.ESmain',
    'US.SPY',
    'US..NDX',
    'US.NQmain',
    'US.QQQ',
  ]);

  constructor(ctx: DurableObjectStateLike, env: CollectorDoEnv) {
    this.ctx = ctx;
    this.env = env;
    this.store = createD1BindingStore(env.DB, 'cloudflare-d1-collector');
    this.heatmapStore = createD1BindingHeatmapStore(
      env.HEATMAP_DB ?? env.DB,
      'cloudflare-d1-heatmap-collector',
    );
    this.futuOAuth = new FutuOAuthManager(
      new AccountFutuTokenPersistence(
        () => this.accountUsername,
        () => this.store,
        () => this.getMasterSecret(),
      ),
    );
    this.futuRest = new FutuCloudRestClient(() => this.futuOAuth.getValidAccessToken());

    const pairCtor = (
      globalThis as unknown as {
        WebSocketRequestResponsePair?: new (req: string, res: string) => unknown;
      }
    ).WebSocketRequestResponsePair;
    if (pairCtor && typeof this.ctx.setWebSocketAutoResponse === 'function') {
      try {
        this.ctx.setWebSocketAutoResponse(new pairCtor('ping', 'pong'));
      } catch {
        // ignore if unsupported in runtime
      }
    }

    void this.ctx.blockConcurrencyWhile(async () => {
      await this.store.init();
      await this.heatmapStore.init();
      const savedStats = await this.ctx.storage.get<DailyCollectorStats>('dailyStats');
      const todayEt = formatEtDate(Date.now());
      if (savedStats && savedStats.date === todayEt) {
        this.dailyStats = {
          ...emptyDailyStats(todayEt),
          ...savedStats,
          flowEgressBytes: Number(savedStats.flowEgressBytes) || 0,
          r2DroppedEntries: Number(savedStats.r2DroppedEntries) || 0,
        };
        this.flowEgressBytes = Math.max(this.flowEgressBytes, this.dailyStats.flowEgressBytes);
        if (MarketCollectorDO.isUpstreamStream4009Reason(savedStats.capTrippedReason)) {
          this.streamCapTrippedReason = savedStats.capTrippedReason!;
          this.dailyStats.capTrippedReason = savedStats.capTrippedReason!;
          this.streamWsState = 'paused-cap';
          this.streamWsDetail = `Daily /v1/stream cap reached: ${savedStats.capTrippedReason}`.slice(0, 140);
        } else {
          this.dailyStats.capTrippedReason = this.checkDoWideSafetyCaps();
        }
      } else {
        this.dailyStats = emptyDailyStats(todayEt);
      }
      const savedWake = await this.ctx.storage.get<number>('forceWakeUntilMs');
      if (typeof savedWake === 'number' && savedWake > Date.now()) {
        this.forceWakeUntilMs = savedWake;
      }
      this.nextAlarmMs = await this.ctx.storage.getAlarm();
      await this.reloadAccountConfig(true);
    });
  }

  private getMasterSecret(): string {
    return (this.env.ACCOUNT_SECRET || this.env.SITE_PASSWORD || 'local-dev-secret').trim();
  }

  private async persistDailyStatsHistorySnapshot(snapshot: DailyCollectorStats): Promise<void> {
    if (!snapshot.date || !/^\d{4}-\d{2}-\d{2}$/.test(snapshot.date)) return;
    try {
      const raw = await this.store.getKv(COLLECTOR_DAILY_STATS_HISTORY_KV_KEY);
      let historyMap: Record<string, DailyCollectorStats & { updatedAtMs: number }> = {};
      if (raw) {
        try {
          const parsed = JSON.parse(raw) as unknown;
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            historyMap = parsed as Record<string, DailyCollectorStats & { updatedAtMs: number }>;
          }
        } catch {
          historyMap = {};
        }
      }
      historyMap[snapshot.date] = {
        ...snapshot,
        activeSec: Math.round(snapshot.activeSec),
        updatedAtMs: Date.now(),
      };
      const sortedDates = Object.keys(historyMap)
        .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
        .sort();
      const trimmed: Record<string, DailyCollectorStats & { updatedAtMs: number }> = {};
      for (const d of sortedDates.slice(-60)) {
        trimmed[d] = historyMap[d]!;
      }
      await this.store.setKv(COLLECTOR_DAILY_STATS_HISTORY_KV_KEY, JSON.stringify(trimmed));
    } catch {
      // non-fatal analytics persistence
    }
  }

  private resetDailyStatsIfNeeded(etDate: string, activeOptionExpiry: string | null = null): void {
    if (this.dailyStats.date === etDate) return;
    const prevSnapshot = { ...this.dailyStats };
    if (
      prevSnapshot.activeSec > 0 ||
      prevSnapshot.d1RowsWritten > 0 ||
      prevSnapshot.r2Puts > 0 ||
      prevSnapshot.heatmapCreditsUsed > 0
    ) {
      void this.persistDailyStatsHistorySnapshot(prevSnapshot);
    }
    const preserveActiveOptionStream = Boolean(
      activeOptionExpiry && this.frontExpiry === activeOptionExpiry,
    );
    this.dailyStats = emptyDailyStats(etDate);
    this.streamCapTrippedReason = null;
    if (this.streamWsState === 'paused-cap') {
      this.streamWsState = 'sleeping';
      this.streamWsDetail = 'Daily cap reset';
    }
    if (this.flowWsState === 'paused-cap') {
      this.flowWsState = 'sleeping';
      this.flowWsDetail = 'Daily cap reset';
    }
    this.flowEgressBytes = 0;
    this.streamEgressBytes = 0;
    this.stockTradeConsecutiveReconnects = 0;
    this.stockTradeReconnectCooldownUntilMs = 0;
    this.prevCloseLoadedDate = '';
    this.hiroAccumulator = null;
    this.hiroSessionDate = '';
    this.hiroHydratedDate = '';
    this.latestHiroPoint = null;
    this.lastHiroAtMs = null;
    this.pendingD1Hiro = [];
    this.openingGexChecked.clear();
    this.closingGexChecked.clear();
    this.openingGexAttempts.clear();
    this.closingGexAttempts.clear();
    this.heatmapEtags.clear();
    this.heatmapSlotDoneByTicker.clear();
    this.heatmapSlotAttempts.clear();
    this.latestHeatmapByTicker.clear();
    this.lastStraddleMinuteSec = 0;
    this.lastStraddleMinuteByTicker.clear();
    this.lastSpxLiveStraddleBroadcastMs = 0;
    this.lastSpxLiveStraddleBroadcastMinSec = 0;
    this.lastFlowLiveStraddleBroadcastMs = 0;
    this.lastFlowLiveStraddleBroadcastMinSec = 0;
    this.flowPulseGenerations = [];
    this.flowEventsSinceLastGen = 0;
    this.latestFlowPulseResult = null;
    for (const [tk, book] of this.flowNbboBook.entries()) {
      for (const [qKey, q] of book.entries()) {
        if (q.expiry < etDate) book.delete(qKey);
      }
      if (book.size === 0) this.flowNbboBook.delete(tk);
    }
    for (const [tk, exp] of this.frontFlowExpiryByTicker.entries()) {
      if (exp < etDate) this.frontFlowExpiryByTicker.delete(tk);
    }
    for (const key of this.flowObservedStrikesByTickerExp.keys()) {
      const exp = key.split('|')[1] ?? '';
      if (exp < etDate) this.flowObservedStrikesByTickerExp.delete(key);
    }

    if (preserveActiveOptionStream) {
      // Preserve live Cboe GTH option subscription & night-to-morning session across 00:00 ET midnight
      for (const [occ, q] of this.nbboBook.entries()) {
        if (q.expiry < etDate) {
          this.nbboBook.delete(occ);
          this.nbboLastArchived.delete(occ);
        }
      }
      for (const [tk, pt] of this.latestStraddleByTicker.entries()) {
        if (pt.sessionDate < etDate) {
          this.latestStraddleByTicker.delete(tk);
        }
      }
      if (this.skewbotSession && this.skewbotSession.sessionDate !== activeOptionExpiry) {
        this.skewbotSession = null;
        this.skewbotHydratedDate = '';
        this.latestSkewbotFrame = null;
      }
    } else {
      this.nbboBook.clear();
      this.nbboLastArchived.clear();
      this.flowNbboBook.clear();
      this.frontFlowExpiryByTicker.clear();
      this.flowObservedStrikesByTickerExp.clear();
      this.lastSpotByTicker.clear();
      this.latestStraddleByTicker.clear();
      this.subscribedContracts = [];
      this.subscribedCenterStrike = null;
      this.frontExpiry = null;
      this.recentFlowEvents = [];
      this.cumFlowByContract.clear();
      this.seenSpx0dteFlowByAggId.clear();
      this.latestSkewbotFrame = null;
      this.lastSkewbotNbboRecvMs = 0;
      this.skewbotSession = null;
      this.skewbotHydratedDate = '';
    }
  }

  /**
   * Select which account drives the singleton background collector:
   * explicit `COLLECTOR_ACCOUNT` env override -> sole account -> highest credential completeness
   * (`yehangsheKeyEnc` + `futuOAuthEnc`), breaking ties in deterministic `username ASC` order.
   */
  private async selectCollectorAccount(usernames: string[]): Promise<StoredAccountRecord | null> {
    if (usernames.length === 0) return null;
    const configured = this.env.COLLECTOR_ACCOUNT?.trim();
    if (configured && usernames.includes(configured)) {
      const explicit = await this.store.getAccount(configured);
      if (explicit) return explicit;
    }
    if (usernames.length === 1) {
      return this.store.getAccount(usernames[0]!);
    }
    let best: StoredAccountRecord | null = null;
    let bestRank = -1;
    for (const u of usernames) {
      const rec = await this.store.getAccount(u);
      if (!rec) continue;
      const rank = (rec.yehangsheKeyEnc ? 2 : 0) + (rec.futuOAuthEnc ? 1 : 0);
      if (rank > bestRank) {
        best = rec;
        bestRank = rank;
        if (bestRank === 3) break;
      }
    }
    return best;
  }

  private refreshFlowSubscriptionSets(): void {
    this.subscribedFlowTickers = buildYehangsheFlowFilterTickers(this.spotWatchlist);
    this.subscribedFlowWatchedSet = buildYehangsheFlowWatchedSet(this.subscribedFlowTickers);
  }

  private async reloadAccountConfig(force = false): Promise<void> {
    const now = Date.now();
    if (!force && now - this.accountLoadedAtMs < 60_000) return;
    this.accountLoadedAtMs = now;

    const usernames = await this.store.listAccountUsernames();
    const acc = await this.selectCollectorAccount(usernames);
    this.accountUsername = acc?.username ?? null;

    if (!acc) {
      await this.futuOAuth.reload();
      this.yehangsheApiKey = null;
      this.yehangsheHeatmapKey = null;
      this.hasFutuOAuth = false;
      this.futuRestSyncState = 'paused-auth';
      this.futuRestSyncDetail = 'Futu OAuth 未授权';
      this.spotWatchlist = [...DEFAULT_SPOT_WATCHLIST];
      this.heatmapWatchlist = [...DEFAULT_HEATMAP_WATCHLIST];
      this.refreshFlowSubscriptionSets();
      return;
    }
    const prevYhsKey = this.yehangsheApiKey;
    const secret = this.getMasterSecret();
    const [yhsKey, hmKey] = await Promise.all([
      decryptSecret(acc.yehangsheKeyEnc, secret),
      decryptSecret(acc.yehangsheHeatmapKeyEnc, secret),
    ]);

    this.yehangsheApiKey = yhsKey?.trim() || null;
    this.yehangsheHeatmapKey = hmKey?.trim() || null;

    if (this.yehangsheApiKey && prevYhsKey && this.yehangsheApiKey !== prevYhsKey) {
      this.streamCapTrippedReason = null;
      if (MarketCollectorDO.isUpstreamStream4009Reason(this.dailyStats.capTrippedReason)) {
        this.dailyStats.capTrippedReason = this.checkDoWideSafetyCaps();
      }
      if (this.streamWsState === 'paused-cap') {
        this.streamWsState = 'sleeping';
        this.streamWsDetail = 'API key updated';
      }
      this.streamRetryAfterMs = 0;
    }

    const prevUpdatedAt = this.futuOAuth.getStoredData()?.updatedAtMs ?? 0;
    await this.futuOAuth.reload();
    const curData = this.futuOAuth.getStoredData();
    this.hasFutuOAuth = Boolean(curData?.accessToken);
    if (!this.hasFutuOAuth) {
      this.futuRestSyncState = 'paused-auth';
      this.futuRestSyncDetail = 'Futu OAuth 未授权';
    } else if (force || (curData && curData.updatedAtMs > prevUpdatedAt)) {
      this.futuRestCooldownUntilMs = 0;
      this.futuRetryAfterMs = 0;
      if (this.futuRestSyncState === 'paused-auth') {
        this.futuRestSyncState = 'idle';
        this.futuRestSyncDetail = 'Ready';
      }
      if (this.futuWsState === 'paused-auth') {
        this.futuWsState = 'sleeping';
        this.futuWsDetail = 'Futu OAuth updated';
      }
    }

    if (acc.settingsJson) {
      try {
        const parsed = JSON.parse(acc.settingsJson) as {
          spotWatchlist?: unknown;
          heatmapWatchlist?: unknown;
        };
        this.spotWatchlist = normalizeWatchlist(parsed.spotWatchlist, DEFAULT_SPOT_WATCHLIST);
        this.heatmapWatchlist = normalizeHeatmapTickerList(
          normalizeWatchlist(parsed.heatmapWatchlist, DEFAULT_HEATMAP_WATCHLIST),
        );
      } catch {
        this.spotWatchlist = [...DEFAULT_SPOT_WATCHLIST];
        this.heatmapWatchlist = [...DEFAULT_HEATMAP_WATCHLIST];
      }
    } else {
      this.spotWatchlist = [...DEFAULT_SPOT_WATCHLIST];
      this.heatmapWatchlist = [...DEFAULT_HEATMAP_WATCHLIST];
    }
    this.refreshFlowSubscriptionSets();
  }

  private async ensurePrevCloseAndMappingsLoaded(etDate: string): Promise<void> {
    if (this.prevCloseLoadedDate === etDate) return;
    this.prevCloseLoadedDate = etDate;
    try {
      const [daily, mappingsMap] = await Promise.all([
        this.store.getLatestBars('US..SPX', 2, 3),
        this.store.getAllDailyMappings('US..SPX').catch(() => null),
      ]);
      const completedPrev = daily.filter((b) => formatEtDate(b.time * 1000) < etDate);
      if (completedPrev.length > 0) {
        this.spxPrevClose = completedPrev[completedPrev.length - 1]!.close;
      } else if (daily.length > 0) {
        this.spxPrevClose = daily[daily.length - 1]!.close;
      }
      if (mappingsMap) {
        const mappingDates = Object.keys(mappingsMap).sort();
        for (let i = mappingDates.length - 1; i >= 0; i--) {
          const m = mappingsMap[mappingDates[i]!];
          if (!m || m.date > etDate) continue;
          if (this.spxLatestBasis === null && m.basis !== null && Number.isFinite(m.basis)) {
            this.spxLatestBasis = m.basis;
          }
          if (this.spxLatestRatio === null && m.ratio !== null && Number.isFinite(m.ratio) && m.ratio > 0) {
            this.spxLatestRatio = m.ratio;
          }
          if (m.date <= etDate && m.basis !== null && m.ratio !== null) {
            this.spxLatestBasis = m.basis;
            this.spxLatestRatio = m.ratio;
            break;
          }
        }
      }
    } catch {
      // non-fatal
    }
  }

  private async ensurePrevCloseAndSkewbotHydrated(sessionDate: string): Promise<void> {
    await this.ensurePrevCloseAndMappingsLoaded(sessionDate);

    if (this.skewbotHydratedDate !== sessionDate) {
      this.skewbotHydratedDate = sessionDate;
      this.latestSkewbotFrame = null;
      this.lastSkewbotAtMs = null;
      this.lastSkewbotNbboRecvMs = 0;
      this.recentFlowEvents = [];
      this.cumFlowByContract.clear();
      this.seenSpx0dteFlowByAggId.clear();
      this.flowPulseGenerations = [];
      this.flowEventsSinceLastGen = 0;
      this.latestFlowPulseResult = null;
      try {
        const existing = await this.store.getSkewbotSession(sessionDate, sessionDate);
        const session = createEmptySessionState(sessionDate, sessionDate);
        for (const pt of existing.points) {
          try {
            const parsed = JSON.parse(pt.payloadJson);
            if (parsed && typeof parsed.spot === 'number') {
              session.series.push(parsed);
              if (typeof parsed.atmStraddleIv === 'number' && parsed.atmStraddleIv > 0) {
                session.straddleSum += parsed.atmStraddleIv;
                session.straddleCount += 1;
              }
            }
          } catch {
            // skip corrupt stored JSON
          }
        }
        this.skewbotSession = session;
        this.frontExpiry = sessionDate;
        if (session.series.length > 0) {
          const tail = session.series[session.series.length - 1]!;
          this.lastSkewbotAtMs = tail.recvTimeMs ?? tail.timeMs;
        }
      } catch {
        this.skewbotSession = createEmptySessionState(sessionDate, sessionDate);
        this.frontExpiry = sessionDate;
      }
      if (this.latestSpxNetGexUsd === 0) {
        try {
          const openGex = await this.heatmapStore.getOpeningDealerGex('SPX', sessionDate);
          const gexVal = openGex?.closeTotalGexUsd ?? openGex?.totalGexUsd ?? null;
          if (gexVal !== null && Number.isFinite(gexVal)) {
            this.latestSpxNetGexUsd = gexVal;
          }
        } catch {
          // non-fatal
        }
      }
    }
  }

  /**
   * Resolves causal SPX reference spot across RTH, Cboe GTH, and Cboe Curb:
   * 1) Fresh RTH/recent cash SPX index tick (`<= 120s`, or `latestSpot` in RTH),
   * 2) Fresher of live `ESmain - basis` and live `SPY * ratio` (`<= 180s`),
   * 3) Put-Call Parity implied forward `K + C - P` from fresh paired SPXW NBBO quotes,
   * 4) Fallback to `latestSpot` or `spxPrevClose`.
   */
  private resolveSpxReferenceSpot(
    nowMs: number,
    win: UsMarketWindowState,
    targetExpiry?: string | null,
  ): number | null {
    const cashFresh =
      this.latestSpot !== null &&
      this.latestSpot > 0 &&
      ((this.latestSpxCashTickAtMs > 0 && nowMs - this.latestSpxCashTickAtMs <= 120_000) ||
        (win.isRth && this.latestSpxCashTickAtMs === 0));
    if (cashFresh && this.latestSpot) {
      this.latestSpxRefSpot = this.latestSpot;
      this.latestSpxRefSpotAtMs = nowMs;
      return this.latestSpot;
    }

    const candidates: Array<{ price: number; tsMs: number }> = [];
    const esEntry = this.lastSpotByTicker.get('ESmain') ?? this.lastSpotByTicker.get('ESMAIN');
    if (
      esEntry &&
      esEntry.price > 0 &&
      nowMs - esEntry.tsMs <= 180_000 &&
      this.spxLatestBasis !== null
    ) {
      const synth = esEntry.price - this.spxLatestBasis;
      if (synth > 0) candidates.push({ price: +synth.toFixed(2), tsMs: esEntry.tsMs });
    }
    const spyEntry = this.lastSpotByTicker.get('SPY');
    if (
      spyEntry &&
      spyEntry.price > 0 &&
      nowMs - spyEntry.tsMs <= 180_000 &&
      this.spxLatestRatio !== null &&
      this.spxLatestRatio > 0
    ) {
      const synth = spyEntry.price * this.spxLatestRatio;
      if (synth > 0) candidates.push({ price: +synth.toFixed(2), tsMs: spyEntry.tsMs });
    }
    if (candidates.length > 0) {
      candidates.sort((a, b) => b.tsMs - a.tsMs);
      const chosen = candidates[0]!.price;
      this.latestSpxRefSpot = chosen;
      this.latestSpxRefSpotAtMs = nowMs;
      return chosen;
    }

    const exp = targetExpiry ?? win.activeSpxOptionExpiry ?? win.clock.dateStr;
    if (exp && this.nbboBook.size >= 2) {
      const byStrike = new Map<number, { call?: NbboQuote; put?: NbboQuote }>();
      for (const q of this.nbboBook.values()) {
        if (q.expiry !== exp || nowMs - q.recvTsMs > 180_000) continue;
        if (!(q.bid > 0 && q.ask > 0 && q.ask >= q.bid && q.mid > 0)) continue;
        const pair = byStrike.get(q.strike) ?? {};
        if (q.right === 'CALL') pair.call = q;
        else pair.put = q;
        byStrike.set(q.strike, pair);
      }
      let bestDiff = Infinity;
      let pcpSpot: number | null = null;
      for (const [k, pair] of byStrike.entries()) {
        if (!pair.call || !pair.put) continue;
        const diff = Math.abs(pair.call.mid - pair.put.mid);
        if (diff < bestDiff) {
          const est = k + (pair.call.mid - pair.put.mid);
          if (
            Number.isFinite(est) &&
            est > 0 &&
            (!(this.spxPrevClose > 0) || Math.abs(est - this.spxPrevClose) / this.spxPrevClose <= 0.15)
          ) {
            bestDiff = diff;
            pcpSpot = +est.toFixed(2);
          }
        }
      }
      if (pcpSpot !== null) {
        this.latestSpxRefSpot = pcpSpot;
        this.latestSpxRefSpotAtMs = nowMs;
        return pcpSpot;
      }
    }

    const fallback =
      this.latestSpot && this.latestSpot > 0
        ? this.latestSpot
        : this.spxPrevClose > 0
          ? this.spxPrevClose
          : null;
    if (fallback !== null) {
      this.latestSpxRefSpot = fallback;
      this.latestSpxRefSpotAtMs = nowMs;
    }
    return fallback;
  }

  private async ensureHiroHydrated(etDate: string): Promise<void> {
    if (this.hiroHydratedDate === etDate && this.hiroAccumulator && this.hiroSessionDate === etDate) {
      return;
    }
    this.hiroHydratedDate = etDate;
    this.hiroSessionDate = etDate;
    const acc = new HiroAccumulator('SPX', etDate);
    let lastValidPoint: HiroSeriesPoint | null = null;
    let lastRecvMs: number | null = null;
    try {
      const existing = await this.store.getHiroSession('SPX', etDate);
      if (existing.length > 0) {
        const lastRow = existing[existing.length - 1]!;
        const minTailSec = lastRow.timeSec - 1200;
        for (const row of existing) {
          if (row.timeSec < minTailSec) continue;
          try {
            const parsed = JSON.parse(row.payloadJson) as HiroSeriesPoint;
            if (parsed && typeof parsed.hiroAll === 'number') {
              acc.hydrateFromPoint(parsed);
              lastValidPoint = parsed;
              lastRecvMs = row.recvTsMs ?? parsed.timeMs;
            }
          } catch {
            // ignore corrupt stored JSON
          }
        }
      }
    } catch {
      // non-fatal
    }
    // Avoid discarding live events that may have arrived while awaiting D1 hydration
    if (!(this.hiroAccumulator && this.hiroSessionDate === etDate && this.hiroAccumulator.hasEvents())) {
      this.hiroAccumulator = acc;
      if (lastValidPoint) {
        this.latestHiroPoint = lastValidPoint;
        this.lastHiroAtMs = lastRecvMs ?? lastValidPoint.timeMs;
      }
    }
    if (this.latestSpxNetGexUsd === 0) {
      try {
        const openGex = await this.heatmapStore.getOpeningDealerGex('SPX', etDate);
        const gexVal = openGex?.closeTotalGexUsd ?? openGex?.totalGexUsd ?? null;
        if (gexVal !== null && Number.isFinite(gexVal)) {
          this.latestSpxNetGexUsd = gexVal;
        }
      } catch {
        // non-fatal
      }
    }
  }

  private static isUpstreamStream4009Reason(reason: string | null | undefined): boolean {
    return typeof reason === 'string' && reason.startsWith('Upstream Yehangshe 4009');
  }

  private checkStreamEgressCap(): string | null {
    return this.streamCapTrippedReason;
  }

  private checkDoWideSafetyCaps(): string | null {
    if (this.dailyStats.activeSec >= DAILY_LIMITS.activeSecLimit) {
      return `activeSec >= ${DAILY_LIMITS.activeSecLimit}`;
    }
    if (this.dailyStats.d1RowsWritten >= DAILY_LIMITS.d1RowsLimit) {
      return `d1RowsWritten >= ${DAILY_LIMITS.d1RowsLimit}`;
    }
    if (this.dailyStats.r2Puts >= DAILY_LIMITS.r2PutsLimit) {
      return `r2Puts >= ${DAILY_LIMITS.r2PutsLimit}`;
    }
    return null;
  }

  private applyStreamCapPause(reason: string): void {
    this.streamCapTrippedReason = reason;
    this.dailyStats.capTrippedReason = this.checkDoWideSafetyCaps() ?? reason;
    this.streamWsState = 'paused-cap';
    this.streamWsDetail = `Daily /v1/stream cap reached: ${reason}`.slice(0, 140);
    this.streamRetryAfterMs = 0;
    this.closeStreamWs(this.streamWsDetail);
  }

  private buildStatusResponse(): CollectorStatusResponse {
    const now = Date.now();
    const hasYhsKey = Boolean(this.yehangsheApiKey);
    const win = getUsMarketWindowState(now, this.hasFutuOAuth, this.forceWakeUntilMs, hasYhsKey);
    this.resetDailyStatsIfNeeded(win.clock.dateStr, win.activeSpxOptionExpiry);
    const doWideCap = this.checkDoWideSafetyCaps();
    const mode: CollectorStatusResponse['mode'] =
      now < this.forceWakeUntilMs
        ? 'force-awake'
        : win.shouldBeAwake && !doWideCap
          ? 'active'
          : 'sleeping';

    return {
      ok: true,
      runtime: 'worker-do',
      mode,
      marketWindow: win.window,
      etDate: win.clock.dateStr,
      etTimeHms: win.clock.hms,
      hasApiKey: hasYhsKey,
      hasFutuOAuth: this.hasFutuOAuth,
      streamWsState: this.streamWsState,
      streamWsDetail: `${this.streamWsDetail} [${Math.round(this.streamEgressBytes / 1024)}KB v2-26c]`,
      flowWsState: this.flowWsState,
      flowWsDetail: `${this.flowWsDetail} [${Math.round(this.flowEgressBytes / 1024)}KB v2-26c]`,
      futuWsState: this.futuWsState,
      futuWsDetail: this.futuWsDetail,
      futuRestSyncState: this.futuRestSyncState,
      futuRestSyncDetail: this.futuRestSyncDetail,
      lastFutuRestSyncAtMs: this.lastFutuRestSyncAtMs,
      futuEodSyncedDate: this.futuSyncCursor.eodSyncedDate,
      spotWatchlist: [...this.spotWatchlist],
      heatmapWatchlist: [...this.heatmapWatchlist],
      subscribedContractsCount: this.subscribedContracts.length,
      subscribedCenterStrike: this.subscribedCenterStrike,
      frontExpiry: this.frontExpiry,
      latestSpot: this.latestSpot ?? this.latestSpxRefSpot,
      lastEventTsMs: this.lastEventTsMs,
      lastRecvTsMs: this.lastRecvTsMs,
      lastBiTemporalLagMs:
        this.lastEventTsMs !== null && this.lastRecvTsMs !== null
          ? Math.max(0, this.lastRecvTsMs - this.lastEventTsMs)
          : null,
      lastSkewbotAtMs: this.lastSkewbotAtMs,
      lastHeatmapAtMs: this.lastHeatmapAtMs,
      lastFlushAtMs: this.lastFlushAtMs,
      buffered: {
        nbbo: this.archiveBufferCounts.nbbo,
        flow: this.archiveBufferCounts.flow,
        ticks: this.archiveBufferCounts.ticks,
        heatmap: this.archiveBufferCounts.heatmap,
        skewbot: this.archiveBufferCounts.skewbot,
        d1Skewbot: this.pendingD1Skewbot.length,
        d1Hiro: this.pendingD1Hiro.length,
      },
      dailyStats: {
        date: this.dailyStats.date,
        activeSec: Math.round(this.dailyStats.activeSec),
        activeSecLimit: DAILY_LIMITS.activeSecLimit,
        estEgressBytes: this.dailyStats.estEgressBytes,
        estEgressLimitBytes: DAILY_LIMITS.estEgressLimitBytes,
        flowEgressBytes: this.dailyStats.flowEgressBytes,
        d1RowsWritten: this.dailyStats.d1RowsWritten,
        d1RowsLimit: DAILY_LIMITS.d1RowsLimit,
        r2Puts: this.dailyStats.r2Puts,
        r2PutsLimit: DAILY_LIMITS.r2PutsLimit,
        r2BytesWritten: this.dailyStats.r2BytesWritten,
        nbboRowsArchived: this.dailyStats.nbboRowsArchived,
        flowRowsArchived: this.dailyStats.flowRowsArchived,
        tickRowsArchived: this.dailyStats.tickRowsArchived,
        futuBarsWritten: this.dailyStats.futuBarsWritten,
        heatmapCreditsUsed: this.dailyStats.heatmapCreditsUsed,
        r2DroppedEntries: this.dailyStats.r2DroppedEntries,
        capTrippedReason: this.dailyStats.capTrippedReason,
      },
      forceWakeUntilMs: this.forceWakeUntilMs > now ? this.forceWakeUntilMs : null,
      connectedBrowsers: this.ctx.getWebSockets().length,
      nextAlarmMs: this.nextAlarmMs,
    };
  }

  private broadcast(channel: string, payload: unknown): void {
    const sockets = this.ctx.getWebSockets(channel);
    if (!sockets || sockets.length === 0) return;
    const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
    for (const ws of sockets) {
      try {
        ws.send(text);
      } catch {
        // closed sockets will trigger webSocketClose/Error
      }
    }
  }

  private pushArchiveEntry(
    stream: ArchiveStreamName,
    ticker: string,
    obj: Record<string, unknown>,
    eventTsMs: number,
    recvTsMs: number,
  ): void {
    const line = JSON.stringify(obj);
    const cleanTicker = sanitizeArchiveTicker(ticker);
    const entryBytes = line.length + 1;
    const streamQueues = this.archiveQueues[stream];
    let q = streamQueues.get(cleanTicker);
    if (!q) {
      q = { entries: [], bytes: 0 };
      streamQueues.set(cleanTicker, q);
    }
    q.entries.push({ line, eventTsMs, recvTsMs, ticker: cleanTicker });
    q.bytes += entryBytes;
    this.archiveBufferCounts[stream] += 1;
    this.archiveBufferBytes[stream] += entryBytes;
    if (
      q.entries.length >= R2_EARLY_FLUSH_TICKER_ENTRIES ||
      q.bytes >= R2_EARLY_FLUSH_TICKER_BYTES ||
      this.archiveBufferCounts[stream] >= R2_EARLY_FLUSH_STREAM_ENTRIES ||
      this.archiveBufferBytes[stream] >= R2_EARLY_FLUSH_STREAM_BYTES
    ) {
      void this.flushArchiveStream(stream, false, true);
    }
  }

  // ==================== SCHEDULE & LIFECYCLE ====================

  private async ensureScheduleState(allowSleepTransition = true): Promise<void> {
    const now = Date.now();
    await this.reloadAccountConfig(false);
    const hasYhsKey = Boolean(this.yehangsheApiKey);
    const win = getUsMarketWindowState(now, this.hasFutuOAuth, this.forceWakeUntilMs, hasYhsKey);
    this.resetDailyStatsIfNeeded(win.clock.dateStr, win.activeSpxOptionExpiry);

    const doCapReason = this.checkDoWideSafetyCaps();
    if (doCapReason) {
      this.dailyStats.capTrippedReason = doCapReason;
      this.streamWsState = 'paused-cap';
      this.streamWsDetail = `Daily cap reached: ${doCapReason}`;
      this.flowWsState = 'paused-cap';
      this.flowWsDetail = `Daily cap reached: ${doCapReason}`;
      await this.enterSleepMode(now, win.clock.dateStr);
      return;
    }

    const streamCapReason = this.checkStreamEgressCap();
    if (streamCapReason) {
      this.applyStreamCapPause(streamCapReason);
    } else if (this.dailyStats.capTrippedReason) {
      this.dailyStats.capTrippedReason = null;
      if (this.streamWsState === 'paused-cap') {
        this.streamWsState = 'sleeping';
        this.streamWsDetail = 'Cap cleared';
      }
      if (this.flowWsState === 'paused-cap') {
        this.flowWsState = 'sleeping';
        this.flowWsDetail = 'Cap cleared';
      }
    }

    const wantYhsEquities = win.isYehangsheHours || now < this.forceWakeUntilMs;
    const wantYhsOptions = win.isSpxOptionQuoteWindow && Boolean(win.activeSpxOptionExpiry);
    const wantYhsStream = (wantYhsEquities || wantYhsOptions) && hasYhsKey;
    const wantYhsFlow = (win.isYehangsheFlowWindow || now < this.forceWakeUntilMs) && hasYhsKey;
    const desiredFutuMode = resolveCollectorFutuWsMode(win, this.hasFutuOAuth);

    if (
      !win.shouldBeAwake ||
      (!wantYhsStream && !wantYhsFlow && desiredFutuMode === null && !win.isYehangsheHours)
    ) {
      if (allowSleepTransition) {
        await this.enterSleepMode(now, win.clock.dateStr);
      }
      return;
    }

    if (win.activeSpxOptionExpiry) {
      await this.ensurePrevCloseAndSkewbotHydrated(win.activeSpxOptionExpiry);
    } else {
      await this.ensurePrevCloseAndMappingsLoaded(win.clock.dateStr);
    }
    if (win.isRth || win.isSpxCurbWindow) {
      await this.ensureHiroHydrated(win.clock.dateStr);
    }
    this.startInMemoryIntervals();

    // Watchdog alarm every 60s keeps collector alive on Workers Paid without spin
    const nextWatchdog = now + 60_000;
    this.nextAlarmMs = nextWatchdog;
    await this.ctx.storage.setAlarm(nextWatchdog);

    if (desiredFutuMode) {
      if (this.futuWs && this.futuWsMode !== desiredFutuMode) {
        this.closeFutuWs(`Switching Futu WS mode -> ${desiredFutuMode}`);
      }
      if (
        !this.futuWs &&
        !this.futuConnecting &&
        now >= this.futuRetryAfterMs &&
        this.futuWsState !== 'paused-cap'
      ) {
        void this.connectFutuWs(desiredFutuMode);
      }
    } else {
      this.closeFutuWs('Outside Futu WS window (overnight / RTH)');
    }

    if (!hasYhsKey) {
      if ((wantYhsEquities || wantYhsOptions) && !streamCapReason) {
        this.streamWsState = 'paused-auth';
        this.streamWsDetail = 'Missing Yehangshe API Key';
      }
      if (win.isYehangsheFlowWindow || now < this.forceWakeUntilMs) {
        this.flowWsState = 'paused-auth';
        this.flowWsDetail = 'Missing Yehangshe API Key';
      }
      return;
    }

    if (wantYhsStream) {
      if (!streamCapReason) {
        if (!this.streamWs && now >= this.streamRetryAfterMs) {
          void this.connectYehangsheStream(win);
        } else if (this.streamWs && this.streamWsState === 'connected') {
          this.syncYehangsheStreamSubscriptions(win, now);
        }
      }
    } else {
      this.closeStreamWs('Outside Yehangshe stream window');
    }

    if (wantYhsFlow) {
      if (!this.flowWs && now >= this.flowRetryAfterMs) {
        void this.connectYehangsheFlow(win.clock.dateStr);
      } else {
        this.flowSubEtDate = win.clock.dateStr;
      }
    } else {
      this.closeFlowWs('Outside 07:28-17:02 ET Flow window');
    }
  }

  private startInMemoryIntervals(): void {
    if (this.loopRunning) return;
    this.loopRunning = true;
    this.activeLoopTickAtMs = Date.now();

    this.activeTickTimer = setInterval(() => {
      const now = Date.now();
      if (this.activeLoopTickAtMs > 0) {
        this.dailyStats.activeSec += Math.min(10, Math.max(0, (now - this.activeLoopTickAtMs) / 1000));
      }
      this.activeLoopTickAtMs = now;
      void this.onFast5sTick();
    }, 5_000);

    this.d1FlushTimer = setInterval(() => {
      void this.flushD1Batches();
    }, 30_000);

    this.slowFlushTimer = setInterval(() => {
      void this.onSlow60sTick();
    }, 60_000);
  }

  private stopInMemoryIntervals(): void {
    this.loopRunning = false;
    this.activeLoopTickAtMs = 0;
    if (this.activeTickTimer) {
      clearInterval(this.activeTickTimer);
      this.activeTickTimer = null;
    }
    if (this.d1FlushTimer) {
      clearInterval(this.d1FlushTimer);
      this.d1FlushTimer = null;
    }
    if (this.slowFlushTimer) {
      clearInterval(this.slowFlushTimer);
      this.slowFlushTimer = null;
    }
  }

  private async enterSleepMode(nowMs: number, _etDate: string): Promise<void> {
    this.stopInMemoryIntervals();
    this.closeStreamWs('Market closed / sleeping');
    this.closeFlowWs('Market closed / sleeping');
    this.closeFutuWs('Market closed / sleeping');
    await this.flushAll(true);
    const wakeMs = computeNextCollectorWakeMs(
      nowMs,
      this.hasFutuOAuth,
      Boolean(this.yehangsheApiKey),
    );
    this.nextAlarmMs = wakeMs;
    await this.ctx.storage.setAlarm(wakeMs);
    await this.ctx.storage.put('dailyStats', this.dailyStats);
    await this.persistDailyStatsHistorySnapshot(this.dailyStats);
    this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
  }

  async alarm(): Promise<void> {
    await this.ensureScheduleState(true);
  }

  private reconnectActiveStreamsIfDue(now: number, win: UsMarketWindowState): void {
    const wantYhsEquities = win.isYehangsheHours || now < this.forceWakeUntilMs;
    const wantYhsOptions = win.isSpxOptionQuoteWindow && Boolean(win.activeSpxOptionExpiry);
    const wantYhsStream = (wantYhsEquities || wantYhsOptions) && Boolean(this.yehangsheApiKey);
    const wantYhsFlow =
      (win.isYehangsheFlowWindow || now < this.forceWakeUntilMs) && Boolean(this.yehangsheApiKey);
    const desiredFutuMode = resolveCollectorFutuWsMode(win, this.hasFutuOAuth);

    if (
      wantYhsStream &&
      !this.streamWs &&
      !this.streamConnecting &&
      !this.checkStreamEgressCap() &&
      this.streamWsState !== 'paused-cap' &&
      this.streamWsState !== 'paused-auth' &&
      now >= this.streamRetryAfterMs
    ) {
      void this.connectYehangsheStream(win);
    }

    if (
      wantYhsFlow &&
      !this.flowWs &&
      !this.flowConnecting &&
      this.flowWsState !== 'paused-cap' &&
      this.flowWsState !== 'paused-auth' &&
      now >= this.flowRetryAfterMs
    ) {
      void this.connectYehangsheFlow(win.clock.dateStr);
    }

    if (desiredFutuMode) {
      if (this.futuWs && this.futuWsMode !== desiredFutuMode) {
        this.closeFutuWs(`Switching Futu WS mode -> ${desiredFutuMode}`);
      }
      if (
        !this.futuWs &&
        !this.futuConnecting &&
        this.futuWsState !== 'paused-cap' &&
        this.futuWsState !== 'paused-auth' &&
        now >= this.futuRetryAfterMs
      ) {
        void this.connectFutuWs(desiredFutuMode);
      }
    } else if (this.futuWs) {
      this.closeFutuWs('Outside Futu WS window (overnight / RTH)');
    }
  }

  // ==================== YEHANGSHE OUTBOUND WS ====================

  private async openAuthorizedOrTokenWs(
    httpUrl: string,
    kind: 'stream' | 'flow',
  ): Promise<{ ws: WebSocket; acceptedViaFetch: boolean }> {
    const apiKey = this.yehangsheApiKey;
    if (!apiKey) {
      throw new Error('Missing Yehangshe API Key');
    }

    // Attempt 1: direct WebSocket upgrade with Bearer Authorization header + permessage-deflate
    try {
      const resp = await fetch(httpUrl, {
        headers: {
          Upgrade: 'websocket',
          Authorization: `Bearer ${apiKey}`,
          'Sec-WebSocket-Extensions': 'permessage-deflate',
        },
      });
      const respWithWs = resp as unknown as { status: number; webSocket?: CfWebSocket; text(): Promise<string> };
      if (respWithWs.status === 101 && respWithWs.webSocket) {
        respWithWs.webSocket.accept();
        return {
          ws: respWithWs.webSocket as unknown as WebSocket,
          acceptedViaFetch: true,
        };
      }
      const errBody = await resp.text().catch(() => '');
      console.warn(`[collector:${kind}] direct fetch Upgrade returned HTTP ${resp.status}: ${errBody.slice(0, 140)}`);
    } catch (err) {
      console.warn(
        `[collector:${kind}] direct fetch Upgrade failed, falling back to /v1/stream/token:`,
        err instanceof Error ? err.message : err,
      );
    }

    // Attempt 2: ephemeral stream token subprotocol fallback ['dataplus-v1', token]
    const tok = await this.yehangshe.fetchStreamToken(apiKey);
    const wsUrl =
      kind === 'flow'
        ? tok.flowUrl || 'wss://stream.yehangshe.com/v1/flow/stream'
        : tok.url || 'wss://stream.yehangshe.com/v1/stream';
    const ws = new WebSocket(wsUrl, ['dataplus-v1', tok.token]);
    return { ws, acceptedViaFetch: false };
  }

  private async connectYehangsheStream(win: UsMarketWindowState): Promise<void> {
    if (!this.yehangsheApiKey || this.streamWs || this.streamConnecting || this.checkStreamEgressCap()) {
      return;
    }
    this.streamConnecting = true;
    this.streamWsState = 'connecting';
    this.streamWsDetail = 'Connecting /v1/stream...';
    this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });

    try {
      const now = Date.now();
      const wantsSpxOptions = win.isSpxOptionQuoteWindow && Boolean(win.activeSpxOptionExpiry);
      if (wantsSpxOptions && this.resolveSpxReferenceSpot(now, win, win.activeSpxOptionExpiry) === null) {
        const spotSnap = await this.yehangshe.fetchIndexPriceNow(this.yehangsheApiKey, 'SPX').catch(() => null);
        if (spotSnap && spotSnap.price > 0) {
          this.latestSpot = spotSnap.price;
          this.latestSpxCashTickAtMs = spotSnap.eventTsMs;
          this.latestSpxRefSpot = spotSnap.price;
          this.latestSpxRefSpotAtMs = spotSnap.recvTsMs;
          this.lastEventTsMs = spotSnap.eventTsMs;
          this.lastRecvTsMs = spotSnap.recvTsMs;
        }
      }

      const { ws, acceptedViaFetch } = await this.openAuthorizedOrTokenWs(YEHANGSHE_STREAM_HTTP, 'stream');
      this.streamWs = ws;
      this.streamReadyForSub = false;
      this.streamEquitiesSubscribed = false;
      this.streamSubIndexTickers = [];
      this.streamSubStockTickers = [];
      this.resetPerConnectionStreamSubTracking();
      this.streamSubEtDate = win.clock.dateStr;
      this.streamConnectAttempt = 0;

      const onOpen = () => {
        if (this.streamWs !== ws) return;
        this.streamWsDetail = 'Handshaking /v1/stream (awaiting hello)...';
      };

      ws.addEventListener('message', (ev: Event) => {
        if (this.streamWs !== ws) return;
        const recvTsMs = Date.now();
        const raw = (ev as MessageEvent).data;
        const byteLen =
          typeof raw === 'string'
            ? raw.length
            : raw instanceof ArrayBuffer
              ? raw.byteLength
              : 0;
        this.dailyStats.estEgressBytes += byteLen;
        this.streamEgressBytes += byteLen;
        if (typeof raw === 'string') {
          this.handleYehangsheStreamMessage(raw, recvTsMs);
        }
      });

      ws.addEventListener('error', () => {
        if (this.streamWs !== ws) return;
        this.streamWsState = 'error';
        this.streamWsDetail = 'WebSocket error on /v1/stream';
      });

      ws.addEventListener('close', (ev: Event) => {
        if (this.streamWs !== ws) return;
        const closeEv = ev as CloseEvent;
        this.streamWs = null;
        this.streamReadyForSub = false;
        this.streamEquitiesSubscribed = false;
        this.streamSubIndexTickers = [];
        this.streamSubStockTickers = [];
        this.subscribedContracts = [];
        this.subscribedCenterStrike = null;
        this.resetPerConnectionStreamSubTracking();
        const flushed = this.barAggregator.flushAllOnDisconnect(Date.now());
        if (flushed.length > 0) {
          void this.persistAggregatedBars(flushed, 'yehangshe-ws-1m');
        }
        if (closeEv.code === 4009) {
          this.applyStreamCapPause(
            `Upstream Yehangshe 4009 close: ${closeEv.reason || 'daily 20 GB compressed egress reached'}`,
          );
          void this.ctx.storage.put('dailyStats', this.dailyStats);
        } else if (this.streamWsState !== 'sleeping' && this.streamWsState !== 'paused-cap') {
          this.streamWsState = 'disconnected';
          this.streamWsDetail = `Closed (${closeEv.code || 1006}) ${closeEv.reason || ''}`.trim();
          const backoffMs = Math.min(60_000, 2000 * Math.pow(2, this.streamConnectAttempt++));
          this.streamRetryAfterMs = Date.now() + backoffMs;
        }
        this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
      });

      if (acceptedViaFetch) {
        onOpen();
      } else {
        ws.addEventListener('open', onOpen);
      }
    } catch (err) {
      this.streamWs = null;
      this.streamWsState = 'error';
      this.streamWsDetail = err instanceof Error ? err.message : String(err);
      const backoffMs = Math.min(60_000, 3000 * Math.pow(2, this.streamConnectAttempt++));
      this.streamRetryAfterMs = Date.now() + backoffMs;
    } finally {
      this.streamConnecting = false;
    }
  }

  private resetPerConnectionStreamSubTracking(): void {
    this.streamConnectedAtMs = 0;
    this.streamEquitiesSubSentAtMs = 0;
    this.streamEquitiesSubAcked = false;
    this.streamEquitiesSubUnackedRetries = 0;
    this.streamEquitiesSubRetryAfterMs = 0;
    this.streamIndexSubRetryAfterMs = 0;
    this.streamOptionsSubRetryAfterMs = 0;
    this.stockTradeSilentStage = 0;
  }

  private sendYehangsheInitialSubscriptions(
    _ws: WebSocket,
    win: UsMarketWindowState,
    nowMs = Date.now(),
  ): void {
    this.streamEquitiesSubscribed = false;
    this.streamSubIndexTickers = [];
    this.streamSubStockTickers = [];
    this.subscribedContracts = [];
    this.subscribedCenterStrike = null;
    this.streamEquitiesSubSentAtMs = 0;
    this.streamEquitiesSubAcked = false;
    this.streamEquitiesSubUnackedRetries = 0;
    this.streamEquitiesSubRetryAfterMs = 0;
    this.streamIndexSubRetryAfterMs = 0;
    this.streamOptionsSubRetryAfterMs = 0;
    this.stockTradeSilentStage = 0;
    this.syncYehangsheStreamSubscriptions(win, nowMs);
  }

  private syncYehangsheStreamSubscriptions(win: UsMarketWindowState, nowMs = Date.now()): void {
    const ws = this.streamWs;
    if (!ws || !this.streamReadyForSub || this.streamWsState !== 'connected') return;

    // 1. Equities & Cash Index (`stock-trades` + `index-price`) strictly during 04:00-20:05 ET
    const wantEquities = win.isYehangsheHours || nowMs < this.forceWakeUntilMs;
    const nextIndexTickers =
      wantEquities && this.spotWatchlist.some((t) => t.toUpperCase() === 'SPX') ? ['SPX'] : [];
    const nextStockTickers = wantEquities
      ? this.spotWatchlist
          .map((t) => t.trim().toUpperCase())
          .filter((t) => t && t !== 'SPX' && t !== 'NDX')
      : [];

    const idxChanged =
      nextIndexTickers.length !== this.streamSubIndexTickers.length ||
      nextIndexTickers.some((t, i) => this.streamSubIndexTickers[i] !== t);
    const eqChanged =
      nextStockTickers.length !== this.streamSubStockTickers.length ||
      nextStockTickers.some((t, i) => this.streamSubStockTickers[i] !== t);

    try {
      if (idxChanged) {
        if (this.streamSubIndexTickers.length > 0 && nextIndexTickers.length === 0) {
          ws.send(
            JSON.stringify({
              type: 'unsubscribe',
              id: 'do-idx-unsub',
              channel: 'index-price',
              tickers: this.streamSubIndexTickers,
            }),
          );
          this.streamSubIndexTickers = [];
        } else if (nowMs >= this.streamIndexSubRetryAfterMs) {
          if (this.streamSubIndexTickers.length > 0) {
            ws.send(
              JSON.stringify({
                type: 'unsubscribe',
                id: 'do-idx-unsub',
                channel: 'index-price',
                tickers: this.streamSubIndexTickers,
              }),
            );
          }
          if (nextIndexTickers.length > 0) {
            ws.send(
              JSON.stringify({
                type: 'subscribe',
                id: 'do-idx',
                channel: 'index-price',
                tickers: nextIndexTickers,
              }),
            );
          }
          this.streamSubIndexTickers = nextIndexTickers;
        }
      }

      if (eqChanged) {
        if (this.streamSubStockTickers.length > 0 && nextStockTickers.length === 0) {
          ws.send(
            JSON.stringify({
              type: 'unsubscribe',
              id: 'do-eq-unsub',
              channel: 'stock-trades',
              tickers: this.streamSubStockTickers,
            }),
          );
          this.streamSubStockTickers = [];
          this.streamEquitiesSubSentAtMs = 0;
          this.streamEquitiesSubAcked = false;
          this.streamEquitiesSubUnackedRetries = 0;
          this.stockTradeSilentStage = 0;
        } else if (nowMs >= this.streamEquitiesSubRetryAfterMs) {
          if (this.streamSubStockTickers.length > 0) {
            ws.send(
              JSON.stringify({
                type: 'unsubscribe',
                id: 'do-eq-unsub',
                channel: 'stock-trades',
                tickers: this.streamSubStockTickers,
              }),
            );
          }
          if (nextStockTickers.length > 0) {
            ws.send(
              JSON.stringify({
                type: 'subscribe',
                id: 'do-eq',
                channel: 'stock-trades',
                tickers: nextStockTickers,
              }),
            );
            this.streamEquitiesSubSentAtMs = nowMs;
            this.streamEquitiesSubAcked = false;
            this.streamEquitiesSubUnackedRetries = 0;
            this.stockTradeSilentStage = 0;
          } else {
            this.streamEquitiesSubSentAtMs = 0;
            this.streamEquitiesSubAcked = false;
            this.streamEquitiesSubUnackedRetries = 0;
            this.stockTradeSilentStage = 0;
          }
          this.streamSubStockTickers = nextStockTickers;
        }
      }
      this.streamEquitiesSubscribed =
        this.streamSubIndexTickers.length > 0 || this.streamSubStockTickers.length > 0;
    } catch {
      return;
    }

    // 2. SPXW Option NBBO (`option-quotes`) during Cboe GTH Morning + RTH + Cboe Curb + GTH Night
    const wantOptions = win.isSpxOptionQuoteWindow && Boolean(win.activeSpxOptionExpiry);
    const targetExpiry = wantOptions ? win.activeSpxOptionExpiry! : null;

    if (!wantOptions || !targetExpiry) {
      if (this.subscribedContracts.length > 0) {
        try {
          ws.send(
            JSON.stringify({
              type: 'unsubscribe',
              id: 'do-opt-unsub-eod',
              channel: 'option-quotes',
              contracts: this.subscribedContracts,
            }),
          );
        } catch {
          // ignore
        }
        this.subscribedContracts = [];
        this.subscribedCenterStrike = null;
      }
      this.nbboBook.clear();
      this.nbboLastArchived.clear();
      return;
    }

    if (this.frontExpiry && this.frontExpiry !== targetExpiry) {
      for (const [occ, q] of this.nbboBook.entries()) {
        if (q.expiry !== targetExpiry) {
          this.nbboBook.delete(occ);
          this.nbboLastArchived.delete(occ);
        }
      }
    }

    const spot = this.resolveSpxReferenceSpot(nowMs, win, targetExpiry);
    if (!spot || !(spot > 0)) return;
    const center = Math.round(spot / 5) * 5;
    if (
      this.frontExpiry === targetExpiry &&
      this.subscribedCenterStrike !== null &&
      Math.abs(center - this.subscribedCenterStrike) < 10 &&
      this.subscribedContracts.length > 0
    ) {
      return;
    }

    const nextContracts = buildSpxw0dteContracts(targetExpiry, center, 14);
    const prevSet = new Set(this.subscribedContracts);
    const nextSet = new Set(nextContracts);
    const toUnsub = this.subscribedContracts.filter((c) => !nextSet.has(c));
    const toSub = nextContracts.filter((c) => !prevSet.has(c));
    if (toSub.length > 0 && nowMs < this.streamOptionsSubRetryAfterMs) {
      return;
    }

    try {
      if (toUnsub.length > 0) {
        ws.send(
          JSON.stringify({
            type: 'unsubscribe',
            id: 'do-opt-unsub',
            channel: 'option-quotes',
            contracts: toUnsub,
          }),
        );
        for (const occ of toUnsub) {
          this.nbboBook.delete(occ);
          this.nbboLastArchived.delete(occ);
        }
      }
      if (toSub.length > 0) {
        ws.send(
          JSON.stringify({
            type: 'subscribe',
            id: 'do-opt-sub',
            channel: 'option-quotes',
            contracts: toSub,
          }),
        );
      }
      this.frontExpiry = targetExpiry;
      this.subscribedCenterStrike = center;
      this.subscribedContracts = nextContracts;
    } catch {
      // ignore send error; close handler will clean up
    }
  }

  private handleYehangsheStreamMessage(raw: string, recvTsMs: number): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const typeStr = String(msg.type ?? msg.event ?? '').toLowerCase();
    if (typeStr === 'hello') {
      const ws = this.streamWs;
      if (!ws) return;
      this.streamReadyForSub = true;
      this.streamWsState = 'connected';
      this.streamWsDetail = 'Connected /v1/stream';
      this.streamConnectedAtMs = recvTsMs;
      this.stockTradeSilentStage = 0;
      this.barAggregator.markConnected(recvTsMs);
      const win = getUsMarketWindowState(
        recvTsMs,
        this.hasFutuOAuth,
        this.forceWakeUntilMs,
        Boolean(this.yehangsheApiKey),
      );
      this.sendYehangsheInitialSubscriptions(ws, win, recvTsMs);
      this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
      return;
    }
    if (typeStr === 'subscribed') {
      const ackId = String(msg.id ?? '');
      const ackCh = String(msg.channel ?? '');
      const ackChannels = Array.isArray(msg.channels) ? msg.channels.map((c) => String(c)) : [];
      if (
        ackId === 'do-eq' ||
        ackCh === 'stock-trades' ||
        ackChannels.includes('stock-trades')
      ) {
        this.streamEquitiesSubAcked = true;
        this.streamEquitiesSubUnackedRetries = 0;
      }
      return;
    }
    if (typeStr === 'unsubscribed' || typeStr === 'pong') {
      return;
    }
    if (typeStr === 'ping') {
      try {
        this.streamWs?.send(JSON.stringify({ type: 'pong' }));
      } catch {
        // ignore
      }
      return;
    }
    if (typeStr === 'error' || msg.error) {
      const code = String(msg.code ?? '');
      const text = String(msg.message ?? msg.error ?? 'Unknown WS error');
      this.streamWsDetail = `WS error ${code}: ${text}`.slice(0, 140);
      if (code === '4409' || text.includes('4409')) {
        this.streamRetryAfterMs = Date.now() + 30_000;
      } else if (code === '4009' || text.includes('4009')) {
        this.applyStreamCapPause(`Upstream Yehangshe 4009 cap: ${text}`);
        void this.ctx.storage.put('dailyStats', this.dailyStats);
        this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
      } else {
        const errId = String(msg.id ?? '');
        const errCh = String(msg.channel ?? '');
        if (
          errId === 'do-eq' ||
          errCh === 'stock-trades' ||
          (!errId && !errCh && this.streamSubStockTickers.length > 0 && !this.streamEquitiesSubAcked)
        ) {
          this.streamSubStockTickers = [];
          this.streamEquitiesSubAcked = false;
          this.streamEquitiesSubSentAtMs = 0;
          this.streamEquitiesSubUnackedRetries = 0;
          this.streamEquitiesSubRetryAfterMs = recvTsMs + STREAM_SUB_ERROR_BACKOFF_MS;
        }
        if (errId === 'do-idx' || errCh === 'index-price') {
          this.streamSubIndexTickers = [];
          this.streamIndexSubRetryAfterMs = recvTsMs + STREAM_SUB_ERROR_BACKOFF_MS;
        }
        if (errId === 'do-opt-sub' || errCh === 'option-quotes') {
          this.subscribedContracts = [];
          this.subscribedCenterStrike = null;
          this.streamOptionsSubRetryAfterMs = recvTsMs + STREAM_SUB_ERROR_BACKOFF_MS;
        }
      }
      return;
    }

    const channel = String(msg.channel ?? '');
    if (!channel) return;
    const rowsRaw = Array.isArray(msg.rows)
      ? msg.rows
      : msg.data !== undefined
        ? msg.data
        : msg.payload !== undefined
          ? msg.payload
          : msg;
    const rows: Array<Record<string, unknown>> = Array.isArray(rowsRaw)
      ? (rowsRaw as Array<Record<string, unknown>>)
      : rowsRaw && typeof rowsRaw === 'object'
        ? [rowsRaw as Record<string, unknown>]
        : [];

    if (channel === 'stock-trades' && rows.length > 0) {
      this.lastStockTradeRecvAtMs = recvTsMs;
      this.streamEquitiesSubAcked = true;
      this.streamEquitiesSubUnackedRetries = 0;
      this.stockTradeSilentStage = 0;
      this.stockTradeConsecutiveReconnects = 0;
      this.stockTradeReconnectCooldownUntilMs = 0;
    }

    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      if (channel === 'index-price') {
        const ticker = String(row.ticker ?? 'SPX').toUpperCase();
        const price = Number(row.index_points ?? row.price);
        if (!Number.isFinite(price) || price <= 0) continue;
        const eventTsMs = normalizeWsEventTimeMs(row.as_of ?? msg.ts ?? msg.timestamp, recvTsMs);
        if (ticker === 'SPX') {
          this.latestSpot = price;
          this.latestSpxCashTickAtMs = eventTsMs;
          if (recvTsMs - eventTsMs <= 120_000) {
            this.latestSpxRefSpot = price;
            this.latestSpxRefSpotAtMs = recvTsMs;
          }
        }
        this.ingestPriceTick(
          toChartSymbolFromTicker(ticker) ?? 'US..SPX',
          ticker,
          price,
          0,
          eventTsMs,
          recvTsMs,
          'yehangshe-ws-1m',
        );
      } else if (channel === 'stock-trades') {
        if (isNonOhlcStockTradeRow(row)) continue;
        const ticker = String(row.ticker ?? row.symbol ?? '').toUpperCase();
        const sym = toChartSymbolFromTicker(ticker);
        const price = Number(row.price_usd ?? row.price);
        const size = Math.max(0, Number(row.size ?? 0) || 0);
        if (!sym || !Number.isFinite(price) || price <= 0) continue;
        const eventTsMs = normalizeWsEventTimeMs(row.reported_at ?? msg.ts ?? msg.timestamp, recvTsMs);
        this.ingestPriceTick(sym, ticker, price, size, eventTsMs, recvTsMs, 'yehangshe-ws-1m');
      } else if (channel === 'option-quotes') {
        const contractRaw = String(row.contract_symbol ?? row.symbol ?? '');
        const parsed = parseOccContract(contractRaw);
        if (!parsed) continue;
        const bid = Math.max(0, Number(row.bid_usd ?? row.bid ?? 0) || 0);
        const ask = Math.max(0, Number(row.ask_usd ?? row.ask ?? 0) || 0);
        const midRaw = Number(row.mid_usd ?? row.mid ?? 0);
        const mid =
          Number.isFinite(midRaw) && midRaw > 0
            ? midRaw
            : bid > 0 && ask > 0
              ? (bid + ask) / 2
              : Math.max(bid, ask);
        const bidSize = Math.max(0, Number(row.bid_size ?? 0) || 0);
        const askSize = Math.max(0, Number(row.ask_size ?? 0) || 0);
        const eventTsMs = normalizeWsEventTimeMs(row.quoted_at ?? msg.ts ?? msg.timestamp, recvTsMs);
        const spotAtRecv =
          (this.latestSpxRefSpot && recvTsMs - this.latestSpxRefSpotAtMs <= 180_000
            ? this.latestSpxRefSpot
            : this.latestSpot) ?? undefined;

        this.lastEventTsMs = eventTsMs;
        this.lastRecvTsMs = recvTsMs;
        this.nbboBook.set(parsed.occNoPrefix, {
          occNoPrefix: parsed.occNoPrefix,
          expiry: parsed.expiry,
          right: parsed.right,
          strike: parsed.strike,
          bid,
          ask,
          mid,
          bidSize,
          askSize,
          eventTsMs,
          recvTsMs,
          spotAtRecv,
        });
        const prevArch = this.nbboLastArchived.get(parsed.occNoPrefix);
        const priceChanged = !prevArch || prevArch.bid !== bid || prevArch.ask !== ask;
        const intervalDue = !prevArch || recvTsMs - prevArch.atMs >= 250;
        if (priceChanged || intervalDue) {
          this.nbboLastArchived.set(parsed.occNoPrefix, { bid, ask, atMs: recvTsMs });
          this.dailyStats.nbboRowsArchived += 1;
          this.pushArchiveEntry(
            'nbbo',
            parsed.root === 'SPXW' ? 'SPX' : parsed.root,
            {
              c: parsed.occNoPrefix,
              b: bid,
              a: ask,
              m: mid,
              bs: bidSize,
              as: askSize,
              event_ts_ms: eventTsMs,
              recv_ts_ms: recvTsMs,
            },
            eventTsMs,
            recvTsMs,
          );
        }
      }
    }
  }

  private ingestPriceTick(
    symbol: ChartSymbol,
    ticker: string,
    price: number,
    volumeDelta: number,
    eventTsMs: number,
    recvTsMs: number,
    sourcePrefix: 'yehangshe-ws-1m' | 'futu-ws-1m' = 'yehangshe-ws-1m',
  ): void {
    this.lastEventTsMs = eventTsMs;
    this.lastRecvTsMs = recvTsMs;

    const tickSource: 'yehangshe' | 'futu' = sourcePrefix === 'futu-ws-1m' ? 'futu' : 'yehangshe';
    const agg = tickSource === 'futu' ? this.futuBarAggregator : this.barAggregator;

    const { closed, accepted } = agg.ingestTickWithStatus({
      symbol,
      price,
      volumeDelta,
      timeMs: eventTsMs,
      nowMs: recvTsMs,
    });
    if (closed.length > 0) {
      void this.persistAggregatedBars(closed, sourcePrefix);
    }

    this.dailyStats.tickRowsArchived += 1;
    this.pushArchiveEntry(
      'ticks',
      ticker,
      {
        ticker,
        symbol,
        source: tickSource,
        price,
        size: volumeDelta,
        ...(accepted ? {} : { outlier_filtered: true }),
        event_ts_ms: eventTsMs,
        recv_ts_ms: recvTsMs,
      },
      eventTsMs,
      recvTsMs,
    );

    if (!accepted) return;

    const cleanTicker = ticker.trim().toUpperCase();
    if (cleanTicker && price > 0) {
      this.lastSpotByTicker.set(cleanTicker, { price, tsMs: recvTsMs });
      const cashStale =
        this.latestSpxCashTickAtMs === 0 || recvTsMs - this.latestSpxCashTickAtMs > 120_000;
      if (cashStale) {
        if (cleanTicker === 'SPY' && this.spxLatestRatio && this.spxLatestRatio > 0) {
          this.latestSpxRefSpot = +(price * this.spxLatestRatio).toFixed(2);
          this.latestSpxRefSpotAtMs = recvTsMs;
        } else if (
          (cleanTicker === 'ESMAIN' || cleanTicker === 'ES') &&
          this.spxLatestBasis !== null
        ) {
          this.latestSpxRefSpot = +(price - this.spxLatestBasis).toFixed(2);
          this.latestSpxRefSpotAtMs = recvTsMs;
        }
      }
    }

    const bcastKey = `${symbol}|${tickSource}`;
    const lastSent = this.lastTickBroadcastAt.get(bcastKey) ?? 0;
    const minuteSec = Math.floor(eventTsMs / 60_000) * 60;
    const isIdxFutuVol =
      (symbol === 'US..SPX' || symbol === 'US..NDX') && tickSource === 'futu' && volumeDelta > 0;
    const pending = this.pendingBroadcastVol.get(bcastKey);
    const minuteChanged = Boolean(pending && pending.minuteSec !== minuteSec && pending.vol > 0);

    if (isIdxFutuVol || minuteChanged || recvTsMs - lastSent >= 250) {
      const carryVol = pending && pending.minuteSec === minuteSec ? pending.vol : 0;
      this.pendingBroadcastVol.delete(bcastKey);
      this.lastTickBroadcastAt.set(bcastKey, recvTsMs);
      this.broadcast('ticks', {
        type: 'tick',
        symbol,
        ticker,
        source: tickSource,
        price,
        size: carryVol + volumeDelta,
        timeMs: eventTsMs,
        recvTimeMs: recvTsMs,
      });
    } else if (volumeDelta > 0) {
      this.pendingBroadcastVol.set(bcastKey, {
        minuteSec,
        vol: (pending && pending.minuteSec === minuteSec ? pending.vol : 0) + volumeDelta,
      });
    }
  }

  private async connectYehangsheFlow(etDate: string): Promise<void> {
    if (!this.yehangsheApiKey || this.flowWs || this.flowConnecting) return;
    this.flowConnecting = true;
    this.flowWsState = 'connecting';
    this.flowWsDetail = 'Connecting /v1/flow/stream...';

    try {
      const { ws, acceptedViaFetch } = await this.openAuthorizedOrTokenWs(YEHANGSHE_FLOW_HTTP, 'flow');
      this.flowWs = ws;
      this.flowSubEtDate = etDate;
      this.flowConnectAttempt = 0;

      const onOpen = () => {
        if (this.flowWs !== ws) return;
        this.flowWsDetail = 'Handshaking /v1/flow/stream (awaiting hello)...';
      };

      ws.addEventListener('message', (ev: Event) => {
        if (this.flowWs !== ws) return;
        const recvTsMs = Date.now();
        const raw = (ev as MessageEvent).data;
        const byteLen =
          typeof raw === 'string'
            ? raw.length
            : raw instanceof ArrayBuffer
              ? raw.byteLength
              : 0;
        // Yehangshe's 20 GB/day (4009) egress cap applies only to /v1/stream, not /v1/flow/stream.
        // Keep flowEgressBytes separate so flow traffic does not falsely trip DAILY_LIMITS.estEgressLimitBytes.
        this.flowEgressBytes += byteLen;
        this.dailyStats.flowEgressBytes += byteLen;
        if (typeof raw === 'string') {
          this.handleYehangsheFlowMessage(raw, recvTsMs);
        }
      });

      ws.addEventListener('error', () => {
        if (this.flowWs !== ws) return;
        this.flowWsState = 'error';
        this.flowWsDetail = 'WebSocket error on /v1/flow/stream';
      });

      ws.addEventListener('close', (ev: Event) => {
        if (this.flowWs !== ws) return;
        const closeEv = ev as CloseEvent;
        this.flowWs = null;
        if (this.flowWsState !== 'sleeping' && this.flowWsState !== 'paused-cap') {
          this.flowWsState = 'disconnected';
          this.flowWsDetail = `Closed (${closeEv.code || 1006})`;
          const backoffMs = Math.min(60_000, 2000 * Math.pow(2, this.flowConnectAttempt++));
          this.flowRetryAfterMs = Date.now() + backoffMs;
        }
      });

      if (acceptedViaFetch) {
        onOpen();
      } else {
        ws.addEventListener('open', onOpen);
      }
    } catch (err) {
      this.flowWs = null;
      this.flowWsState = 'error';
      this.flowWsDetail = err instanceof Error ? err.message : String(err);
      const backoffMs = Math.min(60_000, 3000 * Math.pow(2, this.flowConnectAttempt++));
      this.flowRetryAfterMs = Date.now() + backoffMs;
    } finally {
      this.flowConnecting = false;
    }
  }

  private handleYehangsheFlowMessage(raw: string, recvTsMs: number): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const typeStr = String(msg.type ?? msg.event ?? '').toLowerCase();
    if (typeStr === 'hello') {
      const ws = this.flowWs;
      if (!ws) return;
      const targetDate = formatEtDate(recvTsMs) || this.flowSubEtDate;
      this.flowSubEtDate = targetDate;
      this.flowWsState = 'connected';
      const subMsg = buildYehangsheFlowSubscribeMessage(this.spotWatchlist, 'do-flow');
      this.subscribedFlowTickers = subMsg.filter.tickers;
      this.subscribedFlowWatchedSet = buildYehangsheFlowWatchedSet(this.subscribedFlowTickers);
      this.flowWsDetail = `Subscribed flow (${this.subscribedFlowTickers.length} tickers, all exp/kinds)`;
      try {
        ws.send(JSON.stringify(subMsg));
      } catch {
        // ignore send error
      }
      return;
    }
    if (typeStr === 'subscribed' || typeStr === 'unsubscribed' || typeStr === 'pong' || typeStr === 'resync') {
      return;
    }
    if (typeStr === 'subscribe_rejected') {
      this.flowWsDetail = `Subscribe rejected: ${String(msg.reason ?? 'unknown')}`.slice(0, 140);
      return;
    }
    if (typeStr === 'ping') {
      try {
        this.flowWs?.send(JSON.stringify({ type: 'pong' }));
      } catch {
        // ignore
      }
      return;
    }
    if (typeStr === 'error' || msg.error) {
      const text = String(msg.message ?? msg.error ?? 'Flow WS error');
      this.flowWsDetail = text.slice(0, 140);
      if (text.includes('4409')) {
        this.flowRetryAfterMs = Date.now() + 30_000;
      }
      return;
    }

    const rowsRaw = Array.isArray(msg.rows) ? msg.rows : msg.data !== undefined ? msg.data : msg;
    const rows: Array<Record<string, unknown>> = Array.isArray(rowsRaw)
      ? (rowsRaw as Array<Record<string, unknown>>)
      : rowsRaw && typeof rowsRaw === 'object'
        ? [rowsRaw as Record<string, unknown>]
        : [];

    const activeDate = this.flowSubEtDate || formatEtDate(recvTsMs);
    const analyticsExpiry = this.frontExpiry || activeDate;
    const batchWin = getUsMarketWindowState(
      recvTsMs,
      this.hasFutuOAuth,
      this.forceWakeUntilMs,
      Boolean(this.yehangsheApiKey),
    );
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const classified = classifyYehangsheFlowRow(row, analyticsExpiry, this.subscribedFlowWatchedSet);
      if (!classified.watched) continue;

      const prem = Number(row.premium_usd ?? 0);
      if (!Number.isFinite(prem) || prem <= 0) continue;

      const eventTsMs = normalizeWsEventTimeMs(
        row.occurred_at ?? row.bucket_end_at ?? msg.ts,
        recvTsMs,
      );
      this.lastEventTsMs = eventTsMs;
      this.lastRecvTsMs = recvTsMs;

      this.dailyStats.flowRowsArchived += 1;
      this.pushArchiveEntry(
        'flow',
        classified.archiveTicker,
        {
          ...row,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
        },
        eventTsMs,
        recvTsMs,
      );

      // Collect single-leg NBBO / fill quotes across watched equity/ETF/SPXW tickers for live ATM Straddle fallback & multi-ticker approx straddles
      const flowTicker = classified.archiveTicker;
      const rightRawFlow = String(row.right ?? '').trim().toUpperCase();
      const rightSide: 'CALL' | 'PUT' | null =
        rightRawFlow === 'C' || rightRawFlow === 'CALL'
          ? 'CALL'
          : rightRawFlow === 'P' || rightRawFlow === 'PUT'
            ? 'PUT'
            : classified.occParsed?.right ?? null;
      const rightKeyChar: 'C' | 'P' | null =
        rightSide === 'CALL' ? 'C' : rightSide === 'PUT' ? 'P' : null;
      const kindLowerFlow = String(row.kind ?? '').trim().toLowerCase();
      const stratLowerFlow = String(row.strategy ?? '').trim().toLowerCase();
      const isSingleLegFlow =
        kindLowerFlow !== 'package' &&
        !(Number(row.leg_count ?? 0) > 1) &&
        (stratLowerFlow === '' || stratLowerFlow === 'single') &&
        !row.contains_stock_leg;
      const isEligibleStraddleTicker =
        flowTicker !== '' &&
        flowTicker !== 'ALL' &&
        flowTicker !== 'VIX' &&
        flowTicker !== 'SPXO' &&
        (flowTicker !== 'SPX' ||
          (classified.occParsed
            ? classified.occParsed.root === 'SPXW'
            : String(row.ticker ?? '').trim().toUpperCase() === 'SPXW'));

      if (isSingleLegFlow && isEligibleStraddleTicker && rightSide && rightKeyChar) {
        const expStr = String(row.expiration ?? classified.occParsed?.expiry ?? '').trim();
        const maxExpDays = flowTicker === 'SPX' ? 7 : 45;
        const maxFrontExp = addCalendarDaysIso(activeDate, maxExpDays);
        if (/^\d{4}-\d{2}-\d{2}$/.test(expStr) && expStr >= activeDate && expStr <= maxFrontExp) {
          let flowStrike = Number(row.max_strike_usd ?? row.min_strike_usd ?? 0);
          if (!(flowStrike > 0) && classified.occParsed) {
            flowStrike = classified.occParsed.strike;
          }
          const nbboBid = Number(row.nbbo_bid_usd ?? 0);
          const nbboAsk = Number(row.nbbo_ask_usd ?? 0);
          const underlying = Number(row.underlying_price_usd ?? 0);
          if (Number.isFinite(underlying) && underlying > 0) {
            this.lastSpotByTicker.set(flowTicker, { price: underlying, tsMs: recvTsMs });
          }
          const cachedSpotEntry = this.lastSpotByTicker.get(flowTicker);
          const freshCachedSpot =
            cachedSpotEntry && cachedSpotEntry.price > 0 && recvTsMs - cachedSpotEntry.tsMs <= 300_000
              ? cachedSpotEntry.price
              : null;
          const knownSpot =
            Number.isFinite(underlying) && underlying > 0
              ? underlying
              : freshCachedSpot;

          const hasNbbo =
            Number.isFinite(nbboBid) &&
            Number.isFinite(nbboAsk) &&
            nbboBid > 0 &&
            nbboAsk >= nbboBid;
          let midQuote = 0;
          let quoteQuality: 'nbbo' | 'fill' = 'nbbo';
          let storedBid = nbboBid;
          let storedAsk = nbboAsk;
          if (hasNbbo) {
            midQuote = (nbboBid + nbboAsk) / 2;
            quoteQuality = 'nbbo';
          } else if (flowTicker !== 'SPX') {
            const avgFillRaw = Number(row.avg_fill_usd ?? row.last_fill_usd ?? 0);
            const contractsFlow = Number(row.contracts ?? 0);
            const fallbackFill =
              Number.isFinite(contractsFlow) && contractsFlow > 0
                ? prem / (contractsFlow * 100)
                : 0;
            const fillPrice =
              Number.isFinite(avgFillRaw) && avgFillRaw > 0 ? avgFillRaw : fallbackFill;
            if (Number.isFinite(fillPrice) && fillPrice > 0) {
              midQuote = fillPrice;
              quoteQuality = 'fill';
              storedBid = 0;
              storedAsk = 0;
            }
          }

          const maxIngestDistPct = flowTicker === 'SPX' ? 0.05 : 0.10;
          if (
            Number.isFinite(flowStrike) &&
            flowStrike > 0 &&
            midQuote > 0 &&
            (knownSpot === null ||
              !(knownSpot > 0) ||
              Math.abs(flowStrike - knownSpot) / knownSpot <= maxIngestDistPct)
          ) {
            const minIvFlow = Number(row.min_iv_pct);
            const maxIvFlow = Number(row.max_iv_pct);
            const ivSamplesFlow = [minIvFlow, maxIvFlow].filter((v) => Number.isFinite(v) && v > 0);
            let ivFlowDec: number | null = null;
            if (ivSamplesFlow.length > 0) {
              const avg = ivSamplesFlow.reduce((a, b) => a + b, 0) / ivSamplesFlow.length;
              ivFlowDec = avg > 3 ? avg / 100 : avg;
              if (!(ivFlowDec > 0.01 && ivFlowDec < 5.0)) ivFlowDec = null;
            }
            let tBook = this.flowNbboBook.get(flowTicker);
            if (!tBook) {
              tBook = new Map();
              this.flowNbboBook.set(flowTicker, tBook);
            }
            const qKey = `${expStr}|${flowStrike}|${rightKeyChar}`;
            const prevQ = tBook.get(qKey);
            const prevIsRecentNbbo =
              prevQ !== undefined &&
              prevQ.quoteQuality !== 'fill' &&
              (prevQ.eventTsMs > eventTsMs || recvTsMs - prevQ.recvTsMs < 30_000);
            const allowOverwrite =
              !prevQ ||
              (quoteQuality === 'nbbo'
                ? eventTsMs >= prevQ.eventTsMs ||
                  (prevQ.quoteQuality === 'fill' && prevQ.eventTsMs - eventTsMs <= 30_000)
                : !prevIsRecentNbbo && eventTsMs >= prevQ.eventTsMs);
            if (allowOverwrite) {
              tBook.set(qKey, {
                ticker: flowTicker,
                expiry: expStr,
                right: rightSide,
                strike: flowStrike,
                bid: storedBid,
                ask: storedAsk,
                mid: midQuote,
                spotAtRecv: knownSpot !== null && knownSpot > 0 ? knownSpot : null,
                ivDecimal: ivFlowDec,
                eventTsMs,
                recvTsMs,
                quoteQuality,
              });
            }
            if (tBook.size > 160) {
              const cutoff = recvTsMs - 960_000;
              for (const [k, q] of tBook.entries()) {
                if (q.recvTsMs < cutoff || q.expiry < activeDate) {
                  tBook.delete(k);
                }
              }
              if (tBook.size > 160) {
                const oldest = Array.from(tBook.entries()).sort(
                  (a, b) => a[1].recvTsMs - b[1].recvTsMs,
                );
                for (let i = 0; i < oldest.length - 160; i++) {
                  tBook.delete(oldest[i]![0]);
                }
              }
            }
            const curPinned = this.frontFlowExpiryByTicker.get(flowTicker);
            if (!curPinned || curPinned < activeDate || expStr < curPinned) {
              this.frontFlowExpiryByTicker.set(flowTicker, expStr);
            }
            const strikeExpKey = `${flowTicker}|${expStr}`;
            let strikeSet = this.flowObservedStrikesByTickerExp.get(strikeExpKey);
            if (!strikeSet) {
              strikeSet = new Set<number>();
              this.flowObservedStrikesByTickerExp.set(strikeExpKey, strikeSet);
            }
            if (strikeSet.size < 60) {
              strikeSet.add(flowStrike);
            }
          }
        }
      }

      // Ingest ALL SPX/SPXW options flow (0DTE + Rest, order + package) across RTH + Curb (09:30–17:00 ET)
      if (classified.archiveTicker === 'SPX' && isSpxFlowSessionEtTimestamp(eventTsMs)) {
        const spotForHiro =
          this.resolveSpxReferenceSpot(recvTsMs, batchWin) ??
          (Number(row.underlying_price_usd ?? 0) || (this.lastSpotByTicker.get('SPX')?.price ?? 0));
        if (spotForHiro > 0) {
          if (!this.hiroAccumulator || this.hiroSessionDate !== activeDate) {
            this.hiroSessionDate = activeDate;
            this.hiroAccumulator = new HiroAccumulator('SPX', activeDate);
          }
          const nbboLookup = (occNoPrefix: string): HiroNbboSample | null => {
            const q = this.nbboBook.get(occNoPrefix);
            if (q && recvTsMs - q.recvTsMs <= 45_000 && q.bid > 0 && q.ask > q.bid) {
              return { bid: q.bid, ask: q.ask, mid: q.mid };
            }
            const sBook = this.flowNbboBook.get('SPX');
            if (sBook) {
              const parsed = parseOccContract(occNoPrefix);
              if (parsed) {
                const fq = sBook.get(`${parsed.expiry}|${parsed.strike}|${parsed.right === 'CALL' ? 'C' : 'P'}`);
                if (fq && recvTsMs - fq.recvTsMs <= 45_000 && fq.bid > 0 && fq.ask > fq.bid) {
                  return { bid: fq.bid, ask: fq.ask, mid: fq.mid };
                }
              }
            }
            return null;
          };
          this.hiroAccumulator.ingestFlowRow(row, {
            spot: spotForHiro,
            impliedForward: this.latestSkewbotFrame?.latestPoint?.impliedForward ?? null,
            atmIv: this.latestSkewbotFrame?.latestPoint?.atmStraddleIv ?? null,
            eventTsMs,
            nbboLookup,
          });
        }
      }

      // Only clean single-leg SPXW 0DTE flow enters Skewbot Taker/Txn Flex and SPX Flow Pulse accumulators
      if (!classified.entersSpx0dteAnalytics) {
        continue;
      }

      const rightRaw = String(row.right ?? '').toUpperCase();
      if (rightRaw !== 'C' && rightRaw !== 'P') continue;
      const right: 'CALL' | 'PUT' = rightRaw === 'C' ? 'CALL' : 'PUT';
      const contracts = Math.max(0, Number(row.contracts ?? 0) || 0);

      let strike = Number(row.max_strike_usd ?? row.min_strike_usd ?? 0);
      if (!(strike > 0) && classified.occParsed) {
        strike = classified.occParsed.strike;
      }
      if (!Number.isFinite(strike) || strike <= 0) continue;

      const side = String(row.side ?? '').toLowerCase();
      const isBuy = side === 'at_ask' || side === 'above_ask';
      const isSell = side === 'at_bid' || side === 'below_bid';
      const buyUsd = isBuy ? prem : isSell ? 0 : prem * 0.5;
      const sellUsd = isSell ? prem : isBuy ? 0 : prem * 0.5;

      const minIvRaw = Number(row.min_iv_pct);
      const maxIvRaw = Number(row.max_iv_pct);
      const ivSamples = [minIvRaw, maxIvRaw].filter((v) => Number.isFinite(v) && v > 0);
      let ivDecimal: number | null = null;
      if (ivSamples.length > 0) {
        const avg = ivSamples.reduce((a, b) => a + b, 0) / ivSamples.length;
        ivDecimal = avg > 3 ? avg / 100 : avg;
        if (!(ivDecimal > 0.01 && ivDecimal < 3)) ivDecimal = null;
      }

      const rawAggId = typeof row.aggregate_id === 'string' ? row.aggregate_id.trim() : '';
      const aggId = rawAggId.length > 0 ? rawAggId : null;
      const printCountRaw = Number(row.print_count ?? 0);
      const printCount =
        Number.isFinite(printCountRaw) && printCountRaw > 0 ? Math.floor(printCountRaw) : 0;
      const buyVol = isBuy ? contracts : 0;
      const sellVol = isSell ? contracts : 0;
      const key = `${strike}_${rightRaw}`;

      // Upstream /v1/flow/stream emits cumulative replacement snapshots for the same aggregate_id;
      // subtract any earlier snapshot before applying the newer cumulative state so Skewbot/FlowPulse do not double-count.
      const prevAgg = aggId ? this.seenSpx0dteFlowByAggId.get(aggId) : undefined;
      if (prevAgg) {
        if (
          (printCount > 0 && prevAgg.printCount > 0 && printCount < prevAgg.printCount) ||
          (printCount === prevAgg.printCount &&
            contracts < prevAgg.contracts &&
            buyUsd + sellUsd < prevAgg.buyUsd + prevAgg.sellUsd)
        ) {
          continue;
        }
        const prevCur = this.cumFlowByContract.get(prevAgg.contractKey);
        if (prevCur) {
          prevCur.cumBuyUsd = Math.max(0, prevCur.cumBuyUsd - prevAgg.buyUsd);
          prevCur.cumSellUsd = Math.max(0, prevCur.cumSellUsd - prevAgg.sellUsd);
          prevCur.cumBuyVol = Math.max(0, prevCur.cumBuyVol - prevAgg.buyVol);
          prevCur.cumSellVol = Math.max(0, prevCur.cumSellVol - prevAgg.sellVol);
        }
      }

      const nextRecentEvent: FlowRecentEvent = {
        ...(aggId ? { aggregateId: aggId } : {}),
        strike,
        right,
        buyUsd,
        sellUsd,
        size: Math.max(1, contracts),
        ivDecimal,
        eventTsMs,
        recvTsMs,
      };
      if (aggId && prevAgg) {
        let replaced = false;
        for (let i = this.recentFlowEvents.length - 1; i >= 0; i--) {
          if (this.recentFlowEvents[i]!.aggregateId === aggId) {
            this.recentFlowEvents[i] = nextRecentEvent;
            replaced = true;
            break;
          }
        }
        if (!replaced) {
          this.recentFlowEvents.push(nextRecentEvent);
        }
      } else {
        this.recentFlowEvents.push(nextRecentEvent);
      }

      const cur = this.cumFlowByContract.get(key) ?? {
        strike,
        right: rightRaw as 'C' | 'P',
        cumBuyUsd: 0,
        cumSellUsd: 0,
        cumBuyVol: 0,
        cumSellVol: 0,
        askSweep: false,
        bidSweep: false,
      };
      cur.cumBuyUsd += buyUsd;
      cur.cumSellUsd += sellUsd;
      if (isBuy) {
        cur.cumBuyVol += contracts;
        if (row.has_sweep) cur.askSweep = true;
      } else if (isSell) {
        cur.cumSellVol += contracts;
        if (row.has_sweep) cur.bidSweep = true;
      }
      this.cumFlowByContract.set(key, cur);

      if (aggId) {
        this.seenSpx0dteFlowByAggId.delete(aggId);
        this.seenSpx0dteFlowByAggId.set(aggId, {
          contractKey: key,
          buyUsd,
          sellUsd,
          buyVol,
          sellVol,
          contracts,
          printCount,
          recvTsMs,
        });
      }
      this.flowEventsSinceLastGen += 1;
    }
  }

  // ==================== FUTU OUTBOUND WS (OVERNIGHT + RTH INDEX VOLUME) ====================

  private getOvernightStockSymbols(): string[] {
    const syms: string[] = ['US.SPY', 'US.QQQ'];
    for (const tk of this.spotWatchlist) {
      const sym = toChartSymbolFromTicker(tk);
      if (sym && isStockSymbol(sym) && !syms.includes(sym)) {
        syms.push(sym);
      }
    }
    return syms;
  }

  private async connectFutuWs(mode: CollectorFutuWsMode): Promise<void> {
    if (!this.hasFutuOAuth || this.futuWs || this.futuConnecting) return;
    this.futuConnecting = true;
    try {
      const token = await this.futuOAuth.getValidAccessToken().catch(() => null);
      if (!token) {
        const status = this.futuOAuth.getLastRefreshStatus();
        const errMsg = this.futuOAuth.getLastRefreshError() || 'Futu OAuth unavailable';
        const isPermanent = status === 400 || status === 401 || !this.futuOAuth.getState().authorized;
        this.futuWsMode = null;
        this.futuWsState = 'paused-auth';
        this.futuWsDetail = errMsg;
        this.futuRetryAfterMs = Date.now() + (isPermanent ? 15 * 60_000 : 60_000);
        if (!this.futuOAuth.getState().authorized) {
          this.hasFutuOAuth = false;
        }
        return;
      }

      this.futuWsMode = mode;
      this.futuWsState = 'connecting';
      this.futuWsDetail =
        mode === 'rth-index'
          ? 'Connecting Futu RTH index WS...'
          : 'Connecting Futu overnight WS...';
      this.futuAuthed = false;

      const subSymbols: string[] =
        mode === 'rth-index'
          ? [...FUTU_RTH_INDEX_SYMBOLS]
          : [...this.getOvernightStockSymbols(), 'US.ESmain', 'US.NQmain'];

      try {
        let ws: WebSocket | null = null;
        let acceptedViaFetch = false;
        try {
          const resp = await fetch(FUTU_WS_HTTP, { headers: { Upgrade: 'websocket' } });
          const respWithWs = resp as unknown as { status: number; webSocket?: CfWebSocket };
          if (respWithWs.status === 101 && respWithWs.webSocket) {
            respWithWs.webSocket.accept();
            ws = respWithWs.webSocket as unknown as WebSocket;
            acceptedViaFetch = true;
          }
        } catch {
          // Fall back to standard WebSocket constructor if fetch Upgrade is unsupported
        }
        if (!ws) {
          ws = new WebSocket(FUTU_WS_ENDPOINT);
        }
        this.futuWs = ws;

        const sendAuth = () => {
          if (this.futuWs !== ws) return;
          ws.send(
            JSON.stringify({
              action: 'auth',
              data: {
                auth_type: 'oauth2',
                authorization: `Bearer ${token}`,
              },
            }),
          );
        };

        ws.addEventListener('message', (ev: Event) => {
          if (this.futuWs !== ws) return;
          const recvTsMs = Date.now();
          const raw = (ev as MessageEvent).data;
          if (typeof raw !== 'string') return;
          this.handleFutuMessage(ws, raw, recvTsMs, mode, subSymbols);
        });

        ws.addEventListener('error', () => {
          if (this.futuWs !== ws) return;
          this.futuWsState = 'error';
          this.futuWsDetail = 'Futu WS error';
        });

        ws.addEventListener('close', () => {
          if (this.futuWs !== ws) return;
          this.futuWs = null;
          this.futuWsMode = null;
          this.futuAuthed = false;
          this.futuWsCumVol.clear();
          const flushed = this.futuBarAggregator.flushAllOnDisconnect(Date.now());
          if (flushed.length > 0) {
            void this.persistAggregatedBars(flushed, 'futu-ws-1m');
          }
          if (this.futuWsState !== 'sleeping') {
            this.futuWsState = 'disconnected';
            this.futuRetryAfterMs = Date.now() + 5000;
            this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
          }
        });

        if (acceptedViaFetch) {
          sendAuth();
        } else {
          ws.addEventListener('open', sendAuth);
        }
      } catch (err) {
        this.futuWs = null;
        this.futuWsMode = null;
        this.futuWsState = 'error';
        this.futuWsDetail = err instanceof Error ? err.message : String(err);
        this.futuRetryAfterMs = Date.now() + 10_000;
      }
    } finally {
      this.futuConnecting = false;
    }
  }

  private handleFutuMessage(
    ws: WebSocket,
    raw: string,
    recvTsMs: number,
    mode: CollectorFutuWsMode,
    subSymbols: string[],
  ): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }
    const msgType = String(msg.type ?? msg.action ?? '').toUpperCase();
    const errCode = Number(msg.code ?? msg.ret_code ?? 0);

    if (!this.futuAuthed && msgType !== 'QUOTE' && msgType !== 'TICKER' && msgType !== 'MARKET_STATE') {
      if (errCode !== 0 || msg.ok === false || msg.success === false || msgType === 'ERROR') {
        this.futuWsState = 'error';
        this.futuWsDetail = `Futu auth failed: ${String(msg.message ?? errCode)}`;
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.futuAuthed = true;
      this.futuWsState = 'connected';
      this.futuWsDetail =
        mode === 'rth-index'
          ? `RTH index volume connected (${subSymbols.join(', ')})`
          : `Overnight connected (${subSymbols.length} syms)`;
      this.futuBarAggregator.markConnected(recvTsMs);
      this.futuWsCumVol.clear();
      ws.send(JSON.stringify({ id: `sub-q-${recvTsMs}`, action: 'subscribe', quote: subSymbols }));
      if (mode === 'overnight') {
        ws.send(JSON.stringify({ id: `sub-t-${recvTsMs}`, action: 'subscribe', ticker: subSymbols }));
      }
      this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
      return;
    }

    const pushTsMs = normalizeWsEventTimeMs(msg.timestamp, recvTsMs);
    if (msgType === 'TICKER') {
      const payload = (msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
        ? msg.data
        : msg) as Record<string, unknown>;
      const items = Array.isArray(msg.data)
        ? msg.data
        : Array.isArray(payload.ticker_list)
          ? payload.ticker_list
          : [payload];
      for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const sym = String(item.code ?? item.symbol ?? msg.symbol ?? payload.symbol ?? '');
        if (!sym.startsWith('US.')) continue;
        const price = Number(item.price ?? item.last_price);
        if (!Number.isFinite(price) || price <= 0) continue;
        const size = Math.max(0, Number(item.volume ?? item.size ?? 0) || 0);
        const eventTsMs = normalizeWsEventTimeMs(
          item.time_ms ?? item.data_time_ms ?? item.timestamp ?? item.time,
          pushTsMs,
        );
        this.ingestPriceTick(
          sym as ChartSymbol,
          toTickerFromChartSymbol(sym),
          price,
          size,
          eventTsMs,
          recvTsMs,
          'futu-ws-1m',
        );
      }
    } else if (msgType === 'QUOTE') {
      const payload = (msg.data && typeof msg.data === 'object' ? msg.data : msg) as Record<string, unknown>;
      const sym = String(msg.symbol ?? payload.symbol ?? payload.code ?? '');
      if (!sym.startsWith('US.')) return;
      const isIdx = sym === 'US..SPX' || sym === 'US..NDX';

      if (isIdx) {
        const price = Number(payload.last_price ?? payload.price);
        if (!Number.isFinite(price) || price <= 0) return;
        const eventTsMs = normalizeWsEventTimeMs(
          payload.data_time_ms ?? payload.data_time,
          pushTsMs,
        );
        if (!isUsRegularTradingHour(Math.floor(eventTsMs / 1000))) return;

        let deltaVol = 0;
        if (payload.volume !== undefined && payload.volume !== null && payload.volume !== '') {
          const rawCumVol = Number(payload.volume);
          if (Number.isFinite(rawCumVol) && rawCumVol >= 0) {
            const sessionKey = `CASH:${formatEtDate(eventTsMs)}`;
            const prev = this.futuWsCumVol.get(sym);
            if (prev && prev.sessionKey === sessionKey) {
              if (rawCumVol > prev.volume) {
                deltaVol = rawCumVol - prev.volume;
                this.futuWsCumVol.set(sym, { sessionKey, volume: rawCumVol });
              }
            } else {
              this.futuWsCumVol.set(sym, { sessionKey, volume: rawCumVol });
            }
          }
        }

        if (
          sym === 'US..SPX' &&
          (!this.yehangsheApiKey ||
            this.streamWsState !== 'connected' ||
            recvTsMs - this.latestSpxCashTickAtMs > 15_000)
        ) {
          this.latestSpot = price;
          this.latestSpxCashTickAtMs = eventTsMs;
          if (recvTsMs - eventTsMs <= 120_000) {
            this.latestSpxRefSpot = price;
            this.latestSpxRefSpotAtMs = recvTsMs;
          }
        }

        this.ingestPriceTick(
          sym as ChartSymbol,
          toTickerFromChartSymbol(sym),
          price,
          deltaVol,
          eventTsMs,
          recvTsMs,
          'futu-ws-1m',
        );
        return;
      }

      const ov = payload.overnight && typeof payload.overnight === 'object'
        ? (payload.overnight as Record<string, unknown>)
        : null;
      const price = Number(ov?.price ?? ov?.last_price ?? payload.last_price ?? payload.price);
      if (!Number.isFinite(price) || price <= 0) return;
      const eventTsMs = normalizeWsEventTimeMs(
        ov?.data_time_ms ?? payload.data_time_ms ?? payload.data_time,
        pushTsMs,
      );
      this.ingestPriceTick(
        sym as ChartSymbol,
        toTickerFromChartSymbol(sym),
        price,
        0,
        eventTsMs,
        recvTsMs,
        'futu-ws-1m',
      );
    }
  }

  private closeStreamWs(reason: string): void {
    if (this.streamWs) {
      try {
        this.streamWs.close(1000, reason);
      } catch {
        // ignore
      }
      this.streamWs = null;
    }
    this.streamReadyForSub = false;
    this.streamEquitiesSubscribed = false;
    this.streamSubIndexTickers = [];
    this.streamSubStockTickers = [];
    this.subscribedContracts = [];
    this.subscribedCenterStrike = null;
    this.resetPerConnectionStreamSubTracking();
    if (this.streamWsState !== 'paused-cap' && this.streamWsState !== 'paused-auth') {
      this.streamWsState = 'sleeping';
      this.streamWsDetail = reason;
    }
  }

  private forceReconnectStreamWs(reason: string, nowMs: number): void {
    const oldWs = this.streamWs;
    this.streamWs = null;
    if (oldWs) {
      try {
        oldWs.close(1000, reason);
      } catch {
        // ignore
      }
    }
    const flushed = this.barAggregator.flushAllOnDisconnect(nowMs);
    if (flushed.length > 0) {
      void this.persistAggregatedBars(flushed, 'yehangshe-ws-1m');
    }
    this.streamReadyForSub = false;
    this.streamEquitiesSubscribed = false;
    this.streamSubIndexTickers = [];
    this.streamSubStockTickers = [];
    this.subscribedContracts = [];
    this.subscribedCenterStrike = null;
    this.resetPerConnectionStreamSubTracking();
    this.streamWsState = 'disconnected';
    this.streamWsDetail = reason.slice(0, 140);
    this.streamRetryAfterMs = nowMs + 2_000;
    this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
  }

  private checkStockTradesChannelHealth(win: UsMarketWindowState, nowMs: number): void {
    const ws = this.streamWs;
    if (
      !ws ||
      !this.streamReadyForSub ||
      this.streamWsState !== 'connected' ||
      this.streamSubStockTickers.length === 0 ||
      !win.clock.isTradingDay ||
      win.clock.mins < 4 * 60 ||
      win.clock.mins >= 20 * 60
    ) {
      return;
    }
    if (this.streamEquitiesSubSentAtMs > nowMs) {
      return;
    }

    if (
      this.stockTradeSilentStage === 0 &&
      !this.streamEquitiesSubAcked &&
      this.streamEquitiesSubSentAtMs > 0 &&
      this.lastStockTradeRecvAtMs < this.streamEquitiesSubSentAtMs &&
      this.streamEquitiesSubUnackedRetries < STOCK_TRADES_MAX_UNACKED_RETRIES &&
      nowMs - this.streamEquitiesSubSentAtMs >= STOCK_TRADES_UNACKED_RETRY_MS
    ) {
      try {
        ws.send(
          JSON.stringify({
            type: 'subscribe',
            id: 'do-eq',
            channel: 'stock-trades',
            tickers: this.streamSubStockTickers,
          }),
        );
        this.streamEquitiesSubUnackedRetries += 1;
        this.streamEquitiesSubSentAtMs = nowMs;
      } catch {
        // ignore send error; close handler will clean up
      }
      return;
    }

    const hasLiquidWatchdogTicker =
      this.streamSubStockTickers.length >= 3 ||
      this.streamSubStockTickers.some((t) => LIQUID_STOCK_WATCHDOG_TICKERS.has(t));
    if (!hasLiquidWatchdogTicker) {
      return;
    }

    const baselineMs = Math.max(
      this.streamConnectedAtMs,
      this.streamEquitiesSubSentAtMs,
      this.lastStockTradeRecvAtMs,
    );
    if (baselineMs <= 0 || nowMs < baselineMs) {
      return;
    }

    const silentThresholdMs = win.isRth ? STOCK_TRADES_SILENT_RTH_MS : STOCK_TRADES_SILENT_EXT_MS;
    if (this.stockTradeSilentStage === 0) {
      if (nowMs - baselineMs >= silentThresholdMs) {
        try {
          ws.send(
            JSON.stringify({
              type: 'unsubscribe',
              id: 'do-eq-unsub',
              channel: 'stock-trades',
              tickers: this.streamSubStockTickers,
            }),
          );
          ws.send(
            JSON.stringify({
              type: 'subscribe',
              id: 'do-eq',
              channel: 'stock-trades',
              tickers: this.streamSubStockTickers,
            }),
          );
          this.stockTradeSilentStage = 1;
          this.streamEquitiesSubSentAtMs = nowMs;
          this.streamEquitiesSubAcked = false;
          this.streamEquitiesSubUnackedRetries = 0;
          this.streamWsDetail = 'Resubscribing silent stock-trades...';
        } catch {
          // ignore send error; close handler will clean up
        }
      }
    } else if (
      nowMs - this.streamEquitiesSubSentAtMs >= STOCK_TRADES_RESUB_GRACE_MS &&
      this.lastStockTradeRecvAtMs < this.streamEquitiesSubSentAtMs &&
      nowMs >= this.stockTradeReconnectCooldownUntilMs
    ) {
      this.stockTradeConsecutiveReconnects += 1;
      if (this.stockTradeConsecutiveReconnects >= 2) {
        this.stockTradeReconnectCooldownUntilMs = nowMs + STOCK_TRADES_ESCALATED_COOLDOWN_MS;
      }
      this.forceReconnectStreamWs('Reconnect /v1/stream: stock-trades silent watchdog', nowMs);
    }
  }

  private closeFlowWs(reason: string): void {
    if (this.flowWs) {
      try {
        this.flowWs.close(1000, reason);
      } catch {
        // ignore
      }
      this.flowWs = null;
    }
    if (this.flowWsState !== 'paused-cap' && this.flowWsState !== 'paused-auth') {
      this.flowWsState = 'sleeping';
      this.flowWsDetail = reason;
    }
  }

  private closeFutuWs(reason: string): void {
    const closingWs = this.futuWs;
    this.futuWs = null;
    if (closingWs) {
      try {
        closingWs.close(1000, reason);
      } catch {
        // ignore
      }
      const flushed = this.futuBarAggregator.flushAllOnDisconnect(Date.now());
      if (flushed.length > 0) {
        void this.persistAggregatedBars(flushed, 'futu-ws-1m');
      }
    }
    this.futuWsMode = null;
    this.futuAuthed = false;
    this.futuWsCumVol.clear();
    if (this.futuWsState !== 'paused-cap' && (this.futuWsState !== 'paused-auth' || this.hasFutuOAuth)) {
      this.futuWsState = 'sleeping';
      this.futuWsDetail = reason;
    }
    if (closingWs && this.loopRunning && !reason.startsWith('Switching Futu WS mode')) {
      this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
    }
  }

  // ==================== TIMERS: 5s SKEWBOT / 30s D1 / 60s R2 + HEATMAP ====================

  private async onFast5sTick(): Promise<void> {
    const now = Date.now();
    const hasYhsKey = Boolean(this.yehangsheApiKey);
    const win = getUsMarketWindowState(now, this.hasFutuOAuth, this.forceWakeUntilMs, hasYhsKey);
    if (!win.shouldBeAwake || this.checkDoWideSafetyCaps()) {
      await this.ensureScheduleState(true);
      return;
    }

    const streamCapReason = this.checkStreamEgressCap();
    if (streamCapReason && this.streamWsState !== 'paused-cap') {
      this.applyStreamCapPause(streamCapReason);
      void this.ctx.storage.put('dailyStats', this.dailyStats);
      this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
    }

    this.reconnectActiveStreamsIfDue(now, win);

    if (
      this.lastFutuRestSyncAtMs === null &&
      this.hasFutuOAuth &&
      !this.futuRestSyncInFlight &&
      now >= this.futuRestCooldownUntilMs
    ) {
      void this.syncFutuRestIfDue(now, win, false);
    }

    if (!streamCapReason && this.streamWsState === 'connected') {
      this.syncYehangsheStreamSubscriptions(win, now);
      this.checkStockTradesChannelHealth(win, now);
    }

    // 0. In-memory live straddle broadcast (SPX + Flow Watchlist/ETF, 0 D1 writes) & drift-proof :50 1m persistence
    const liveMinSec = Math.floor(now / 60_000) * 60;
    const liveStraddleBatch: AtmStraddlePoint[] = [];
    if (win.isSpxOptionQuoteWindow && win.activeSpxOptionExpiry) {
      if (
        liveMinSec > this.lastSpxLiveStraddleBroadcastMinSec ||
        now - this.lastSpxLiveStraddleBroadcastMs >= 10_000
      ) {
        const liveStraddle = this.computeLiveSpxStraddlePoint(
          now,
          win,
          win.activeSpxOptionExpiry,
          liveMinSec,
        );
        if (liveStraddle) {
          this.latestStraddleByTicker.set('SPX', liveStraddle);
          this.lastSpxLiveStraddleBroadcastMs = now;
          this.lastSpxLiveStraddleBroadcastMinSec = liveMinSec;
          liveStraddleBatch.push(liveStraddle);
        }
      }
    }
    if (
      win.isYehangsheFlowWindow &&
      this.flowNbboBook.size > 0 &&
      (liveMinSec > this.lastFlowLiveStraddleBroadcastMinSec ||
        now - this.lastFlowLiveStraddleBroadcastMs >= 10_000)
    ) {
      let flowBroadcastProduced = false;
      for (const tk of this.getFlowStraddleTargets()) {
        const pt = this.computeLiveFlowStraddlePoint(tk, now, win.clock.dateStr, liveMinSec, win);
        if (pt) {
          this.latestStraddleByTicker.set(tk, pt);
          liveStraddleBatch.push(pt);
          flowBroadcastProduced = true;
        }
      }
      if (flowBroadcastProduced) {
        this.lastFlowLiveStraddleBroadcastMs = now;
        this.lastFlowLiveStraddleBroadcastMinSec = liveMinSec;
      }
    }
    if (liveStraddleBatch.length > 0) {
      let maxEv = 0;
      for (const pt of liveStraddleBatch) {
        if (typeof pt.eventTsMs === 'number' && pt.eventTsMs > maxEv) maxEv = pt.eventTsMs;
      }
      this.broadcast('straddle', {
        type: 'straddle',
        points: liveStraddleBatch,
        eventTsMs: maxEv || now,
        recvTsMs: now,
      });
    }
    if ((win.isSpxOptionQuoteWindow || win.isYehangsheFlowWindow) && !this.straddleRecordInFlight) {
      const secInMin = Math.floor(now / 1000) % 60;
      const needsSpxClose =
        win.isSpxOptionQuoteWindow &&
        Boolean(win.activeSpxOptionExpiry) &&
        this.lastStraddleMinuteSec < liveMinSec;
      const needsFlowClose =
        win.isYehangsheFlowWindow &&
        this.flowNbboBook.size > 0 &&
        this.getFlowStraddleTargets().some(
          (tk) =>
            this.flowNbboBook.has(tk) && (this.lastStraddleMinuteByTicker.get(tk) ?? 0) < liveMinSec,
        );
      if (secInMin >= 50 && (needsSpxClose || needsFlowClose)) {
        await this.recordAtmStraddleMinute(now, win.clock.dateStr, win);
      }
    }

    const spxRefSpot = this.resolveSpxReferenceSpot(now, win);
    if (!spxRefSpot || !(spxRefSpot > 0)) {
      return;
    }

    // 1. Causal SPX HIRO across RTH (09:30–16:00 ET) + Cboe Curb (16:00–17:00 ET)
    if (win.isRth || win.isSpxCurbWindow) {
      await this.ensureHiroHydrated(win.clock.dateStr);
      if (this.hiroAccumulator && (this.hiroAccumulator.hasEvents() || this.latestHiroPoint)) {
        const hiroPoint = this.hiroAccumulator.snapshot(now, {
          spot: spxRefSpot,
          impliedForward: this.latestSkewbotFrame?.latestPoint?.impliedForward ?? null,
          atmIv: this.latestSkewbotFrame?.latestPoint?.atmStraddleIv ?? null,
          netGexUsd: this.latestSpxNetGexUsd !== 0 ? this.latestSpxNetGexUsd : null,
          eventTimeMs: this.lastEventTsMs ?? now,
        });
        this.latestHiroPoint = hiroPoint;
        this.lastHiroAtMs = now;
        this.pendingD1Hiro.push({
          ticker: 'SPX',
          sessionDate: win.clock.dateStr,
          timeSec: Math.floor(hiroPoint.timeMs / 1000),
          spot: hiroPoint.spot,
          hiroAll: hiroPoint.hiroAll,
          hiro0dte: hiroPoint.hiro0dte,
          payloadJson: JSON.stringify(hiroPoint),
          source: 'do-flow',
          eventTsMs: hiroPoint.eventTimeMs,
          recvTsMs: now,
        });
        this.broadcast('hiro', {
          type: 'hiro',
          ticker: 'SPX',
          sessionDate: win.clock.dateStr,
          point: hiroPoint,
          eventTsMs: hiroPoint.eventTimeMs,
          recvTsMs: now,
        });
      }
    }

    // 2. Live 5s Skewbot across GTH Morning + RTH + Cboe Curb + GTH Night
    const expiry = win.activeSpxOptionExpiry;
    if (!win.isSpxOptionQuoteWindow || !expiry || this.nbboBook.size < 6) {
      return;
    }

    await this.ensurePrevCloseAndSkewbotHydrated(expiry);
    const session = this.skewbotSession ?? createEmptySessionState(expiry, expiry);
    this.skewbotSession = session;

    const spot = this.resolveSpxReferenceSpot(now, win, expiry) ?? spxRefSpot;
    const contracts: SkewbotOptionContract[] = [];
    let latestNbboEventMs = now;
    let latestNbboRecvMs = 0;
    const maxQuoteAgeMs = win.isRth ? 45_000 : 180_000;
    const spotDriftAgeMs = win.isRth ? 8_000 : 20_000;

    const activeSubSet =
      this.subscribedContracts.length > 0 ? new Set(this.subscribedContracts) : null;

    for (const q of this.nbboBook.values()) {
      if (q.expiry !== expiry) continue;
      if (activeSubSet && !activeSubSet.has(q.occNoPrefix)) continue;
      const quoteAgeMs = now - q.recvTsMs;
      if (quoteAgeMs > maxQuoteAgeMs) continue;
      if (
        q.spotAtRecv !== undefined &&
        quoteAgeMs > spotDriftAgeMs &&
        Math.abs(spot - q.spotAtRecv) > 4
      ) {
        continue;
      }
      if (!(q.bid > 0 && q.ask > 0 && q.ask > q.bid)) continue;
      if (q.eventTsMs > latestNbboEventMs) latestNbboEventMs = q.eventTsMs;
      if (q.recvTsMs > latestNbboRecvMs) latestNbboRecvMs = q.recvTsMs;

      contracts.push({
        code: q.occNoPrefix,
        expiry: q.expiry,
        strike: q.strike,
        right: q.right,
        dteDays: 0,
        lastPrice: q.mid,
        bidPrice: q.bid,
        askPrice: q.ask,
        bidVol: q.bidSize,
        askVol: q.askSize,
        volume: 0,
        openInterest: 0,
        futuIv: null,
        futuDelta: null,
        futuGamma: null,
        futuVega: null,
        futuTheta: null,
        updateTimeMs: q.eventTsMs,
      });
    }

    if (contracts.length < 6) return;
    if (latestNbboRecvMs === 0) latestNbboRecvMs = now;
    if (
      !win.isRth &&
      latestNbboRecvMs <= this.lastSkewbotNbboRecvMs &&
      this.lastSkewbotAtMs !== null &&
      now - this.lastSkewbotAtMs < 30_000
    ) {
      return;
    }
    this.lastSkewbotNbboRecvMs = latestNbboRecvMs;

    // Aggregate 60s FlowWindow for Taker / Txn Flex
    const flowCutoff = now - 60_000;
    this.recentFlowEvents = this.recentFlowEvents.filter((e) => e.recvTsMs >= flowCutoff);
    const aggCutoff = now - SPX0DTE_FLOW_DEDUPE_TTL_MS;
    for (const [aggId, entry] of this.seenSpx0dteFlowByAggId.entries()) {
      if (
        entry.recvTsMs < aggCutoff ||
        this.seenSpx0dteFlowByAggId.size > SPX0DTE_FLOW_DEDUPE_MAX_ENTRIES
      ) {
        this.seenSpx0dteFlowByAggId.delete(aggId);
      } else {
        break;
      }
    }
    let flowWindow: SkewbotFlowWindowInput | null = null;
    if (this.recentFlowEvents.length > 0) {
      let callBuyUsd = 0;
      let callSellUsd = 0;
      let putBuyUsd = 0;
      let putSellUsd = 0;
      const byStrikeMap = new Map<
        string,
        { strike: number; right: 'CALL' | 'PUT'; buyUsd: number; sellUsd: number; ivW: number; wSum: number }
      >();
      for (const e of this.recentFlowEvents) {
        if (e.right === 'CALL') {
          callBuyUsd += e.buyUsd;
          callSellUsd += e.sellUsd;
        } else {
          putBuyUsd += e.buyUsd;
          putSellUsd += e.sellUsd;
        }
        const skey = `${e.strike}|${e.right}`;
        const acc = byStrikeMap.get(skey) ?? {
          strike: e.strike,
          right: e.right,
          buyUsd: 0,
          sellUsd: 0,
          ivW: 0,
          wSum: 0,
        };
        acc.buyUsd += e.buyUsd;
        acc.sellUsd += e.sellUsd;
        const tot = e.buyUsd + e.sellUsd;
        if (e.ivDecimal !== null && tot > 0) {
          acc.ivW += e.ivDecimal * tot;
          acc.wSum += tot;
        }
        byStrikeMap.set(skey, acc);
      }
      const byStrike: SkewbotFlowStrikeSample[] = Array.from(byStrikeMap.values()).map((a) => ({
        strike: a.strike,
        right: a.right,
        buyUsd: a.buyUsd,
        sellUsd: a.sellUsd,
        txnIv: a.wSum > 0 ? a.ivW / a.wSum : null,
      }));
      const trades: SkewbotFlowTradeSample[] = [];
      for (const e of this.recentFlowEvents) {
        if (e.ivDecimal !== null && e.ivDecimal > 0.01 && e.ivDecimal < 3.0) {
          trades.push({
            strike: e.strike,
            right: e.right,
            size: e.size,
            txnIv: e.ivDecimal,
            tsMs: e.recvTsMs,
          });
        }
      }
      flowWindow = {
        windowSec: 60,
        callBuyUsd,
        callSellUsd,
        putBuyUsd,
        putSellUsd,
        tradeCount: this.recentFlowEvents.length,
        byStrike,
        trades,
      };
    }

    const snapshot: SkewbotSpxSnapshotResponse = {
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      timestampMs: latestNbboEventMs,
      recvTimestampMs: now,
      spot,
      prevClose: this.spxPrevClose,
      frontExpiry: expiry,
      chains: { [expiry]: contracts },
    };

    const frame = computeSkewbotFrame(snapshot, session, flowWindow);
    if (frame.netGexUsd === 0 && this.latestSpxNetGexUsd !== 0) {
      frame.netGexUsd = this.latestSpxNetGexUsd;
      frame.latestPoint.netGexUsd = this.latestSpxNetGexUsd;
    }
    this.latestSkewbotFrame = frame;
    this.lastSkewbotAtMs = now;

    const pt = frame.latestPoint;
    const payloadJson = JSON.stringify(pt);
    const stored: StoredSkewbotPoint = {
      sessionDate: expiry,
      frontExpiry: expiry,
      timeSec: Math.floor(pt.timeMs / 1000),
      spot: pt.spot,
      payloadJson,
      eventTsMs: pt.eventTimeMs ?? latestNbboEventMs,
      recvTsMs: now,
    };
    this.pendingD1Skewbot.push(stored);

    this.pushArchiveEntry(
      'skewbot',
      'SPX',
      {
        ...pt,
        event_ts_ms: stored.eventTsMs,
        recv_ts_ms: now,
      },
      stored.eventTsMs ?? now,
      now,
    );

    this.broadcast('skewbot', {
      type: 'skewbot',
      sessionDate: expiry,
      frontExpiry: expiry,
      frame,
      eventTsMs: stored.eventTsMs,
      recvTsMs: now,
    });

    // Update Flow Pulse generations during RTH when 0DTE flow events accumulated
    if (win.isRth && (this.flowEventsSinceLastGen > 0 || this.flowPulseGenerations.length > 0)) {
      this.flowEventsSinceLastGen = 0;
      const strikes: FlowStrikeRecord[] = Array.from(this.cumFlowByContract.values()).map((s) => ({
        strike: s.strike,
        right: s.right,
        cumBuyUsd: s.cumBuyUsd,
        cumSellUsd: s.cumSellUsd,
        cumBuyVol: s.cumBuyVol,
        cumSellVol: s.cumSellVol,
        askSweep: s.askSweep,
        bidSweep: s.bidSweep,
      }));
      if (strikes.length > 0) {
        this.flowPulseGenerations.push({ tsMs: now, spot, strikes });
        const cutoffGen = now - 16 * 60_000;
        this.flowPulseGenerations = this.flowPulseGenerations
          .filter((g) => g.tsMs >= cutoffGen)
          .slice(-180);
        const fpRes = calculate_flow_pulse(this.flowPulseGenerations, {
          fullTapeActive: true,
          netGexUsd: frame.netGexUsd,
          etMinutesOfDay: win.clock.mins,
          minutesToClose: Math.max(0, 16 * 60 - win.clock.mins),
        });
        this.latestFlowPulseResult = fpRes;
        this.broadcast('flow', {
          type: 'flow_pulse',
          result: fpRes,
          eventTsMs: this.lastEventTsMs ?? now,
          recvTsMs: now,
        });
      }
    }
  }

  private async persistAggregatedBars(
    items: ReturnType<WsBarAggregator['flushExpired']>,
    sourcePrefix: 'yehangshe-ws-1m' | 'futu-ws-1m',
  ): Promise<void> {
    if (items.length === 0) return;
    const bySym = new Map<string, { complete: CandleBar[]; partial: CandleBar[] }>();
    for (const item of items) {
      let bucket = bySym.get(item.symbol);
      if (!bucket) {
        bucket = { complete: [], partial: [] };
        bySym.set(item.symbol, bucket);
      }
      if (item.complete) {
        bucket.complete.push(item.bar);
      } else {
        bucket.partial.push(item.bar);
      }
    }
    for (const [sym, bucket] of bySym.entries()) {
      try {
        if (!this.registeredInstruments.has(sym)) {
          await this.store
            .registerInstrument(buildFallbackInstrument(sym))
            .then(() => {
              this.registeredInstruments.add(sym);
            })
            .catch(() => undefined);
        }
        if (bucket.complete.length > 0) {
          const written = await this.store.upsertBars(sym, 1, bucket.complete, sourcePrefix);
          this.dailyStats.d1RowsWritten += Math.max(written, bucket.complete.length);
        }
        if (bucket.partial.length > 0) {
          const written = await this.store.upsertBars(
            sym,
            1,
            bucket.partial,
            `${sourcePrefix}-partial`,
          );
          this.dailyStats.d1RowsWritten += Math.max(written, bucket.partial.length);
        }
      } catch (err) {
        console.warn(`[collector:d1Bars:${sym}]`, err instanceof Error ? err.message : err);
      }
    }
  }

  private async flushD1Batches(): Promise<void> {
    const now = Date.now();
    const yhsCombined = [
      ...this.barAggregator.flushExpired(now),
      ...this.barAggregator.checkpointDirtyOpenBars(now),
    ];
    if (yhsCombined.length > 0) {
      await this.persistAggregatedBars(yhsCombined, 'yehangshe-ws-1m');
    }

    const futuCombined = [
      ...this.futuBarAggregator.flushExpired(now),
      ...this.futuBarAggregator.checkpointDirtyOpenBars(now),
    ];
    if (futuCombined.length > 0) {
      await this.persistAggregatedBars(futuCombined, 'futu-ws-1m');
    }

    if (this.pendingD1Skewbot.length > 0) {
      const batch = this.pendingD1Skewbot.splice(0, this.pendingD1Skewbot.length);
      try {
        const n = await this.store.upsertSkewbotPoints(batch);
        this.dailyStats.d1RowsWritten += Math.max(n, batch.length);
      } catch (err) {
        console.warn('[collector:d1Skewbot]', err instanceof Error ? err.message : err);
        this.pendingD1Skewbot.unshift(...batch.slice(-50));
      }
    }

    if (this.pendingD1Hiro.length > 0) {
      const hBatch = this.pendingD1Hiro.splice(0, this.pendingD1Hiro.length);
      try {
        const n = await this.store.upsertHiroPoints(hBatch);
        this.dailyStats.d1RowsWritten += Math.max(n, hBatch.length);
      } catch (err) {
        console.warn('[collector:d1Hiro]', err instanceof Error ? err.message : err);
        this.pendingD1Hiro.unshift(...hBatch.slice(-50));
      }
    }

    this.lastFlushAtMs = Date.now();
  }

  private async flushArchiveStream(
    stream: ArchiveStreamName,
    force = false,
    selective = false,
  ): Promise<void> {
    const bucket = this.env.ARCHIVE_R2;
    if (!bucket) return;
    if (this.streamFlushPromises[stream]) {
      if (!force) return;
      while (this.streamFlushPromises[stream]) {
        await this.streamFlushPromises[stream];
      }
    }
    if (!force && Date.now() < this.streamFlushRetryAfterMs[stream]) return;
    if (this.archiveBufferCounts[stream] === 0) return;

    const streamQueues = this.archiveQueues[stream];
    const nonEmpty = Array.from(streamQueues.entries()).filter(([, q]) => q.entries.length > 0);
    if (nonEmpty.length === 0) {
      this.archiveBufferCounts[stream] = 0;
      this.archiveBufferBytes[stream] = 0;
      return;
    }

    const selected: Array<[string, TickerArchiveQueue]> = [];
    if (!selective || force) {
      for (const pair of nonEmpty) {
        selected.push(pair);
      }
    } else {
      nonEmpty.sort(([, a], [, b]) => {
        if (b.bytes !== a.bytes) return b.bytes - a.bytes;
        return b.entries.length - a.entries.length;
      });
      let remBytes = this.archiveBufferBytes[stream];
      let remCounts = this.archiveBufferCounts[stream];
      const targetCounts = Math.floor(R2_EARLY_FLUSH_STREAM_ENTRIES * 0.6);
      for (const pair of nonEmpty) {
        const [, q] = pair;
        const tickerExceeded =
          q.bytes >= R2_EARLY_FLUSH_TICKER_BYTES ||
          q.entries.length >= R2_EARLY_FLUSH_TICKER_ENTRIES;
        const streamStillHigh =
          remBytes > R2_EARLY_FLUSH_TARGET_STREAM_BYTES || remCounts > targetCounts;
        if (tickerExceeded || streamStillHigh || selected.length === 0) {
          selected.push(pair);
          remBytes -= q.bytes;
          remCounts -= q.entries.length;
        }
        if (
          !tickerExceeded &&
          remBytes <= R2_EARLY_FLUSH_TARGET_STREAM_BYTES &&
          remCounts <= targetCounts
        ) {
          break;
        }
      }
    }

    const selectedBatches: Array<{
      ticker: string;
      entries: BiTemporalArchiveEntry[];
      bytes: number;
    }> = [];
    for (const [ticker, q] of selected) {
      streamQueues.delete(ticker);
      this.archiveBufferCounts[stream] = Math.max(
        0,
        this.archiveBufferCounts[stream] - q.entries.length,
      );
      this.archiveBufferBytes[stream] = Math.max(0, this.archiveBufferBytes[stream] - q.bytes);
      selectedBatches.push({ ticker, entries: q.entries, bytes: q.bytes });
    }

    const runPromise = (async () => {
      let firstErr: unknown = null;
      const failedBatches: Array<{
        ticker: string;
        entries: BiTemporalArchiveEntry[];
        bytes: number;
      }> = [];

      // Upload 1 ticker shard at a time so 128 MiB DO memory stays flat under heavy flow bursts.
      for (const item of selectedBatches) {
        try {
          const res = await writeArchiveBatch(bucket, stream, item.entries, Date.now(), item.ticker);
          if (res.count > 0) {
            this.dailyStats.r2Puts += 1;
            this.dailyStats.r2BytesWritten += res.gzBytes;
          }
        } catch (err) {
          if (!firstErr) firstErr = err;
          failedBatches.push(item);
        }
      }

      if (failedBatches.length === 0) {
        this.streamFlushRetryAfterMs[stream] = 0;
        this.lastFlushAtMs = Date.now();
        return;
      }

      this.streamFlushRetryAfterMs[stream] = Date.now() + R2_RETRY_BACKOFF_MS;
      console.warn(`[collector:r2:${stream}]`, firstErr instanceof Error ? firstErr.message : firstErr);

      for (const failed of failedBatches) {
        const existing = streamQueues.get(failed.ticker);
        if (existing) {
          existing.entries = [...failed.entries, ...existing.entries];
          existing.bytes += failed.bytes;
        } else {
          streamQueues.set(failed.ticker, {
            entries: [...failed.entries],
            bytes: failed.bytes,
          });
        }
        this.archiveBufferCounts[stream] += failed.entries.length;
        this.archiveBufferBytes[stream] += failed.bytes;
      }

      if (
        this.archiveBufferCounts[stream] > MAX_R2_RETRY_ENTRIES ||
        this.archiveBufferBytes[stream] > MAX_R2_RETRY_BYTES
      ) {
        const allEntries: BiTemporalArchiveEntry[] = [];
        for (const q of streamQueues.values()) {
          allEntries.push(...q.entries);
        }
        allEntries.sort((a, b) => a.recvTsMs - b.recvTsMs);
        let retainedCount = 0;
        let retainedBytes = 0;
        for (let i = allEntries.length - 1; i >= 0; i--) {
          const entryBytes = allEntries[i]!.line.length + 1;
          if (
            retainedCount + 1 > MAX_R2_RETRY_ENTRIES ||
            retainedBytes + entryBytes > MAX_R2_RETRY_BYTES
          ) {
            break;
          }
          retainedCount += 1;
          retainedBytes += entryBytes;
        }
        const startIdx = allEntries.length - retainedCount;
        if (startIdx > 0) {
          this.dailyStats.r2DroppedEntries += startIdx;
        }
        streamQueues.clear();
        let nextCount = 0;
        let nextBytes = 0;
        for (let i = startIdx; i < allEntries.length; i++) {
          const e = allEntries[i]!;
          const tk = sanitizeArchiveTicker(e.ticker);
          const eb = e.line.length + 1;
          let q = streamQueues.get(tk);
          if (!q) {
            q = { entries: [], bytes: 0 };
            streamQueues.set(tk, q);
          }
          q.entries.push(e);
          q.bytes += eb;
          nextCount += 1;
          nextBytes += eb;
        }
        this.archiveBufferCounts[stream] = nextCount;
        this.archiveBufferBytes[stream] = nextBytes;
      }
    })();

    this.streamFlushPromises[stream] = runPromise;
    try {
      await runPromise;
    } finally {
      if (this.streamFlushPromises[stream] === runPromise) {
        delete this.streamFlushPromises[stream];
      }
    }
  }

  private async flushArchiveBuffers(force = false): Promise<void> {
    if (!this.env.ARCHIVE_R2) return;
    const streams: ArchiveStreamName[] = ['nbbo', 'flow', 'ticks', 'heatmap', 'skewbot'];
    for (const stream of streams) {
      await this.flushArchiveStream(stream, force);
    }
    const nowMs = Date.now();
    this.lastArchiveFlushAtMs = nowMs;
    this.lastFlushAtMs = nowMs;
  }

  private async flushAll(forceDisconnect = false): Promise<void> {
    if (this.flushInFlight) {
      await this.flushInFlight;
      return;
    }
    this.flushInFlight = (async () => {
      if (forceDisconnect) {
        const nowFlush = Date.now();
        const yhsRemaining = this.barAggregator.flushAllOnDisconnect(nowFlush);
        if (yhsRemaining.length > 0) {
          await this.persistAggregatedBars(yhsRemaining, 'yehangshe-ws-1m');
        }
        const futuRemaining = this.futuBarAggregator.flushAllOnDisconnect(nowFlush);
        if (futuRemaining.length > 0) {
          await this.persistAggregatedBars(futuRemaining, 'futu-ws-1m');
        }
      }
      await this.flushD1Batches();
      await this.flushArchiveBuffers(forceDisconnect);
      await this.ctx.storage.put('dailyStats', this.dailyStats);
    })();
    try {
      await this.flushInFlight;
    } finally {
      this.flushInFlight = null;
    }
  }

  private async syncFutuRestIfDue(
    nowMs: number,
    win: UsMarketWindowState,
    force = false,
  ): Promise<void> {
    if (this.futuRestSyncInFlight || this.checkDoWideSafetyCaps()) return;
    if (!this.hasFutuOAuth) {
      this.futuRestSyncState = 'paused-auth';
      this.futuRestSyncDetail = 'Futu OAuth 未授权';
      return;
    }
    if (!force && nowMs < this.futuRestCooldownUntilMs) return;
    if (
      !force &&
      this.lastFutuRestSyncAtMs !== null &&
      nowMs - this.lastFutuRestSyncAtMs < FUTU_REST_SYNC_INTERVAL_MS
    ) {
      return;
    }

    const includeFutures = isCmeFuturesSyncWindow(win.clock) || force;
    const includeIndices = isFutuIndexSyncWindow(win.clock) || force;
    const includeOvernightStocks =
      isFutuOvernightStocksSyncWindow(win.clock) || (force && win.isFutuOvernight);
    const wantEod =
      isFutuEodSyncWindow(win.clock) && this.futuSyncCursor.eodSyncedDate !== win.clock.dateStr;
    if (!includeFutures && !includeIndices && !includeOvernightStocks && !wantEod) return;

    this.futuRestSyncInFlight = true;
    this.futuRestSyncState = 'syncing';
    try {
      const token = await this.futuOAuth.getValidAccessToken().catch(() => null);
      if (!token) {
        const status = this.futuOAuth.getLastRefreshStatus();
        const errMsg = this.futuOAuth.getLastRefreshError() || 'Futu OAuth unavailable';
        const isPermanent =
          status === 400 || status === 401 || !this.futuOAuth.getState().authorized;
        this.futuRestSyncState = 'paused-auth';
        this.futuRestSyncDetail = errMsg.slice(0, 120);
        this.futuRestCooldownUntilMs = nowMs + (isPermanent ? 15 * 60_000 : 2 * 60_000);
        if (!this.futuOAuth.getState().authorized) {
          this.hasFutuOAuth = false;
        }
        return;
      }

      let totalBarsWritten = 0;
      let syncedSymbols: string[] = [];
      let overnightSyncedCount = 0;
      let rateLimited = false;
      let authError: string | null = null;
      const errors: string[] = [];
      let eodRanOk = false;

      if (includeFutures || includeIndices) {
        const res = await syncFutuIntradayBars({
          store: this.store,
          rest: this.futuRest,
          cursor: this.futuSyncCursor,
          nowMs,
          clock: win.clock,
          includeFutures,
          includeIndices,
        });
        totalBarsWritten += res.barsWritten;
        this.dailyStats.futuBarsWritten += res.barsWritten;
        this.dailyStats.d1RowsWritten += res.d1RowsWritten;
        syncedSymbols = res.syncedSymbols;
        if (res.rateLimited) rateLimited = true;
        if (res.authError) authError = res.authError;
        errors.push(...res.errors);

        if (res.syncedSymbols.includes('US.ESmain')) {
          const esEntry = this.lastSpotByTicker.get('ESmain');
          if (!esEntry || Date.now() - esEntry.tsMs > 180_000) {
            const esBars = await this.store.getLatestBars('US.ESmain', 1, 1).catch(() => []);
            const latestEs = esBars[esBars.length - 1];
            const barTsMs = latestEs ? latestEs.time * 1000 : 0;
            if (latestEs && latestEs.close > 0 && Date.now() - barTsMs <= 15 * 60_000) {
              this.lastSpotByTicker.set('ESmain', { price: latestEs.close, tsMs: barTsMs });
            }
          }
        }
      }

      if (includeOvernightStocks && !rateLimited && !authError) {
        const ovRes = await syncFutuOvernightStocks({
          store: this.store,
          rest: this.futuRest,
          cursor: this.futuSyncCursor,
          symbols: this.getOvernightStockSymbols(),
          nowMs: Date.now(),
          paceMs: 250,
          ensureRegistered: async (sym) => {
            if (!this.registeredInstruments.has(sym)) {
              await this.store
                .registerInstrument(buildFallbackInstrument(sym))
                .then(() => {
                  this.registeredInstruments.add(sym);
                })
                .catch(() => undefined);
            }
          },
        });
        totalBarsWritten += ovRes.barsWritten;
        this.dailyStats.futuBarsWritten += ovRes.barsWritten;
        this.dailyStats.d1RowsWritten += ovRes.d1RowsWritten;
        overnightSyncedCount = ovRes.syncedSymbols.length;
        if (ovRes.rateLimited) rateLimited = true;
        if (ovRes.authError) authError = ovRes.authError;
        errors.push(...ovRes.errors);
      }

      if (wantEod && !rateLimited && !authError) {
        const eodRes = await syncFutuEodDailyAndMappings({
          store: this.store,
          rest: this.futuRest,
          cursor: this.futuSyncCursor,
          nowMs: Date.now(),
          etDate: win.clock.dateStr,
          clockMins: win.clock.mins,
        });
        totalBarsWritten += eodRes.barsWritten;
        this.dailyStats.futuBarsWritten += eodRes.barsWritten;
        this.dailyStats.d1RowsWritten += eodRes.d1RowsWritten;
        if (eodRes.rateLimited) rateLimited = true;
        if (eodRes.authError) authError = eodRes.authError;
        errors.push(...eodRes.errors);
        eodRanOk = !eodRes.rateLimited && !eodRes.authError && eodRes.errors.length === 0;
        if (eodRanOk) {
          this.prevCloseLoadedDate = '';
          await this.ensurePrevCloseAndMappingsLoaded(win.clock.dateStr);
        }
      }

      if (errors.length > 0) {
        console.warn('[collector:futuRestSync]', errors.slice(0, 4).join('; '));
      }

      if (authError) {
        this.futuRestSyncState = 'paused-auth';
        this.futuRestSyncDetail = authError.slice(0, 120);
        this.futuRestCooldownUntilMs = nowMs + 15 * 60_000;
      } else if (rateLimited) {
        this.futuRestSyncState = 'rate-limited';
        this.futuRestSyncDetail = 'Futu rate limit, backing off 5m';
        this.futuRestCooldownUntilMs = nowMs + 5 * 60_000;
      } else if (
        errors.length > 0 &&
        syncedSymbols.length === 0 &&
        overnightSyncedCount === 0 &&
        !eodRanOk
      ) {
        this.futuRestSyncState = 'error';
        this.futuRestSyncDetail = errors[0]!.slice(0, 120);
        this.futuRestCooldownUntilMs = nowMs + 2 * 60_000;
      } else {
        this.futuRestSyncState = 'ok';
        this.lastFutuRestSyncAtMs = Date.now();
        this.futuRestCooldownUntilMs = 0;
        const shortSyms = syncedSymbols
          .map((s) => s.replace(/^US\.\.?/, '').replace(/main$/i, ''))
          .join('/');
        const ovTag = overnightSyncedCount > 0 ? `ON:${overnightSyncedCount}` : '';
        const summaryLabel = [shortSyms, ovTag].filter(Boolean).join('+');
        const baseDetail =
          summaryLabel
            ? `${summaryLabel} (+${totalBarsWritten})`
            : eodRanOk
              ? 'EOD daily+mappings ok'
              : `Synced (+${totalBarsWritten})`;
        this.futuRestSyncDetail =
          errors.length > 0 ? `${baseDetail} (${errors.length} err)` : baseDetail;
      }
    } finally {
      this.futuRestSyncInFlight = false;
    }
  }

  private async onSlow60sTick(forceFutuSync = false): Promise<void> {
    const now = Date.now();
    const hasYhsKey = Boolean(this.yehangsheApiKey);
    const win = getUsMarketWindowState(now, this.hasFutuOAuth, this.forceWakeUntilMs, hasYhsKey);
    this.resetDailyStatsIfNeeded(win.clock.dateStr, win.activeSpxOptionExpiry);

    if (win.isSpxOptionQuoteWindow || win.isYehangsheFlowWindow) {
      await this.recordAtmStraddleMinute(now, win.clock.dateStr, win);
    }
    const hasHeatmapOrMarketKey = Boolean(this.yehangsheHeatmapKey || this.yehangsheApiKey);
    if (win.isHeatmapWindow && hasHeatmapOrMarketKey) {
      await this.pollStaggeredHeatmaps(now);
    }
    if (win.isYehangsheHours && hasHeatmapOrMarketKey) {
      if (win.clock.mins >= 9 * 60 + 31 && win.clock.mins <= 16 * 60 + 15) {
        await this.pollOpeningDealerGexBatch(win.clock.dateStr, now, win.clock);
      }
      if (win.clock.mins >= 16 * 60 && win.clock.mins <= 16 * 60 + 8) {
        await this.pollClosingDealerGexBatch(win.clock.dateStr, now);
      }
    }

    await this.syncFutuRestIfDue(now, win, forceFutuSync);

    if (this.lastArchiveFlushAtMs === 0) {
      this.lastArchiveFlushAtMs = now;
    } else if (now - this.lastArchiveFlushAtMs >= R2_FLUSH_INTERVAL_MS) {
      await this.flushArchiveBuffers();
      await this.persistDailyStatsHistorySnapshot(this.dailyStats);
    }
    await this.ctx.storage.put('dailyStats', this.dailyStats);
    this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
  }

  private computePrimarySpxNbboStraddle(
    nowMs: number,
    expiryDate: string,
    minSec: number,
    refSpot: number | null,
    maxQuoteAgeMs = 120_000,
  ): AtmStraddlePoint | null {
    const spot = refSpot ?? this.latestSpot;
    if (!spot || !(spot > 0) || this.nbboBook.size < 2) return null;

    const byStrike = new Map<number, { call?: NbboQuote; put?: NbboQuote }>();
    for (const q of this.nbboBook.values()) {
      if (q.expiry !== expiryDate || nowMs - q.recvTsMs > maxQuoteAgeMs) continue;
      if (!(q.bid > 0 && q.ask > 0 && q.mid > 0)) continue;
      const entry = byStrike.get(q.strike) ?? {};
      if (q.right === 'CALL') entry.call = q;
      else entry.put = q;
      byStrike.set(q.strike, entry);
    }

    let bestStrike = 0;
    let bestDist = Infinity;
    let bestCall: NbboQuote | undefined;
    let bestPut: NbboQuote | undefined;
    for (const [k, pair] of byStrike.entries()) {
      if (!pair.call || !pair.put) continue;
      const dist = Math.abs(k - spot);
      if (dist < bestDist) {
        bestDist = dist;
        bestStrike = k;
        bestCall = pair.call;
        bestPut = pair.put;
      }
    }
    if (!bestCall || !bestPut || bestDist > 25) return null;

    const tYears = expiryToYears(expiryDate, nowMs, 0);
    const callIv = solveImpliedVol(bestCall.mid, spot, bestStrike, tYears, 'CALL');
    const putIv = solveImpliedVol(bestPut.mid, spot, bestStrike, tYears, 'PUT');
    return {
      ticker: 'SPX',
      timeSec: minSec,
      sessionDate: expiryDate,
      strike: bestStrike,
      spot,
      callPrice: bestCall.mid,
      putPrice: bestPut.mid,
      straddle: +(bestCall.mid + bestPut.mid).toFixed(4),
      callIv: callIv !== null ? +callIv.toFixed(6) : null,
      putIv: putIv !== null ? +putIv.toFixed(6) : null,
      eventTsMs: Math.max(bestCall.eventTsMs, bestPut.eventTsMs),
      recvTsMs: nowMs,
      source: 'do-nbbo',
    };
  }

  private computeLiveSpxStraddlePoint(
    nowMs: number,
    win: UsMarketWindowState | undefined,
    spxTargetExpiry: string,
    minSec: number,
  ): AtmStraddlePoint | null {
    const resolvedSpxSpot = win
      ? this.resolveSpxReferenceSpot(nowMs, win, spxTargetExpiry)
      : this.latestSpot;
    const spxSpotEntry = this.lastSpotByTicker.get('SPX');
    const freshSpxSpot =
      resolvedSpxSpot && resolvedSpxSpot > 0
        ? resolvedSpxSpot
        : spxSpotEntry && spxSpotEntry.price > 0 && nowMs - spxSpotEntry.tsMs <= 180_000
          ? spxSpotEntry.price
          : null;
    return (
      this.computePrimarySpxNbboStraddle(
        nowMs,
        spxTargetExpiry,
        minSec,
        freshSpxSpot,
        (win?.isRth ?? true) ? 120_000 : 180_000,
      ) ??
      computeAtmStraddleFromFlowQuotes({
        ticker: 'SPX',
        etDate: spxTargetExpiry,
        nowMs,
        minSec,
        quotes: this.flowNbboBook.get('SPX')?.values() ?? [],
        latestSpot: freshSpxSpot,
        requireExact0dte: true,
        maxQuoteAgeMs: 180_000,
        maxPairTimeGapMs: 120_000,
        maxAtmDistAbs: 25,
      })
    );
  }

  private getFlowStraddleTargets(): string[] {
    const targets: string[] = ['SPY', 'QQQ'];
    const seen = new Set<string>(targets);
    for (const raw of this.spotWatchlist) {
      const clean = raw.trim().toUpperCase();
      if (clean && clean !== 'SPX' && clean !== 'NDX' && !seen.has(clean)) {
        seen.add(clean);
        targets.push(clean);
      }
    }
    return targets;
  }

  private computeLiveFlowStraddlePoint(
    ticker: string,
    nowMs: number,
    etDate: string,
    minSec: number,
    win?: UsMarketWindowState,
  ): AtmStraddlePoint | null {
    const tBook = this.flowNbboBook.get(ticker);
    if (!tBook || tBook.size === 0) return null;
    const spotEntry = this.lastSpotByTicker.get(ticker);
    const freshSpot =
      spotEntry && spotEntry.price > 0 && nowMs - spotEntry.tsMs <= 180_000
        ? spotEntry.price
        : null;
    const isPostOptionClose = win
      ? ticker === 'SPY' || ticker === 'QQQ'
        ? win.clock.mins >= 16 * 60 + 16
        : win.clock.mins >= 16 * 60 + 1
      : false;
    const pinnedRaw = this.frontFlowExpiryByTicker.get(ticker);
    const pinnedExpiry = pinnedRaw && pinnedRaw >= etDate ? pinnedRaw : null;
    const observedStrikes = pinnedExpiry
      ? this.flowObservedStrikesByTickerExp.get(`${ticker}|${pinnedExpiry}`)
      : undefined;

    return computeAtmStraddleFromFlowQuotes({
      ticker,
      etDate,
      nowMs,
      minSec,
      quotes: tBook.values(),
      latestSpot: freshSpot,
      requireExact0dte: false,
      maxQuoteAgeMs: isPostOptionClose ? 60_000 : 180_000,
      maxPairTimeGapMs: 180_000,
      maxSpotDriftPct: 0.0035,
      maxAtmDistPct: 0.03,
      allowApprox: !isPostOptionClose,
      pinnedExpiry,
      observedStrikes,
      approxMaxQuoteAgeMs: 900_000,
      approxMaxMoneynessPct: 0.10,
    });
  }

  private async recordAtmStraddleMinute(
    nowMs: number,
    etDate: string,
    win?: UsMarketWindowState,
  ): Promise<void> {
    if (this.straddleRecordInFlight) return;
    this.straddleRecordInFlight = true;
    try {
      const minSec = Math.floor(nowMs / 60_000) * 60;

      // Prune stale flowNbboBook entries (>240s SPX, >960s equity/ETF) so DO memory stays strictly bounded
      const spxPruneCutoff = nowMs - 240_000;
      const flowPruneCutoff = nowMs - 960_000;
      for (const [tk, book] of this.flowNbboBook.entries()) {
        const cutoff = tk === 'SPX' ? spxPruneCutoff : flowPruneCutoff;
        for (const [qKey, q] of book.entries()) {
          if (q.recvTsMs < cutoff || q.expiry < etDate) {
            book.delete(qKey);
          }
        }
        if (book.size === 0) {
          this.flowNbboBook.delete(tk);
        }
      }

      const pointsToWrite: AtmStraddlePoint[] = [];
      const recordSpx = win
        ? win.isSpxOptionQuoteWindow && Boolean(win.activeSpxOptionExpiry)
        : true;
      const spxTargetExpiry = win?.activeSpxOptionExpiry ?? etDate;
      const recordFlowTickers = win ? win.isYehangsheFlowWindow : true;

      if (
        recordSpx &&
        (this.lastStraddleMinuteByTicker.get('SPX') ?? 0) < minSec &&
        this.lastStraddleMinuteSec < minSec
      ) {
        const spxPoint = this.computeLiveSpxStraddlePoint(nowMs, win, spxTargetExpiry, minSec);
        if (spxPoint) {
          this.lastStraddleMinuteSec = minSec;
          this.lastStraddleMinuteByTicker.set('SPX', minSec);
          pointsToWrite.push(spxPoint);
        }
      }

      if (recordFlowTickers) {
        for (const tk of this.getFlowStraddleTargets()) {
          if ((this.lastStraddleMinuteByTicker.get(tk) ?? 0) >= minSec) continue;
          const point = this.computeLiveFlowStraddlePoint(tk, nowMs, etDate, minSec, win);
          if (point) {
            this.lastStraddleMinuteByTicker.set(tk, minSec);
            pointsToWrite.push(point);
          }
        }
      }

      if (pointsToWrite.length === 0) return;

      for (const pt of pointsToWrite) {
        this.latestStraddleByTicker.set(pt.ticker, pt);
      }

      try {
        await this.store.upsertStraddlePoints(pointsToWrite);
        this.dailyStats.d1RowsWritten += pointsToWrite.length;
        const maxEventTsMs = pointsToWrite.reduce(
          (acc, p) => Math.max(acc, p.eventTsMs ?? nowMs),
          nowMs,
        );
        this.broadcast('straddle', {
          type: 'straddle',
          points: pointsToWrite,
          eventTsMs: maxEventTsMs,
          recvTsMs: nowMs,
        });
      } catch (err) {
        console.warn('[collector:straddle]', err instanceof Error ? err.message : err);
      }
    } finally {
      this.straddleRecordInFlight = false;
    }
  }

  private async pollStaggeredHeatmaps(nowMs: number): Promise<void> {
    const apiKey = this.yehangsheHeatmapKey || this.yehangsheApiKey;
    if (!apiKey) return;
    const slotSec = Math.floor((nowMs - 15_000) / 300_000) * 300;
    const pendingTickers = this.heatmapWatchlist.filter(
      (t) => (this.heatmapSlotDoneByTicker.get(t) ?? 0) < slotSec,
    );
    if (pendingTickers.length === 0) return;

    const slotPrefix = `${slotSec}|`;
    for (const k of this.heatmapSlotAttempts.keys()) {
      if (!k.startsWith(slotPrefix)) this.heatmapSlotAttempts.delete(k);
    }

    const recordRetryOrStop = (ticker: HeatmapTicker) => {
      const attemptKey = `${slotSec}|${ticker}`;
      const attempts = (this.heatmapSlotAttempts.get(attemptKey) ?? 0) + 1;
      if (attempts >= 3) {
        this.heatmapSlotDoneByTicker.set(ticker, slotSec);
        this.heatmapSlotAttempts.delete(attemptKey);
      } else {
        this.heatmapSlotAttempts.set(attemptKey, attempts);
      }
    };

    const concurrency = 4;
    for (let i = 0; i < pendingTickers.length; i += concurrency) {
      const chunk = pendingTickers.slice(i, i + concurrency);
      await Promise.allSettled(
        chunk.map(async (ticker) => {
          try {
            const res = await this.yehangshe.fetchHeatmapSnapshot(
              apiKey,
              ticker,
              this.heatmapEtags.get(ticker),
            );
            this.dailyStats.heatmapCreditsUsed += res.creditsUsed;
            if (res.etag) this.heatmapEtags.set(ticker, res.etag);
            if (res.status !== 'fetched') {
              recordRetryOrStop(ticker);
              return;
            }

            // Immediately cap paid polls to at most 1 credit per ticker per 5m slot
            this.heatmapSlotDoneByTicker.set(ticker, slotSec);
            this.heatmapSlotAttempts.delete(`${slotSec}|${ticker}`);
            this.lastHeatmapBucketPolledSec = Math.max(this.lastHeatmapBucketPolledSec, slotSec);

            const parsedMs = Date.parse(res.generatedAt);
            const publishedTsMs = Number.isFinite(parsedMs) ? parsedMs : res.recvTsMs;
            const bucketSec = Math.floor(publishedTsMs / 1000 / 300) * 300;

            const byExp = new Map<string, Array<{ strike: number; gex: number }>>();
            for (const c of res.cells) {
              let arr = byExp.get(c.expiration);
              if (!arr) {
                arr = [];
                byExp.set(c.expiration, arr);
              }
              arr.push({ strike: c.strike, gex: c.gex });
            }

            const buckets: HeatmapBucketRecord[] = [];
            for (const [expiration, cells] of byExp.entries()) {
              buckets.push({
                ticker,
                intervalSec: 300,
                timeSec: bucketSec,
                sessionDate: res.sessionDate,
                expiration,
                dteTd: computeTradingDaysDte(res.sessionDate, expiration),
                spotUsd: res.spotUsd,
                source: 'yehangshe-5m-live',
                publishedTsMs,
                recvTsMs: res.recvTsMs,
                cells,
              });
            }

            if (buckets.length > 0) {
              if (ticker === 'SPX') {
                const spx0dte = buckets.find((b) => b.dteTd === 0) ?? buckets[0]!;
                this.latestSpxNetGexUsd = spx0dte.cells.reduce((sum, c) => sum + c.gex, 0);
              }
              const written = await this.heatmapStore.upsertBuckets(buckets);
              this.dailyStats.d1RowsWritten += written;
              this.lastHeatmapAtMs = res.recvTsMs;
              this.latestHeatmapByTicker.set(ticker, {
                bucketTimeSec: bucketSec,
                buckets,
                eventTsMs: publishedTsMs,
                recvTsMs: res.recvTsMs,
                sessionDate: res.sessionDate,
              });
              this.pushArchiveEntry(
                'heatmap',
                ticker,
                {
                  ticker,
                  bucket_sec: bucketSec,
                  session_date: res.sessionDate,
                  spot_usd: res.spotUsd,
                  cells_count: res.cells.length,
                  cells: res.cells,
                  event_ts_ms: publishedTsMs,
                  recv_ts_ms: res.recvTsMs,
                },
                publishedTsMs,
                res.recvTsMs,
              );
              this.broadcast('heatmap', {
                type: 'heatmap',
                ticker,
                bucketTimeSec: bucketSec,
                buckets,
                eventTsMs: publishedTsMs,
                recvTsMs: res.recvTsMs,
              });
            }
          } catch (err) {
            console.warn(`[collector:heatmap:${ticker}]`, err instanceof Error ? err.message : err);
            recordRetryOrStop(ticker);
          }
        }),
      );
    }
  }

  private recordDealerGexRetryOrStop(
    attemptsMap: Map<string, { attempts: number; nextRetryAtMs: number }>,
    checkedSet: Set<string>,
    key: string,
    nowMs: number,
    creditsUsed: number,
  ): void {
    // Hard safety stop: metered retries (e.g. 10u history-1m returning unavailable) must never loop
    if (creditsUsed > 0) {
      checkedSet.add(key);
      attemptsMap.delete(key);
      return;
    }
    const nextAttempts = (attemptsMap.get(key)?.attempts ?? 0) + 1;
    if (nextAttempts >= 3) {
      checkedSet.add(key);
      attemptsMap.delete(key);
    } else {
      attemptsMap.set(key, {
        attempts: nextAttempts,
        nextRetryAtMs: nowMs + nextAttempts * 120_000,
      });
    }
  }

  private async pollOpeningDealerGexBatch(
    sessionDate: string,
    nowMs = Date.now(),
    clock?: EtClockSnapshot,
  ): Promise<void> {
    const apiKey = this.yehangsheHeatmapKey || this.yehangsheApiKey;
    if (!apiKey) return;

    const isOpeningLiveMinute = Boolean(clock && clock.mins === 9 * 60 + 31);
    if (isOpeningLiveMinute) {
      // Wait until at least 09:31:05 ET so the 09:31 opening bucket has a chance to publish
      if (clock!.second < 5) return;
      const livePending: HeatmapTicker[] = [];
      for (const t of this.heatmapWatchlist) {
        const k = `${sessionDate}|${t}`;
        if (!this.openingGexChecked.has(k)) {
          livePending.push(t);
        }
      }
      if (livePending.length === 0) return;

      for (let i = 0; i < livePending.length; i += 4) {
        const chunk = livePending.slice(i, i + 4);
        await Promise.allSettled(
          chunk.map(async (ticker) => {
            const key = `${sessionDate}|${ticker}`;
            try {
              const existing = await this.heatmapStore.getOpeningDealerGex(ticker, sessionDate);
              if (existing) {
                this.openingGexChecked.add(key);
                this.openingGexAttempts.delete(key);
                return;
              }
              const res = await this.yehangshe.fetchDealerGexLive(apiKey, ticker);
              this.dailyStats.heatmapCreditsUsed += res.creditsUsed;
              if (
                res.status === 'fetched' &&
                res.sessionDate === sessionDate &&
                (res.snapshotTimeEt?.startsWith('09:31') || res.state === 'no-0dte') &&
                typeof res.totalGexUsd === 'number' &&
                res.snapshotAt
              ) {
                const openRecord: OpeningDealerGexRecord = {
                  ticker,
                  sessionDate,
                  snapshotAt: res.snapshotAt,
                  snapshotTimeEt: res.snapshotTimeEt ?? '09:31:00',
                  totalGexUsd: res.totalGexUsd,
                  spotUsd: res.spotUsd ?? null,
                  gammaFlipUsd: res.gammaFlipUsd ?? null,
                  kingStrikeUsd: res.kingStrikeUsd ?? null,
                  callWallStrikeUsd: res.callWallStrikeUsd ?? null,
                  putWallStrikeUsd: res.putWallStrikeUsd ?? null,
                  regime: res.regime ?? classifyGammaRegime(res.totalGexUsd),
                  source: 'yehangshe-1m-live',
                  recvTsMs: nowMs,
                  closeSnapshotAt: null,
                  closeSnapshotTimeEt: null,
                  closeTotalGexUsd: null,
                  closeSpotUsd: null,
                  closeRegime: null,
                  closeSource: null,
                  closeRecvTsMs: null,
                };
                await this.heatmapStore.upsertOpeningDealerGex([openRecord]);
                this.dailyStats.d1RowsWritten += 1;
                this.openingGexChecked.add(key);
                this.openingGexAttempts.delete(key);
                this.broadcast('heatmap', {
                  type: 'opening_gex',
                  record: openRecord,
                  recvTsMs: nowMs,
                });
              } else if (res.status === 'not-found') {
                this.openingGexChecked.add(key);
                this.openingGexAttempts.delete(key);
              }
            } catch (err) {
              console.warn(`[collector:openGexLive:${ticker}]`, err instanceof Error ? err.message : err);
            }
          }),
        );
      }
      return;
    }

    const pending: HeatmapTicker[] = [];
    for (const t of this.heatmapWatchlist) {
      const k = `${sessionDate}|${t}`;
      if (this.openingGexChecked.has(k)) continue;
      const attempt = this.openingGexAttempts.get(k);
      if (attempt && nowMs < attempt.nextRetryAtMs) continue;
      pending.push(t);
      if (pending.length >= 3) break;
    }
    if (pending.length === 0) return;

    await Promise.allSettled(
      pending.map(async (ticker) => {
        const key = `${sessionDate}|${ticker}`;
        try {
          const existing = await this.heatmapStore.getOpeningDealerGex(ticker, sessionDate);
          if (existing) {
            this.openingGexChecked.add(key);
            this.openingGexAttempts.delete(key);
            return;
          }
          const res = await this.yehangshe.fetchOpeningDealerGex1m(apiKey, ticker, sessionDate, nowMs);
          this.dailyStats.heatmapCreditsUsed += res.creditsUsed;
          if (res.status === 'fetched' && res.record) {
            await this.heatmapStore.upsertOpeningDealerGex([res.record]);
            this.dailyStats.d1RowsWritten += 1;
            this.openingGexChecked.add(key);
            this.openingGexAttempts.delete(key);
            this.broadcast('heatmap', {
              type: 'opening_gex',
              record: res.record,
              recvTsMs: nowMs,
            });
          } else if (res.status === 'not-found') {
            this.openingGexChecked.add(key);
            this.openingGexAttempts.delete(key);
          } else {
            this.recordDealerGexRetryOrStop(
              this.openingGexAttempts,
              this.openingGexChecked,
              key,
              nowMs,
              res.creditsUsed,
            );
          }
        } catch (err) {
          console.warn(`[collector:openGex:${ticker}]`, err instanceof Error ? err.message : err);
          this.recordDealerGexRetryOrStop(
            this.openingGexAttempts,
            this.openingGexChecked,
            key,
            nowMs,
            0,
          );
        }
      }),
    );
  }

  private async pollClosingDealerGexBatch(sessionDate: string, nowMs = Date.now()): Promise<void> {
    const apiKey = this.yehangsheHeatmapKey || this.yehangsheApiKey;
    if (!apiKey) return;
    const pending: HeatmapTicker[] = [];
    for (const t of this.heatmapWatchlist) {
      const k = `${sessionDate}|${t}`;
      if (this.closingGexChecked.has(k)) continue;
      const attempt = this.closingGexAttempts.get(k);
      if (attempt && nowMs < attempt.nextRetryAtMs) continue;
      pending.push(t);
      if (pending.length >= 4) break;
    }
    if (pending.length === 0) return;

    await Promise.allSettled(
      pending.map(async (ticker) => {
        const key = `${sessionDate}|${ticker}`;
        try {
          const existing = await this.heatmapStore.getOpeningDealerGex(ticker, sessionDate);
          if (existing?.closeTotalGexUsd != null) {
            this.closingGexChecked.add(key);
            this.closingGexAttempts.delete(key);
            return;
          }
          const res = await this.yehangshe.fetchDealerGexLive(apiKey, ticker);
          this.dailyStats.heatmapCreditsUsed += res.creditsUsed;
          if (
            res.status === 'fetched' &&
            typeof res.totalGexUsd === 'number' &&
            res.snapshotAt
          ) {
            const closeRecvTsMs = Date.now();
            const record: OpeningDealerGexRecord = existing
              ? {
                  ...existing,
                  closeSnapshotAt: res.snapshotAt,
                  closeSnapshotTimeEt: res.snapshotTimeEt ?? '16:00:00',
                  closeTotalGexUsd: res.totalGexUsd,
                  closeSpotUsd: res.spotUsd ?? null,
                  closeRegime: classifyGammaRegime(res.totalGexUsd),
                  closeSource: 'yehangshe-live',
                  closeRecvTsMs,
                }
              : {
                  ticker,
                  sessionDate,
                  snapshotAt: res.snapshotAt,
                  snapshotTimeEt: res.snapshotTimeEt ?? '16:00:00',
                  totalGexUsd: res.totalGexUsd,
                  spotUsd: res.spotUsd ?? null,
                  gammaFlipUsd: res.gammaFlipUsd ?? null,
                  kingStrikeUsd: res.kingStrikeUsd ?? null,
                  callWallStrikeUsd: res.callWallStrikeUsd ?? null,
                  putWallStrikeUsd: res.putWallStrikeUsd ?? null,
                  regime: classifyGammaRegime(res.totalGexUsd),
                  source: 'yehangshe-live',
                  recvTsMs: closeRecvTsMs,
                  closeSnapshotAt: res.snapshotAt,
                  closeSnapshotTimeEt: res.snapshotTimeEt ?? '16:00:00',
                  closeTotalGexUsd: res.totalGexUsd,
                  closeSpotUsd: res.spotUsd ?? null,
                  closeRegime: classifyGammaRegime(res.totalGexUsd),
                  closeSource: 'yehangshe-live',
                  closeRecvTsMs,
                };
            await this.heatmapStore.upsertOpeningDealerGex([record]);
            this.dailyStats.d1RowsWritten += 1;
            this.closingGexChecked.add(key);
            this.closingGexAttempts.delete(key);
            this.broadcast('heatmap', {
              type: 'opening_gex',
              record,
              recvTsMs: closeRecvTsMs,
            });
          } else if (res.status === 'not-found') {
            this.closingGexChecked.add(key);
            this.closingGexAttempts.delete(key);
          } else {
            this.recordDealerGexRetryOrStop(
              this.closingGexAttempts,
              this.closingGexChecked,
              key,
              nowMs,
              res.creditsUsed,
            );
          }
        } catch (err) {
          console.warn(`[collector:closeGex:${ticker}]`, err instanceof Error ? err.message : err);
          this.recordDealerGexRetryOrStop(
            this.closingGexAttempts,
            this.closingGexChecked,
            key,
            nowMs,
            0,
          );
        }
      }),
    );
  }

  // ==================== INCOMING BROWSER HIBERNATION WS ====================

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (typeof message !== 'string') return;
    if (message === 'ping') {
      try {
        ws.send('pong');
      } catch {
        // ignore
      }
      return;
    }
    try {
      const msg = JSON.parse(message) as { action?: string; type?: string };
      if (msg.type === 'ping' || msg.action === 'ping') {
        ws.send(JSON.stringify({ type: 'pong', tsMs: Date.now() }));
      }
    } catch {
      // ignore invalid message
    }
  }

  async webSocketClose(ws: WebSocket, code: number, reason: string): Promise<void> {
    try {
      ws.close(code || 1000, reason || 'Closed');
    } catch {
      // ignore
    }
  }

  async webSocketError(ws: WebSocket, _error: unknown): Promise<void> {
    try {
      ws.close(1011, 'WebSocket error');
    } catch {
      // ignore
    }
  }

  // ==================== HTTP ENDPOINTS ON DO STUB ====================

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const pathname = url.pathname;

    if (pathname === '/ws') {
      const upgradeHeader = request.headers.get('Upgrade');
      if (!upgradeHeader || upgradeHeader.toLowerCase() !== 'websocket') {
        return new Response('Expected Upgrade: websocket', { status: 426 });
      }
      const channelsParam = (url.searchParams.get('channels') || 'ticks,heatmap,flow,straddle,status')
        .split(',')
        .map((c) => c.trim().toLowerCase())
        .filter((c) => VALID_CHANNELS.has(c));
      const tags = Array.from(new Set(channelsParam.length > 0 ? channelsParam : ['ticks', 'status']));
      if (!tags.includes('status')) tags.push('status');

      const pairCtor = (globalThis as unknown as { WebSocketPair: new () => { 0: WebSocket; 1: WebSocket } })
        .WebSocketPair;
      const pair = new pairCtor();
      const client = pair[0];
      const server = pair[1];
      this.ctx.acceptWebSocket(server, tags);

      try {
        server.send(JSON.stringify({ type: 'collector_status', status: this.buildStatusResponse() }));
        if (tags.includes('skewbot') && this.latestSkewbotFrame) {
          server.send(
            JSON.stringify({
              type: 'skewbot',
              sessionDate: this.skewbotSession?.sessionDate ?? formatEtDate(Date.now()),
              frontExpiry: this.frontExpiry ?? formatEtDate(Date.now()),
              frame: this.latestSkewbotFrame,
              eventTsMs: this.latestSkewbotFrame.timestampMs,
              recvTsMs: this.lastSkewbotAtMs ?? Date.now(),
            }),
          );
        }
        if (tags.includes('flow') && this.latestFlowPulseResult) {
          server.send(
            JSON.stringify({
              type: 'flow_pulse',
              result: this.latestFlowPulseResult,
              eventTsMs: this.lastEventTsMs ?? Date.now(),
              recvTsMs: this.lastRecvTsMs ?? Date.now(),
            }),
          );
        }
        if (tags.includes('hiro') && this.latestHiroPoint) {
          server.send(
            JSON.stringify({
              type: 'hiro',
              ticker: 'SPX',
              sessionDate: this.hiroSessionDate || formatEtDate(Date.now()),
              point: this.latestHiroPoint,
              eventTsMs: this.latestHiroPoint.eventTimeMs,
              recvTsMs: this.lastHiroAtMs ?? Date.now(),
            }),
          );
        }
        if (tags.includes('straddle') && this.latestStraddleByTicker.size > 0) {
          const livePts = Array.from(this.latestStraddleByTicker.values());
          const nowMs = Date.now();
          let maxEv = 0;
          let maxRecv = 0;
          for (const p of livePts) {
            if (typeof p.eventTsMs === 'number' && p.eventTsMs > maxEv) maxEv = p.eventTsMs;
            if (typeof p.recvTsMs === 'number' && p.recvTsMs > maxRecv) maxRecv = p.recvTsMs;
          }
          server.send(
            JSON.stringify({
              type: 'straddle',
              points: livePts,
              eventTsMs: maxEv || nowMs,
              recvTsMs: maxRecv || nowMs,
            }),
          );
        }
        if (tags.includes('heatmap') && this.latestHeatmapByTicker.size > 0) {
          for (const [ticker, entry] of this.latestHeatmapByTicker.entries()) {
            server.send(
              JSON.stringify({
                type: 'heatmap',
                ticker,
                bucketTimeSec: entry.bucketTimeSec,
                buckets: entry.buckets,
                eventTsMs: entry.eventTsMs,
                recvTsMs: entry.recvTsMs,
              }),
            );
          }
        }
      } catch {
        // ignore send errors on handshake
      }

      // Ensure active schedule checks on browser arrival without blocking open-market windows
      void this.ensureScheduleState(true);
      return new Response(null, { status: 101, webSocket: client } as unknown as ResponseInit);
    }

    if (pathname === '/internal/status' && request.method === 'GET') {
      await this.reloadAccountConfig(false);
      return Response.json(this.buildStatusResponse());
    }

    if (pathname === '/internal/skewbot-live' && request.method === 'GET') {
      return Response.json({
        ok: true,
        frame: this.latestSkewbotFrame,
        sessionDate: this.skewbotSession?.sessionDate ?? this.frontExpiry ?? formatEtDate(Date.now()),
        frontExpiry: this.frontExpiry ?? formatEtDate(Date.now()),
        latestSpot: this.latestSpot ?? this.latestSpxRefSpot,
        nbboCount: this.nbboBook.size,
        updatedAtMs: this.lastSkewbotAtMs,
        status: this.buildStatusResponse(),
      });
    }

    if (pathname === '/internal/hiro-live' && request.method === 'GET') {
      return Response.json({
        ok: true,
        ticker: 'SPX',
        sessionDate: this.hiroSessionDate || formatEtDate(Date.now()),
        point: this.latestHiroPoint,
        latestSpot: this.latestSpot ?? this.latestSpxRefSpot,
        updatedAtMs: this.lastHiroAtMs,
        status: this.buildStatusResponse(),
      });
    }

    if (pathname === '/internal/straddle-live' && request.method === 'GET') {
      const ticker = (url.searchParams.get('ticker') ?? 'SPX').trim().toUpperCase() || 'SPX';
      const now = Date.now();
      const win = getUsMarketWindowState(
        now,
        this.hasFutuOAuth,
        this.forceWakeUntilMs,
        Boolean(this.yehangsheApiKey),
      );
      let point: AtmStraddlePoint | null = null;
      const liveMinSec = Math.floor(now / 60_000) * 60;
      if (ticker === 'SPX' && win.isSpxOptionQuoteWindow && win.activeSpxOptionExpiry) {
        const fresh = this.computeLiveSpxStraddlePoint(
          now,
          win,
          win.activeSpxOptionExpiry,
          liveMinSec,
        );
        if (fresh) {
          this.latestStraddleByTicker.set('SPX', fresh);
          point = fresh;
        }
      } else if (ticker !== 'SPX' && win.isYehangsheFlowWindow && this.flowNbboBook.has(ticker)) {
        const fresh = this.computeLiveFlowStraddlePoint(
          ticker,
          now,
          win.clock.dateStr,
          liveMinSec,
          win,
        );
        if (fresh) {
          this.latestStraddleByTicker.set(ticker, fresh);
          point = fresh;
        }
      }
      if (!point) {
        const cached = this.latestStraddleByTicker.get(ticker) ?? null;
        if (cached) {
          const ageRefMs = cached.recvTsMs ?? cached.timeSec * 1000;
          if (now - ageRefMs <= 180_000) {
            point = cached;
          }
        }
      }
      return Response.json({
        ok: true,
        ticker,
        point,
        updatedAtMs: point?.recvTsMs ?? null,
      });
    }

    if (pathname === '/internal/futu-token' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as { username?: unknown };
      const requestedUser =
        typeof body.username === 'string' && body.username.trim()
          ? body.username.trim()
          : this.accountUsername;
      if (!requestedUser) {
        return Response.json({
          ok: false,
          authFailed: true,
          status: 401,
          error: 'No account username',
        });
      }

      let pending = this.tokenRefreshInFlight.get(requestedUser);
      if (!pending) {
        pending = (async (): Promise<FutuOAuthRefreshBrokerResult> => {
          if (requestedUser === this.accountUsername) {
            const existing = this.futuOAuth.getStoredData();
            if (!existing || Date.now() >= existing.expiresAtMs - 60_000) {
              await this.futuOAuth.reload();
            }
            const token = await this.futuOAuth.getValidAccessToken().catch(() => null);
            const stored = this.futuOAuth.getStoredData();
            if (token && stored?.accessToken) {
              this.hasFutuOAuth = true;
              if (this.futuRestSyncState === 'paused-auth') {
                this.futuRestSyncState = 'idle';
                this.futuRestSyncDetail = 'Ready';
                this.futuRestCooldownUntilMs = 0;
              }
              return { ok: true, data: stored };
            }
            const status = this.futuOAuth.getLastRefreshStatus() ?? 401;
            const error = this.futuOAuth.getLastRefreshError() || 'OAuth refresh failed';
            const isAuthFail = status === 400 || status === 401 || !this.futuOAuth.getState().authorized;
            if (isAuthFail && !this.futuOAuth.getState().authorized) {
              this.hasFutuOAuth = false;
            }
            return { ok: false, authFailed: isAuthFail, status, error };
          }

          const scopedOAuth = new FutuOAuthManager(
            new AccountFutuTokenPersistence(
              () => requestedUser,
              () => this.store,
              () => this.getMasterSecret(),
            ),
          );
          const token = await scopedOAuth.getValidAccessToken().catch(() => null);
          const stored = scopedOAuth.getStoredData();
          if (token && stored?.accessToken) {
            return { ok: true, data: stored };
          }
          const status = scopedOAuth.getLastRefreshStatus() ?? 401;
          const error = scopedOAuth.getLastRefreshError() || 'OAuth refresh failed';
          return {
            ok: false,
            authFailed: status === 400 || status === 401 || !scopedOAuth.getState().authorized,
            status,
            error,
          };
        })().finally(() => {
          this.tokenRefreshInFlight.delete(requestedUser);
        });
        this.tokenRefreshInFlight.set(requestedUser, pending);
      }

      const result = await pending;
      return Response.json(result);
    }

    if (pathname === '/internal/watchdog' && request.method === 'POST') {
      await this.ensureScheduleState(true);
      return Response.json({ ok: true, status: this.buildStatusResponse() });
    }

    if (pathname === '/internal/control' && request.method === 'POST') {
      const body = (await request.json().catch(() => ({}))) as {
        action?: 'wake' | 'sleep' | 'flush' | 'reload' | 'force_wake_30m' | 'restart' | 'reset_cap';
      };
      const action = body.action ?? 'wake';
      const now = Date.now();

      if (action === 'restart') {
        await this.flushAll(true);
        this.stopInMemoryIntervals();
        this.closeStreamWs('Manual restart');
        this.closeFlowWs('Manual restart');
        this.closeFutuWs('Manual restart');
        await this.ctx.storage.setAlarm(now + 1000);
        try {
          this.ctx.abort?.('Manual collector restart');
        } catch {
          // abort throws to terminate DO isolate cleanly
        }
        return Response.json({ ok: true, action, status: this.buildStatusResponse() });
      } else if (action === 'reset_cap') {
        this.streamCapTrippedReason = null;
        this.dailyStats.capTrippedReason = null;
        this.dailyStats.activeSec = 0;
        this.streamRetryAfterMs = 0;
        this.flowRetryAfterMs = 0;
        this.futuRetryAfterMs = 0;
        this.futuRestCooldownUntilMs = 0;
        if (this.streamWsState === 'paused-cap') {
          this.streamWsState = 'sleeping';
          this.streamWsDetail = 'Cap manually reset';
        }
        if (this.flowWsState === 'paused-cap') {
          this.flowWsState = 'sleeping';
          this.flowWsDetail = 'Cap manually reset';
        }
        await this.ctx.storage.put('dailyStats', this.dailyStats);
        await this.persistDailyStatsHistorySnapshot(this.dailyStats);
        await this.ensureScheduleState(true);
        this.broadcast('status', { type: 'collector_status', status: this.buildStatusResponse() });
      } else if (action === 'reload') {
        await this.reloadAccountConfig(true);
        this.closeStreamWs('Config reloaded');
        this.closeFlowWs('Config reloaded');
        this.closeFutuWs('Config reloaded');
        this.streamRetryAfterMs = 0;
        this.flowRetryAfterMs = 0;
        this.futuRetryAfterMs = 0;
        this.futuRestCooldownUntilMs = 0;
        await this.ensureScheduleState(true);
      } else if (action === 'force_wake_30m') {
        this.forceWakeUntilMs = now + 30 * 60_000;
        await this.ctx.storage.put('forceWakeUntilMs', this.forceWakeUntilMs);
        await this.ensureScheduleState(true);
      } else if (action === 'wake') {
        this.streamRetryAfterMs = 0;
        this.flowRetryAfterMs = 0;
        this.futuRetryAfterMs = 0;
        await this.ensureScheduleState(true);
      } else if (action === 'sleep') {
        this.forceWakeUntilMs = 0;
        await this.ctx.storage.put('forceWakeUntilMs', 0);
        await this.enterSleepMode(now, formatEtDate(now));
      } else if (action === 'flush') {
        await this.flushAll(false);
        await this.onSlow60sTick(true);
      }

      return Response.json({ ok: true, action, status: this.buildStatusResponse() });
    }

    return new Response('Not found', { status: 404 });
  }
}

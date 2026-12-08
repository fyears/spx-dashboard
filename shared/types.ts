export type TrackedSymbol =
  | 'US..SPX'
  | 'US.ESmain'
  | 'US.SPY'
  | 'US..NDX'
  | 'US.NQmain'
  | 'US.QQQ';
/** Arbitrary US single stock / ETF code supported by the generic (non-family) chart path, e.g. US.AAPL. */
export type StockSymbol = `US.${string}`;
/** Any symbol the chart can display: the 6 family-tracked symbols or an arbitrary stock. */
export type ChartSymbol = TrackedSymbol | StockSymbol;
export type SymbolFamily = 'spx' | 'ndx';
const FAMILY_SYMBOL_SET: ReadonlySet<string> = new Set([
  'US..SPX',
  'US.ESmain',
  'US.SPY',
  'US..NDX',
  'US.NQmain',
  'US.QQQ',
]);
const STOCK_TICKER_RE = /^[A-Z][A-Z0-9.\-]{0,9}$/;

/** Normalizes user input (e.g. "aapl", "US.aapl", " Brk.b ") into a bare upper-case ticker, or null when invalid. */
export function normalizeStockTicker(raw: string | null | undefined): string | null {
  let up = (raw ?? '').trim().toUpperCase();
  if (up.startsWith('US.')) up = up.slice(3);
  return STOCK_TICKER_RE.test(up) ? up : null;
}

/** True for generic single-stock symbols (e.g. US.AAPL) that are NOT one of the 6 family-tracked symbols. */
export function isStockSymbol(sym: string | null | undefined): boolean {
  if (!sym || FAMILY_SYMBOL_SET.has(sym) || !sym.startsWith('US.')) return false;
  return STOCK_TICKER_RE.test(sym.slice(3));
}

export function stockSymbolToTicker(sym: string): string {
  return sym.startsWith('US.') ? sym.slice(3) : sym;
}

export type DataProvider = 'futu' | 'yehangshe';
export type VolumeSourceMode = 'self' | 'future' | 'etf' | 'none';
export const YEHANGSHE_SYMBOLS: readonly TrackedSymbol[] = ['US..SPX', 'US.SPY', 'US.QQQ'] as const;
export function isYehangsheChartSymbol(sym: string): boolean {
  return (YEHANGSHE_SYMBOLS as readonly string[]).includes(sym) || isStockSymbol(sym);
}
export type IntradayTimeframeKey = '1m' | '2m' | '5m' | '10m' | '15m' | '1h';
export type HigherTimeframeKey = '1D' | '1W' | '1M' | '1Y';
export type TimeframeKey = IntradayTimeframeKey | HigherTimeframeKey;

export interface YehangsheQuotaInfo {
  monthlyLimit: number | null;
  monthlyRemaining: number | null;
  monthlyResetAt: string | null;
  rpmLimit: number | null;
  inFlightMax: number | null;
  checkedAtMs: number;
  unlimited: boolean;
}

export interface YehangsheStreamTokenResponse {
  token: string;
  expiresAt: string;
  url: string;
  flowUrl?: string;
}

export interface StorageInstrument {
  symbol: string;
  name: string;
  assetClass: 'index' | 'future' | 'etf' | 'stock';
  underlying: string | null;
  extendedTime: number;
  tickSize: number;
}

export interface StorageSymbolStat extends StorageInstrument {
  bar1mCount: number;
  bar1dCount: number;
  earliest1mSec: number | null;
  latest1mSec: number | null;
}

export interface StorageStatsResponse {
  dbPath: string;
  dbSizeBytes: number;
  backfillRunning: boolean;
  backfillProgress: string | null;
  instruments: StorageSymbolStat[];
}

export type BarSource = 'spx' | 'spx-synth' | 'es-synth' | 'spy-synth';
export type SynthSource = 'spx-synth' | 'es-synth' | 'spy-synth';
export type MarketPhase = 'CASH' | 'PRE_MARKET' | 'AFTER_HOURS' | 'OVERNIGHT' | 'CLOSED';

export interface CandleBar {
  /** Unix timestamp in seconds (UTC), matching TradingView UTCTimestamp */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  /** Native real volume of the active symbol ONLY (0 when synthetic or unavailable; never blended) */
  volume: number;
  /** Pure real future volume (ESmain/NQmain) at this timestamp (0 when delayed/halted/absent) */
  volFuture?: number;
  /** Pure real ETF volume (SPY/QQQ) at this timestamp (0 when absent) */
  volEtf?: number;
  /** Origin of this bar */
  source?: BarSource;
  /** True when bar is synthesized outside native trading hours or during delayed tail */
  synthetic?: boolean;
  /** Present on resampled multi-minute boundary bars that combine both real and synthetic 1m bars */
  mixedSynthSource?: SynthSource;
  /** Exact server receipt timestamp in UTC epoch milliseconds (zero-lookahead bi-temporal tracking) */
  recvTsMs?: number;
}

export interface ExtendedSessionPrice {
  price: number;
  highPrice: number;
  lowPrice: number;
  volume: number;
  changeVal: number;
  changeRate: number;
  dataTimeMs?: number;
}

export interface QuoteData {
  code: string;
  name: string;
  scName: string;
  lastPrice: number;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  prevClosePrice: number;
  changeVal: number;
  changeRate: number;
  amplitude: number;
  volume: number;
  dataDate: string;
  /** Epoch milliseconds */
  dataTimeMs: number;
  secStatus: string;
  preMarket?: ExtendedSessionPrice;
  afterMarket?: ExtendedSessionPrice;
  overnight?: ExtendedSessionPrice;
}

export type TransportMode = 'ws-cloud' | 'rest-cloud' | 'unauthorized';
export type WsConnectionState =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'connected'
  | 'error';

export interface TransportStatus {
  mode: TransportMode;
  oauthAuthorized: boolean;
  oauthScope: string;
  oauthExpiresAtMs: number | null;
  wsState: WsConnectionState;
  wsSubscribed: TrackedSymbol[];
  wsLastPushMs: number | null;
  wsError: string | null;
}

export interface DailyMapping {
  /** Trading day key YYYY-MM-DD (18:00 ET T-1 -> 17:00 ET T) */
  date: string;
  /** ES - SPX additive basis for this trading day */
  basis: number | null;
  /** SPX / SPY multiplicative ratio for this trading day */
  ratio: number | null;
  basisSource: 'live-aligned' | 'daily-close' | 'carried';
  ratioSource: 'live-aligned' | 'daily-close' | 'carried';
}

export interface LiveFeedSummary {
  /** Currently selected chart symbol & its family trio */
  activeSymbol: ChartSymbol;
  family: SymbolFamily;
  indexSymbol: 'US..SPX' | 'US..NDX';
  futureSymbol: 'US.ESmain' | 'US.NQmain';
  etfSymbol: 'US.SPY' | 'US.QQQ';

  /** Unified Index price (SPX or NDX; real during Cash, synthesized via ETF/Future outside Cash) */
  spxPrice: number | null;
  spxPrevClose: number | null;
  spxChangeVal: number | null;
  spxChangeRate: number | null;
  spxOpen: number | null;
  spxHigh: number | null;
  spxLow: number | null;
  spxVolume: number | null;
  spxDataTimeMs: number;
  spxSource: 'spx-ws' | 'spx-rest' | 'spy-synth' | 'es-synth' | 'closed';
  spxLatencyMs: number | null;

  /** Future price (ESmain or NQmain) */
  esPrice: number | null;
  esObservedPrice: number | null;
  esImpliedPrice: number | null;
  esHalted: boolean;
  esPrevClose: number | null;
  esChangeVal: number | null;
  esChangeRate: number | null;
  esLatencyMs: number | null;

  /** ETF real-time live price (SPY or QQQ, including pre/after/overnight when active) */
  spyPrice: number | null;
  spyPrevClose: number | null;
  /** Full-day change vs prevClose (consistent with Index & Future) */
  spyChangeVal: number | null;
  spyChangeRate: number | null;
  /** Extended-session change vs regular close (e.g. after-hours delta) */
  spySessionChangeVal: number | null;
  spySessionChangeRate: number | null;
  spySessionLabel: string;
  spyLatencyMs: number | null;

  /** Active real-time conversion factors for the active family */
  liveBasis: number | null;
  liveRatio: number | null;
  marketPhase: MarketPhase;
  marketStates: Record<TrackedSymbol, string>;
  liveTradingDate: string;
}

export interface PollingConfig {
  activeIntervalMs: number;
  idleIntervalMs: number;
  currentIntervalMs: number;
  anyTradingSession: boolean;
}

export interface DashboardSnapshot {
  activeSymbol: ChartSymbol;
  provider?: DataProvider;
  serverTimeMs: number;
  polling: PollingConfig;
  transport: TransportStatus;
  live: LiveFeedSummary;
  dailyMappings: Record<string, DailyMapping>;
  bars: CandleBar[];
  lastBar: CandleBar | null;
  yehangsheQuota?: YehangsheQuotaInfo | null;
}

export interface TickEvent {
  activeSymbol: ChartSymbol;
  provider?: DataProvider;
  serverTimeMs: number;
  polling: PollingConfig;
  transport: TransportStatus;
  live: LiveFeedSummary;
  dailyMappings: Record<string, DailyMapping>;
  lastBar: CandleBar | null;
}

export interface HistoryPageResponse {
  symbol: ChartSymbol;
  dataSource: 'sqlite' | 'futu-api' | 'yehangshe-api';
  bars: CandleBar[];
  dailyMappings: Record<string, DailyMapping>;
  hasMore: boolean;
  nextBeforeSec: number | null;
  latencyMs: number;
  yehangsheQuota?: YehangsheQuotaInfo | null;
}

export interface DailyHistoryResponse {
  symbol: ChartSymbol;
  dataSource: 'sqlite' | 'futu-api' | 'yehangshe-api';
  bars: CandleBar[];
  dailyMappings: Record<string, DailyMapping>;
  latencyMs: number;
  yehangsheQuota?: YehangsheQuotaInfo | null;
}

export interface StorageBarsResponse {
  symbol: string;
  ktype: number;
  count: number;
  bars: Array<CandleBar & { tradeDate: string }>;
}

export interface BackfillRequest {
  provider?: DataProvider;
  symbols?: string[];
  days?: number;
  includeDaily?: boolean;
}

export type LevelDirection = 'upside' | 'downside' | 'neutral';
export type LevelKind = 'balance' | 'test' | 'other';

export interface StoredKeyLevel {
  symbol: string;
  tradeDate: string;
  price: number;
  role: string;
  strength: string | null;
  direction: LevelDirection;
  kind: LevelKind;
}

export interface LevelsApiResponse {
  symbol: string;
  dateCount: number;
  levelCount: number;
  levels: StoredKeyLevel[];
  text: string;
}

export interface SaveLevelsRequest {
  symbol?: string;
  rawText?: string;
  levels?: StoredKeyLevel[];
  mode?: 'merge' | 'replace';
}

export interface WsIngestBar {
  symbol: ChartSymbol;
  /** Minute bucket Unix timestamp in seconds (multiple of 60) */
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  /** True when WS observed the entire minute cleanly (or bar was seeded from REST and closed on WS) */
  complete: boolean;
  /** Exact server/client receipt timestamp in UTC epoch milliseconds */
  recvTsMs?: number;
}

export interface WsIngestRequest {
  provider: DataProvider;
  bars: WsIngestBar[];
}

export interface WsIngestResponse {
  ok: boolean;
  inserted: number;
  completeCount: number;
  partialCount: number;
}

/** SPX / SPY / QQQ plus any bare stock ticker (e.g. NVDA). */
export type HeatmapTicker = string;
export type HeatmapIntervalSec = 60 | 300;
export type HeatmapDteFilter = 'all' | '0' | '1' | '2' | '012';

export interface HeatmapCellRecord {
  strike: number;
  gex: number;
}

export interface HeatmapBucketRecord {
  ticker: HeatmapTicker;
  intervalSec: HeatmapIntervalSec;
  timeSec: number;
  sessionDate: string;
  expiration: string;
  dteTd: number;
  spotUsd: number | null;
  source: string;
  cells: HeatmapCellRecord[];
  /** Upstream generated_at / published timestamp (epoch ms) */
  publishedTsMs?: number | null;
  /** Exact server receipt timestamp (epoch ms) */
  recvTsMs?: number | null;
}

export interface HeatmapTickerStat {
  ticker: HeatmapTicker;
  bucket5mCount: number;
  bucket1mCount: number;
  dateCount5m: number;
  dateCount1m: number;
  minDate: string | null;
  maxDate: string | null;
  latestTimeSec: number | null;
}

export interface HeatmapStatsResponse {
  backendName: string;
  dbSizeBytes: number;
  backfillRunning: boolean;
  backfillProgress: string | null;
  tickers: HeatmapTickerStat[];
}

export interface HeatmapRangeResponse {
  ticker: HeatmapTicker;
  intervalSec: HeatmapIntervalSec;
  fallbackUsed: boolean;
  buckets: HeatmapBucketRecord[];
}

export interface HeatmapPollSnapshotRequest {
  ticker: HeatmapTicker;
  targetBucketSec?: number;
  etag?: string | null;
}

export interface HeatmapPollSnapshotResponse {
  ok: boolean;
  status: 'fetched' | 'not-modified' | 'already-have' | 'unavailable' | 'stale-bucket';
  ticker: HeatmapTicker;
  bucketSec: number | null;
  etag: string | null;
  retryAfterSec?: number;
  creditsUsed: number;
  buckets?: HeatmapBucketRecord[];
  quota?: YehangsheQuotaInfo | null;
  message?: string;
}

export type GammaRegime = 'POS_GAMMA' | 'NEG_GAMMA' | 'UNKNOWN';

export interface OpeningDealerGexRecord {
  ticker: HeatmapTicker;
  sessionDate: string;
  snapshotAt: string | null;
  snapshotTimeEt: string | null;
  totalGexUsd: number | null;
  spotUsd: number | null;
  gammaFlipUsd: number | null;
  kingStrikeUsd: number | null;
  callWallStrikeUsd: number | null;
  putWallStrikeUsd: number | null;
  regime: GammaRegime;
  source: string;
  recvTsMs?: number | null;
  closeSnapshotAt: string | null;
  closeSnapshotTimeEt: string | null;
  closeTotalGexUsd: number | null;
  closeSpotUsd: number | null;
  closeRegime: GammaRegime | null;
  closeSource: string | null;
  closeRecvTsMs?: number | null;
}

export interface OpeningDealerGexListResponse {
  ticker: HeatmapTicker;
  records: OpeningDealerGexRecord[];
}

export interface OpeningDealerGexFetchRequest {
  ticker: HeatmapTicker;
  sessionDate: string;
  slot?: 'open' | 'close';
  force?: boolean;
}

export interface OpeningDealerGexFetchResponse {
  ok: boolean;
  status: 'fetched' | 'already-have' | 'unavailable' | 'not-found';
  ticker: HeatmapTicker;
  sessionDate: string;
  record: OpeningDealerGexRecord | null;
  creditsUsed: number;
  retryAfterSec?: number;
  quota?: YehangsheQuotaInfo | null;
  message?: string;
}

export interface HeatmapBackfillEstimateRequest {
  tickers: HeatmapTicker[];
  startDate: string;
  endDate: string;
  dteMode: 'nearest3' | '0dte';
}

export interface HeatmapBackfillEstimateResponse {
  tickers: HeatmapTicker[];
  tradingDays: number;
  missingDatesByTicker: Record<string, number>;
  totalPagesEstimate: number;
  estimatedCredits: number;
  skipExistingCount: number;
}

export interface HeatmapBackfillRunRequest extends HeatmapBackfillEstimateRequest {}

export interface HeatmapBackfillTask {
  ticker: HeatmapTicker;
  expiration: string;
  fromIso: string;
  toIso: string;
  winStart: string;
  winEnd: string;
  estPages: number;
}

export interface HeatmapBackfillPlanResponse {
  tickers: HeatmapTicker[];
  tradingDays: number;
  tasks: HeatmapBackfillTask[];
  totalPagesEstimate: number;
  estimatedCredits: number;
  skipExistingCount: number;
}

export interface HeatmapBackfillStepRequest {
  ticker: HeatmapTicker;
  expiration: string;
  fromIso: string;
  toIso: string;
  winStart: string;
  winEnd: string;
  cursor?: string | null;
  maxPages?: number;
  isFirstStep?: boolean;
}

export interface HeatmapBackfillStepResponse {
  ok: boolean;
  ticker: HeatmapTicker;
  expiration: string;
  bucketsWritten: number;
  creditsUsed: number;
  nextCursor: string | null;
  done: boolean;
  error?: string;
}

export type VisitAction =
  | 'visit_site'
  | 'visit_visits'
  | 'visit_skewbot'
  | 'visit_hiro'
  | 'visit_health'
  | 'auth_password_attempt'
  | 'auth_password_success'
  | 'auth_password_fail'
  | 'auth_logout'
  | 'account_password_change'
  | 'collector_control'
  | 'futu_auth_start'
  | 'futu_auth_success'
  | 'yehangshe_market_key_save'
  | 'yehangshe_heatmap_key_save'
  | 'refresh_ticker'
  | 'update_levels'
  | 'manual_backfill_db';

export const VISIT_ACTIONS: readonly VisitAction[] = [
  'visit_site',
  'visit_visits',
  'visit_skewbot',
  'visit_hiro',
  'visit_health',
  'auth_password_attempt',
  'auth_password_success',
  'auth_password_fail',
  'auth_logout',
  'account_password_change',
  'collector_control',
  'futu_auth_start',
  'futu_auth_success',
  'yehangshe_market_key_save',
  'yehangshe_heatmap_key_save',
  'refresh_ticker',
  'update_levels',
  'manual_backfill_db',
] as const;

export interface VisitOverviewStats {
  totalActions: number;
  uniqueVisitors: number;
  siteVisits: number;
  siteVisitVisitors: number;
  countriesCount: number;
  agentsCount: number;
  usersCount: number;
  firstTs: number | null;
  lastTs: number | null;
}

export interface VisitHourlyStat {
  hourTs: number;
  uniqueVisitors: number;
  totalActions: number;
  siteVisits: number;
}

export interface VisitDailyStat {
  day: string; // YYYY-MM-DD in requested tzOffsetMin
  uniqueVisitors: number;
  totalActions: number;
  siteVisits: number;
}

export interface VisitCountryStat {
  country: string;
  uniqueVisitors: number;
  totalActions: number;
  siteVisits: number;
  lastTs: number;
}

export interface VisitAgentStat {
  ua: string;
  uniqueVisitors: number;
  totalActions: number;
  siteVisits: number;
  lastTs: number;
}

export interface VisitActionStat {
  action: string;
  uniqueVisitors: number;
  totalActions: number;
  firstTs: number;
  lastTs: number;
}

export interface VisitUserStat {
  username: string;
  uniqueVisitors: number;
  totalActions: number;
  siteVisits: number;
  firstTs: number;
  lastTs: number;
}

export interface VisitUserActionStat {
  username: string;
  action: string;
  uniqueVisitors: number;
  totalActions: number;
  firstTs: number;
  lastTs: number;
}

export interface VisitStatsResponse {
  rangeDays: number; // 0 = all time
  tzOffsetMin: number;
  actionFilter: string | null;
  countryFilter: string | null;
  userFilter: string | null;
  viewerUsername: string | null;
  generatedAtMs: number;
  backendName: string;
  overview: VisitOverviewStats;
  hourly: VisitHourlyStat[];
  daily: VisitDailyStat[];
  byCountry: VisitCountryStat[];
  byAgent: VisitAgentStat[];
  byAction: VisitActionStat[];
  byUser: VisitUserStat[];
  byUserAction: VisitUserActionStat[];
}

/** SPX / SPY / QQQ plus any bare stock ticker (nearest-weekly ATM straddle). */
export type StraddleTicker = string;

export interface AtmStraddlePoint {
  ticker: StraddleTicker;
  timeSec: number;
  sessionDate: string;
  strike: number;
  spot: number;
  callPrice: number;
  putPrice: number;
  straddle: number;
  callIv: number | null;
  putIv: number | null;
  source?: string;
  eventTsMs?: number | null;
  recvTsMs?: number | null;
}

export interface StraddleRangeResponse {
  ticker: StraddleTicker;
  fromSec: number;
  toSec: number;
  points: AtmStraddlePoint[];
}

export interface StraddleFillInputPoint {
  timeSec: number;
  sessionDate: string;
  spot: number;
}

export interface StraddleFillRequest {
  ticker: StraddleTicker;
  points: StraddleFillInputPoint[];
  maxStrikes?: number;
}

export interface StraddleFillResponse {
  ok: boolean;
  ticker: StraddleTicker;
  written: number;
  remainingStrikes: number;
  done: boolean;
  rateLimited?: boolean;
  retryAfterSec?: number;
  points: AtmStraddlePoint[];
  attemptedTimeSecs?: number[];
  error?: string;
}

export interface StraddleLiveResponse {
  ok: boolean;
  ticker: StraddleTicker;
  point: AtmStraddlePoint | null;
  error?: string;
}

export interface StraddleRecordLiveRequest {
  tickers?: StraddleTicker[];
  spots?: Partial<Record<StraddleTicker, number>>;
  force?: boolean;
}

export interface StraddleRecordLiveResponse {
  ok: boolean;
  timeSec: number;
  written: number;
  points: AtmStraddlePoint[];
  skipped?: 'non-rth' | 'already-recorded' | 'no-spots';
  rateLimited?: boolean;
  error?: string;
}

export interface SkewbotExpirationInfo {
  strikeTime: string;
  cycle: string;
  dteDays: number;
}

export interface SkewbotOptionContract {
  code: string;
  expiry: string;
  strike: number;
  right: 'CALL' | 'PUT';
  dteDays: number;
  lastPrice: number;
  bidPrice: number;
  askPrice: number;
  bidVol: number;
  askVol: number;
  volume: number;
  openInterest: number;
  futuIv: number | null;
  futuDelta: number | null;
  futuGamma: number | null;
  futuVega: number | null;
  futuTheta: number | null;
  updateTimeMs: number;
}

export interface SkewbotSpxExpirationsResponse {
  ok: boolean;
  provider: 'futu' | 'yehangshe';
  quotaUsed: 0;
  expirations: SkewbotExpirationInfo[];
  error?: string;
}

export interface SkewbotSpxSnapshotResponse {
  ok: boolean;
  provider: 'futu' | 'yehangshe';
  quotaUsed: 0;
  timestampMs: number;
  recvTimestampMs?: number;
  spot: number;
  prevClose: number;
  frontExpiry: string;
  chains: Record<string, SkewbotOptionContract[]>;
  error?: string;
}

export interface StoredSkewbotPoint {
  sessionDate: string;
  frontExpiry: string;
  timeSec: number;
  spot: number;
  payloadJson: string;
  eventTsMs?: number | null;
  recvTsMs?: number | null;
}

export const DEFAULT_SPOT_WATCHLIST: readonly string[] = [
  'SPX',
  'SPY',
  'QQQ',
  'AAPL',
  'MSFT',
  'NVDA',
  'AMZN',
  'GOOGL',
  'META',
  'TSLA',
  'SNDK',
  'MU',
];

export const DEFAULT_HEATMAP_WATCHLIST: readonly string[] = [
  'SPX',
  'SPY',
  'QQQ',
  'AAPL',
  'MSFT',
  'NVDA',
  'AMZN',
  'GOOGL',
  'META',
  'TSLA',
  'SNDK',
  'MU',
];

export interface AccountWatchlistSettings {
  spotWatchlist: string[];
  heatmapWatchlist: string[];
}

export interface AccountProfileResponse {
  ok: boolean;
  username: string;
  hasYehangsheKey: boolean;
  yehangsheKeyHint: string | null;
  hasYehangsheHeatmapKey: boolean;
  yehangsheHeatmapKeyHint: string | null;
  hasFutuOAuth: boolean;
  futuExpiresAtMs: number | null;
  futuScope: string | null;
  settings: AccountWatchlistSettings;
  updatedAt: number;
}

export type CollectorWsStatus =
  | 'sleeping'
  | 'disconnected'
  | 'connecting'
  | 'connected'
  | 'paused-cap'
  | 'paused-auth'
  | 'error';

export type CollectorFutuRestSyncStatus =
  | 'idle'
  | 'ok'
  | 'syncing'
  | 'paused-auth'
  | 'rate-limited'
  | 'error';

export interface CollectorStatusResponse {
  ok: boolean;
  runtime: 'worker-do' | 'node-local';
  mode: 'active' | 'sleeping' | 'force-awake';
  marketWindow: 'RTH' | 'EXTENDED' | 'OVERNIGHT' | 'CLOSED';
  etDate: string;
  etTimeHms: string;
  hasApiKey: boolean;
  hasFutuOAuth: boolean;
  streamWsState: CollectorWsStatus;
  streamWsDetail: string;
  flowWsState: CollectorWsStatus;
  flowWsDetail: string;
  futuWsState: CollectorWsStatus;
  futuWsDetail: string;
  futuRestSyncState: CollectorFutuRestSyncStatus;
  futuRestSyncDetail: string;
  lastFutuRestSyncAtMs: number | null;
  futuEodSyncedDate: string | null;
  spotWatchlist: string[];
  heatmapWatchlist: string[];
  subscribedContractsCount: number;
  subscribedCenterStrike: number | null;
  frontExpiry: string | null;
  latestSpot: number | null;
  lastEventTsMs: number | null;
  lastRecvTsMs: number | null;
  lastBiTemporalLagMs: number | null;
  lastSkewbotAtMs: number | null;
  lastHeatmapAtMs: number | null;
  lastFlushAtMs: number | null;
  buffered: {
    nbbo: number;
    flow: number;
    ticks: number;
    heatmap: number;
    skewbot: number;
    d1Skewbot: number;
    d1Hiro?: number;
  };
  dailyStats: {
    date: string;
    activeSec: number;
    activeSecLimit: number;
    estEgressBytes: number;
    estEgressLimitBytes: number;
    flowEgressBytes?: number;
    d1RowsWritten: number;
    d1RowsLimit: number;
    r2Puts: number;
    r2PutsLimit: number;
    r2BytesWritten: number;
    nbboRowsArchived: number;
    flowRowsArchived: number;
    tickRowsArchived: number;
    futuBarsWritten: number;
    heatmapCreditsUsed: number;
    r2DroppedEntries?: number;
    capTrippedReason: string | null;
  };
  forceWakeUntilMs: number | null;
  connectedBrowsers: number;
  nextAlarmMs: number | null;
}

export interface R2ArchiveObjectInfo {
  key: string;
  size: number;
  uploadedAt: string | null;
  customMetadata?: Record<string, string>;
}

export interface R2ArchiveListResponse {
  ok: boolean;
  prefix: string;
  truncated: boolean;
  cursor: string | null;
  objects: R2ArchiveObjectInfo[];
  error?: string;
}

export interface SkewbotHistoryDateInfo {
  sessionDate: string;
  frontExpiry: string;
  pointCount: number;
  lastTimeSec: number;
}

export interface SkewbotHistoryResponse {
  ok: boolean;
  sessionDate: string;
  frontExpiry: string;
  points: StoredSkewbotPoint[];
  dates: SkewbotHistoryDateInfo[];
  error?: string;
}

export interface SkewbotSavePointsRequest {
  sessionDate: string;
  frontExpiry: string;
  points: Array<{
    timeSec: number;
    spot: number;
    payloadJson: string;
  }>;
}

export interface StoredHiroPoint {
  ticker: string;
  sessionDate: string;
  timeSec: number;
  spot: number;
  hiroAll: number;
  hiro0dte: number;
  payloadJson: string;
  source: string;
  eventTsMs?: number | null;
  recvTsMs?: number | null;
}

export interface HiroHistoryDateInfo {
  sessionDate: string;
  pointCount: number;
  lastTimeSec: number;
  source?: string;
}

export interface HiroGexLevelsSummary {
  netGexUsd: number | null;
  callWall: number | null;
  putWall: number | null;
  gammaFlip: number | null;
  kingStrike: number | null;
}

export interface HiroHistoryResponse {
  ok: boolean;
  ticker: string;
  sessionDate: string;
  points: StoredHiroPoint[];
  dates: HiroHistoryDateInfo[];
  r2AvailableDates?: string[];
  gexLevels?: HiroGexLevelsSummary | null;
  error?: string;
}

export interface HiroLiveResponse {
  ok: boolean;
  ticker: string;
  sessionDate: string;
  point: unknown | null;
  latestSpot: number | null;
  updatedAtMs: number | null;
  status?: CollectorStatusResponse;
  error?: string;
}

export interface HiroBackfillRequest {
  date?: string;
  stepSec?: number;
  all?: boolean;
}

export interface HiroBackfillItemResult {
  date: string;
  written: number;
  flowRows: number;
  nbboRows: number;
  skipped?: string;
}

export interface HiroBackfillResponse {
  ok: boolean;
  results: HiroBackfillItemResult[];
  totalWritten: number;
  error?: string;
}

export interface HiroSavePointsRequest {
  ticker?: string;
  sessionDate: string;
  source?: string;
  points: Array<{
    timeSec: number;
    spot: number;
    hiroAll: number;
    hiro0dte: number;
    payloadJson: string;
  }>;
}

export type HealthStatusLevel = 'ok' | 'warn' | 'error' | 'idle';

export interface HealthCheckItem {
  id: string;
  label: string;
  status: HealthStatusLevel;
  summary: string;
  detail: string;
}

export interface HealthDateSummary {
  date: string;
  barCount: number;
  skewbotCount: number;
  heatmapCount: number;
  curatedPartitions: number;
  curatedRows: number;
  hasCollectorHistory: boolean;
  estimatedCredits: number;
  doRecordedCredits: number | null;
}

export interface HealthBarSymbolStat {
  symbol: string;
  barCount: number;
  posVolCount: number;
  partialCount: number;
  firstTimeSec: number | null;
  lastTimeSec: number | null;
  lastUpdatedAtMs: number | null;
  sources: Record<string, number>;
}

export interface HealthR2StreamTickerStat {
  stream: 'nbbo' | 'flow' | 'ticks' | 'heatmap' | 'skewbot';
  ticker: string;
  rawShards: number | null;
  rawGzBytes: number | null;
  rawHours: number | null;
  maxShardsInSingleHour: number | null;
  curatedHours: number;
  finalizedHours: number;
  curatedRows: number;
  curatedRawShards: number;
  curatedRawGzBytes: number;
  lastCompactedAtMs: number | null;
}

export interface HealthD1StreamWatermark {
  stream: string;
  watermarkMs: number | null;
  lastExportAtMs: number | null;
  lastPartitionsWritten: number;
  lastRowsWritten: number;
  deferredCount: number;
  hasResumeCursor: boolean;
  d1Partitions: number | null;
  r2Objects: number | null;
  matchedPartitions: number | null;
  mismatchedPartitions: number | null;
  missingInR2: number | null;
  missingSha256: number | null;
  unfinalizedHistorical: number | null;
  selectedDateGzBytes: number | null;
  selectedDateRows: number | null;
  selectedDateFinalized: boolean | null;
  selectedDateSha256: string | null;
}

export interface HealthHeatmapTickerStat {
  ticker: string;
  bucketCount: number;
  rowCount: number;
  firstTimeSec: number | null;
  lastTimeSec: number | null;
  lastUpdatedAtMs: number | null;
  openingGexUsd: number | null;
  openingGexTimeEt: string | null;
  openingGexSource: string | null;
  closingGexUsd: number | null;
  closingGexTimeEt: string | null;
  closingGexSource: string | null;
  regime: string | null;
}

export interface HealthDailyStatsHistoryEntry {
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
  updatedAtMs: number;
}

export interface HealthCreditBreakdown {
  selectedDate: string;
  estimatedHeatmapCredits: number;
  estimatedOpeningGexCredits: number;
  estimatedClosingGexCredits: number;
  estimatedTotalCredits: number;
  doRecordedCredits: number | null;
  marketQuota: YehangsheQuotaInfo | null;
  heatmapQuota: YehangsheQuotaInfo | null;
  separateHeatmapKey: boolean;
  quotaError: string | null;
}

export interface HealthStorageSummary {
  dbSizeBytes: number | null;
  heatmapDbSizeBytes: number | null;
  visitsDbSizeBytes: number | null;
  totalD1SizeBytes: number;
  r2Configured: boolean;
  selectedDateRawShards: number | null;
  selectedDateRawGzBytes: number | null;
  selectedDateCuratedRows: number;
  selectedDateCuratedPartitions: number;
  cumulativeCuratedPartitions: number;
  cumulativeCuratedFinalizedPartitions: number;
  cumulativeCuratedRows: number;
  cumulativeCuratedRawGzBytes: number;
  totalD1RowsOnSelectedDate: number;
  reconcileOk: boolean | null;
  reconcileCheckedAtMs: number | null;
  reconcileTotalD1Partitions: number | null;
  reconcileMatchedPartitions: number | null;
  reconcileMismatchedPartitions: number | null;
  reconcileMissingInR2: number | null;
  manifestGeneratedAtMs: number | null;
  compactionLastRunAtMs: number | null;
  compactionPendingBacklog: boolean;
}

export interface HealthOverviewResponse {
  ok: true;
  generatedAtMs: number;
  runtime: 'worker' | 'node';
  viewerUsername: string | null;
  todayEt: string;
  etTimeHms: string;
  marketWindow: 'RTH' | 'EXTENDED' | 'OVERNIGHT' | 'CLOSED';
  isLiveSession: boolean;
  selectedDate: string;
  latestActiveDate: string | null;
  viewMode: 'live' | 'after-hours-latest' | 'historical';
  autoJumped: boolean;
  autoJumpReason: string | null;
  availableDates: HealthDateSummary[];
  healthStatus: HealthStatusLevel;
  checks: HealthCheckItem[];
  collector: CollectorStatusResponse | null;
  accountSummary: {
    username: string | null;
    hasYehangsheKey: boolean;
    hasYehangsheHeatmapKey: boolean;
    hasFutuOAuth: boolean;
    spotWatchlist: string[];
    heatmapWatchlist: string[];
  };
  storage: HealthStorageSummary;
  credits: HealthCreditBreakdown;
  d1Watermarks: HealthD1StreamWatermark[];
  r2Streams: HealthR2StreamTickerStat[];
  barsBySymbol: HealthBarSymbolStat[];
  skewbot: {
    totalPoints: number;
    paperPoints: number;
    flowPoints: number;
    liquidityPoints: number;
    curvePoints: number;
    gexPoints: number;
    firstTimeSec: number | null;
    lastTimeSec: number | null;
    lastUpdatedAtMs: number | null;
    maxGapSec: number | null;
    gapsOver30sCount: number;
  };
  hiro: {
    totalPoints: number;
    firstTimeSec: number | null;
    lastTimeSec: number | null;
    lastUpdatedAtMs: number | null;
    maxGapSec: number | null;
    gapsOver30sCount: number;
    latestHiroAll: number | null;
    latestHiro0dte: number | null;
    sources: Record<string, number>;
  };
  straddle: Array<{
    ticker: string;
    source: string;
    count: number;
    firstTimeSec: number | null;
    lastTimeSec: number | null;
    lastUpdatedAtMs: number | null;
  }>;
  dailyMappings: Array<{
    indexSymbol: string;
    basis: number | null;
    ratio: number | null;
    basisSource: string;
    ratioSource: string;
    updatedAtMs: number | null;
  }>;
  keyLevels: Array<{
    symbol: string;
    count: number;
    lastUpdatedAtMs: number | null;
  }>;
  heatmapByTicker: HealthHeatmapTickerStat[];
  dailyHistoryEntry: HealthDailyStatsHistoryEntry | null;
  dailyTrend: Array<{
    date: string;
    barCount: number;
    skewbotCount: number;
    heatmapCount: number;
    curatedRows: number;
    estimatedCredits: number;
    doRecordedCredits: number | null;
  }>;
  r2ScanIncluded: boolean;
}





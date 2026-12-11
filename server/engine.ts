import type {
  AtmStraddlePoint,
  BackfillRequest,
  CandleBar,
  ChartSymbol,
  DailyHistoryResponse,
  DailyMapping,
  DashboardSnapshot,
  DataProvider,
  HeatmapBackfillEstimateRequest,
  HeatmapBackfillEstimateResponse,
  HeatmapBackfillPlanResponse,
  HeatmapBackfillRunRequest,
  HeatmapBackfillStepRequest,
  HeatmapBackfillStepResponse,
  HeatmapBackfillTask,
  HeatmapBucketRecord,
  HeatmapDteFilter,
  HeatmapIntervalSec,
  HeatmapPollSnapshotRequest,
  HeatmapPollSnapshotResponse,
  HeatmapRangeResponse,
  HeatmapStatsResponse,
  HeatmapTicker,
  HistoryPageResponse,
  LevelsApiResponse,
  LiveFeedSummary,
  MarketPhase,
  OpeningDealerGexFetchRequest,
  OpeningDealerGexFetchResponse,
  OpeningDealerGexListResponse,
  OpeningDealerGexRecord,
  PollingConfig,
  QuoteData,
  SaveLevelsRequest,
  StorageBarsResponse,
  StorageStatsResponse,
  StoredKeyLevel,
  StraddleFillRequest,
  StraddleFillResponse,
  StraddleLiveResponse,
  StraddleRangeResponse,
  StraddleRecordLiveRequest,
  StraddleRecordLiveResponse,
  StraddleTicker,
  SymbolFamily,
  TickEvent,
  TrackedSymbol,
  TransportStatus,
  WsConnectionState,
  WsIngestBar,
  WsIngestResponse,
  YehangsheQuotaInfo,
} from '../shared/types.ts';
import { sanitize1mBarSpikes } from '../shared/barSanitizer.ts';
import { isStockSymbol } from '../shared/types.ts';
import {
  parseGenericKeyLevels,
  serializeKeyLevelsToText,
} from '../shared/keyLevelsParser.ts';
import {
  WsBarAggregator,
  findRecentExtended1Gap,
  isUsRegularTradingHour,
} from '../shared/wsBarAggregator.ts';
import type { WsAggregatedBar } from '../shared/wsBarAggregator.ts';
import type { DailySummary } from './futuRest.ts';
import { FutuApiError, FutuCloudRestClient, normalizeFutuKlineTimeSec } from './futuRest.ts';
import { StockFeed } from './stockFeed.ts';
import type { FutuOAuthManager } from './oauth.ts';
import type { BarsRangeOptions, MarketStore } from './store/types.ts';
import { computeTradingDaysDte, isUsTradingDayStr } from './store/heatmapTypes.ts';
import type { HeatmapStore } from './store/heatmapTypes.ts';
import {
  computeAlignedMappingsFromSamples,
  computeDailyMappings,
  determineMarketPhase,
  extractLiveSpyPrice,
  getCashDateKey,
  getTradingDayKey,
  inferUsMarketPhaseFromClock,
  round2,
  roundEsTick,
  synthesizeUnifiedEtfBars,
  synthesizeUnifiedFutureBars,
  synthesizeUnifiedSpxBars,
} from './synth.ts';
import {
  YehangsheRestClient,
  coerceYehangsheSymbol,
  formatEtDate,
  formatEtTimeHms,
  isYehangsheSupportedSymbol,
} from './yehangsheRest.ts';

export const TRACKED_SYMBOLS: TrackedSymbol[] = [
  'US..SPX',
  'US.ESmain',
  'US.SPY',
  'US..NDX',
  'US.NQmain',
  'US.QQQ',
];

export const WS_SYMBOLS: TrackedSymbol[] = ['US..SPX', 'US.SPY', 'US..NDX', 'US.QQQ'];

const VALID_TRACKED_SET = new Set<string>(TRACKED_SYMBOLS);

export function parseTrackedSymbol(raw: string | null | undefined): TrackedSymbol {
  if (raw && VALID_TRACKED_SET.has(raw)) {
    return raw as TrackedSymbol;
  }
  return 'US..SPX';
}

export interface FamilySpec {
  family: SymbolFamily;
  indexSymbol: 'US..SPX' | 'US..NDX';
  futureSymbol: 'US.ESmain' | 'US.NQmain';
  etfSymbol: 'US.SPY' | 'US.QQQ';
}

export function getFamilySpec(sym: TrackedSymbol): FamilySpec {
  if (sym === 'US..NDX' || sym === 'US.NQmain' || sym === 'US.QQQ') {
    return {
      family: 'ndx',
      indexSymbol: 'US..NDX',
      futureSymbol: 'US.NQmain',
      etfSymbol: 'US.QQQ',
    };
  }
  return {
    family: 'spx',
    indexSymbol: 'US..SPX',
    futureSymbol: 'US.ESmain',
    etfSymbol: 'US.SPY',
  };
}

/**
 * Verified Futu extended_time enum for US equities/ETFs:
 *   0 = Regular trading hours only (09:30-16:00 ET) / futures default
 *   1 = Pre-market + Regular + After-hours (04:00-20:00 ET, skips 20:01-04:00 overnight!)
 *   2 = Overnight + Regular (20:00-04:00 ET + 09:30-16:00 ET, skips pre & after!)
 * Union of [1, 2] yields 100% real official 24h bars for SPY & QQQ.
 */
export const EXTENDED_TIME_MODES: Record<string, readonly number[]> = {
  'US..SPX': [0],
  'US.ESmain': [0],
  'US.SPY': [1, 2],
  'US..NDX': [0],
  'US.NQmain': [0],
  'US.QQQ': [1, 2],
};

export const EXTENDED_TIME_MAP: Record<string, number> = {
  'US..SPX': 0,
  'US.ESmain': 0,
  'US.SPY': 1,
  'US..NDX': 0,
  'US.NQmain': 0,
  'US.QQQ': 1,
};

const IN_MEMORY_BAR_LIMIT = 7500;
const KLINE_SYNC_MS = 30_000;
const DAILY_SYNC_MS = 180_000;

interface InternalTrack {
  marketState: string;
  active: boolean;
  quote: QuoteData | null;
  bars1m: CandleBar[];
  barsDaily: CandleBar[];
  dailySummary: DailySummary | null;
  lastKlineSyncAt: number;
  lastDailySyncAt: number;
  lastRestCatchupWsConnId: number;
  latencyMs: number | null;
  dataSource: 'ws' | 'rest' | 'delayed' | 'none';
}

interface FamilyRuntimeState {
  dailyMappings: Record<string, DailyMapping>;
  persistedMappings: Record<string, DailyMapping>;
  liveBasis: number | null;
  liveRatio: number | null;
  unifiedIndexBars: CandleBar[];
  unifiedFutureBars: CandleBar[];
  unifiedEtfBars: CandleBar[];
  marketPhase: MarketPhase;
}

function createTrack(): InternalTrack {
  return {
    marketState: 'CHECKING',
    active: true,
    quote: null,
    bars1m: [],
    barsDaily: [],
    dailySummary: null,
    lastKlineSyncAt: 0,
    lastDailySyncAt: 0,
    lastRestCatchupWsConnId: -1,
    latencyMs: null,
    dataSource: 'none',
  };
}

function createFamilyState(): FamilyRuntimeState {
  return {
    dailyMappings: {},
    persistedMappings: {},
    liveBasis: null,
    liveRatio: null,
    unifiedIndexBars: [],
    unifiedFutureBars: [],
    unifiedEtfBars: [],
    marketPhase: 'CLOSED',
  };
}

export interface WsStatusProvider {
  getStatus(): {
    wsState: WsConnectionState;
    wsSubscribed: TrackedSymbol[];
    wsLastPushMs: number | null;
    wsError: string | null;
  };
  hasFreshPush(symbol: TrackedSymbol, maxAgeMs?: number): boolean;
  hasFreshTickerPush?(symbol: TrackedSymbol, maxAgeMs?: number): boolean;
  getConnectionId?(): number;
  isSymbolSubscribed?(symbol: TrackedSymbol): boolean;
}

export interface MarketEngineOptions {
  store: MarketStore;
  heatmapStore?: HeatmapStore;
  oauth: FutuOAuthManager;
  rest: FutuCloudRestClient;
  wsProvider?: WsStatusProvider;
  parseCustomLevels?: (rawText: string, symbol: string) => StoredKeyLevel[] | null | undefined;
  onEvent?: (
    eventName: 'snapshot' | 'tick' | 'storage' | 'levels',
    payload: unknown,
    family?: SymbolFamily,
  ) => void;
}

function mergeBarsIntoMemory(existing: CandleBar[], incoming: readonly CandleBar[]): CandleBar[] {
  if (incoming.length === 0) return existing;
  const byTime = new Map<number, CandleBar>();
  for (const b of existing) byTime.set(b.time, b);
  for (const b of incoming) byTime.set(b.time, b);
  const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  if (sorted.length > IN_MEMORY_BAR_LIMIT) {
    return sorted.slice(sorted.length - IN_MEMORY_BAR_LIMIT);
  }
  return sorted;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function isFutureSymbol(sym: TrackedSymbol): boolean {
  return sym === 'US.ESmain' || sym === 'US.NQmain';
}

function isIndexSymbol(sym: ChartSymbol): boolean {
  return sym === 'US..SPX' || sym === 'US..NDX';
}

/**
 * Pure Web-Standards multi-symbol market engine supporting both SPX & NDX families
 * (`US..SPX`, `US.ESmain`, `US.SPY`, `US..NDX`, `US.NQmain`, `US.QQQ`).
 * Persists ONLY official real exchange bars into MarketStore (SQLite or Cloudflare D1).
 */
export class MarketEngine {
  readonly store: MarketStore;
  readonly heatmapStore: HeatmapStore | null;
  readonly oauth: FutuOAuthManager;
  readonly rest: FutuCloudRestClient;
  readonly yehangshe = new YehangsheRestClient();
  /** Generic single-stock feed (no family synthesis, no persistence). */
  readonly stocks: StockFeed;
  private wsProvider: WsStatusProvider | null;
  private readonly parseCustomLevelsFn?: (
    rawText: string,
    symbol: string,
  ) => StoredKeyLevel[] | null | undefined;
  private readonly onEvent?: (
    eventName: 'snapshot' | 'tick' | 'storage' | 'levels',
    payload: unknown,
    family?: SymbolFamily,
  ) => void;

  private readonly tracks: Record<TrackedSymbol, InternalTrack> = {
    'US..SPX': createTrack(),
    'US.ESmain': createTrack(),
    'US.SPY': createTrack(),
    'US..NDX': createTrack(),
    'US.NQmain': createTrack(),
    'US.QQQ': createTrack(),
  };

  private readonly families: Record<SymbolFamily, FamilyRuntimeState> = {
    spx: createFamilyState(),
    ndx: createFamilyState(),
  };

  private backfillRunning = false;
  private backfillProgress: string | null = null;
  private heatmapBackfillRunning = false;
  private heatmapBackfillProgress: string | null = null;
  private readonly yehangsheCatchupAt = new Map<string, number>();
  private readonly yehangsheGapBackfillState = new Map<
    string,
    { key: string; atMs: number; cooldownMs: number }
  >();
  private lastVolumeRepairAt = 0;
  private volumeRepairInFlight = false;
  private readonly futuWsAggregator = new WsBarAggregator({ graceMs: 3000 });
  private readonly futuWsCumVol = new Map<TrackedSymbol, { sessionKey: string; volume: number }>();
  private readonly familyTickTimers = new Map<SymbolFamily, ReturnType<typeof setTimeout>>();
  private readonly familyLastBroadcastAt = new Map<SymbolFamily, number>();
  private wsPersistChain: Promise<void> = Promise.resolve();
  private lastWsMappingPersistAt = 0;
  private lastLiveStraddleMinuteByTicker = new Map<StraddleTicker, number>();
  private lastLiveStraddlePointByTicker = new Map<StraddleTicker, AtmStraddlePoint>();

  readonly polling: PollingConfig = {
    activeIntervalMs: 15_000,
    idleIntervalMs: 30_000,
    currentIntervalMs: 15_000,
    anyTradingSession: true,
  };

  constructor(opts: MarketEngineOptions) {
    this.store = opts.store;
    this.heatmapStore = opts.heatmapStore ?? null;
    this.oauth = opts.oauth;
    this.rest = opts.rest;
    this.stocks = new StockFeed(
      opts.rest,
      opts.store,
      this.yehangshe,
      () => this.getTransportStatus(),
      () => this.polling,
    );
    this.wsProvider = opts.wsProvider ?? null;
    this.parseCustomLevelsFn = opts.parseCustomLevels;
    this.onEvent = opts.onEvent;
  }

  private parseLevelsText(rawText: string, symbol: string): StoredKeyLevel[] {
    if (this.parseCustomLevelsFn) {
      const custom = this.parseCustomLevelsFn(rawText, symbol);
      if (custom && custom.length > 0) return custom;
    }
    return parseGenericKeyLevels(rawText, symbol);
  }

  setWsProvider(provider: WsStatusProvider): void {
    this.wsProvider = provider;
  }

  async init(opts?: { skipMarketHydrate?: boolean; skipHeatmapInit?: boolean }): Promise<void> {
    if (opts?.skipMarketHydrate) {
      if (opts.skipHeatmapInit) {
        await this.store.init();
      } else {
        await this.heatmapStore?.init();
      }
      return;
    }
    await this.store.init();
    await this.heatmapStore?.init();
    await this.oauth.ensureLoaded();
    await this.hydrateFromStore();
  }

  private cloneMappingsMap(src: Record<string, DailyMapping>): Record<string, DailyMapping> {
    const out: Record<string, DailyMapping> = {};
    for (const [k, v] of Object.entries(src)) {
      out[k] = { ...v };
    }
    return out;
  }

  private async syncAlignedMappingsFromStore(family: SymbolFamily): Promise<void> {
    const spec = getFamilySpec(family === 'ndx' ? 'US..NDX' : 'US..SPX');
    const fs = this.families[family];
    const unalignedDates = await this.store.findUnaligned1mDates(
      spec.indexSymbol,
      spec.futureSymbol,
      spec.etfSymbol,
    );
    if (unalignedDates.length === 0) return;

    const samples = await this.store.getAligned1mDailySamples(
      spec.indexSymbol,
      spec.futureSymbol,
      spec.etfSymbol,
      unalignedDates,
    );
    if (samples.length === 0) return;

    const precomputedAligned = computeAlignedMappingsFromSamples(samples);
    if (precomputedAligned.length === 0) return;

    const idxT = this.tracks[spec.indexSymbol];
    const futT = this.tracks[spec.futureSymbol];
    const etfT = this.tracks[spec.etfSymbol];
    const computed = computeDailyMappings({
      spx1m: idxT.bars1m,
      es1m: futT.bars1m,
      spy1m: etfT.bars1m,
      spxDaily: idxT.barsDaily,
      esDaily: futT.barsDaily,
      spyDaily: etfT.barsDaily,
      existing: fs.dailyMappings,
      precomputedAligned,
    });
    fs.dailyMappings = computed.mappings;
    fs.liveBasis = computed.liveBasis;
    fs.liveRatio = computed.liveRatio;
  }

  async hydrateFromStore(): Promise<void> {
    const [spxMap, ndxMap] = await Promise.all([
      this.store.getAllDailyMappings('US..SPX'),
      this.store.getAllDailyMappings('US..NDX'),
    ]);
    this.families.spx.dailyMappings = spxMap;
    this.families.spx.persistedMappings = this.cloneMappingsMap(spxMap);
    this.families.ndx.dailyMappings = ndxMap;
    this.families.ndx.persistedMappings = this.cloneMappingsMap(ndxMap);

    await Promise.all(
      TRACKED_SYMBOLS.map(async (sym) => {
        const [bars1m, barsDaily] = await Promise.all([
          this.store.getLatestBars(sym, 1, IN_MEMORY_BAR_LIMIT),
          this.store.getLatestBars(sym, 2, 5000),
        ]);
        if (bars1m.length > 0) {
          const clean1m =
            sym === 'US.SPY' || sym === 'US.QQQ' ? sanitize1mBarSpikes(bars1m).bars : bars1m;
          this.tracks[sym].bars1m = mergeBarsIntoMemory(this.tracks[sym].bars1m, clean1m);
        }
        if (barsDaily.length > 0) {
          this.tracks[sym].barsDaily = barsDaily;
        }
      }),
    );

    await Promise.all([
      this.syncAlignedMappingsFromStore('spx'),
      this.syncAlignedMappingsFromStore('ndx'),
    ]);
    this.recomputeFamilyState('spx');
    this.recomputeFamilyState('ndx');
    await Promise.all([
      this.persistFamilyMappings('spx'),
      this.persistFamilyMappings('ndx'),
    ]);
  }

  getTransportStatus(): TransportStatus {
    const oauthState = this.oauth.getState();
    const ws = this.wsProvider?.getStatus() ?? {
      wsState: 'disconnected' as WsConnectionState,
      wsSubscribed: [] as TrackedSymbol[],
      wsLastPushMs: null,
      wsError: null,
    };
    const mode = !oauthState.authorized
      ? 'unauthorized'
      : ws.wsState === 'connected'
        ? 'ws-cloud'
        : 'rest-cloud';
    return {
      mode,
      oauthAuthorized: oauthState.authorized,
      oauthScope: oauthState.scope,
      oauthExpiresAtMs: oauthState.expiresAtMs,
      wsState: ws.wsState,
      wsSubscribed: ws.wsSubscribed,
      wsLastPushMs: ws.wsLastPushMs,
      wsError: ws.wsError,
    };
  }

  recomputePollingInterval(): void {
    this.polling.anyTradingSession = TRACKED_SYMBOLS.some((s) => this.tracks[s].active);
    this.polling.currentIntervalMs = this.polling.anyTradingSession
      ? this.polling.activeIntervalMs
      : this.polling.idleIntervalMs;
  }

  private getStateMap(): Record<TrackedSymbol, string> {
    return {
      'US..SPX': this.tracks['US..SPX'].marketState,
      'US.ESmain': this.tracks['US.ESmain'].marketState,
      'US.SPY': this.tracks['US.SPY'].marketState,
      'US..NDX': this.tracks['US..NDX'].marketState,
      'US.NQmain': this.tracks['US.NQmain'].marketState,
      'US.QQQ': this.tracks['US.QQQ'].marketState,
    };
  }

  private recomputeFamilyState(family: SymbolFamily): void {
    const spec = getFamilySpec(family === 'ndx' ? 'US..NDX' : 'US..SPX');
    const fs = this.families[family];
    fs.marketPhase = determineMarketPhase(this.getStateMap(), family);

    const idxT = this.tracks[spec.indexSymbol];
    const futT = this.tracks[spec.futureSymbol];
    const etfT = this.tracks[spec.etfSymbol];

    const computed = computeDailyMappings({
      spx1m: idxT.bars1m,
      es1m: futT.bars1m,
      spy1m: etfT.bars1m,
      spxDaily: idxT.barsDaily,
      esDaily: futT.barsDaily,
      spyDaily: etfT.barsDaily,
      existing: fs.dailyMappings,
    });
    fs.dailyMappings = computed.mappings;
    fs.liveBasis = computed.liveBasis;
    fs.liveRatio = computed.liveRatio;

    const etfLive = extractLiveSpyPrice(etfT.quote, fs.marketPhase);
    // Use continuous 23h futures backbone start so SPX/ES/SPY (and NDX/NQ/QQQ) share an identical initial window
    // with complete Asia/London/NY sessions instead of trailing cash-only days.
    const backboneStartSec =
      futT.bars1m.length > 0
        ? futT.bars1m[0]!.time
        : etfT.bars1m.length > 0
          ? etfT.bars1m[0]!.time
          : 0;
    const idxInWindow =
      backboneStartSec > 0 ? idxT.bars1m.filter((b) => b.time >= backboneStartSec) : idxT.bars1m;
    const etfInWindow =
      backboneStartSec > 0 ? etfT.bars1m.filter((b) => b.time >= backboneStartSec) : etfT.bars1m;

    fs.unifiedIndexBars = synthesizeUnifiedSpxBars({
      spx1m: idxInWindow,
      es1m: futT.bars1m,
      spy1m: etfInWindow,
      mappings: fs.dailyMappings,
      fallbackBasis: fs.liveBasis,
      fallbackRatio: fs.liveRatio,
      liveSpyPrice: etfLive.price,
      liveSpyTimeMs: etfLive.dataTimeMs,
      marketPhase: fs.marketPhase,
    });

    fs.unifiedFutureBars = synthesizeUnifiedFutureBars({
      fut1m: futT.bars1m,
      idx1m: idxInWindow,
      etf1m: etfInWindow,
      mappings: fs.dailyMappings,
      fallbackBasis: fs.liveBasis,
      fallbackRatio: fs.liveRatio,
      liveIdxPrice: idxT.quote?.lastPrice ?? null,
      liveIdxTimeMs: idxT.quote?.dataTimeMs ?? null,
      liveSpyPrice: etfLive.price,
      liveSpyTimeMs: etfLive.dataTimeMs,
      marketPhase: fs.marketPhase,
    });

    fs.unifiedEtfBars = synthesizeUnifiedEtfBars({
      etf1m: etfInWindow,
      fut1m: futT.bars1m,
      mappings: fs.dailyMappings,
      fallbackBasis: fs.liveBasis,
      fallbackRatio: fs.liveRatio,
      liveEtfPrice: etfLive.price,
      liveEtfTimeMs: etfLive.dataTimeMs,
      marketPhase: fs.marketPhase,
    });
  }

  private async persistFamilyMappings(family: SymbolFamily): Promise<void> {
    const spec = getFamilySpec(family === 'ndx' ? 'US..NDX' : 'US..SPX');
    const fs = this.families[family];
    const dirty: DailyMapping[] = [];

    for (const m of Object.values(fs.dailyMappings)) {
      if (m.basis === null && m.ratio === null) continue;
      const prev = fs.persistedMappings[m.date];
      if (
        !prev ||
        prev.basis !== m.basis ||
        prev.ratio !== m.ratio ||
        prev.basisSource !== m.basisSource ||
        prev.ratioSource !== m.ratioSource
      ) {
        dirty.push(m);
      }
    }

    if (dirty.length === 0) return;

    try {
      await this.store.upsertDailyMappings(spec.indexSymbol, dirty, spec.futureSymbol, spec.etfSymbol);
      for (const m of dirty) {
        fs.persistedMappings[m.date] = { ...m };
      }
    } catch (err) {
      console.warn(
        `[store:mappings:${spec.indexSymbol}]`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  private getBarsForSymbol(symbol: TrackedSymbol): CandleBar[] {
    const spec = getFamilySpec(symbol);
    const fs = this.families[spec.family];
    if (symbol === spec.indexSymbol) {
      return fs.unifiedIndexBars;
    }
    if (symbol === spec.futureSymbol) {
      return fs.unifiedFutureBars;
    }
    return fs.unifiedEtfBars;
  }

  buildLiveFeedSummary(activeSymbol: TrackedSymbol = 'US..SPX'): LiveFeedSummary {
    const spec = getFamilySpec(activeSymbol);
    const fs = this.families[spec.family];
    const idxT = this.tracks[spec.indexSymbol];
    const futT = this.tracks[spec.futureSymbol];
    const etfT = this.tracks[spec.etfSymbol];

    const etfLive = extractLiveSpyPrice(etfT.quote, fs.marketPhase);
    const lastUnified = fs.unifiedIndexBars[fs.unifiedIndexBars.length - 1] ?? null;

    let idxPrice: number | null = idxT.quote?.lastPrice ?? lastUnified?.close ?? null;
    let idxSource: LiveFeedSummary['spxSource'] =
      idxT.dataSource === 'ws' ? 'spx-ws' : 'spx-rest';
    let idxDataTimeMs =
      idxT.quote?.dataTimeMs ?? (lastUnified ? lastUnified.time * 1000 : Date.now());

    if (fs.marketPhase === 'CLOSED') {
      idxSource = 'closed';
      if (lastUnified && (!idxT.quote || lastUnified.time * 1000 >= idxT.quote.dataTimeMs)) {
        idxPrice = lastUnified.close;
        idxDataTimeMs = lastUnified.time * 1000;
      }
    } else if (fs.marketPhase !== 'CASH') {
      if (etfLive.price !== null && fs.liveRatio !== null && fs.liveRatio > 0) {
        idxPrice = round2(etfLive.price * fs.liveRatio);
        idxSource = 'spy-synth';
        idxDataTimeMs = etfLive.dataTimeMs ?? Date.now();
      } else if (lastUnified) {
        idxPrice = lastUnified.close;
        idxSource = lastUnified.source === 'es-synth' ? 'es-synth' : 'spy-synth';
        idxDataTimeMs = lastUnified.time * 1000;
      }
    }

    const idxPrevClose =
      idxT.quote?.prevClosePrice && idxT.quote.prevClosePrice > 0
        ? idxT.quote.prevClosePrice
        : idxT.dailySummary?.prevClosePrice ?? null;
    const idxChangeVal =
      idxPrice !== null && idxPrevClose && idxPrevClose > 0
        ? +(idxPrice - idxPrevClose).toFixed(2)
        : idxT.quote?.changeVal ?? null;
    const idxChangeRate =
      idxChangeVal !== null && idxPrevClose && idxPrevClose > 0
        ? +((idxChangeVal / idxPrevClose) * 100).toFixed(2)
        : idxT.quote?.changeRate ?? null;

    const futLastBar = futT.bars1m[futT.bars1m.length - 1] ?? null;
    const futObservedPrice = futT.quote?.lastPrice ?? futLastBar?.close ?? null;
    const futObservedTimeMs = futT.quote?.dataTimeMs ?? (futLastBar ? futLastBar.time * 1000 : 0);
    const futImpliedPrice =
      idxPrice !== null && fs.liveBasis !== null
        ? roundEsTick(idxPrice + fs.liveBasis)
        : futObservedPrice;

    const refLiveTimeMs = etfLive.dataTimeMs ?? idxDataTimeMs;
    const futStateUpper = (futT.marketState || '').toUpperCase();
    const futExplicitlyActive =
      futStateUpper === 'MORNING' ||
      futStateUpper === 'AFTERNOON' ||
      futStateUpper === 'NIGHT_OPEN' ||
      futStateUpper === 'OVERNIGHT';
    const futHalted =
      fs.marketPhase === 'CLOSED' ||
      (!futExplicitlyActive &&
        futObservedTimeMs > 0 &&
        refLiveTimeMs - futObservedTimeMs > 25 * 60_000);
    const futPrice = futHalted
      ? futObservedPrice ?? futImpliedPrice
      : futImpliedPrice ?? futObservedPrice;

    const futPrevClose =
      futT.quote?.prevClosePrice && futT.quote.prevClosePrice > 0
        ? futT.quote.prevClosePrice
        : futT.dailySummary?.prevClosePrice ?? null;
    const futChangeVal =
      futPrice !== null && futPrevClose && futPrevClose > 0
        ? +(futPrice - futPrevClose).toFixed(2)
        : futT.quote?.changeVal ?? null;
    const futChangeRate =
      futChangeVal !== null && futPrevClose && futPrevClose > 0
        ? +((futChangeVal / futPrevClose) * 100).toFixed(2)
        : futT.quote?.changeRate ?? null;

    const activeBars = this.getBarsForSymbol(activeSymbol);
    const activeLast = activeBars[activeBars.length - 1] ?? lastUnified;
    const liveTradingDate = activeLast
      ? getTradingDayKey(activeLast.time)
      : getTradingDayKey(Math.floor(Date.now() / 1000));

    return {
      activeSymbol,
      family: spec.family,
      indexSymbol: spec.indexSymbol,
      futureSymbol: spec.futureSymbol,
      etfSymbol: spec.etfSymbol,

      spxPrice: idxPrice,
      spxPrevClose: idxPrevClose,
      spxChangeVal: idxChangeVal,
      spxChangeRate: idxChangeRate,
      spxOpen: idxT.quote?.openPrice ?? idxT.dailySummary?.openPrice ?? null,
      spxHigh: idxT.quote?.highPrice ?? idxT.dailySummary?.highPrice ?? null,
      spxLow: idxT.quote?.lowPrice ?? idxT.dailySummary?.lowPrice ?? null,
      spxVolume: idxT.quote?.volume ?? idxT.dailySummary?.volume ?? null,
      spxDataTimeMs: idxDataTimeMs,
      spxSource: idxSource,
      spxLatencyMs: idxT.latencyMs,

      esPrice: futPrice,
      esObservedPrice: futObservedPrice,
      esImpliedPrice: futImpliedPrice,
      esHalted: futHalted,
      esPrevClose: futPrevClose,
      esChangeVal: futChangeVal,
      esChangeRate: futChangeRate,
      esLatencyMs: futT.latencyMs,

      spyPrice: etfLive.price,
      spyPrevClose: etfT.quote?.prevClosePrice ?? etfT.dailySummary?.prevClosePrice ?? null,
      spyChangeVal: etfLive.changeVal,
      spyChangeRate: etfLive.changeRate,
      spySessionChangeVal: etfLive.sessionChangeVal,
      spySessionChangeRate: etfLive.sessionChangeRate,
      spySessionLabel: etfLive.label,
      spyLatencyMs: etfT.latencyMs,

      liveBasis: fs.liveBasis,
      liveRatio: fs.liveRatio,
      marketPhase: fs.marketPhase,
      marketStates: this.getStateMap(),
      liveTradingDate,
    };
  }

  private getYehangsheBarsForSymbol(symbol: TrackedSymbol): CandleBar[] {
    const sym = coerceYehangsheSymbol(symbol);
    if (sym === 'US..SPX') {
      const fs = this.families.spx;
      const idxT = this.tracks['US..SPX'];
      const spyT = this.tracks['US.SPY'];
      const spyStart = spyT.bars1m.length > 0 ? spyT.bars1m[0]!.time : 0;
      const idxInWindow = spyStart > 0 ? idxT.bars1m.filter((b) => b.time >= spyStart) : idxT.bars1m;
      return synthesizeUnifiedSpxBars({
        spx1m: idxInWindow,
        es1m: [],
        spy1m: spyT.bars1m,
        mappings: fs.dailyMappings,
        fallbackBasis: null,
        fallbackRatio: fs.liveRatio,
      });
    }
    return this.tracks[sym].bars1m.map((b) => ({
      ...b,
      source: 'spx' as const,
      synthetic: false,
    }));
  }

  getSnapshot(
    activeSymbol: TrackedSymbol = 'US..SPX',
    provider: DataProvider = 'futu',
  ): DashboardSnapshot {
    this.recomputePollingInterval();
    const sym = provider === 'yehangshe' ? coerceYehangsheSymbol(activeSymbol) : activeSymbol;
    const spec = getFamilySpec(sym);
    const bars =
      provider === 'yehangshe' ? this.getYehangsheBarsForSymbol(sym) : this.getBarsForSymbol(sym);
    const live = this.buildLiveFeedSummary(sym);
    if (provider === 'yehangshe') {
      live.esPrice = null;
      live.esObservedPrice = null;
      live.esImpliedPrice = null;
      live.esChangeVal = null;
      live.esChangeRate = null;
      live.esHalted = false;
      live.liveBasis = null;
      if (sym === 'US.QQQ') {
        live.spxPrice = null;
        live.spxChangeVal = null;
        live.spxChangeRate = null;
      }
    }
    return {
      activeSymbol: sym,
      provider,
      serverTimeMs: Date.now(),
      polling: { ...this.polling },
      transport: this.getTransportStatus(),
      live,
      dailyMappings: this.families[spec.family].dailyMappings,
      bars,
      lastBar: bars[bars.length - 1] ?? null,
    };
  }

  private getLastExpectedUsMarketDateEt(nowMs = Date.now()): {
    expectedDate: string;
    todayEt: string;
    isLiveSession: boolean;
  } {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      weekday: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(nowMs));
    const y = Number(parts.find((p) => p.type === 'year')?.value);
    const m = Number(parts.find((p) => p.type === 'month')?.value);
    const d = Number(parts.find((p) => p.type === 'day')?.value);
    const wd = parts.find((p) => p.type === 'weekday')?.value ?? 'Mon';
    const h = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
    const min = Number(parts.find((p) => p.type === 'minute')?.value);
    const todayEt = `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const mins = h * 60 + min;

    const shiftDays = (delta: number): string => {
      const dt = new Date(Date.UTC(y, m - 1, d));
      dt.setUTCDate(dt.getUTCDate() + delta);
      return dt.toISOString().slice(0, 10);
    };

    if (wd === 'Sat') return { expectedDate: shiftDays(-1), todayEt, isLiveSession: false };
    if (wd === 'Sun') return { expectedDate: shiftDays(-2), todayEt, isLiveSession: false };
    if (mins < 9 * 60 + 30) {
      return { expectedDate: shiftDays(wd === 'Mon' ? -3 : -1), todayEt, isLiveSession: false };
    }
    return {
      expectedDate: todayEt,
      todayEt,
      isLiveSession: mins >= 9 * 60 + 30 && mins <= 16 * 60 + 15,
    };
  }

  /**
   * Async snapshot endpoint: when `provider === 'yehangshe'` and `yehangsheApiKey` is supplied,
   * automatically detects if local SQLite is missing recent trading-day bars (e.g. deleted last 24h)
   * and fetches ONLY the missing tail via Yehangshe REST, persisting with `source='yehangshe-*'`
   * and returning updated remaining credits. Zero REST calls when SQLite is already up to date!
   */
  async getSnapshotAsync(
    activeSymbol: TrackedSymbol = 'US..SPX',
    provider: DataProvider = 'futu',
    yehangsheApiKey?: string,
    opts?: { includeSpy?: boolean },
  ): Promise<DashboardSnapshot> {
    if (provider !== 'yehangshe' || !yehangsheApiKey) {
      return this.getSnapshot(activeSymbol, provider);
    }

    const sym = coerceYehangsheSymbol(activeSymbol);
    const includeSpy = opts?.includeSpy !== false;
    const targets: TrackedSymbol[] =
      sym === 'US..SPX' ? (includeSpy ? ['US..SPX', 'US.SPY'] : ['US..SPX']) : [sym];
    const { expectedDate, isLiveSession } = this.getLastExpectedUsMarketDateEt();
    const nowMs = Date.now();
    const minWindowFrom = formatEtDate(nowMs - 5 * 86_400_000);

    let fetchedAny = false;
    let totalNew1m = 0;
    let totalNew1d = 0;

    for (const t of targets) {
      const track = this.tracks[t];
      const latest1mSec = track.bars1m.length > 0 ? track.bars1m[track.bars1m.length - 1]!.time : 0;
      const latest1mDate = latest1mSec > 0 ? formatEtDate(latest1mSec * 1000) : '';
      const latest1dSec = track.barsDaily.length > 0 ? track.barsDaily[track.barsDaily.length - 1]!.time : 0;
      const latest1dDate = latest1dSec > 0 ? formatEtDate(latest1dSec * 1000) : '';
      const latestMeta = await this.store.getLatestBarMeta(t, 1);
      const latestIsStalePartial = Boolean(
        latestMeta?.isPartial && nowMs / 1000 - latestMeta.time > 180,
      );

      const needs1m =
        latest1mSec === 0 ||
        latest1mDate < expectedDate ||
        (isLiveSession && nowMs / 1000 - latest1mSec > 180) ||
        latestIsStalePartial;
      const needs1d = latest1dSec === 0 || latest1dDate < expectedDate;
      const recentGap =
        t === 'US.SPY' || t === 'US.QQQ' ? findRecentExtended1Gap(track.bars1m, nowMs) : null;
      const prevGapState = this.yehangsheGapBackfillState.get(t);
      const gapCooldownMs =
        prevGapState && prevGapState.key === recentGap?.key
          ? prevGapState.cooldownMs
          : 10 * 60_000;
      const needsGapOhlc =
        recentGap !== null && (!prevGapState || nowMs - prevGapState.atMs >= gapCooldownMs);

      if (!needs1m && !needs1d && !needsGapOhlc) continue;

      const cacheKey = `${t}|${expectedDate}`;
      const lastTried = this.yehangsheCatchupAt.get(cacheKey) ?? 0;
      const cooldownMs = isLiveSession ? 30_000 : 60_000;
      const runCatchup = (needs1m || needs1d) && nowMs - lastTried >= cooldownMs;
      if (!runCatchup && !needsGapOhlc) continue;

      const nextCalendarDate = (dateStr: string): string => {
        const [yy, mm, dd] = dateStr.split('-').map(Number);
        const dt = new Date(Date.UTC(yy!, mm! - 1, dd!));
        dt.setUTCDate(dt.getUTCDate() + 1);
        return dt.toISOString().slice(0, 10);
      };

      let hadTransientError = false;

      if (runCatchup && needs1m) {
        // Advance past latest1mDate only when its tail bar is NOT partial so incomplete prior bars get repaired
        const candidateFrom =
          latest1mDate && latest1mDate < expectedDate && !latestMeta?.isPartial
            ? nextCalendarDate(latest1mDate)
            : latest1mDate;
        const fromDate =
          candidateFrom && candidateFrom >= minWindowFrom
            ? candidateFrom <= expectedDate
              ? candidateFrom
              : expectedDate
            : minWindowFrom;

        try {
          const res = await this.yehangshe.fetchBarsRange(
            yehangsheApiKey,
            t,
            '1m',
            fromDate,
            expectedDate,
            3,
            0,
          );
          if (res.bars.length > 0) {
            await this.upsert1mBarsRespectingOpenMinute(t, res.bars, 'yehangshe-1m', false);
            totalNew1m += res.bars.length;
            fetchedAny = true;
          }
        } catch (err) {
          hadTransientError = true;
          console.warn(`[yehangshe:auto-catchup:1m:${t}]`, err instanceof Error ? err.message : err);
        }
      }

      // For SPY / QQQ, grab latest 1m pre/regular/postmarket candles via stocks.ohlc (1 unit total!)
      if ((t === 'US.SPY' || t === 'US.QQQ') && ((runCatchup && needs1m) || needsGapOhlc)) {
        try {
          const ohlcBars = await this.yehangshe.fetchLatestOhlc1m(
            yehangsheApiKey,
            t,
            needsGapOhlc ? 2 : 0,
          );
          if (recentGap) {
            const ohlcMaxSec = ohlcBars.length > 0 ? ohlcBars[ohlcBars.length - 1]!.time : 0;
            this.yehangsheGapBackfillState.set(t, {
              key: recentGap.key,
              atMs: nowMs,
              cooldownMs: ohlcMaxSec < recentGap.nextTimeSec ? 15_000 : 30 * 60_000,
            });
          }
          if (ohlcBars.length > 0) {
            await this.upsert1mBarsRespectingOpenMinute(t, ohlcBars, 'yehangshe-1m', false);
            totalNew1m += ohlcBars.length;
            fetchedAny = true;
          }
        } catch (err) {
          if (recentGap) {
            this.yehangsheGapBackfillState.set(t, {
              key: recentGap.key,
              atMs: nowMs,
              cooldownMs: 15_000,
            });
          }
          console.warn(`[yehangshe:auto-catchup:ohlc:${t}]`, err instanceof Error ? err.message : err);
        }
      }

      if (runCatchup && needs1d) {
        const candidate1d =
          latest1dDate && latest1dDate < expectedDate ? nextCalendarDate(latest1dDate) : latest1dDate;
        const from1d =
          candidate1d && candidate1d >= minWindowFrom
            ? candidate1d <= expectedDate
              ? candidate1d
              : expectedDate
            : minWindowFrom;
        try {
          const res1d = await this.yehangshe.fetchBarsRange(
            yehangsheApiKey,
            t,
            '1d',
            from1d,
            expectedDate,
            2,
            0,
          );
          if (res1d.bars.length > 0) {
            await this.store.upsertBars(t, 2, res1d.bars, 'yehangshe-1d');
            totalNew1d += res1d.bars.length;
            fetchedAny = true;
          }
        } catch (err) {
          hadTransientError = true;
          console.warn(`[yehangshe:auto-catchup:1d:${t}]`, err instanceof Error ? err.message : err);
        }
      }

      // Only cache cooldown if there was no transient 202/network error
      if (runCatchup && !hadTransientError) {
        this.yehangsheCatchupAt.set(cacheKey, nowMs);
      }
    }

    let quota: YehangsheQuotaInfo | null = null;
    if (fetchedAny) {
      console.log(
        `[yehangshe:auto-catchup] ${sym}: fetched +${totalNew1m} 1m bars, +${totalNew1d} 1d bars (up to ${expectedDate} ET)`,
      );
      await this.hydrateFromStore();
      await this.persistFamilyMappings('spx');
      quota = await this.yehangshe.fetchDiscoverQuota(yehangsheApiKey).catch(() => null);
    }

    const snap = this.getSnapshot(sym, 'yehangshe');
    if (quota) snap.yehangsheQuota = quota;
    return snap;
  }

  buildTickEvent(activeSymbol: TrackedSymbol = 'US..SPX'): TickEvent {
    this.recomputePollingInterval();
    const spec = getFamilySpec(activeSymbol);
    const bars = this.getBarsForSymbol(activeSymbol);
    return {
      activeSymbol,
      serverTimeMs: Date.now(),
      polling: { ...this.polling },
      transport: this.getTransportStatus(),
      live: this.buildLiveFeedSummary(activeSymbol),
      dailyMappings: this.families[spec.family].dailyMappings,
      lastBar: bars[bars.length - 1] ?? null,
    };
  }

  handleWsQuotePush(
    code: TrackedSymbol,
    partial: Partial<QuoteData> & { lastPrice: number; dataTimeMs: number; pushTimestampMs: number },
  ): void {
    const track = this.tracks[code];
    const spec = getFamilySpec(code);
    const fs = this.families[spec.family];
    const existing = track.quote;
    const prevClose = partial.prevClosePrice ?? existing?.prevClosePrice ?? 0;
    const lastPrice = partial.lastPrice;
    const changeVal = prevClose > 0 ? +(lastPrice - prevClose).toFixed(4) : 0;
    const changeRate = prevClose > 0 ? +((changeVal / prevClose) * 100).toFixed(4) : 0;
    const openPrice = partial.openPrice ?? existing?.openPrice ?? lastPrice;
    const highPrice = Math.max(partial.highPrice ?? lastPrice, existing?.highPrice ?? lastPrice, lastPrice);
    const lowPrice = Math.min(partial.lowPrice ?? lastPrice, existing?.lowPrice ?? lastPrice, lastPrice);

    track.quote = {
      code,
      name: existing?.name ?? code,
      scName: existing?.scName ?? code,
      lastPrice,
      openPrice,
      highPrice,
      lowPrice,
      prevClosePrice: prevClose,
      changeVal,
      changeRate,
      amplitude: prevClose > 0 ? +(((highPrice - lowPrice) / prevClose) * 100).toFixed(3) : 0,
      volume: partial.volume ?? existing?.volume ?? 0,
      dataDate: existing?.dataDate ?? '',
      dataTimeMs: partial.dataTimeMs,
      secStatus: 'NORMAL',
      preMarket: partial.preMarket ?? existing?.preMarket,
      afterMarket: partial.afterMarket ?? existing?.afterMarket,
      overnight: partial.overnight ?? existing?.overnight,
    };
    track.dataSource = 'ws';

    const pushDelta = Date.now() - partial.pushTimestampMs;
    if (pushDelta >= 0 && pushDelta < 4000) {
      track.latencyMs = Math.max(1, pushDelta);
    }

    let tickPrice: number | null = null;
    let tickTimeMs: number | null = null;
    let sessionKey = '';
    let cumVol: number | undefined;
    const effectivePhase =
      fs.marketPhase !== 'CLOSED' ? fs.marketPhase : inferUsMarketPhaseFromClock(partial.pushTimestampMs);

    if (isIndexSymbol(code) && effectivePhase === 'CASH') {
      tickPrice = lastPrice;
      tickTimeMs = partial.dataTimeMs;
      sessionKey = `CASH:${formatEtDate(partial.dataTimeMs)}`;
      cumVol = partial.volume;
    } else if (code === 'US.SPY' || code === 'US.QQQ') {
      const etfLive = extractLiveSpyPrice(track.quote, effectivePhase, partial.pushTimestampMs);
      if (etfLive.price !== null && etfLive.dataTimeMs !== null) {
        tickPrice = etfLive.price;
        tickTimeMs =
          effectivePhase !== 'CASH' &&
          etfLive.dataTimeMs < partial.pushTimestampMs - 5 * 60_000
            ? partial.pushTimestampMs
            : etfLive.dataTimeMs;
        sessionKey = `${effectivePhase}:${formatEtDate(tickTimeMs)}`;
        cumVol =
          effectivePhase === 'PRE_MARKET'
            ? track.quote.preMarket?.volume
            : effectivePhase === 'AFTER_HOURS'
              ? track.quote.afterMarket?.volume
              : effectivePhase === 'OVERNIGHT'
                ? track.quote.overnight?.volume
                : partial.volume;
      }
    }

    if (tickPrice !== null && tickTimeMs !== null) {
      const hasFreshTicker = Boolean(this.wsProvider?.hasFreshTickerPush?.(code, 10_000));
      let volumeDelta = 0;
      if (typeof cumVol === 'number' && Number.isFinite(cumVol) && cumVol >= 0) {
        const prev = this.futuWsCumVol.get(code);
        if (!hasFreshTicker && prev && prev.sessionKey === sessionKey && cumVol >= prev.volume) {
          volumeDelta = cumVol - prev.volume;
        }
        this.futuWsCumVol.set(code, { sessionKey, volume: cumVol });
      }
      this.upsertInMemoryTick(code, tickPrice, tickTimeMs, volumeDelta);
      const emitted = this.futuWsAggregator.ingestTick({
        symbol: code,
        price: tickPrice,
        volumeDelta,
        timeMs: tickTimeMs,
      });
      if (emitted.length > 0) {
        this.enqueueWsPersist(() => this.persistWsAggregatedBars('futu', emitted));
      }
    }

    this.scheduleFamilyTickBroadcast(spec.family);
  }

  handleWsTickerPush(
    code: TrackedSymbol,
    tick: { price: number; volume: number; timeMs: number; pushTimestampMs: number },
  ): void {
    if (!Number.isFinite(tick.price) || tick.price <= 0 || !Number.isFinite(tick.timeMs) || tick.timeMs <= 0) {
      return;
    }
    if (isIndexSymbol(code) && !isUsRegularTradingHour(Math.floor(tick.timeMs / 1000))) {
      return;
    }

    const track = this.tracks[code];
    const spec = getFamilySpec(code);
    const fs = this.families[spec.family];
    const effectivePhase =
      fs.marketPhase !== 'CLOSED' ? fs.marketPhase : inferUsMarketPhaseFromClock(tick.timeMs);

    track.dataSource = 'ws';
    const pushDelta = Date.now() - tick.pushTimestampMs;
    if (pushDelta >= 0 && pushDelta < 4000) {
      track.latencyMs = Math.max(1, pushDelta);
    }

    const q = track.quote;
    if (q) {
      if (effectivePhase === 'CASH') {
        const base = q.prevClosePrice > 0 ? q.prevClosePrice : 0;
        q.lastPrice = tick.price;
        q.highPrice = Math.max(q.highPrice, tick.price);
        q.lowPrice = Math.min(q.lowPrice, tick.price);
        q.dataTimeMs = tick.timeMs;
        if (base > 0) {
          q.changeVal = +(tick.price - base).toFixed(4);
          q.changeRate = +((q.changeVal / base) * 100).toFixed(4);
        }
      } else {
        const sessionField =
          effectivePhase === 'PRE_MARKET'
            ? 'preMarket'
            : effectivePhase === 'AFTER_HOURS'
              ? 'afterMarket'
              : effectivePhase === 'OVERNIGHT'
                ? 'overnight'
                : null;
        if (sessionField) {
          const prevSession = q[sessionField];
          const base = prevSession
            ? q.lastPrice > 0
              ? q.lastPrice
              : q.prevClosePrice
            : q.prevClosePrice;
          const changeVal = base > 0 ? +(tick.price - base).toFixed(4) : 0;
          const changeRate = base > 0 ? +((changeVal / base) * 100).toFixed(4) : 0;
          q[sessionField] = {
            price: tick.price,
            highPrice: prevSession ? Math.max(prevSession.highPrice, tick.price) : tick.price,
            lowPrice: prevSession ? Math.min(prevSession.lowPrice, tick.price) : tick.price,
            volume: (prevSession?.volume ?? 0) + Math.max(0, tick.volume),
            changeVal,
            changeRate,
            dataTimeMs: tick.timeMs,
          };
        }
      }
    }

    const safeVol = Number.isFinite(tick.volume) && tick.volume > 0 ? tick.volume : 0;
    this.upsertInMemoryTick(code, tick.price, tick.timeMs, safeVol);
    const emitted = this.futuWsAggregator.ingestTick({
      symbol: code,
      price: tick.price,
      volumeDelta: safeVol,
      timeMs: tick.timeMs,
    });
    if (emitted.length > 0) {
      this.enqueueWsPersist(() => this.persistWsAggregatedBars('futu', emitted));
    }

    this.scheduleFamilyTickBroadcast(spec.family);
  }

  private scheduleFamilyTickBroadcast(family: SymbolFamily, minIntervalMs = 250): void {
    const now = Date.now();
    const last = this.familyLastBroadcastAt.get(family) ?? 0;
    const elapsed = now - last;
    const existingTimer = this.familyTickTimers.get(family);
    if (elapsed >= minIntervalMs && !existingTimer) {
      this.recomputeFamilyState(family);
      this.familyLastBroadcastAt.set(family, now);
      this.onEvent?.('tick', null, family);
      return;
    }
    if (existingTimer) return;
    const delayMs = Math.max(10, minIntervalMs - elapsed);
    const timer = setTimeout(() => {
      this.familyTickTimers.delete(family);
      this.recomputeFamilyState(family);
      this.familyLastBroadcastAt.set(family, Date.now());
      this.onEvent?.('tick', null, family);
    }, delayMs);
    this.familyTickTimers.set(family, timer);
  }

  private upsertInMemoryTick(
    symbol: TrackedSymbol,
    price: number,
    dataTimeMs: number,
    volumeDelta = 0,
  ): void {
    const arr = this.tracks[symbol].bars1m;
    const minuteSec = Math.floor(dataTimeMs / 60_000) * 60;
    const safeDelta = Number.isFinite(volumeDelta) && volumeDelta > 0 ? volumeDelta : 0;
    const last = arr[arr.length - 1];
    if (last && last.time === minuteSec) {
      arr[arr.length - 1] = {
        time: last.time,
        open: last.open,
        high: Math.max(last.high, price),
        low: Math.min(last.low, price),
        close: price,
        volume: last.volume + safeDelta,
      };
    } else if (!last || minuteSec > last.time) {
      arr.push({
        time: minuteSec,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: safeDelta,
      });
      if (arr.length > IN_MEMORY_BAR_LIMIT) {
        arr.splice(0, arr.length - IN_MEMORY_BAR_LIMIT);
      }
    }
  }

  private async upsert1mBarsRespectingOpenMinute(
    symbol: ChartSymbol,
    bars: readonly CandleBar[],
    officialSource: string,
    seedFutuAggregator = false,
  ): Promise<number> {
    if (bars.length === 0) return 0;
    const nowMs = Date.now();
    const currentMinuteSec = Math.floor(nowMs / 60_000) * 60;
    const closedBars: CandleBar[] = [];
    const openBars: CandleBar[] = [];
    for (const b of bars) {
      if (b.synthetic || b.source === 'es-synth' || b.source === 'spy-synth') continue;
      if (b.time >= currentMinuteSec) {
        openBars.push(b);
      } else {
        closedBars.push(b);
      }
    }
    let count = 0;
    if (closedBars.length > 0) {
      count += await this.store.upsertBars(symbol, 1, closedBars, officialSource);
    }
    if (openBars.length > 0) {
      count += await this.store.upsertBars(symbol, 1, openBars, `${officialSource}-partial`);
      if (seedFutuAggregator) {
        for (const b of openBars) {
          this.futuWsAggregator.seedOpenBar(symbol, b, true, nowMs);
        }
      }
    }
    return count;
  }

  private enqueueWsPersist(task: () => Promise<void>): void {
    this.wsPersistChain = this.wsPersistChain
      .then(task)
      .catch((err) => {
        console.warn('[ws-persist]', err instanceof Error ? err.message : err);
      });
  }

  private async persistWsAggregatedBars(
    provider: DataProvider,
    aggregated: readonly WsAggregatedBar[],
  ): Promise<void> {
    if (aggregated.length === 0) return;
    const items: WsIngestBar[] = aggregated.map((item) => ({
      symbol: item.symbol,
      time: item.bar.time,
      open: item.bar.open,
      high: item.bar.high,
      low: item.bar.low,
      close: item.bar.close,
      volume: item.bar.volume,
      complete: item.complete,
      recvTsMs: item.bar.recvTsMs,
    }));
    await this.ingestWsBars(provider, items);
  }

  onFutuWsConnected(_connectionId: number, nowMs = Date.now()): void {
    this.futuWsAggregator.markConnected(nowMs);
    this.futuWsCumVol.clear();
  }

  onFutuWsDisconnected(): void {
    for (const timer of this.familyTickTimers.values()) {
      clearTimeout(timer);
    }
    this.familyTickTimers.clear();
    const flushed = this.futuWsAggregator.flushAllOnDisconnect(Date.now());
    this.futuWsCumVol.clear();
    if (flushed.length > 0) {
      this.enqueueWsPersist(() => this.persistWsAggregatedBars('futu', flushed));
    }
  }

  flushFutuWsTick(includeOpenCheckpoints: boolean): void {
    const nowMs = Date.now();
    const expired = this.futuWsAggregator.flushExpired(nowMs);
    const checkpoints = includeOpenCheckpoints
      ? this.futuWsAggregator.checkpointDirtyOpenBars(nowMs)
      : [];
    const combined = [...expired, ...checkpoints];
    if (combined.length > 0) {
      this.enqueueWsPersist(() => this.persistWsAggregatedBars('futu', combined));
    }
  }

  async flushFutuWsShutdown(): Promise<void> {
    for (const timer of this.familyTickTimers.values()) {
      clearTimeout(timer);
    }
    this.familyTickTimers.clear();
    const flushed = this.futuWsAggregator.flushAllOnDisconnect(Date.now());
    this.futuWsCumVol.clear();
    if (flushed.length > 0) {
      this.enqueueWsPersist(() => this.persistWsAggregatedBars('futu', flushed));
    }
    await this.wsPersistChain;
  }

  private mergeWsBarsIntoTrack(symbol: TrackedSymbol, incoming: readonly WsIngestBar[]): void {
    if (incoming.length === 0) return;
    const arr = this.tracks[symbol].bars1m;
    const byTime = new Map<number, CandleBar>();
    for (const b of arr) byTime.set(b.time, b);

    for (const item of incoming) {
      const existing = byTime.get(item.time);
      if (!existing) {
        byTime.set(item.time, {
          time: item.time,
          open: item.open,
          high: item.high,
          low: item.low,
          close: item.close,
          volume: item.volume,
        });
      } else if (item.complete) {
        byTime.set(item.time, {
          time: item.time,
          open: item.open,
          high: item.high,
          low: item.low,
          close: item.close,
          volume: item.volume > 0 ? item.volume : existing.volume,
        });
      } else {
        byTime.set(item.time, {
          time: item.time,
          open: existing.open,
          high: Math.max(existing.high, item.high),
          low: Math.min(existing.low, item.low),
          close: item.close,
          volume: Math.max(existing.volume, item.volume),
        });
      }
    }

    const sorted = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
    this.tracks[symbol].bars1m =
      sorted.length > IN_MEMORY_BAR_LIMIT
        ? sorted.slice(sorted.length - IN_MEMORY_BAR_LIMIT)
        : sorted;
  }

  async ingestWsBars(
    provider: DataProvider,
    rawItems: readonly WsIngestBar[],
  ): Promise<WsIngestResponse> {
    if (!Array.isArray(rawItems) || rawItems.length === 0) {
      return { ok: true, inserted: 0, completeCount: 0, partialCount: 0 };
    }

    const deduped = new Map<string, WsIngestBar>();
    const defaultRecvTs = Date.now();
    for (const raw of rawItems) {
      if (!raw || (!VALID_TRACKED_SET.has(raw.symbol) && !isStockSymbol(raw.symbol))) continue;
      if (provider === 'yehangshe' && !isYehangsheSupportedSymbol(raw.symbol)) continue;
      if (!Number.isInteger(raw.time) || raw.time <= 0 || raw.time % 60 !== 0) continue;
      if (
        !Number.isFinite(raw.open) ||
        !Number.isFinite(raw.high) ||
        !Number.isFinite(raw.low) ||
        !Number.isFinite(raw.close) ||
        raw.open <= 0 ||
        raw.high <= 0 ||
        raw.low <= 0 ||
        raw.close <= 0
      ) {
        continue;
      }
      if (isIndexSymbol(raw.symbol) && !isUsRegularTradingHour(raw.time)) continue;

      const high = Math.max(raw.open, raw.high, raw.low, raw.close);
      const low = Math.min(raw.open, raw.high, raw.low, raw.close);
      const volume =
        provider === 'yehangshe' && raw.symbol === 'US..SPX'
          ? 0
          : Number.isFinite(raw.volume) && raw.volume > 0
            ? raw.volume
            : 0;
      const complete = Boolean(raw.complete);
      const recvTsMs = typeof raw.recvTsMs === 'number' && Number.isFinite(raw.recvTsMs) ? raw.recvTsMs : defaultRecvTs;
      const key = `${raw.symbol}|${raw.time}`;
      const prev = deduped.get(key);
      if (!prev) {
        deduped.set(key, {
          symbol: raw.symbol,
          time: raw.time,
          open: raw.open,
          high,
          low,
          close: raw.close,
          volume,
          complete,
          recvTsMs,
        });
      } else if (complete && !prev.complete) {
        deduped.set(key, {
          symbol: raw.symbol,
          time: raw.time,
          open: raw.open,
          high,
          low,
          close: raw.close,
          volume: volume > 0 ? volume : prev.volume,
          complete: true,
          recvTsMs,
        });
      } else if (complete === prev.complete) {
        deduped.set(key, {
          symbol: raw.symbol,
          time: raw.time,
          open: complete ? raw.open : prev.open,
          high: complete ? high : Math.max(prev.high, high),
          low: complete ? low : Math.min(prev.low, low),
          close: raw.close,
          volume: complete ? (volume > 0 ? volume : prev.volume) : Math.max(prev.volume, volume),
          complete,
          recvTsMs,
        });
      }
    }

    if (deduped.size === 0) {
      return { ok: true, inserted: 0, completeCount: 0, partialCount: 0 };
    }

    const partialBySym = new Map<ChartSymbol, WsIngestBar[]>();
    const completeBySym = new Map<ChartSymbol, WsIngestBar[]>();
    let completeCount = 0;
    let partialCount = 0;

    for (const item of deduped.values()) {
      const targetMap = item.complete ? completeBySym : partialBySym;
      let list = targetMap.get(item.symbol);
      if (!list) {
        list = [];
        targetMap.set(item.symbol, list);
      }
      list.push(item);
      if (item.complete) completeCount += 1;
      else partialCount += 1;
    }

    const prefix = provider === 'yehangshe' ? 'yehangshe-ws-1m' : 'futu-ws-1m';
    let inserted = 0;
    const touchedFamilies = new Set<SymbolFamily>();

    for (const [sym, items] of partialBySym.entries()) {
      const bars: CandleBar[] = items.map((i) => ({
        time: i.time,
        open: i.open,
        high: i.high,
        low: i.low,
        close: i.close,
        volume: i.volume,
        recvTsMs: i.recvTsMs,
      }));
      inserted += await this.store.upsertBars(sym, 1, bars, `${prefix}-partial`);
      if (VALID_TRACKED_SET.has(sym)) {
        const tracked = sym as TrackedSymbol;
        if (provider === 'yehangshe') {
          this.mergeWsBarsIntoTrack(tracked, items);
        }
        touchedFamilies.add(getFamilySpec(tracked).family);
      }
    }

    for (const [sym, items] of completeBySym.entries()) {
      const bars: CandleBar[] = items.map((i) => ({
        time: i.time,
        open: i.open,
        high: i.high,
        low: i.low,
        close: i.close,
        volume: i.volume,
        recvTsMs: i.recvTsMs,
      }));
      inserted += await this.store.upsertBars(sym, 1, bars, prefix);
      if (VALID_TRACKED_SET.has(sym)) {
        const tracked = sym as TrackedSymbol;
        if (provider === 'yehangshe') {
          this.mergeWsBarsIntoTrack(tracked, items);
        }
        touchedFamilies.add(getFamilySpec(tracked).family);
      }
    }

    if (provider === 'yehangshe') {
      for (const fam of touchedFamilies) {
        this.recomputeFamilyState(fam);
      }
    }

    const nowMs = Date.now();
    if (nowMs - this.lastWsMappingPersistAt >= 300_000) {
      this.lastWsMappingPersistAt = nowMs;
      await Promise.all(Array.from(touchedFamilies).map((fam) => this.persistFamilyMappings(fam)));
    }

    return { ok: true, inserted, completeCount, partialCount };
  }

  async syncMarketStates(): Promise<void> {
    if (!this.oauth.getState().authorized) return;
    try {
      const states = await this.rest.fetchMarketStates(TRACKED_SYMBOLS);
      for (const code of TRACKED_SYMBOLS) {
        const info = states[code];
        if (info) {
          this.tracks[code].marketState = info.state;
          this.tracks[code].active = info.active;
        }
      }
      this.recomputeFamilyState('spx');
      this.recomputeFamilyState('ndx');
      this.recomputePollingInterval();
    } catch (err) {
      console.warn('[market-state]', err instanceof Error ? err.message : err);
    }
  }

  async syncDailyBarsIfNeeded(
    code: TrackedSymbol,
    force = false,
    skipFreshDaily = false,
  ): Promise<void> {
    if (!this.oauth.getState().authorized) return;
    const track = this.tracks[code];
    const now = Date.now();
    if (skipFreshDaily && !force && track.barsDaily.length > 0) {
      const lastDaily = track.barsDaily[track.barsDaily.length - 1]!;
      if (now / 1000 - lastDaily.time < 4 * 86_400) {
        return;
      }
    }
    if (!force && track.barsDaily.length > 0 && now - track.lastDailySyncAt < DAILY_SYNC_MS) {
      return;
    }
    try {
      const { bars } = await this.rest.fetchHistoryKlines(code, 2, 60, now, 0);
      if (bars.length > 0) {
        track.barsDaily = bars;
        await this.store.upsertBars(code, 2, bars, 'futu-1d');
        track.lastDailySyncAt = now;
      }
      const summary = await this.rest.fetchDailySummary(code);
      if (summary) {
        track.dailySummary = summary;
      }
    } catch (err) {
      console.warn(`[daily:${code}]`, err instanceof Error ? err.message : err);
    }
  }

  private getExtModesForSync(code: TrackedSymbol, force: boolean): readonly number[] {
    const base = EXTENDED_TIME_MODES[code] ?? [0];
    if (code !== 'US.SPY' && code !== 'US.QQQ') return base;
    const phase = this.families[getFamilySpec(code).family].marketPhase;
    const effectivePhase = phase !== 'CLOSED' ? phase : inferUsMarketPhaseFromClock();
    const track = this.tracks[code];
    if (!force && track.bars1m.length > 0) {
      if (effectivePhase === 'OVERNIGHT') return [2];
      if (
        effectivePhase === 'PRE_MARKET' ||
        effectivePhase === 'AFTER_HOURS' ||
        effectivePhase === 'CASH'
      ) {
        return [1];
      }
      return [];
    }
    return effectivePhase === 'OVERNIGHT' ? [2, 1] : [1, 2];
  }

  async sync1mKlinesIfNeeded(code: TrackedSymbol, force = false): Promise<boolean> {
    if (!this.oauth.getState().authorized) return false;
    const track = this.tracks[code];
    const spec = getFamilySpec(code);
    const phase = this.families[spec.family].marketPhase;
    if (!force && isIndexSymbol(code) && phase !== 'CASH' && track.bars1m.length > 0) {
      return false;
    }
    const now = Date.now();
    const wsConnId = this.wsProvider?.getConnectionId?.() ?? 0;
    const wsActive =
      !isFutureSymbol(code) &&
      wsConnId > 0 &&
      this.wsProvider?.getStatus().wsState === 'connected' &&
      Boolean(this.wsProvider?.isSymbolSubscribed?.(code));
    const needsReconnectCatchup = wsActive && track.lastRestCatchupWsConnId !== wsConnId;
    if (
      !force &&
      wsActive &&
      track.lastRestCatchupWsConnId === wsConnId &&
      track.bars1m.length > 0
    ) {
      return false;
    }
    if (
      !force &&
      !needsReconnectCatchup &&
      track.bars1m.length > 0 &&
      now - track.lastKlineSyncAt < KLINE_SYNC_MS
    ) {
      return false;
    }
    const extModes = this.getExtModesForSync(code, force);
    if (extModes.length === 0) return false;
    const mergedByTime = new Map<number, CandleBar>();
    let usedSource = 'futu-hist-1m';

    for (const ext of extModes) {
      let got = false;
      if (!isFutureSymbol(code)) {
        try {
          const bars = await this.rest.fetchIntradayKlines(code, 360, ext);
          if (bars.length > 0) {
            for (const b of bars) mergedByTime.set(b.time, b);
            usedSource = 'futu-cur-1m';
            got = true;
          }
        } catch {
          // fallback to history-kline
        }
      }
      if (!got) {
        try {
          const { bars, latencyMs } = await this.rest.fetchHistoryKlines(code, 1, 360, now, ext);
          if (isFutureSymbol(code)) track.latencyMs = latencyMs;
          for (const b of bars) mergedByTime.set(b.time, b);
        } catch (err) {
          console.warn(`[history-1m:${code}:ext=${ext}]`, err instanceof Error ? err.message : err);
        }
      }
    }

    if (mergedByTime.size === 0) return false;
    const officialBars = Array.from(mergedByTime.values()).sort((a, b) => a.time - b.time);
    track.bars1m = mergeBarsIntoMemory(track.bars1m, officialBars);
    await this.upsert1mBarsRespectingOpenMinute(code, officialBars, usedSource, true);
    track.lastKlineSyncAt = now;
    if (wsActive) {
      track.lastRestCatchupWsConnId = wsConnId;
    }
    return true;
  }

  async runBackgroundSync(
    force = false,
    opts?: { family?: SymbolFamily; skipFreshDaily?: boolean },
  ): Promise<void> {
    if (!this.oauth.getState().authorized) return;

    const targetSymbols: TrackedSymbol[] = opts?.family
      ? (() => {
          const spec = getFamilySpec(opts.family === 'ndx' ? 'US..NDX' : 'US..SPX');
          return [spec.indexSymbol, spec.futureSymbol, spec.etfSymbol];
        })()
      : TRACKED_SYMBOLS;

    const quoteJobs = targetSymbols.map(async (code) => {
      const track = this.tracks[code];
      const phase = this.families[getFamilySpec(code).family].marketPhase;
      if (!force && isIndexSymbol(code) && phase !== 'CASH' && track.bars1m.length > 0) {
        return false;
      }
      if (!force && !isFutureSymbol(code) && this.wsProvider?.hasFreshPush(code)) {
        return false;
      }
      try {
        if (isFutureSymbol(code)) {
          const { quote, latencyMs } = await this.rest.fetchDelayedQuoteFromHistory(
            code,
            track.dailySummary,
          );
          track.quote = quote;
          track.latencyMs = latencyMs;
          track.dataSource = 'delayed';
          return true;
        }
        const { quote, latencyMs } = await this.rest.fetchQuote(code);
        track.quote = quote;
        track.latencyMs = latencyMs;
        track.dataSource = 'rest';
        return true;
      } catch (err) {
        if (err instanceof FutuApiError && err.rateLimited) {
          this.polling.activeIntervalMs = Math.min(this.polling.activeIntervalMs + 5000, 60_000);
          this.recomputePollingInterval();
        }
        return false;
      }
    });

    const [quoteRes, klineRes] = await Promise.all([
      Promise.allSettled(quoteJobs),
      Promise.allSettled(targetSymbols.map((code) => this.sync1mKlinesIfNeeded(code, force))),
    ]);
    await Promise.allSettled(
      targetSymbols.map((code) => this.syncDailyBarsIfNeeded(code, force, opts?.skipFreshDaily)),
    );

    const anyKline = klineRes.some((r) => r.status === 'fulfilled' && r.value);
    const anyQuote = quoteRes.some((r) => r.status === 'fulfilled' && r.value);

    if (anyKline) {
      if (!opts?.family || opts.family === 'spx') this.recomputeFamilyState('spx');
      if (!opts?.family || opts.family === 'ndx') this.recomputeFamilyState('ndx');
      await Promise.all([
        ...(!opts?.family || opts.family === 'spx' ? [this.persistFamilyMappings('spx')] : []),
        ...(!opts?.family || opts.family === 'ndx' ? [this.persistFamilyMappings('ndx')] : []),
      ]);
      this.onEvent?.('snapshot', null, opts?.family);
    } else if (anyQuote) {
      if (!opts?.family || opts.family === 'spx') this.recomputeFamilyState('spx');
      if (!opts?.family || opts.family === 'ndx') this.recomputeFamilyState('ndx');
      this.onEvent?.('tick', null, opts?.family);
    }
  }

  /**
   * Fetches older 1m bars for ANY of the 6 tracked symbols strictly before `beforeSec`.
   * Reports `dataSource: 'sqlite' | 'futu-api'` explicitly!
   */
  async fetchHistoryBefore(
    symbol: TrackedSymbol,
    beforeSec: number,
    num: number,
    opts?: { provider?: DataProvider; yehangsheApiKey?: string },
  ): Promise<HistoryPageResponse> {
    if (opts?.provider === 'yehangshe') {
      return this.fetchHistoryBeforeYehangshe(symbol, beforeSec, num, opts.yehangsheApiKey);
    }
    const started = performance.now();
    const spec = getFamilySpec(symbol);
    const fs = this.families[spec.family];
    const targetBars = Math.max(720, Math.min(2880, num));

    const hasLargeFutureGap = (bars: readonly CandleBar[], endSec: number): boolean => {
      if (bars.length < 300) return true;
      const checkGap = (aSec: number, bSec: number): boolean => {
        const diff = bSec - aSec;
        return diff > 6 * 3600 && diff < 36 * 3600;
      };
      if (checkGap(bars[bars.length - 1]!.time, endSec)) return true;
      for (let i = 1; i < bars.length; i++) {
        if (checkGap(bars[i - 1]!.time, bars[i]!.time)) return true;
      }
      return false;
    };

    const pageSymbolBackwards = async (
      sym: TrackedSymbol,
      fromSec: number,
      stopAtSec: number,
      maxPages: number,
    ): Promise<boolean> => {
      if (!this.oauth.getState().authorized) return false;
      const extModes = EXTENDED_TIME_MODES[sym] ?? [0];
      let anyHasMore = false;
      for (const ext of extModes) {
        let cursorMs = Math.floor(fromSec * 1000);
        for (let p = 0; p < maxPages; p++) {
          try {
            const res = await this.rest.fetchHistoryKlines(sym, 1, 360, cursorMs, ext);
            if (res.bars.length === 0) break;
            await this.store.upsertBars(sym, 1, res.bars, 'futu-hist-1m');
            if (res.hasMore) anyHasMore = true;
            const earliestSec = res.bars[0]!.time;
            if (earliestSec <= stopAtSec || !res.hasMore) break;
            const nextCursor =
              res.nextTimeMs !== null && res.nextTimeMs < cursorMs
                ? res.nextTimeMs
                : earliestSec * 1000;
            if (nextCursor >= cursorMs) break;
            cursorMs = nextCursor;
          } catch (err) {
            console.warn(`[history:${sym}:ext=${ext}:p${p}]`, err instanceof Error ? err.message : err);
            break;
          }
        }
      }
      return anyHasMore;
    };

    // Unified 23h-futures-backbone window for ALL 6 symbols so SPX/ES/SPY and NDX/NQ/QQQ
    // never skip Asia/London/NY sessions and cleanly separate real vs synthetic bars!
    let futOlder = await this.store.getBarsBefore(spec.futureSymbol, 1, beforeSec, targetBars);
    let apiHasMore = true;
    let usedFutuApi = false;

    if (hasLargeFutureGap(futOlder, beforeSec)) {
      usedFutuApi = true;
      apiHasMore = await pageSymbolBackwards(
        spec.futureSymbol,
        beforeSec,
        beforeSec - 26 * 3600,
        4,
      );
      futOlder = await this.store.getBarsBefore(spec.futureSymbol, 1, beforeSec, targetBars);
    }

    if (futOlder.length === 0) {
      return {
        symbol,
        dataSource: usedFutuApi ? 'futu-api' : 'sqlite',
        bars: [],
        dailyMappings: fs.dailyMappings,
        hasMore: false,
        nextBeforeSec: null,
        latencyMs: Math.round(performance.now() - started),
      };
    }

    const windowStartSec = futOlder[0]!.time;
    const needIdxRead = isIndexSymbol(symbol) || isFutureSymbol(symbol);
    let [idxOlder, etfOlder] = await Promise.all([
      needIdxRead
        ? this.store.getBarsRange(spec.indexSymbol, 1, {
            startSec: windowStartSec,
            endSec: beforeSec - 1,
            limit: 4000,
          })
        : Promise.resolve([] as CandleBar[]),
      this.store.getBarsRange(spec.etfSymbol, 1, {
        startSec: windowStartSec,
        endSec: beforeSec - 1,
        limit: 4000,
      }),
    ]);

    const windowSpanSec = beforeSec - windowStartSec;
    const needIdx = isIndexSymbol(symbol) && idxOlder.length === 0 && windowSpanSec >= 18 * 3600;
    const needEtf = etfOlder.length < 60 && windowSpanSec >= 18 * 3600;
    if (needIdx || needEtf) {
      usedFutuApi = true;
      await Promise.allSettled([
        needIdx
          ? pageSymbolBackwards(spec.indexSymbol, beforeSec, windowStartSec, 2)
          : Promise.resolve(false),
        needEtf
          ? pageSymbolBackwards(spec.etfSymbol, beforeSec, windowStartSec, 3)
          : Promise.resolve(false),
      ]);
      [idxOlder, etfOlder] = await Promise.all([
        needIdxRead
          ? this.store.getBarsRange(spec.indexSymbol, 1, {
              startSec: windowStartSec,
              endSec: beforeSec - 1,
              limit: 4000,
            })
          : Promise.resolve([] as CandleBar[]),
        this.store.getBarsRange(spec.etfSymbol, 1, {
          startSec: windowStartSec,
          endSec: beforeSec - 1,
          limit: 4000,
        }),
      ]);
    }

    const needsMappingRefresh = (): boolean => {
      for (const b of idxOlder) {
        const d = getCashDateKey(b.time);
        const cur = fs.dailyMappings[d];
        if (!cur) return true;
        if (futOlder.length > 0 && cur.basisSource !== 'live-aligned') return true;
        if (etfOlder.length > 0 && cur.ratioSource !== 'live-aligned') return true;
      }
      for (const b of futOlder) {
        if (!fs.dailyMappings[getTradingDayKey(b.time)]) return true;
      }
      for (const b of etfOlder) {
        if (!fs.dailyMappings[getTradingDayKey(b.time)]) return true;
      }
      return false;
    };

    if (usedFutuApi || needsMappingRefresh()) {
      const computed = computeDailyMappings({
        spx1m: [...idxOlder, ...this.tracks[spec.indexSymbol].bars1m],
        es1m: [...futOlder, ...this.tracks[spec.futureSymbol].bars1m],
        spy1m: [...etfOlder, ...this.tracks[spec.etfSymbol].bars1m],
        spxDaily: this.tracks[spec.indexSymbol].barsDaily,
        esDaily: this.tracks[spec.futureSymbol].barsDaily,
        spyDaily: this.tracks[spec.etfSymbol].barsDaily,
        existing: fs.dailyMappings,
      });
      fs.dailyMappings = computed.mappings;
      fs.liveBasis = computed.liveBasis;
      fs.liveRatio = computed.liveRatio;
      await this.persistFamilyMappings(spec.family);
    }

    let rawPageBars: CandleBar[];
    if (symbol === spec.indexSymbol) {
      rawPageBars = synthesizeUnifiedSpxBars({
        spx1m: idxOlder,
        es1m: futOlder,
        spy1m: etfOlder,
        mappings: fs.dailyMappings,
        fallbackBasis: fs.liveBasis,
        fallbackRatio: fs.liveRatio,
      });
    } else if (symbol === spec.futureSymbol) {
      rawPageBars = synthesizeUnifiedFutureBars({
        fut1m: futOlder,
        idx1m: idxOlder,
        etf1m: etfOlder,
        mappings: fs.dailyMappings,
        fallbackBasis: fs.liveBasis,
        fallbackRatio: fs.liveRatio,
      });
    } else {
      rawPageBars = synthesizeUnifiedEtfBars({
        etf1m: etfOlder,
        fut1m: futOlder,
        mappings: fs.dailyMappings,
        fallbackBasis: fs.liveBasis,
        fallbackRatio: fs.liveRatio,
      });
    }

    const pageBars = rawPageBars.filter((b) => b.time >= windowStartSec && b.time < beforeSec);

    return {
      symbol,
      dataSource: usedFutuApi ? 'futu-api' : 'sqlite',
      bars: pageBars,
      dailyMappings: fs.dailyMappings,
      hasMore: pageBars.length > 0 && apiHasMore,
      nextBeforeSec: pageBars.length > 0 ? pageBars[0]!.time : null,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  isBackfillRunning(): boolean {
    return this.backfillRunning;
  }

  private async fetchHistoryBeforeYehangshe(
    rawSymbol: TrackedSymbol,
    beforeSec: number,
    num: number,
    yehangsheApiKey?: string,
  ): Promise<HistoryPageResponse> {
    const started = performance.now();
    const symbol = coerceYehangsheSymbol(rawSymbol);
    const spec = getFamilySpec(symbol);
    const fs = this.families[spec.family];
    const targetBars = Math.max(720, Math.min(2880, num));

    let usedYehangsheApi = false;
    let hasMore = true;
    let yehangsheQuota: YehangsheQuotaInfo | null = null;

    if (symbol === 'US..SPX') {
      let spyOlder = await this.store.getBarsBefore('US.SPY', 1, beforeSec, targetBars);
      if (spyOlder.length < 180 && yehangsheApiKey) {
        usedYehangsheApi = true;
        const toDate = formatEtDate((beforeSec - 60) * 1000);
        const fromDate = formatEtDate((beforeSec - 7 * 86_400) * 1000);
        const [spyRes, spxRes] = await Promise.all([
          this.yehangshe.fetchBarsRange(yehangsheApiKey, 'US.SPY', '1m', fromDate, toDate, 6),
          this.yehangshe.fetchBarsRange(yehangsheApiKey, 'US..SPX', '1m', fromDate, toDate, 6),
        ]);
        if (spyRes.bars.length > 0) await this.store.upsertBars('US.SPY', 1, spyRes.bars, 'yehangshe-1m');
        if (spxRes.bars.length > 0) await this.store.upsertBars('US..SPX', 1, spxRes.bars, 'yehangshe-1m');
        if (spyRes.rangeTooDeep && spxRes.rangeTooDeep) hasMore = false;
        spyOlder = await this.store.getBarsBefore('US.SPY', 1, beforeSec, targetBars);
      }

      const windowStartSec = spyOlder.length > 0 ? spyOlder[0]!.time : beforeSec - 7 * 86_400;
      let spxOlder = await this.store.getBarsRange('US..SPX', 1, {
        startSec: windowStartSec,
        endSec: beforeSec - 1,
        limit: 4000,
      });

      if (spxOlder.length === 0 && spyOlder.length >= 180 && yehangsheApiKey && !usedYehangsheApi) {
        usedYehangsheApi = true;
        const fromDate = formatEtDate(windowStartSec * 1000);
        const toDate = formatEtDate((beforeSec - 60) * 1000);
        const spxRes = await this.yehangshe.fetchBarsRange(yehangsheApiKey, 'US..SPX', '1m', fromDate, toDate, 6);
        if (spxRes.bars.length > 0) {
          await this.store.upsertBars('US..SPX', 1, spxRes.bars, 'yehangshe-1m');
          spxOlder = await this.store.getBarsRange('US..SPX', 1, {
            startSec: windowStartSec,
            endSec: beforeSec - 1,
            limit: 4000,
          });
        }
      }

      const needsYhsMappingRefresh = (): boolean => {
        for (const b of spxOlder) {
          const cur = fs.dailyMappings[getCashDateKey(b.time)];
          if (!cur || (spyOlder.length > 0 && cur.ratioSource !== 'live-aligned')) return true;
        }
        for (const b of spyOlder) {
          if (!fs.dailyMappings[getTradingDayKey(b.time)]) return true;
        }
        return false;
      };

      if ((usedYehangsheApi && yehangsheApiKey) || needsYhsMappingRefresh()) {
        const computed = computeDailyMappings({
          spx1m: [...spxOlder, ...this.tracks['US..SPX'].bars1m],
          es1m: this.tracks['US.ESmain'].bars1m,
          spy1m: [...spyOlder, ...this.tracks['US.SPY'].bars1m],
          spxDaily: this.tracks['US..SPX'].barsDaily,
          esDaily: this.tracks['US.ESmain'].barsDaily,
          spyDaily: this.tracks['US.SPY'].barsDaily,
          existing: fs.dailyMappings,
        });
        fs.dailyMappings = computed.mappings;
        fs.liveBasis = computed.liveBasis;
        fs.liveRatio = computed.liveRatio;
        await this.persistFamilyMappings('spx');
        if (usedYehangsheApi && yehangsheApiKey) {
          yehangsheQuota = await this.yehangshe.fetchDiscoverQuota(yehangsheApiKey).catch(() => null);
        }
      }

      const pageBars = synthesizeUnifiedSpxBars({
        spx1m: spxOlder,
        es1m: [],
        spy1m: spyOlder,
        mappings: fs.dailyMappings,
        fallbackBasis: null,
        fallbackRatio: fs.liveRatio,
      }).filter((b) => b.time >= windowStartSec && b.time < beforeSec);

      return {
        symbol,
        dataSource: usedYehangsheApi ? 'yehangshe-api' : 'sqlite',
        bars: pageBars,
        dailyMappings: fs.dailyMappings,
        hasMore: pageBars.length > 0 && hasMore,
        nextBeforeSec: pageBars.length > 0 ? pageBars[0]!.time : null,
        latencyMs: Math.round(performance.now() - started),
        yehangsheQuota,
      };
    }

    // US.SPY or US.QQQ: reuse existing SQLite 1m bars first (0 credits!)
    let older = await this.store.getBarsBefore(symbol, 1, beforeSec, targetBars);
    if (older.length < 180 && yehangsheApiKey) {
      usedYehangsheApi = true;
      const toDate = formatEtDate((beforeSec - 60) * 1000);
      const fromDate = formatEtDate((beforeSec - 7 * 86_400) * 1000);
      const res = await this.yehangshe.fetchBarsRange(yehangsheApiKey, symbol, '1m', fromDate, toDate, 6);
      if (res.bars.length > 0) {
        await this.store.upsertBars(symbol, 1, res.bars, 'yehangshe-1m');
      }
      if (res.rangeTooDeep) hasMore = false;
      older = await this.store.getBarsBefore(symbol, 1, beforeSec, targetBars);
      yehangsheQuota = await this.yehangshe.fetchDiscoverQuota(yehangsheApiKey).catch(() => null);
    }

    const pageBars = older.map((b) => ({ ...b, source: 'spx' as const, synthetic: false }));
    return {
      symbol,
      dataSource: usedYehangsheApi ? 'yehangshe-api' : 'sqlite',
      bars: pageBars,
      dailyMappings: fs.dailyMappings,
      hasMore: pageBars.length > 0 && hasMore,
      nextBeforeSec: pageBars.length > 0 ? pageBars[0]!.time : null,
      latencyMs: Math.round(performance.now() - started),
      yehangsheQuota,
    };
  }

  /**
   * Automatically repairs any US..SPX / US..NDX dates in SQLite/D1 whose stored volume is 0
   * (e.g. bars originally fetched from Yehangshe where cash index volume is null) by fetching
   * official real constituent volumes from Futu Cloud REST when Futu OAuth is authorized.
   */
  async repairZeroVolumeIndexBarsFromFutu(force = false): Promise<number> {
    if (!this.oauth.getState().authorized) return 0;
    if (this.volumeRepairInFlight) return 0;
    const now = Date.now();
    if (!force && now - this.lastVolumeRepairAt < 60_000) return 0;
    this.volumeRepairInFlight = true;
    this.lastVolumeRepairAt = now;

    let repairedBars = 0;
    try {
      for (const sym of ['US..SPX', 'US..NDX'] as TrackedSymbol[]) {
        const zero1mDates = await this.store.findZeroVolumeDates(sym, 1, 10);
        for (const tradeDate of zero1mDates) {
          try {
            // Query end-of-day (22:00 UTC = 17:00/18:00 ET) for 400 1m bars -> covers full cash session
            const endMs = Date.parse(`${tradeDate}T22:00:00Z`);
            const res = await this.rest.fetchHistoryKlines(sym, 1, 370, endMs, 0);
            const withVol = res.bars.filter((b) => (b.volume ?? 0) > 0);
            if (withVol.length > 0) {
              await this.store.upsertBars(sym, 1, withVol, 'futu-hist-1m');
              repairedBars += withVol.length;
              // Fetch morning half if full 390-bar session exceeded 370
              if (res.bars.length >= 370 && res.bars[0]) {
                const morning = await this.rest.fetchHistoryKlines(
                  sym,
                  1,
                  120,
                  res.bars[0].time * 1000,
                  0,
                );
                const mWithVol = morning.bars.filter((b) => (b.volume ?? 0) > 0);
                if (mWithVol.length > 0) {
                  await this.store.upsertBars(sym, 1, mWithVol, 'futu-hist-1m');
                  repairedBars += mWithVol.length;
                }
              }
            }
            await sleep(180);
          } catch (err) {
            console.warn(`[volume-repair:1m:${sym}:${tradeDate}]`, err instanceof Error ? err.message : err);
          }
        }

        const zero1dDates = await this.store.findZeroVolumeDates(sym, 2, 10);
        if (zero1dDates.length > 0) {
          try {
            const latestZero = zero1dDates[0]!;
            const endMs = Date.parse(`${latestZero}T23:59:59Z`);
            const res1d = await this.rest.fetchHistoryKlines(sym, 2, 60, endMs, 0);
            const withVol1d = res1d.bars.filter((b) => (b.volume ?? 0) > 0);
            if (withVol1d.length > 0) {
              await this.store.upsertBars(sym, 2, withVol1d, 'futu-1d');
              repairedBars += withVol1d.length;
            }
          } catch (err) {
            console.warn(`[volume-repair:1d:${sym}]`, err instanceof Error ? err.message : err);
          }
        }
      }

      if (repairedBars > 0) {
        console.log(`[volume-repair] Repaired ${repairedBars} zero-volume index bars with real Futu volumes`);
        await this.hydrateFromStore();
        this.onEvent?.('snapshot', null);
      }
    } finally {
      this.volumeRepairInFlight = false;
    }
    return repairedBars;
  }

  private async attachDailyAuxVolumes(
    symbol: TrackedSymbol,
    bars: CandleBar[],
    provider: DataProvider,
  ): Promise<CandleBar[]> {
    if (!isIndexSymbol(symbol) || bars.length === 0) return bars;
    const spec = getFamilySpec(symbol);
    const [futDaily, etfDaily] = await Promise.all([
      provider === 'futu'
        ? this.store.getBarsRange(spec.futureSymbol, 2, { limit: 15_000 })
        : Promise.resolve([] as CandleBar[]),
      this.store.getBarsRange(spec.etfSymbol, 2, { limit: 15_000 }),
    ]);
    const futByTime = new Map<number, number>();
    const etfByTime = new Map<number, number>();
    for (const b of futDaily) if (b.volume > 0) futByTime.set(b.time, b.volume);
    for (const b of etfDaily) if (b.volume > 0) etfByTime.set(b.time, b.volume);
    return bars.map((b) => ({
      ...b,
      volFuture: futByTime.get(b.time) ?? 0,
      volEtf: etfByTime.get(b.time) ?? 0,
    }));
  }

  /**
   * Returns all stored official daily bars (ktype=2) for 1D/1W/1M/1Y charting.
   * Reuses local SQLite first (0 credits!); falls back to Futu or Yehangshe REST only when needed.
   */
  async fetchDailyHistory(
    rawSymbol: TrackedSymbol,
    opts?: { provider?: DataProvider; yehangsheApiKey?: string },
  ): Promise<DailyHistoryResponse> {
    const started = performance.now();
    const provider = opts?.provider ?? 'futu';
    const symbol = provider === 'yehangshe' ? coerceYehangsheSymbol(rawSymbol) : rawSymbol;
    const spec = getFamilySpec(symbol);
    const fs = this.families[spec.family];
    let bars = await this.store.getBarsRange(symbol, 2, { limit: 15_000 });
    let dataSource: DailyHistoryResponse['dataSource'] = 'sqlite';
    let yehangsheQuota: YehangsheQuotaInfo | null = null;

    if (provider === 'yehangshe') {
      if (bars.length < 200 && opts?.yehangsheApiKey) {
        dataSource = 'yehangshe-api';
        const todayEt = formatEtDate(Date.now());
        const fromEt = formatEtDate(Date.now() - 3 * 365 * 86_400_000);
        const res = await this.yehangshe.fetchBarsRange(opts.yehangsheApiKey, symbol, '1d', fromEt, todayEt, 6);
        if (res.bars.length > 0) {
          await this.store.upsertBars(symbol, 2, res.bars, 'yehangshe-1d');
          bars = await this.store.getBarsRange(symbol, 2, { limit: 15_000 });
          this.tracks[symbol].barsDaily = bars;
          this.recomputeFamilyState(spec.family);
          await this.persistFamilyMappings(spec.family);
        }
        yehangsheQuota = await this.yehangshe.fetchDiscoverQuota(opts.yehangsheApiKey).catch(() => null);
      }
      const enrichedYhs = await this.attachDailyAuxVolumes(symbol, bars, 'yehangshe');
      return {
        symbol,
        dataSource,
        bars: enrichedYhs,
        dailyMappings: fs.dailyMappings,
        latencyMs: Math.round(performance.now() - started),
        yehangsheQuota,
      };
    }

    if (bars.length < 1000 && this.oauth.getState().authorized) {
      dataSource = 'futu-api';
      let cursorMs = bars.length > 0 ? bars[0]!.time * 1000 - 1000 : Date.now();
      for (let p = 0; p < 15; p++) {
        try {
          const res = await this.rest.fetchHistoryKlines(symbol, 2, 370, cursorMs, 0);
          if (res.bars.length === 0) break;
          await this.store.upsertBars(symbol, 2, res.bars, 'futu-1d');
          const earliestSec = res.bars[0]!.time;
          if (!res.hasMore) break;
          const nextCursor =
            res.nextTimeMs !== null && res.nextTimeMs < cursorMs
              ? res.nextTimeMs
              : earliestSec * 1000 - 1000;
          if (nextCursor >= cursorMs) break;
          cursorMs = nextCursor;
          await sleep(160);
        } catch (err) {
          console.warn(`[daily-hist:${symbol}:p${p}]`, err instanceof Error ? err.message : err);
          break;
        }
      }
      bars = await this.store.getBarsRange(symbol, 2, { limit: 15_000 });
      this.tracks[symbol].barsDaily = bars;
      this.recomputeFamilyState(spec.family);
      await this.persistFamilyMappings(spec.family);
    }

    const enrichedFutu = await this.attachDailyAuxVolumes(symbol, bars, 'futu');
    return {
      symbol,
      dataSource,
      bars: enrichedFutu,
      dailyMappings: fs.dailyMappings,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  /**
   * Manually refreshes latest 2 calendar days via Yehangshe REST for the active symbol (and SPY when SPX)
   * and returns refreshed snapshot + updated remaining credits.
   */
  async refreshYehangsheRecent(
    rawSymbol: TrackedSymbol,
    apiKey: string,
    opts?: { scope?: 'full' | 'minute'; includeSpy?: boolean },
  ): Promise<DashboardSnapshot> {
    const symbol = coerceYehangsheSymbol(rawSymbol);
    const scope = opts?.scope === 'minute' ? 'minute' : 'full';
    const toDate = formatEtDate(Date.now());
    const fromDate = scope === 'minute' ? toDate : formatEtDate(Date.now() - 3 * 86_400_000);
    const maxPages1m = scope === 'minute' ? 2 : 4;
    const includeSpy = opts?.includeSpy !== false;
    const targets: TrackedSymbol[] =
      symbol === 'US..SPX' ? (includeSpy ? ['US..SPX', 'US.SPY'] : ['US..SPX']) : [symbol];

    for (const sym of targets) {
      const [res1m, res1d, ohlc1m] = await Promise.all([
        this.yehangshe.fetchBarsRange(apiKey, sym, '1m', fromDate, toDate, maxPages1m),
        scope === 'minute'
          ? Promise.resolve({ bars: [] as CandleBar[], rangeTooDeep: false })
          : this.yehangshe.fetchBarsRange(apiKey, sym, '1d', fromDate, toDate, 2).catch(() => ({
              bars: [] as CandleBar[],
              rangeTooDeep: false,
            })),
        sym === 'US.SPY' || sym === 'US.QQQ'
          ? this.yehangshe.fetchLatestOhlc1m(apiKey, sym).catch(() => [] as CandleBar[])
          : Promise.resolve([] as CandleBar[]),
      ]);
      if (res1m.bars.length > 0) {
        await this.upsert1mBarsRespectingOpenMinute(sym, res1m.bars, 'yehangshe-1m', false);
      }
      if (ohlc1m.length > 0) {
        await this.upsert1mBarsRespectingOpenMinute(sym, ohlc1m, 'yehangshe-1m', false);
      }
      if (res1d.bars.length > 0) {
        await this.store.upsertBars(sym, 2, res1d.bars, 'yehangshe-1d');
      }
    }

    await this.hydrateFromStore();
    await this.persistFamilyMappings('spx');
    const quota = await this.yehangshe.fetchDiscoverQuota(apiKey).catch(() => null);
    const snap = this.getSnapshot(symbol, 'yehangshe');
    snap.yehangsheQuota = quota;
    return snap;
  }

  async getStorageStats(): Promise<StorageStatsResponse> {
    return this.store.getStats(this.backfillRunning, this.backfillProgress);
  }

  async getStorageBars(
    symbol: string,
    ktype: number,
    opts?: BarsRangeOptions,
  ): Promise<StorageBarsResponse> {
    const bars = await this.store.getBarsRange(symbol, ktype, opts);
    return {
      symbol,
      ktype,
      count: bars.length,
      bars,
    };
  }

  async getKeyLevels(
    symbol = 'US..SPX',
    opts?: { startDate?: string; endDate?: string },
  ): Promise<LevelsApiResponse> {
    const levels = await this.store.listKeyLevels(symbol, opts);
    const dates = new Set(levels.map((l) => l.tradeDate));
    return {
      symbol,
      dateCount: dates.size,
      levelCount: levels.length,
      levels,
      text: serializeKeyLevelsToText(levels),
    };
  }

  async saveKeyLevels(reqBody: SaveLevelsRequest): Promise<LevelsApiResponse> {
    const symbol = (reqBody.symbol ?? 'US..SPX').trim() || 'US..SPX';
    const mode: 'merge' | 'replace' = reqBody.mode === 'replace' ? 'replace' : 'merge';
    let rows: StoredKeyLevel[] = [];
    if (Array.isArray(reqBody.levels)) {
      rows = reqBody.levels.map((l) => ({ ...l, symbol }));
    } else if (typeof reqBody.rawText === 'string') {
      rows = this.parseLevelsText(reqBody.rawText, symbol);
    }
    await this.store.saveKeyLevels(symbol, rows, mode);
    const updated = await this.getKeyLevels(symbol);
    this.onEvent?.('levels', updated);
    return updated;
  }

  async deleteKeyLevels(symbol = 'US..SPX', tradeDate?: string): Promise<LevelsApiResponse> {
    await this.store.deleteKeyLevels(symbol, tradeDate);
    const updated = await this.getKeyLevels(symbol);
    this.onEvent?.('levels', updated);
    return updated;
  }

  async runBackfillJob(reqBody: BackfillRequest, yehangsheApiKey?: string): Promise<void> {
    if (this.backfillRunning) return;
    this.backfillRunning = true;

    if (reqBody.provider === 'yehangshe') {
      const apiKey = (yehangsheApiKey ?? '').trim();
      const targetSymbols = (
        Array.isArray(reqBody.symbols) && reqBody.symbols.length > 0
          ? reqBody.symbols
          : ['US..SPX', 'US.SPY', 'US.QQQ']
      ).filter((s): s is ChartSymbol => isYehangsheSupportedSymbol(s));
      const days = Math.max(1, Math.min(90, Number(reqBody.days ?? 5) || 5));
      const includeDaily = reqBody.includeDaily !== false;
      const toDate = formatEtDate(Date.now());
      const fromDate = formatEtDate(Date.now() - days * 86_400_000);
      let totalInserted = 0;

      try {
        if (!apiKey) {
          this.backfillProgress = '夜航社回填失败：请先在浏览器输入 API Key';
          return;
        }
        for (let si = 0; si < targetSymbols.length; si++) {
          const sym = targetSymbols[si]!;
          if (includeDaily) {
            this.backfillProgress = `[夜航社 ${si + 1}/${targetSymbols.length}] ${sym}: 拉取日线...`;
            this.onEvent?.('storage', await this.getStorageStats());
            try {
              const dailyFrom = formatEtDate(Date.now() - Math.max(365, days * 2) * 86_400_000);
              const dRes = await this.yehangshe.fetchBarsRange(apiKey, sym, '1d', dailyFrom, toDate, 6);
              if (dRes.bars.length > 0) {
                await this.store.upsertBars(sym, 2, dRes.bars, 'yehangshe-1d');
                totalInserted += dRes.bars.length;
              }
            } catch (err) {
              console.warn(`[yhs-backfill:1d:${sym}]`, err instanceof Error ? err.message : err);
            }
          }
          this.backfillProgress = `[夜航社 ${si + 1}/${targetSymbols.length}] ${sym}: 拉取 ${fromDate}~${toDate} 1m...`;
          this.onEvent?.('storage', await this.getStorageStats());
          try {
            const mRes = await this.yehangshe.fetchBarsRange(apiKey, sym, '1m', fromDate, toDate, 20);
            if (mRes.bars.length > 0) {
              await this.upsert1mBarsRespectingOpenMinute(sym, mRes.bars, 'yehangshe-1m', false);
              totalInserted += mRes.bars.length;
            }
          } catch (err) {
            console.warn(`[yhs-backfill:1m:${sym}]`, err instanceof Error ? err.message : err);
          }
        }
        await this.hydrateFromStore();
        await this.persistFamilyMappings('spx');
        const q = await this.yehangshe.fetchDiscoverQuota(apiKey).catch(() => null);
        const remTxt = q
          ? q.unlimited
            ? '不限额度'
            : `剩余额度 ${q.monthlyRemaining?.toLocaleString() ?? '--'}`
          : '';
        this.backfillProgress = `夜航社回填完成：写入 ${totalInserted} 条真实 K 线${remTxt ? ` · ${remTxt}` : ''}`;
      } finally {
        this.backfillRunning = false;
        this.onEvent?.('storage', await this.getStorageStats());
      }
      return;
    }

    const allInstruments = await this.store.listInstruments();
    const knownMap = new Map(allInstruments.map((i) => [i.symbol, i]));

    const targetSymbols =
      Array.isArray(reqBody.symbols) && reqBody.symbols.length > 0
        ? reqBody.symbols.filter((s) => typeof s === 'string' && s.trim().length > 0)
        : ['US..SPX', 'US.ESmain', 'US.SPY'];
    const days = Math.max(1, Math.min(120, Number(reqBody.days ?? 5) || 5));
    const includeDaily = reqBody.includeDaily !== false;
    const targetCutoffSec = Math.floor((Date.now() - days * 86_400_000) / 1000);

    let totalInserted = 0;

    try {
      for (let si = 0; si < targetSymbols.length; si++) {
        const sym = targetSymbols[si]!;
        const inst = knownMap.get(sym);
        const extModes = EXTENDED_TIME_MODES[sym] ?? [inst?.extendedTime ?? 0];

        if (includeDaily) {
          this.backfillProgress = `[${si + 1}/${targetSymbols.length}] ${sym}: 拉取日线...`;
          this.onEvent?.('storage', await this.getStorageStats());
          try {
            const dailyRes = await this.rest.fetchHistoryKlines(
              sym,
              2,
              Math.max(60, days * 2),
              Date.now(),
              0,
            );
            if (dailyRes.bars.length > 0) {
              await this.store.upsertBars(sym, 2, dailyRes.bars, 'backfill-1d');
              totalInserted += dailyRes.bars.length;
            }
          } catch (err) {
            console.warn(`[backfill:1d:${sym}]`, err instanceof Error ? err.message : err);
          }
          await sleep(220);
        }

        const maxPages = Math.min(260, days * 6 + 6);
        let symCount = 0;

        for (const ext of extModes) {
          let cursorMs = Date.now();
          let page = 0;
          const modeLabel = ext === 2 ? '夜盘' : ext === 1 ? '盘前后' : '1m';

          while (page < maxPages) {
            page += 1;
            this.backfillProgress = `[${si + 1}/${targetSymbols.length}] ${sym} (${modeLabel}): 第 ${page} 页 (累计 ${symCount} 条)...`;
            this.onEvent?.('storage', await this.getStorageStats());

            try {
              const res = await this.rest.fetchHistoryKlines(sym, 1, 360, cursorMs, ext);
              if (res.bars.length === 0) break;
              await this.upsert1mBarsRespectingOpenMinute(sym as TrackedSymbol, res.bars, 'backfill-1m', false);
              symCount += res.bars.length;
              totalInserted += res.bars.length;

              const earliestSec = res.bars[0]!.time;
              if (earliestSec <= targetCutoffSec || !res.hasMore) break;
              const nextCursor =
                res.nextTimeMs !== null && res.nextTimeMs < cursorMs
                  ? res.nextTimeMs
                  : earliestSec * 1000;
              if (nextCursor >= cursorMs) break;
              cursorMs = nextCursor;
            } catch (err) {
              console.warn(`[backfill:1m:${sym}:ext=${ext}:p${page}]`, err instanceof Error ? err.message : err);
              if (err instanceof FutuApiError && err.rateLimited) {
                await sleep(2500);
                continue;
              }
              break;
            }
            await sleep(260);
          }
        }
      }

      await this.hydrateFromStore();
      await Promise.all([this.persistFamilyMappings('spx'), this.persistFamilyMappings('ndx')]);
      this.backfillProgress = `回填完成：写入 ${totalInserted} 条真实 K 线`;
      this.onEvent?.('snapshot', null);
    } finally {
      this.backfillRunning = false;
      this.onEvent?.('storage', await this.getStorageStats());
    }
  }

  // ==================== Dealer GEX Heatmap Store & Yehangshe Methods ====================

  isHeatmapBackfillRunning(): boolean {
    return this.heatmapBackfillRunning;
  }

  async getHeatmapStats(): Promise<HeatmapStatsResponse> {
    if (!this.heatmapStore) {
      return {
        backendName: 'disabled',
        dbSizeBytes: 0,
        backfillRunning: false,
        backfillProgress: null,
        tickers: [],
      };
    }
    return this.heatmapStore.getStats(this.heatmapBackfillRunning, this.heatmapBackfillProgress);
  }

  async getHeatmapRange(
    ticker: HeatmapTicker,
    fromSec: number,
    toSec: number,
    dteFilter: HeatmapDteFilter,
    preferInterval: HeatmapIntervalSec,
  ): Promise<HeatmapRangeResponse> {
    if (!this.heatmapStore) {
      return { ticker, intervalSec: preferInterval, fallbackUsed: false, buckets: [] };
    }
    const primary = await this.heatmapStore.getBucketsRange({
      ticker,
      intervalSec: preferInterval,
      fromSec,
      toSec,
      dteFilter,
    });
    if (preferInterval === 60 && primary.length === 0) {
      const fallback = await this.heatmapStore.getBucketsRange({
        ticker,
        intervalSec: 300,
        fromSec,
        toSec,
        dteFilter,
      });
      return {
        ticker,
        intervalSec: 300,
        fallbackUsed: fallback.length > 0,
        buckets: fallback,
      };
    }
    return {
      ticker,
      intervalSec: preferInterval,
      fallbackUsed: false,
      buckets: primary,
    };
  }

  async pollHeatmapSnapshot(
    apiKey: string,
    req: HeatmapPollSnapshotRequest,
  ): Promise<HeatmapPollSnapshotResponse> {
    if (!this.heatmapStore) {
      throw new Error('Heatmap store not initialized');
    }
    if (req.targetBucketSec && req.targetBucketSec > 0) {
      const latest = await this.heatmapStore.getLatestBucketTimeSec(req.ticker, 300);
      if (latest !== null && latest >= req.targetBucketSec) {
        const existing = await this.heatmapStore.getBucketsRange({
          ticker: req.ticker,
          intervalSec: 300,
          fromSec: req.targetBucketSec,
          toSec: req.targetBucketSec,
          dteFilter: 'all',
        });
        return {
          ok: true,
          status: 'already-have',
          ticker: req.ticker,
          bucketSec: latest,
          etag: req.etag ?? null,
          creditsUsed: 0,
          buckets: existing,
        };
      }
    }

    const res = await this.yehangshe.fetchHeatmapSnapshot(apiKey, req.ticker, req.etag);
    if (res.status === 'not-modified') {
      return {
        ok: true,
        status: 'not-modified',
        ticker: req.ticker,
        bucketSec: null,
        etag: res.etag,
        creditsUsed: 0,
      };
    }
    if (res.status === 'unavailable') {
      return {
        ok: true,
        status: 'unavailable',
        ticker: req.ticker,
        bucketSec: null,
        etag: res.etag,
        retryAfterSec: res.retryAfterSec,
        creditsUsed: 0,
      };
    }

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

    const bucketsToStore: HeatmapBucketRecord[] = [];
    for (const [expiration, cells] of byExp.entries()) {
      bucketsToStore.push({
        ticker: req.ticker,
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

    await this.heatmapStore.upsertBuckets(bucketsToStore);
    const quota = await this.yehangshe.fetchDiscoverQuota(apiKey).catch(() => null);
    const isStale = req.targetBucketSec !== undefined && bucketSec < req.targetBucketSec;
    return {
      ok: true,
      status: isStale ? 'stale-bucket' : 'fetched',
      ticker: req.ticker,
      bucketSec,
      etag: res.etag,
      creditsUsed: 1,
      buckets: bucketsToStore,
      quota,
    };
  }

  private buildHeatmapBackfillPlan(
    tradingDays: readonly string[],
    missingDays: readonly string[],
    dteMode: 'nearest3' | '0dte',
  ): Array<{
    expiration: string;
    fromIso: string;
    toIso: string;
    winStart: string;
    winEnd: string;
    estPages: number;
  }> {
    if (missingDays.length === 0) return [];
    const missingSet = new Set(missingDays);
    const etWallIso = (dateStr: string, hour: number, minute: number): string => {
      const [y, m, d] = dateStr.split('-').map(Number);
      for (const offsetHour of [4, 5]) {
        const dt = new Date(Date.UTC(y!, m! - 1, d!, hour + offsetHour, minute, 0));
        const etTime = new Intl.DateTimeFormat('en-GB', {
          timeZone: 'America/New_York',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          hour12: false,
        }).format(dt);
        if (etTime.startsWith(dateStr) && etTime.endsWith(`${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`)) {
          return dt.toISOString();
        }
      }
      return new Date(Date.UTC(y!, m! - 1, d!, hour + 5, minute, 0)).toISOString();
    };

    if (dteMode === '0dte') {
      return missingDays.map((day) => ({
        expiration: day,
        winStart: day,
        winEnd: day,
        fromIso: etWallIso(day, 9, 25),
        toIso: etWallIso(day, 16, 15),
        estPages: 4,
      }));
    }

    // Nearest 3 expirations: append 2 future trading days after tradingDays[-1] so tail days get 1DTE/2DTE
    const extended = [...tradingDays];
    const lastDay = extended[extended.length - 1]!;
    const [ly, lm, ld] = lastDay.split('-').map(Number);
    const cursor = new Date(Date.UTC(ly!, lm! - 1, ld!));
    while (extended.length < tradingDays.length + 2) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      const iso = cursor.toISOString().slice(0, 10);
      if (isUsTradingDayStr(iso)) extended.push(iso);
    }

    const tasks: Array<{
      expiration: string;
      fromIso: string;
      toIso: string;
      winStart: string;
      winEnd: string;
      estPages: number;
    }> = [];
    for (let k = 0; k < extended.length; k++) {
      const exp = extended[k]!;
      const winStartIdx = Math.max(0, k - 2);
      const winEndIdx = Math.min(tradingDays.length - 1, k);
      if (winEndIdx < winStartIdx) continue;
      // Trim ends that are already cached in heatmap.db
      let sIdx = winStartIdx;
      while (sIdx <= winEndIdx && !missingSet.has(tradingDays[sIdx]!)) sIdx += 1;
      let eIdx = winEndIdx;
      while (eIdx >= sIdx && !missingSet.has(tradingDays[eIdx]!)) eIdx -= 1;
      if (sIdx > eIdx) continue;

      const winStart = tradingDays[sIdx]!;
      const winEnd = tradingDays[eIdx]!;
      const activeDays = eIdx - sIdx + 1;
      tasks.push({
        expiration: exp,
        winStart,
        winEnd,
        fromIso: etWallIso(winStart, 9, 25),
        toIso: etWallIso(winEnd, 16, 15),
        estPages: Math.ceil((activeDays * 78) / 24),
      });
    }
    return tasks;
  }

  private enumerateTradingDaysInRange(startDate: string, endDate: string): string[] {
    const out: string[] = [];
    const [sy, sm, sd] = startDate.split('-').map(Number);
    const [ey, em, ed] = endDate.split('-').map(Number);
    if (!sy || !sm || !sd || !ey || !em || !ed) return out;
    const cur = new Date(Date.UTC(sy, sm - 1, sd));
    const end = new Date(Date.UTC(ey, em - 1, ed));
    let guard = 0;
    while (cur <= end && guard < 400) {
      const iso = cur.toISOString().slice(0, 10);
      if (isUsTradingDayStr(iso)) out.push(iso);
      cur.setUTCDate(cur.getUTCDate() + 1);
      guard += 1;
    }
    return out;
  }

  async estimateHeatmapBackfill(
    req: HeatmapBackfillEstimateRequest,
  ): Promise<HeatmapBackfillEstimateResponse> {
    const todayEt = formatEtDate(Date.now());
    const startDate = req.startDate < '2026-08-31' ? '2026-08-31' : req.startDate;
    const endDate = req.endDate > todayEt ? todayEt : req.endDate;
    const tradingDays = startDate <= endDate ? this.enumerateTradingDaysInRange(startDate, endDate) : [];
    const tickers = Array.from(new Set(req.tickers));
    const missingDatesByTicker: Record<string, number> = {};
    let totalPagesEstimate = 0;
    let skipExistingCount = 0;

    for (const ticker of tickers) {
      const existing = this.heatmapStore
        ? await this.heatmapStore.getExistingDates(ticker, 300, startDate, endDate, 40)
        : new Set<string>();
      const missingDays = tradingDays.filter((d) => !existing.has(d));
      skipExistingCount += tradingDays.length - missingDays.length;
      missingDatesByTicker[ticker] = missingDays.length;
      const tasks = this.buildHeatmapBackfillPlan(tradingDays, missingDays, req.dteMode);
      for (const t of tasks) totalPagesEstimate += t.estPages;
    }

    return {
      tickers,
      tradingDays: tradingDays.length,
      missingDatesByTicker,
      totalPagesEstimate,
      estimatedCredits: totalPagesEstimate * 10,
      skipExistingCount,
    };
  }

  async planHeatmapBackfill(
    req: HeatmapBackfillEstimateRequest,
  ): Promise<HeatmapBackfillPlanResponse> {
    const todayEt = formatEtDate(Date.now());
    const startDate = req.startDate < '2026-08-31' ? '2026-08-31' : req.startDate;
    const endDate = req.endDate > todayEt ? todayEt : req.endDate;
    const tradingDays = startDate <= endDate ? this.enumerateTradingDaysInRange(startDate, endDate) : [];
    const tickers = Array.from(new Set(req.tickers));
    const tasks: HeatmapBackfillTask[] = [];
    let totalPagesEstimate = 0;
    let skipExistingCount = 0;

    for (const ticker of tickers) {
      const existing = this.heatmapStore
        ? await this.heatmapStore.getExistingDates(ticker, 300, startDate, endDate, 40)
        : new Set<string>();
      const missingDays = tradingDays.filter((d) => !existing.has(d));
      skipExistingCount += tradingDays.length - missingDays.length;
      const tickerTasks = this.buildHeatmapBackfillPlan(tradingDays, missingDays, req.dteMode);
      for (const t of tickerTasks) {
        totalPagesEstimate += t.estPages;
        tasks.push({
          ticker,
          expiration: t.expiration,
          fromIso: t.fromIso,
          toIso: t.toIso,
          winStart: t.winStart,
          winEnd: t.winEnd,
          estPages: t.estPages,
        });
      }
    }

    return {
      tickers,
      tradingDays: tradingDays.length,
      tasks,
      totalPagesEstimate,
      estimatedCredits: totalPagesEstimate * 10,
      skipExistingCount,
    };
  }

  async runHeatmapBackfillStep(
    apiKey: string,
    req: HeatmapBackfillStepRequest,
  ): Promise<HeatmapBackfillStepResponse> {
    if (!this.heatmapStore) {
      throw new Error('Heatmap store unavailable');
    }
    const maxPages = Math.max(1, Math.min(4, Math.floor(req.maxPages ?? 2)));
    const res = await this.yehangshe.fetchHeatmapHistoryWindow(
      apiKey,
      req.ticker,
      req.expiration,
      req.fromIso,
      req.toIso,
      maxPages,
      req.cursor ?? undefined,
    );

    const toInsert: HeatmapBucketRecord[] = [];
    for (const row of res.rows) {
      const ms = Date.parse(row.minuteAt);
      if (!Number.isFinite(ms)) continue;
      const timeSec = Math.floor(ms / 1000 / 300) * 300;
      const sessDate = formatEtDate(ms);
      if (sessDate < req.winStart || sessDate > req.winEnd) continue;
      if (row.cells.length === 0) continue;
      toInsert.push({
        ticker: req.ticker,
        intervalSec: 300,
        timeSec,
        sessionDate: sessDate,
        expiration: row.expiration,
        dteTd: computeTradingDaysDte(sessDate, row.expiration),
        spotUsd: row.spotUsd,
        source: 'yehangshe-5m-rest',
        cells: row.cells,
      });
    }

    if (toInsert.length > 0) {
      await this.heatmapStore.upsertBuckets(toInsert);
    }

    return {
      ok: true,
      ticker: req.ticker,
      expiration: req.expiration,
      bucketsWritten: toInsert.length,
      creditsUsed: res.creditsUsed,
      nextCursor: res.nextCursor,
      done: !res.nextCursor,
    };
  }

  async runHeatmapBackfill(apiKey: string, req: HeatmapBackfillRunRequest): Promise<void> {
    if (!this.heatmapStore || this.heatmapBackfillRunning) return;
    this.heatmapBackfillRunning = true;
    this.heatmapBackfillProgress = '正在计算缺失日期与任务...';
    const todayEt = formatEtDate(Date.now());
    const startDate = req.startDate < '2026-08-31' ? '2026-08-31' : req.startDate;
    const endDate = req.endDate > todayEt ? todayEt : req.endDate;
    const tradingDays = startDate <= endDate ? this.enumerateTradingDaysInRange(startDate, endDate) : [];
    const tickers = Array.from(new Set(req.tickers));

    let totalCredits = 0;
    let totalBuckets = 0;

    try {
      for (const ticker of tickers) {
        const existing = await this.heatmapStore.getExistingDates(ticker, 300, startDate, endDate, 40);
        const missingDays = tradingDays.filter((d) => !existing.has(d));
        const tasks = this.buildHeatmapBackfillPlan(tradingDays, missingDays, req.dteMode);
        if (tasks.length === 0) continue;

        for (let ti = 0; ti < tasks.length; ti++) {
          const task = tasks[ti]!;
          this.heatmapBackfillProgress = `${ticker}: 拉取到期日 ${task.expiration} (${ti + 1}/${tasks.length}) · 已耗 ${totalCredits} credits`;
          const res = await this.yehangshe.fetchHeatmapHistoryWindow(
            apiKey,
            ticker,
            task.expiration,
            task.fromIso,
            task.toIso,
            16,
          );
          totalCredits += res.creditsUsed;
          if (res.rows.length > 0) {
            const toInsert: HeatmapBucketRecord[] = [];
            for (const row of res.rows) {
              const ms = Date.parse(row.minuteAt);
              if (!Number.isFinite(ms)) continue;
              const timeSec = Math.floor(ms / 1000 / 300) * 300;
              const sessDate = formatEtDate(ms);
              if (sessDate < task.winStart || sessDate > task.winEnd) continue;
              if (row.cells.length === 0) continue;
              toInsert.push({
                ticker,
                intervalSec: 300,
                timeSec,
                sessionDate: sessDate,
                expiration: row.expiration,
                dteTd: computeTradingDaysDte(sessDate, row.expiration),
                spotUsd: row.spotUsd,
                source: 'yehangshe-5m-rest',
                cells: row.cells,
              });
            }
            if (toInsert.length > 0) {
              await this.heatmapStore.upsertBuckets(toInsert);
              totalBuckets += toInsert.length;
            }
          }
          await sleep(160);
        }
      }
      const q = await this.yehangshe.fetchDiscoverQuota(apiKey).catch(() => null);
      const remTxt = q && !q.unlimited && q.monthlyRemaining !== null ? ` · 剩余 ${q.monthlyRemaining.toLocaleString()}` : '';
      this.heatmapBackfillProgress = `补录完成：写入 ${totalBuckets} 桶 · 消耗 ${totalCredits} credits${remTxt}`;
    } catch (err) {
      this.heatmapBackfillProgress = `补录中断：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      this.heatmapBackfillRunning = false;
    }
  }

  async getOpeningDealerGexRange(
    ticker: HeatmapTicker,
    startDate?: string,
    endDate?: string,
  ): Promise<OpeningDealerGexListResponse> {
    if (!this.heatmapStore) {
      return { ticker, records: [] };
    }
    const records = await this.heatmapStore.getOpeningDealerGexRange(ticker, startDate, endDate);
    return { ticker, records };
  }

  async fetchOpeningDealerGex(
    apiKey: string,
    req: OpeningDealerGexFetchRequest,
  ): Promise<OpeningDealerGexFetchResponse> {
    if (!this.heatmapStore) {
      throw new Error('Heatmap store not initialized');
    }
    const existing = await this.heatmapStore.getOpeningDealerGex(req.ticker, req.sessionDate);

    if (!req.force && existing && existing.totalGexUsd !== null) {
      return {
        ok: true,
        status: 'already-have',
        ticker: req.ticker,
        sessionDate: req.sessionDate,
        record: existing,
        creditsUsed: 0,
      };
    }

    // Try /live (1 credit) only if within live 09:31:05..09:31:59 ET window; otherwise page 1 of /history-1m (10 credits)
    const nowMs = Date.now();
    const todayEt = formatEtDate(nowMs);
    const nowEtHms = formatEtTimeHms(nowMs);
    if (req.sessionDate === todayEt && nowEtHms >= '09:31:05' && nowEtHms < '09:32:00') {
      const liveRes = await this.yehangshe.fetchDealerGexLive(apiKey, req.ticker);
      if (
        liveRes.status === 'fetched' &&
        liveRes.sessionDate === req.sessionDate &&
        liveRes.snapshotTimeEt?.startsWith('09:31') &&
        liveRes.snapshotAt &&
        typeof liveRes.totalGexUsd === 'number'
      ) {
        const openRec: OpeningDealerGexRecord = {
          ticker: req.ticker,
          sessionDate: req.sessionDate,
          snapshotAt: liveRes.snapshotAt,
          snapshotTimeEt: liveRes.snapshotTimeEt,
          totalGexUsd: liveRes.totalGexUsd,
          spotUsd: liveRes.spotUsd ?? null,
          gammaFlipUsd: liveRes.gammaFlipUsd ?? null,
          kingStrikeUsd: liveRes.kingStrikeUsd ?? null,
          callWallStrikeUsd: liveRes.callWallStrikeUsd ?? null,
          putWallStrikeUsd: liveRes.putWallStrikeUsd ?? null,
          regime: liveRes.regime ?? 'UNKNOWN',
          source: 'yehangshe-1m-live',
          recvTsMs: nowMs,
          closeSnapshotAt: existing?.closeSnapshotAt ?? null,
          closeSnapshotTimeEt: existing?.closeSnapshotTimeEt ?? null,
          closeTotalGexUsd: existing?.closeTotalGexUsd ?? null,
          closeSpotUsd: existing?.closeSpotUsd ?? null,
          closeRegime: existing?.closeRegime ?? null,
          closeSource: existing?.closeSource ?? null,
          closeRecvTsMs: existing?.closeRecvTsMs ?? null,
        };
        await this.heatmapStore.upsertOpeningDealerGex([openRec]);
        const merged = (await this.heatmapStore.getOpeningDealerGex(req.ticker, req.sessionDate)) ?? openRec;
        return {
          ok: true,
          status: 'fetched',
          ticker: req.ticker,
          sessionDate: req.sessionDate,
          record: merged,
          creditsUsed: liveRes.creditsUsed,
        };
      }
      return {
        ok: true,
        status: 'unavailable',
        ticker: req.ticker,
        sessionDate: req.sessionDate,
        record: existing,
        creditsUsed: liveRes.creditsUsed,
        retryAfterSec: liveRes.retryAfterSec ?? 10,
        message: '等待 09:31 ET 开盘第一分钟数据归档',
      };
    }

    const histRes = await this.yehangshe.fetchOpeningDealerGex1m(apiKey, req.ticker, req.sessionDate);
    if (histRes.status !== 'fetched' || !histRes.record) {
      return {
        ok: true,
        status: histRes.status,
        ticker: req.ticker,
        sessionDate: req.sessionDate,
        record: existing,
        creditsUsed: histRes.creditsUsed,
        retryAfterSec: histRes.retryAfterSec,
      };
    }

    await this.heatmapStore.upsertOpeningDealerGex([histRes.record]);
    const merged = (await this.heatmapStore.getOpeningDealerGex(req.ticker, req.sessionDate)) ?? histRes.record;
    return {
      ok: true,
      status: 'fetched',
      ticker: req.ticker,
      sessionDate: req.sessionDate,
      record: merged,
      creditsUsed: histRes.creditsUsed,
    };
  }

  async getStraddleRange(
    ticker: StraddleTicker,
    fromSec: number,
    toSec: number,
  ): Promise<StraddleRangeResponse> {
    const points = await this.store.getStraddleRange(ticker, fromSec, toSec);
    return { ticker, fromSec, toSec, points };
  }

  async fillStraddlePoints(req: StraddleFillRequest): Promise<StraddleFillResponse> {
    const ticker = req.ticker;
    const maxStrikes = Math.max(1, Math.min(4, Math.floor(req.maxStrikes ?? 2)));

    const deduped = new Map<number, { timeSec: number; sessionDate: string; spot: number }>();
    for (const pt of req.points) {
      if (
        !pt ||
        typeof pt.timeSec !== 'number' ||
        !Number.isFinite(pt.timeSec) ||
        typeof pt.spot !== 'number' ||
        !Number.isFinite(pt.spot) ||
        pt.spot <= 0 ||
        typeof pt.sessionDate !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(pt.sessionDate)
      ) {
        continue;
      }
      const sec = Math.floor(pt.timeSec / 60) * 60;
      deduped.set(sec, { timeSec: sec, sessionDate: pt.sessionDate, spot: pt.spot });
      if (deduped.size >= 1200) break;
    }

    if (deduped.size === 0) {
      return { ok: true, ticker, written: 0, remainingStrikes: 0, done: true, points: [] };
    }

    const sortedSecs = Array.from(deduped.keys()).sort((a, b) => a - b);
    const existing = await this.store.getStraddleRange(
      ticker,
      sortedSecs[0]!,
      sortedSecs[sortedSecs.length - 1]!,
    );
    const existingMatched = existing.filter((p) => deduped.has(p.timeSec));
    const existingSet = new Set(existing.map((p) => p.timeSec));

    interface StrikeGroup {
      sessionDate: string;
      strike: number;
      items: Array<{ timeSec: number; spot: number }>;
    }
    const groupsMap = new Map<string, StrikeGroup>();
    for (const item of deduped.values()) {
      if (existingSet.has(item.timeSec)) continue;
      const step = getStraddleStrikeStep(ticker, item.spot);
      const strike = Math.round(item.spot / step) * step;
      const key = `${item.sessionDate}|${strike}`;
      let grp = groupsMap.get(key);
      if (!grp) {
        grp = { sessionDate: item.sessionDate, strike, items: [] };
        groupsMap.set(key, grp);
      }
      grp.items.push({ timeSec: item.timeSec, spot: item.spot });
    }

    const allGroups = Array.from(groupsMap.values()).sort((a, b) => {
      if (a.sessionDate !== b.sessionDate) return a.sessionDate > b.sessionDate ? -1 : 1;
      return b.items.length - a.items.length;
    });

    if (allGroups.length === 0) {
      return {
        ok: true,
        ticker,
        written: 0,
        remainingStrikes: 0,
        done: true,
        points: existingMatched,
        attemptedTimeSecs: existingMatched.map((p) => p.timeSec),
      };
    }

    const batchGroups = allGroups.slice(0, maxStrikes);

    const fetchLegMap = async (
      optCode: string,
      sessionDate: string,
      endMs: number,
    ): Promise<Map<number, { close: number; iv: number | null }>> => {
      const { rows } = await this.rest.fetchHistoryKlines(optCode, 1, 400, endMs, 0);
      const map = new Map<number, { close: number; iv: number | null }>();
      for (const row of rows) {
        if (typeof row.time_key !== 'number' || typeof row.close !== 'number' || row.close <= 0) {
          continue;
        }
        const sec = normalizeFutuKlineTimeSec(row.time_key, 1);
        if (formatEtDate(sec * 1000) !== sessionDate) continue;
        const iv =
          typeof row.implied_volatility === 'number' &&
          Number.isFinite(row.implied_volatility) &&
          row.implied_volatility > 0
            ? row.implied_volatility
            : null;
        map.set(sec, { close: row.close, iv });
      }
      return map;
    };

    const lookupLeg = (
      legMap: Map<number, { close: number; iv: number | null }>,
      timeSec: number,
    ): { close: number; iv: number | null } | null => {
      const exact = legMap.get(timeSec);
      if (exact) return exact;
      for (let offset = 60; offset <= 300; offset += 60) {
        const prior = legMap.get(timeSec - offset);
        if (prior) return prior;
      }
      return null;
    };

    const computed: AtmStraddlePoint[] = [];
    const completedGroups: StrikeGroup[] = [];
    let rateLimited = false;

    const fetchLegSafe = async (
      optCode: string,
      sessionDate: string,
      endMs: number,
    ): Promise<{ ok: true; map: Map<number, { close: number; iv: number | null }> } | { ok: false }> => {
      try {
        return { ok: true, map: await fetchLegMap(optCode, sessionDate, endMs) };
      } catch (err) {
        if (err instanceof FutuApiError) {
          if (err.unauthorized || err.permissionDenied) {
            throw err;
          }
          if (err.rateLimited) {
            rateLimited = true;
            return { ok: false };
          }
        }
        return { ok: false };
      }
    };

    // Process sequentially with gentle 350ms pacing to avoid Futu option rate limits (-12011 / -12009)
    for (let i = 0; i < batchGroups.length; i++) {
      const grp = batchGroups[i]!;
      const endMs = sessionDateEndMs(grp.sessionDate);
      const callCode = formatFutu0DteOptionCode(ticker, grp.sessionDate, 'C', grp.strike);
      const putCode = formatFutu0DteOptionCode(ticker, grp.sessionDate, 'P', grp.strike);

      const callRes = await fetchLegSafe(callCode, grp.sessionDate, endMs);
      if (rateLimited) break;

      await sleep(350);

      const putRes = await fetchLegSafe(putCode, grp.sessionDate, endMs);
      if (rateLimited) break;

      completedGroups.push(grp);
      if (callRes.ok && putRes.ok) {
        const callMap = callRes.map;
        const putMap = putRes.map;
        for (const item of grp.items) {
          const c = lookupLeg(callMap, item.timeSec);
          const p = lookupLeg(putMap, item.timeSec);
          if (!c || !p) continue;
          computed.push({
            ticker,
            timeSec: item.timeSec,
            sessionDate: grp.sessionDate,
            strike: grp.strike,
            spot: round2(item.spot),
            callPrice: round2(c.close),
            putPrice: round2(p.close),
            straddle: round2(c.close + p.close),
            callIv: c.iv !== null ? round2(c.iv) : null,
            putIv: p.iv !== null ? round2(p.iv) : null,
            source: 'futu-1m',
          });
        }
      }

      if (i + 1 < batchGroups.length) {
        await sleep(350);
      }
    }

    computed.sort((a, b) => a.timeSec - b.timeSec);
    const written = await this.store.upsertStraddlePoints(computed);
    const remainingStrikes = Math.max(0, allGroups.length - completedGroups.length);
    const allPoints = [...existingMatched, ...computed].sort((a, b) => a.timeSec - b.timeSec);
    const attemptedTimeSecs = Array.from(
      new Set([
        ...existingMatched.map((p) => p.timeSec),
        ...completedGroups.flatMap((g) => g.items.map((x) => x.timeSec)),
      ]),
    ).sort((a, b) => a - b);
    return {
      ok: true,
      ticker,
      written,
      remainingStrikes,
      done: remainingStrikes === 0 && !rateLimited,
      ...(rateLimited ? { rateLimited: true, retryAfterSec: 15 } : {}),
      points: allPoints,
      attemptedTimeSecs,
    };
  }

  async fetchLiveStraddle(ticker: StraddleTicker, spot: number): Promise<StraddleLiveResponse> {
    if (!Number.isFinite(spot) || spot <= 0) {
      return { ok: false, ticker, point: null, error: 'Invalid spot price' };
    }
    const nowMs = Date.now();
    const timeSec = Math.floor(nowMs / 60_000) * 60;
    const existing = await this.store.getStraddleRange(ticker, timeSec, timeSec);
    const existingPt = existing[0];
    if (
      existingPt &&
      (existingPt.source === 'do-nbbo' ||
        existingPt.source === 'do-flow-nbbo' ||
        existingPt.source === 'do-flow-approx')
    ) {
      return { ok: true, ticker, point: existingPt };
    }

    const sessionDate = formatEtDate(nowMs);
    const step = getStraddleStrikeStep(ticker, spot);
    const strike = Math.round(spot / step) * step;
    const callCode = formatFutu0DteOptionCode(ticker, sessionDate, 'C', strike);
    const putCode = formatFutu0DteOptionCode(ticker, sessionDate, 'P', strike);

    const quotes = await this.rest.fetchOptionQuotes([callCode, putCode]);
    const c = quotes.get(callCode);
    const p = quotes.get(putCode);
    if (!c || !p) {
      return { ok: true, ticker, point: existingPt ?? null };
    }

    const point: AtmStraddlePoint = {
      ticker,
      timeSec,
      sessionDate,
      strike,
      spot: round2(spot),
      callPrice: round2(c.lastPrice),
      putPrice: round2(p.lastPrice),
      straddle: round2(c.lastPrice + p.lastPrice),
      callIv: c.impliedVolatility !== null ? round2(c.impliedVolatility) : null,
      putIv: p.impliedVolatility !== null ? round2(p.impliedVolatility) : null,
      source: 'futu-live',
    };
    await this.store.upsertStraddlePoints([point]);
    this.lastLiveStraddleMinuteByTicker.set(ticker, timeSec);
    this.lastLiveStraddlePointByTicker.set(ticker, point);
    return { ok: true, ticker, point };
  }

  /**
   * Batch-records the current minute's 0DTE ATM straddle points during US regular trading hours (RTH)
   * using `POST /api/v1.0/quote/stock-quote` (0 `history-kline` symbol quota consumed).
   */
  async recordLiveStraddleBatch(req?: StraddleRecordLiveRequest): Promise<StraddleRecordLiveResponse> {
    const nowMs = Date.now();
    const timeSec = Math.floor(nowMs / 60_000) * 60;
    const sessionDate = formatEtDate(nowMs);

    const hasSyncedMarketState = this.tracks['US..SPX'].marketState !== 'UNKNOWN';
    const isCashSession = hasSyncedMarketState
      ? this.families.spx.marketPhase === 'CASH' || this.families.ndx.marketPhase === 'CASH'
      : inferUsMarketPhaseFromClock(nowMs) === 'CASH';
    if (!isCashSession) {
      return { ok: true, timeSec, written: 0, points: [], skipped: 'non-rth' };
    }

    const rawTickers =
      req?.tickers && req.tickers.length > 0 ? req.tickers : CORE_STRADDLE_TICKERS;
    const targetTickers: StraddleTicker[] = [];
    for (const raw of rawTickers) {
      const t = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
      if (!t) continue;
      if (!targetTickers.includes(t)) targetTickers.push(t);
    }
    if (targetTickers.length === 0) {
      return { ok: true, timeSec, written: 0, points: [], skipped: 'non-rth' };
    }

    let pendingTickers = targetTickers;
    const existingPoints: AtmStraddlePoint[] = [];
    if (req?.force !== true) {
      const storeChecks = await Promise.all(
        targetTickers.map(async (t) => {
          if (this.lastLiveStraddleMinuteByTicker.get(t) === timeSec) {
            const cached = this.lastLiveStraddlePointByTicker.get(t);
            if (cached && cached.timeSec === timeSec) {
              existingPoints.push(cached);
              return false;
            }
          }
          const existing = await this.store.getStraddleRange(t, timeSec, timeSec);
          if (existing.length > 0) {
            this.lastLiveStraddleMinuteByTicker.set(t, timeSec);
            this.lastLiveStraddlePointByTicker.set(t, existing[0]!);
            existingPoints.push(existing[0]!);
            return false;
          }
          return true;
        }),
      );
      pendingTickers = targetTickers.filter((_, idx) => storeChecks[idx]);
      if (pendingTickers.length === 0) {
        return {
          ok: true,
          timeSec,
          written: 0,
          points: existingPoints,
          skipped: 'already-recorded',
        };
      }
    }

    const spotByTicker = new Map<StraddleTicker, number>();
    const missingUnderlyingByTicker = new Map<StraddleTicker, string>();
    for (const ticker of pendingTickers) {
      const provided = req?.spots?.[ticker];
      if (typeof provided === 'number' && Number.isFinite(provided) && provided > 0) {
        spotByTicker.set(ticker, provided);
        continue;
      }
      const underlying = straddleTickerToFutuUnderlying(ticker);
      const tracked = (this.tracks as Record<string, InternalTrack | undefined>)[underlying]?.quote?.lastPrice;
      if (typeof tracked === 'number' && Number.isFinite(tracked) && tracked > 0) {
        spotByTicker.set(ticker, tracked);
        continue;
      }
      missingUnderlyingByTicker.set(ticker, underlying);
    }

    if (missingUnderlyingByTicker.size > 0) {
      const uniqueUnderlyings = Array.from(new Set(missingUnderlyingByTicker.values()));
      const underlyingQuotes = await this.rest.fetchOptionQuotes(uniqueUnderlyings);
      for (const [ticker, underlying] of missingUnderlyingByTicker.entries()) {
        const q = underlyingQuotes.get(underlying);
        if (q && Number.isFinite(q.lastPrice) && q.lastPrice > 0) {
          spotByTicker.set(ticker, q.lastPrice);
        }
      }
    }

    const legSpecs: Array<{
      ticker: StraddleTicker;
      spot: number;
      strike: number;
      callCode: string;
      putCode: string;
    }> = [];
    const allOptionCodes: string[] = [];
    for (const ticker of pendingTickers) {
      const spot = spotByTicker.get(ticker);
      if (typeof spot !== 'number' || !Number.isFinite(spot) || spot <= 0) continue;
      const step = getStraddleStrikeStep(ticker, spot);
      const strike = Math.round(spot / step) * step;
      const callCode = formatFutu0DteOptionCode(ticker, sessionDate, 'C', strike);
      const putCode = formatFutu0DteOptionCode(ticker, sessionDate, 'P', strike);
      legSpecs.push({ ticker, spot, strike, callCode, putCode });
      allOptionCodes.push(callCode, putCode);
    }

    if (legSpecs.length === 0) {
      return { ok: true, timeSec, written: 0, points: [], skipped: 'no-spots' };
    }

    const quotes = await this.rest.fetchOptionQuotes(allOptionCodes);
    const points: AtmStraddlePoint[] = [];
    for (const spec of legSpecs) {
      const c = quotes.get(spec.callCode);
      const p = quotes.get(spec.putCode);
      if (!c || !p) continue;
      points.push({
        ticker: spec.ticker,
        timeSec,
        sessionDate,
        strike: spec.strike,
        spot: round2(spec.spot),
        callPrice: round2(c.lastPrice),
        putPrice: round2(p.lastPrice),
        straddle: round2(c.lastPrice + p.lastPrice),
        callIv: c.impliedVolatility !== null ? round2(c.impliedVolatility) : null,
        putIv: p.impliedVolatility !== null ? round2(p.impliedVolatility) : null,
        source: 'futu-live',
      });
    }

    const written = points.length > 0 ? await this.store.upsertStraddlePoints(points) : 0;
    for (const pt of points) {
      this.lastLiveStraddleMinuteByTicker.set(pt.ticker, timeSec);
      this.lastLiveStraddlePointByTicker.set(pt.ticker, pt);
    }
    return { ok: true, timeSec, written, points: [...existingPoints, ...points] };
  }
}

const CORE_STRADDLE_TICKERS: readonly StraddleTicker[] = ['SPX', 'SPY', 'QQQ'];

const STRADDLE_UNDERLYING_MAP: Record<string, string> = {
  SPX: 'US..SPX',
  SPY: 'US.SPY',
  QQQ: 'US.QQQ',
};

function straddleTickerToFutuUnderlying(ticker: StraddleTicker): string {
  return STRADDLE_UNDERLYING_MAP[ticker] ?? `US.${ticker}`;
}

const INDEX_ETF_STRADDLE_TICKERS: ReadonlySet<string> = new Set(['SPX', 'SPY', 'QQQ']);

/** Strike spacing for the ATM leg. SPX/SPY/QQQ are fixed; single stocks use a price-tiered best-effort guess. */
export function getStraddleStrikeStep(ticker: StraddleTicker, spot?: number): number {
  if (ticker === 'SPX') return 5;
  if (INDEX_ETF_STRADDLE_TICKERS.has(ticker)) return 1;
  const px = typeof spot === 'number' && Number.isFinite(spot) ? spot : 100;
  if (px < 25) return 0.5;
  if (px < 100) return 1;
  if (px < 200) return 2.5;
  return 5;
}

/**
 * SPX/SPY/QQQ list a 0DTE contract every session. Single stocks only have weekly expiries,
 * so the ATM straddle uses the nearest Friday on/after the session date.
 */
export function resolveStraddleExpiry(ticker: StraddleTicker, sessionDate: string): string {
  if (INDEX_ETF_STRADDLE_TICKERS.has(ticker)) return sessionDate;
  const [y, m, d] = sessionDate.split('-').map(Number);
  if (!y || !m || !d) return sessionDate;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const add = (5 - dt.getUTCDay() + 7) % 7;
  dt.setUTCDate(dt.getUTCDate() + add);
  return dt.toISOString().slice(0, 10);
}

export function formatFutu0DteOptionCode(
  ticker: StraddleTicker,
  sessionDate: string,
  right: 'C' | 'P',
  strike: number,
): string {
  const root = ticker === 'SPX' ? 'SPXW' : ticker;
  const exp = resolveStraddleExpiry(ticker, sessionDate);
  const yymmdd = `${exp.slice(2, 4)}${exp.slice(5, 7)}${exp.slice(8, 10)}`;
  const strikeMill = Math.round(strike * 1000);
  return `US.${root}${yymmdd}${right}${strikeMill}`;
}
const etHmCheckFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function sessionDateEndMs(sessionDate: string): number {
  const [y, m, d] = sessionDate.split('-').map(Number);
  if (!y || !m || !d) return Date.now();
  // Probe 20:05 UTC on sessionDate: in EDT (-04:00) it is 16:05 ET; in EST (-05:00) it is 15:05 ET.
  const edtCandidate = Date.UTC(y, m - 1, d, 20, 5, 0);
  let etHour = 16;
  for (const p of etHmCheckFmt.formatToParts(new Date(edtCandidate))) {
    if (p.type === 'hour') etHour = Number(p.value) % 24;
  }
  const endMs = etHour === 16 ? edtCandidate : Date.UTC(y, m - 1, d, 21, 5, 0);
  return Math.min(Date.now(), endMs);
}

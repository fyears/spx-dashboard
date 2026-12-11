import {
  AreaSeries,
  CandlestickSeries,
  ColorType,
  CrosshairMode,
  HistogramSeries,
  LineSeries,
  TickMarkType,
  createChart,
} from 'lightweight-charts';
import type {
  AreaData,
  CandlestickData,
  HistogramData,
  IChartApi,
  ISeriesApi,
  LineData,
  LogicalRange,
  Time,
  UTCTimestamp,
  WhitespaceData,
} from 'lightweight-charts';
import type {
  AtmStraddlePoint,
  CandleBar,
  DailyHistoryResponse,
  DailyMapping,
  DashboardSnapshot,
  DataProvider,
  HeatmapBucketRecord,
  HeatmapDteFilter,
  HeatmapIntervalSec,
  HeatmapRangeResponse,
  HeatmapTicker,
  HistoryPageResponse,
  LiveFeedSummary,
  MarketPhase,
  OpeningDealerGexListResponse,
  OpeningDealerGexRecord,
  StraddleFillInputPoint,
  StraddleRangeResponse,
  StraddleTicker,
  TickEvent,
  TimeframeKey,
  ChartSymbol,
  TrackedSymbol,
  VolumeSourceMode,
  YehangsheQuotaInfo,
} from '../shared/types.ts';
import {
  TIMEFRAME_SECONDS,
  getEtCalendarDateKey,
  getTradingDayKey,
  isHigherTimeframe,
  resampleBars,
  resampleDailyBars,
} from '../shared/resample.ts';
import {
  computeEffectiveHeatmapLoadedToSec,
  evaluateHeatmapCacheFreshness,
  getLiveHeatmapClockState,
  matchesHeatmapDteFilter,
  mergeHeatmapBuckets,
} from '../shared/heatmapRange.ts';
import { computeEffectiveStraddleLoadedToSec } from '../shared/straddleRange.ts';
import { isStockSymbol, stockSymbolToTicker } from '../shared/types.ts';
import { LevelsPrimitive } from './levelsPrimitive.ts';
import type { DayLevelsSegment } from './levelsPrimitive.ts';
import { NonCashRegionPrimitive } from './nonCashPrimitive.ts';
import type { NonCashSpan } from './nonCashPrimitive.ts';
import { SessionsPrimitive, computeSessionBoxes } from './sessionsPrimitive.ts';
import { GexHeatmapPrimitive } from './heatmapPrimitive.ts';
import type { RenderedHeatmapBucket } from './heatmapPrimitive.ts';
import { SmcPrimitive, computeSmc, DEFAULT_SMC_OPTIONS } from './smc/index.ts';
import type { SmcOptions, SmcResult } from './smc/index.ts';
import { VrvpPrimitive, computeVrvp, DEFAULT_VRVP_OPTIONS } from './vrvp/index.ts';
import type { VrvpOptions } from './vrvp/index.ts';
import {
  FlowPulsePrimitive,
  DEFAULT_FLOW_PULSE_OPTIONS,
  type FlowPulseEvent,
  type FlowPulseUiOptions,
} from './flowPulse/index.ts';
import { addUsTradingDays, getEtBucketInfo, symbolToHeatmapTicker } from './heatmapPoller.ts';
import { buildLevelPriceLines, roundEsTick } from './keyLevels.ts';
import type { KeyLevel } from './keyLevels.ts';
import {
  captureTimeViewport,
  findClosestBarIndex,
  resolveTimeViewportRange,
} from './chartViewport.ts';
import type { SavedTimeViewport } from './chartViewport.ts';

export type ChartMode = 'candlestick' | 'area';
export type TimezoneId = 'America/New_York' | 'Asia/Shanghai';
export type SessionFilterMode = 'eth' | 'rth';
export type DataFilterMode = 'with-synth' | 'real-only';
export interface HeatmapOverlayOptions {
  enabled: boolean;
  dte: HeatmapDteFilter;
  sign: 'all' | 'pos' | 'neg';
  topPerSide: 5 | 10 | 20;
  opacity: number;
}
export interface HeatmapViewportGapTask {
  ticker: HeatmapTicker;
  expiration: string;
  fromIso: string;
  toIso: string;
  winStart: string;
  winEnd: string;
  bucketSecs: number[];
}
export interface HeatmapViewportGapRequest {
  ticker: HeatmapTicker;
  dte: HeatmapDteFilter;
  tasks: HeatmapViewportGapTask[];
}
export interface StraddleViewportGapRequest {
  ticker: StraddleTicker;
  points: StraddleFillInputPoint[];
}

export function symbolToStraddleTicker(sym: ChartSymbol): StraddleTicker | null {
  if (sym === 'US..SPX' || sym === 'US.ESmain') return 'SPX';
  if (sym === 'US.SPY') return 'SPY';
  if (sym === 'US.QQQ') return 'QQQ';
  if (isStockSymbol(sym)) return stockSymbolToTicker(sym);
  return null;
}
type AxisRole = 'index' | 'future' | 'etf';

const etHmFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/** US Regular Trading Hours (RTH): 09:30 - 15:59 ET (half-open [09:30, 16:00) ET). */
function isRegularTradingHourBar(timeSec: number): boolean {
  const parts = etHmFmt.formatToParts(new Date(timeSec * 1000));
  let h = 0;
  let m = 0;
  for (const p of parts) {
    if (p.type === 'hour') h = Number(p.value) % 24;
    if (p.type === 'minute') m = Number(p.value);
  }
  const mins = h * 60 + m;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

interface SymbolLabelInfo {
  title: string;
  short: string;
  role: AxisRole;
  family: 'spx' | 'ndx';
}

const SYMBOL_LABELS: Record<TrackedSymbol, SymbolLabelInfo> = {
  'US..SPX': { title: 'SPX 500', short: 'SPX', role: 'index', family: 'spx' },
  'US.ESmain': { title: 'ESmain', short: 'ES', role: 'future', family: 'spx' },
  'US.SPY': { title: 'SPY', short: 'SPY', role: 'etf', family: 'spx' },
  'US..NDX': { title: 'NDX 100', short: 'NDX', role: 'index', family: 'ndx' },
  'US.NQmain': { title: 'NQmain', short: 'NQ', role: 'future', family: 'ndx' },
  'US.QQQ': { title: 'QQQ', short: 'QQQ', role: 'etf', family: 'ndx' },
};

/** Label info for any chart symbol; arbitrary stocks behave like a single-axis ETF-role symbol. */
function getSymbolInfo(sym: ChartSymbol): SymbolLabelInfo {
  if (isStockSymbol(sym)) {
    const tk = stockSymbolToTicker(sym);
    return { title: tk, short: tk, role: 'etf', family: 'spx' };
  }
  return SYMBOL_LABELS[sym as TrackedSymbol];
}

function getAxisRotation(
  sym: ChartSymbol,
  provider: DataProvider = 'futu',
): {
  mainRole: AxisRole;
  auxRoles: AxisRole[];
  labels: Record<AxisRole, string>;
} {
  if (isStockSymbol(sym)) {
    // Single stock: one price axis, no index/future/ETF rotation.
    return {
      mainRole: 'etf',
      auxRoles: [],
      labels: { index: 'SPX', future: 'ES', etf: stockSymbolToTicker(sym) },
    };
  }
  const info = SYMBOL_LABELS[sym as TrackedSymbol];
  const labels: Record<AxisRole, string> =
    info.family === 'ndx'
      ? { index: 'NDX', future: 'NQ', etf: 'QQQ' }
      : { index: 'SPX', future: 'ES', etf: 'SPY' };

  if (provider === 'yehangshe') {
    if (sym === 'US..SPX') {
      return { mainRole: 'index', auxRoles: ['etf'], labels };
    }
    if (sym === 'US.SPY') {
      return { mainRole: 'etf', auxRoles: ['index'], labels };
    }
    // US.QQQ under Yehangshe: single QQQ axis (no NDX/NQ)
    return { mainRole: 'etf', auxRoles: [], labels };
  }

  if (info.role === 'index') {
    return { mainRole: 'index', auxRoles: ['future', 'etf'], labels };
  }
  if (info.role === 'future') {
    return { mainRole: 'future', auxRoles: ['index', 'etf'], labels };
  }
  return { mainRole: 'etf', auxRoles: ['index', 'future'], labels };
}

function toIndexCoordinate(
  price: number,
  role: AxisRole,
  basis: number | null,
  ratio: number | null,
): number | null {
  if (role === 'index') return price;
  if (role === 'future') return basis !== null ? price - basis : null;
  return ratio !== null && ratio > 0 ? price * ratio : null;
}

function fromIndexCoordinate(
  idxPrice: number,
  role: AxisRole,
  basis: number | null,
  ratio: number | null,
  roundFutureTick = false,
): number | null {
  if (role === 'index') return idxPrice;
  if (role === 'future') {
    if (basis === null) return null;
    const raw = idxPrice + basis;
    return roundFutureTick ? roundEsTick(raw) : raw;
  }
  return ratio !== null && ratio > 0 ? idxPrice / ratio : null;
}

function convertRolePrice(
  price: number,
  fromRole: AxisRole,
  toRole: AxisRole,
  basis: number | null,
  ratio: number | null,
  roundFutureTick = false,
): number | null {
  if (fromRole === toRole) return price;
  const idx = toIndexCoordinate(price, fromRole, basis, ratio);
  if (idx === null) return null;
  return fromIndexCoordinate(idx, toRole, basis, ratio, roundFutureTick);
}

// TradingView-style right whitespace margin so level tags sit cleanly right of the last candle
const RIGHT_OFFSET_BARS = 18;
const AUX_COL1_WIDTH = 68;
const AUX_COL2_WIDTH = 64;
const AUX_TOTAL_WIDTH = AUX_COL1_WIDTH + AUX_COL2_WIDTH;

function getBarSelectedVolume(bar: CandleBar, mode: VolumeSourceMode): number {
  if (mode === 'none') return 0;
  if (mode === 'future') return bar.volFuture ?? 0;
  if (mode === 'etf') return bar.volEtf ?? 0;
  return bar.volume ?? 0;
}

function computeVwapOn1m(
  bars1m: readonly CandleBar[],
  volMode: VolumeSourceMode,
): Map<number, number> {
  const out = new Map<number, number>();
  if (volMode === 'none') return out;
  let currentDay = '';
  let cumPV = 0;
  let cumVol = 0;

  for (const b of bars1m) {
    const day = getTradingDayKey(b.time);
    if (day !== currentDay) {
      currentDay = day;
      cumPV = 0;
      cumVol = 0;
    }
    const vol = getBarSelectedVolume(b, volMode);
    // Strict rule: ONLY emit VWAP on bars that actually have positive volume in the chosen source.
    // Bars with 0 volume (after-hours SPX, CME 17:00-18:00 halt, early close, delayed tail, etc.)
    // emit NO VWAP point so no flat/erroneous line is ever drawn across zero-volume intervals.
    if (vol > 0) {
      const typical = (b.high + b.low + b.close) / 3;
      cumPV += typical * vol;
      cumVol += vol;
      out.set(b.time, +(cumPV / cumVol).toFixed(2));
    }
  }
  return out;
}

function mapVwapToResampled(
  bars1m: readonly CandleBar[],
  displayBars: readonly CandleBar[],
  timeframe: TimeframeKey,
  volMode: VolumeSourceMode,
): {
  points: (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[];
  byTime: Map<number, number>;
  lastValue: number | null;
  lastBarHasVwap: boolean;
} {
  const byTime = new Map<number, number>();
  if (volMode === 'none' || bars1m.length === 0 || displayBars.length === 0) {
    return { points: [], byTime, lastValue: null, lastBarHasVwap: false };
  }
  const vwap1m = computeVwapOn1m(bars1m, volMode);
  const points: (LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>)[] = [];
  let lastValue: number | null = null;
  let lastBarHasVwap = false;

  const valuesByIndex: Array<number | undefined> = new Array(displayBars.length);
  if (timeframe === '1m') {
    for (let i = 0; i < displayBars.length; i++) {
      const b = displayBars[i]!;
      valuesByIndex[i] = getBarSelectedVolume(b, volMode) > 0 ? vwap1m.get(b.time) : undefined;
    }
  } else {
    const bucketSec = TIMEFRAME_SECONDS[timeframe];
    const bucketLastVwap = new Map<number, number>();
    for (const b of bars1m) {
      const v = vwap1m.get(b.time);
      if (v !== undefined) {
        const bt = Math.floor(b.time / bucketSec) * bucketSec;
        bucketLastVwap.set(bt, v);
      }
    }
    for (let i = 0; i < displayBars.length; i++) {
      const b = displayBars[i]!;
      valuesByIndex[i] =
        getBarSelectedVolume(b, volMode) > 0 ? bucketLastVwap.get(b.time) : undefined;
    }
  }

  for (let i = 0; i < displayBars.length; i++) {
    const b = displayBars[i]!;
    const v = valuesByIndex[i];
    if (v !== undefined) {
      const hasNextContiguousSameDay =
        i + 1 < displayBars.length &&
        valuesByIndex[i + 1] !== undefined &&
        getTradingDayKey(displayBars[i + 1]!.time) === getTradingDayKey(b.time);
      // In lightweight-charts v5 LineSeries, point[k].color styles the outgoing segment k -> nextNonWhitespace.
      // Setting transparent on the last point before any zero-volume gap or trading-day reset prevents
      // diagonal bridges across 0-volume intervals and vertical jumps across day resets!
      const segColor =
        i === displayBars.length - 1 || hasNextContiguousSameDay ? '#eab308' : 'rgba(0, 0, 0, 0)';
      points.push({ time: b.time as UTCTimestamp, value: v, color: segColor });
      byTime.set(b.time, v);
      lastValue = v;
      lastBarHasVwap = true;
    } else {
      points.push({ time: b.time as UTCTimestamp });
      lastBarHasVwap = false;
    }
  }
  return { points, byTime, lastValue, lastBarHasVwap };
}

function computeNonCashSpans(bars: readonly CandleBar[]): NonCashSpan[] {
  const spans: NonCashSpan[] = [];
  let cur: NonCashSpan | null = null;
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    if (b.synthetic) {
      const src: 'es-synth' | 'spy-synth' = b.source === 'spy-synth' ? 'spy-synth' : 'es-synth';
      if (cur && cur.source === src && cur.endLogical === i - 1) {
        cur.endLogical = i;
      } else {
        cur = { startLogical: i, endLogical: i, source: src };
        spans.push(cur);
      }
    } else {
      cur = null;
    }
  }
  return spans;
}

function computeNiceStep(range: number, maxTicks: number): number {
  if (!Number.isFinite(range) || range <= 0 || maxTicks <= 0) return 1;
  const raw = range / maxTicks;
  const pow10 = Math.pow(10, Math.floor(Math.log10(raw)));
  const frac = raw / pow10;
  let niceFrac = 1;
  if (frac <= 1) niceFrac = 1;
  else if (frac <= 2) niceFrac = 2;
  else if (frac <= 2.5) niceFrac = 2.5;
  else if (frac <= 5) niceFrac = 5;
  else niceFrac = 10;
  return niceFrac * pow10;
}

function fmtNum(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '--';
  return n.toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  });
}

function fmtSigned(n: number | null | undefined, digits = 2): string {
  if (n === null || n === undefined || Number.isNaN(n)) return '--';
  const sign = n > 0 ? '+' : '';
  return `${sign}${n.toFixed(digits)}`;
}

function formatTabTitle(
  short: string,
  price: number | null,
  changeRate: number | null,
): string {
  if (price === null || !Number.isFinite(price)) {
    return `${short} · SPX Dashboard`;
  }
  const priceStr = price.toFixed(2);
  if (changeRate === null || !Number.isFinite(changeRate)) {
    return `${short} ${priceStr}`;
  }
  const roundedRate = Math.round(changeRate * 100) / 100;
  if (roundedRate > 0) {
    return `${short} ${priceStr} ▲ +${roundedRate.toFixed(2)}%`;
  }
  if (roundedRate < 0) {
    return `${short} ${priceStr} ▼ ${roundedRate.toFixed(2)}%`;
  }
  return `${short} ${priceStr} 0.00%`;
}

function fmtVol(v: number | null | undefined): string {
  if (!v) return '0';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(Math.round(v));
}

function formatEpoch(ms: number, timeZone: TimezoneId, timeframe: TimeframeKey = '5m'): string {
  if (!ms) return '--';
  const d = new Date(ms);
  if (timeframe === '1Y') {
    return new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(d);
  }
  if (timeframe === '1M') {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      year: 'numeric',
    }).format(d);
  }
  if (timeframe === '1D' || timeframe === '1W') {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
      year: 'numeric',
    }).format(d);
  }
  return new Intl.DateTimeFormat('en-US', {
    timeZone,
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}

function formatTickMark(
  time: Time,
  tickMarkType: TickMarkType,
  timeZone: TimezoneId,
  timeframe: TimeframeKey = '5m',
): string {
  if (typeof time !== 'number') return String(time);
  const d = new Date(time * 1000);
  if (timeframe === '1Y' || tickMarkType === TickMarkType.Year) {
    return new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric' }).format(d);
  }
  if (timeframe === '1M' || tickMarkType === TickMarkType.Month) {
    return new Intl.DateTimeFormat('en-US', { timeZone, month: 'short' }).format(d);
  }
  if (timeframe === '1D' || timeframe === '1W' || tickMarkType === TickMarkType.DayOfMonth) {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
    }).format(d);
  }
  const hm = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
  if (hm === '00:00' || hm === '24:00') {
    return new Intl.DateTimeFormat('en-US', {
      timeZone,
      month: 'short',
      day: 'numeric',
    }).format(d);
  }
  return hm;
}

function phaseBadge(phase: MarketPhase): { text: string; cls: string } {
  switch (phase) {
    case 'CASH':
      return { text: 'CASH', cls: 'tv-leg-phase' };
    case 'PRE_MARKET':
      return { text: 'PRE', cls: 'tv-leg-phase synth' };
    case 'AFTER_HOURS':
      return { text: 'AFTER', cls: 'tv-leg-phase synth' };
    case 'OVERNIGHT':
      return { text: 'OVERNIGHT', cls: 'tv-leg-phase synth' };
    default:
      return { text: 'CLOSED', cls: 'tv-leg-phase idle' };
  }
}

export class UnifiedSpxChartPanel {
  private readonly root: HTMLElement;
  private readonly auxWrap: HTMLElement;
  private readonly auxCanvas: HTMLCanvasElement;
  private readonly chart: IChartApi;
  private readonly candleSeries: ISeriesApi<'Candlestick'>;
  private readonly areaSeries: ISeriesApi<'Area'>;
  private readonly vwapSeries: ISeriesApi<'Line'>;
  private readonly straddleSeries: ISeriesApi<'Line'>;
  private readonly volumeSeries: ISeriesApi<'Histogram'>;
  private readonly nonCashPrimitive: NonCashRegionPrimitive;
  private readonly sessionsPrimitive: SessionsPrimitive;
  private readonly heatmapPrimitive: GexHeatmapPrimitive;
  private readonly vrvpPrimitive: VrvpPrimitive;
  private readonly smcPrimitive: SmcPrimitive;
  private readonly flowPulsePrimitive: FlowPulsePrimitive;
  private readonly levelsPrimitive: LevelsPrimitive;

  private readonly elLegTitle: HTMLElement;
  private readonly elLegPhase: HTMLElement;
  private readonly elLegGamma: HTMLElement;
  private readonly elLegOhlc: HTMLElement;
  private readonly elLegSub: HTMLElement;
  private readonly elLegChips: HTMLElement;
  private readonly elHistoryPill: HTMLElement;
  private readonly elResetBtn: HTMLButtonElement;
  private readonly elLatestBtn: HTMLButtonElement;

  private bars1mCache: CandleBar[] = [];
  private barsDailyCache: CandleBar[] = [];
  private dailyLoadedForSymbol: ChartSymbol | null = null;
  private isLoadingDaily = false;
  private displayBars: CandleBar[] = [];
  private vwapByDisplayTime = new Map<number, number>();
  private dailyMappings: Record<string, DailyMapping> = {};
  private latestLive: LiveFeedSummary | null = null;
  private latestVwapSpx: number | null = null;
  private lastBarHasVwap = false;
  private lastDocumentTitle = '';

  private activeSymbol: ChartSymbol = 'US..SPX';
  private dataProvider: DataProvider = 'futu';
  private timeframe: TimeframeKey = '5m';
  private chartMode: ChartMode = 'candlestick';
  private timeZone: TimezoneId = 'America/New_York';
  private sessionFilter: SessionFilterMode = 'eth';
  private dataFilter: DataFilterMode = 'with-synth';
  private volumeSource: VolumeSourceMode = 'self';
  private vwapVisible = true;
  private sessionsVisible = true;
  private nonCashVisible = false;
  private levelsVisible = true;
  private levelsMultiAssetText = false;
  private auxAxisVisible = true;
  private heatmapOpts: HeatmapOverlayOptions = {
    enabled: false,
    dte: '0',
    sign: 'all',
    topPerSide: 5,
    opacity: 0.3,
  };
  private heatmapCache = new Map<
    string,
    {
      fromSec: number;
      toSec: number;
      requestedToSec: number;
      syncedSlotSec: number;
      fetchedAtMs: number;
      buckets: HeatmapBucketRecord[];
    }
  >();
  private heatmapInFlightKeys = new Set<string>();
  private heatmapInFlightTokenSeq = 0;
  private heatmapInFlightTokenByKey = new Map<string, number>();
  private renderedHeatmapBuckets: RenderedHeatmapBucket[] = [];
  private heatmapActiveBucketDurSec = 300;
  private heatmapFetchTimer: number | null = null;
  private heatmapReqSeq = 0;
  private heatmapGapHandler: ((req: HeatmapViewportGapRequest) => void) | null = null;
  private heatmapGapTimer: number | null = null;
  private openingGexByKey = new Map<string, OpeningDealerGexRecord>();
  private openingGexLoadedTickers = new Set<HeatmapTicker>();
  private openingGexInFlight = new Set<HeatmapTicker>();
  private lastOpeningGexCheckAtMs = new Map<HeatmapTicker, number>();

  private straddleVisible = false;
  private straddleCache = new Map<StraddleTicker, Map<number, AtmStraddlePoint>>();
  private straddleRangeLoaded = new Map<StraddleTicker, { fromSec: number; toSec: number }>();
  private straddleRangeInFlight = new Set<StraddleTicker>();
  private straddleRangeRecheckNeeded = false;
  private straddleTailLastFetchAtMs = new Map<StraddleTicker, number>();
  private straddleRangeForceTailPending = false;
  private straddleByDisplayTime = new Map<number, AtmStraddlePoint>();
  private straddleSessionStartByDate = new Map<string, number>();
  private latestStraddlePoint: AtmStraddlePoint | null = null;
  private straddleGapHandler: ((req: StraddleViewportGapRequest) => void) | null = null;
  private straddleGapTimer: number | null = null;

  private smcOptions: SmcOptions = { ...DEFAULT_SMC_OPTIONS };
  private smcResult: SmcResult | null = null;
  private vrvpOptions: VrvpOptions = { ...DEFAULT_VRVP_OPTIONS };
  private vrvpRangeKey = '';
  private flowPulseOptions: FlowPulseUiOptions = { ...DEFAULT_FLOW_PULSE_OPTIONS };
  private flowPulseMarkers: FlowPulseEvent[] = [];

  private levelsByDate = new Map<string, KeyLevel[]>();
  private levelSegmentsSignature = '';
  private activeVisibleDate: string | null = null;
  private visibleDateHandler: ((date: string | null) => void) | null = null;
  private mappingsUpdatedHandler: (() => void) | null = null;
  private yehangsheQuotaHandler: ((quota: YehangsheQuotaInfo) => void) | null = null;

  private hasFittedOnce = false;
  private lastDefaultSpan = 0;
  private isAtRightEdge = true;
  private isProgrammaticScroll = false;
  private isLoadingHistory = false;
  private hasMoreHistory = true;
  private lastLoadAttemptAt = 0;
  private loadDebounceTimer: number | null = null;
  private pendingSymbolView: SavedTimeViewport | null = null;
  private symbolSwitchSeq = 0;
  private historyLoadReqId = 0;
  private dailyLoadReqId = 0;

  private crosshairX: number | null = null;
  private crosshairY: number | null = null;
  private crosshairTimeSec: number | null = null;
  private hoveredBar: CandleBar | null = null;
  private isDraggingChart = false;
  private auxRafPending = false;
  private liveTickFlushTimer: number | null = null;
  private liveTickLastFlushMs = 0;
  private pendingLiveBar1m: CandleBar | null = null;
  private pendingLiveUiOnly = false;
  private lastExternalTickAtMs = 0;
  private resizeObserver: ResizeObserver;
  private readonly keyDownHandler: (ev: KeyboardEvent) => void;
  private readonly pointerUpHandler: () => void;

  constructor(container: HTMLElement) {
    this.root = container;
    this.root.innerHTML = `
      <div class="chart-stage" data-role="chart-stage">
        <div class="tv-legend">
          <div class="tv-legend-row">
            <span class="tv-leg-title" data-role="leg-title">SPX 500 · 5m</span>
            <span class="tv-leg-phase idle" data-role="leg-phase">--</span>
            <span class="tv-leg-gamma hidden" data-role="leg-gamma"></span>
            <span class="tv-leg-ohlc" data-role="leg-ohlc"></span>
          </div>
          <div class="tv-legend-row sub" data-role="leg-sub">加载行情中...</div>
          <div class="tv-legend-row chips" data-role="leg-chips"></div>
        </div>
        <div class="chart-canvas" data-role="chart"></div>
        <div class="history-pill hidden" data-role="history-pill">⏳ 加载更早历史...</div>
        <div class="chart-nav-pills">
          <button class="nav-pill-btn hidden" type="button" data-role="reset-btn" title="重置至最新默认比例（双击图表/时间轴 或 Alt+R）">↺ 重置</button>
          <button class="nav-pill-btn hidden" type="button" data-role="latest-btn" title="跳回最新 K 线（保持当前缩放，快捷键 End）">回到最新 →</button>
        </div>
      </div>
      <div class="aux-axis-wrap" data-role="aux-wrap">
        <canvas class="aux-axis-canvas" data-role="aux-axis"></canvas>
      </div>
    `;

    this.elLegTitle = this.q('leg-title');
    this.elLegPhase = this.q('leg-phase');
    this.elLegGamma = this.q('leg-gamma');
    this.elLegOhlc = this.q('leg-ohlc');
    this.elLegSub = this.q('leg-sub');
    this.elLegChips = this.q('leg-chips');
    this.elHistoryPill = this.q('history-pill');
    this.elResetBtn = this.q('reset-btn') as HTMLButtonElement;
    this.elLatestBtn = this.q('latest-btn') as HTMLButtonElement;
    this.auxWrap = this.q('aux-wrap');
    this.auxCanvas = this.q('aux-axis') as HTMLCanvasElement;

    const chartEl = this.q('chart');
    this.chart = createChart(chartEl, {
      autoSize: true,
      layout: {
        background: { type: ColorType.Solid, color: '#ffffff' },
        textColor: '#131722',
        fontSize: 11,
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Trebuchet MS', 'Segoe UI', sans-serif",
      },
      grid: {
        vertLines: { color: '#f2f4f8' },
        horzLines: { color: '#f2f4f8' },
      },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: '#9598a1', style: 2, labelBackgroundColor: '#131722' },
        horzLine: { color: '#9598a1', style: 2, labelBackgroundColor: '#131722' },
      },
      leftPriceScale: {
        visible: false,
        borderColor: '#e0e3eb',
        scaleMargins: { top: 0.12, bottom: 0.22 },
      },
      rightPriceScale: {
        borderColor: '#e0e3eb',
        scaleMargins: { top: 0.07, bottom: 0.17 },
      },
      handleScroll: {
        mouseWheel: true,
        pressedMouseMove: true,
        horzTouchDrag: true,
        vertTouchDrag: true,
      },
      handleScale: {
        mouseWheel: true,
        pinch: true,
        axisPressedMouseMove: true,
        axisDoubleClickReset: {
          time: false,
          price: true,
        },
      },
      timeScale: {
        borderColor: '#e0e3eb',
        rightOffset: RIGHT_OFFSET_BARS,
        timeVisible: true,
        secondsVisible: false,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
          formatTickMark(time, tickMarkType, this.timeZone, this.timeframe),
      },
      localization: {
        timeFormatter: (time: Time) =>
          typeof time === 'number'
            ? formatEpoch(time * 1000, this.timeZone, this.timeframe)
            : String(time),
      },
    });

    this.candleSeries = this.chart.addSeries(CandlestickSeries, {
      upColor: '#089981',
      downColor: '#f23645',
      borderVisible: false,
      wickUpColor: '#089981',
      wickDownColor: '#f23645',
    });

    this.areaSeries = this.chart.addSeries(AreaSeries, {
      lineColor: '#2962ff',
      topColor: 'rgba(41, 98, 255, 0.16)',
      bottomColor: 'rgba(41, 98, 255, 0.01)',
      lineWidth: 2,
      visible: false,
    });

    this.vwapSeries = this.chart.addSeries(LineSeries, {
      color: '#eab308',
      lineWidth: 1,
      crosshairMarkerBackgroundColor: '#eab308',
      priceLineVisible: false,
      lastValueVisible: true,
      title: 'VWAP',
      visible: this.vwapVisible,
    });

    this.straddleSeries = this.chart.addSeries(LineSeries, {
      priceScaleId: 'right',
      color: '#a855f7',
      lineWidth: 2,
      crosshairMarkerBackgroundColor: '#a855f7',
      priceLineVisible: false,
      lastValueVisible: false,
      title: 'Straddle',
      priceFormat: { type: 'price', precision: 2, minMove: 0.01 },
      visible: false,
    });

    // Volume overlaid directly on the bottom 22% of the main price pane (TradingView official style)
    this.volumeSeries = this.chart.addSeries(HistogramSeries, {
      priceFormat: { type: 'volume' },
      priceScaleId: 'volume',
      lastValueVisible: false,
      priceLineVisible: false,
    });
    this.chart.priceScale('volume').applyOptions({
      visible: false,
      scaleMargins: { top: 0.78, bottom: 0 },
    });

    this.nonCashPrimitive = new NonCashRegionPrimitive();
    this.sessionsPrimitive = new SessionsPrimitive();
    this.heatmapPrimitive = new GexHeatmapPrimitive();
    this.vrvpPrimitive = new VrvpPrimitive();
    this.smcPrimitive = new SmcPrimitive();
    this.flowPulsePrimitive = new FlowPulsePrimitive();
    this.levelsPrimitive = new LevelsPrimitive();

    this.candleSeries.attachPrimitive(this.nonCashPrimitive);
    this.candleSeries.attachPrimitive(this.sessionsPrimitive);
    this.candleSeries.attachPrimitive(this.heatmapPrimitive);
    this.candleSeries.attachPrimitive(this.vrvpPrimitive);
    this.candleSeries.attachPrimitive(this.smcPrimitive);
    this.candleSeries.attachPrimitive(this.flowPulsePrimitive);
    this.candleSeries.attachPrimitive(this.levelsPrimitive);

    this.elResetBtn.addEventListener('click', () => {
      this.resetToDefaultView();
    });

    this.elLatestBtn.addEventListener('click', () => {
      this.scrollToLatestKeepZoom();
    });

    this.chart.timeScale().subscribeVisibleLogicalRangeChange((logicalRange) => {
      if (!logicalRange || this.displayBars.length === 0) return;

      const barsInfo = this.candleSeries.barsInLogicalRange(logicalRange);
      if (barsInfo !== null) {
        if (!this.isProgrammaticScroll) {
          const atRight = barsInfo.barsAfter <= 2;
          if (atRight !== this.isAtRightEdge) {
            this.isAtRightEdge = atRight;
          }
          this.syncFloatingResetButtons(logicalRange);
        }

        if (
          !isHigherTimeframe(this.timeframe) &&
          !this.pendingSymbolView &&
          barsInfo.barsBefore < 25 &&
          this.hasMoreHistory &&
          !this.isLoadingHistory &&
          Date.now() - this.lastLoadAttemptAt > 600
        ) {
          this.scheduleLoadMoreHistory();
        }
      }

      const crosshairChanged = this.syncCrosshairToVisibleRange();
      this.updateActiveVisibleDate(logicalRange);
      this.recomputeVrvp(logicalRange);
      if (crosshairChanged) {
        this.renderLegend();
      }
      this.scheduleAuxAxisRender();
      this.triggerHeatmapViewportGapCheck(false);
      this.triggerStraddleViewportGapCheck(false);
    });

    this.chart.subscribeCrosshairMove((param) => {
      if (param.point && Number.isFinite(param.point.y)) {
        this.crosshairX = Number.isFinite(param.point.x) ? param.point.x : null;
        this.crosshairY = param.point.y;
        if (this.isDraggingChart) {
          this.crosshairTimeSec = null;
          this.hoveredBar = null;
        } else {
          let matchedBar: CandleBar | null = null;
          let matchedTime: number | null = typeof param.time === 'number' ? param.time : null;
          if (matchedTime !== null && this.displayBars.length > 0) {
            const idx = this.findClosestDisplayBarIndex(matchedTime);
            const candidate = this.displayBars[idx];
            if (candidate && candidate.time === matchedTime) {
              matchedBar = candidate;
            }
          } else if (
            typeof param.logical === 'number' &&
            Number.isFinite(param.logical) &&
            this.displayBars.length > 0
          ) {
            const idx = Math.round(param.logical);
            if (idx >= 0 && idx < this.displayBars.length) {
              matchedBar = this.displayBars[idx]!;
              matchedTime = matchedBar.time;
            }
          }
          this.crosshairTimeSec = matchedTime;
          this.hoveredBar = matchedBar;
        }
      } else {
        this.crosshairX = null;
        this.crosshairY = null;
        this.crosshairTimeSec = null;
        this.hoveredBar = null;
      }
      this.renderLegend();
      this.syncHeatmapHoverOnly();
      this.scheduleAuxAxisRender();
    });

    const syncInteraction = () => {
      this.syncFloatingResetButtons();
      this.scheduleAuxAxisRender();
    };
    chartEl.addEventListener(
      'wheel',
      () => {
        this.pendingSymbolView = null;
        syncInteraction();
      },
      { passive: true },
    );
    chartEl.addEventListener(
      'pointerdown',
      (ev: PointerEvent) => {
        this.pendingSymbolView = null;
        // On touch devices, finger press activates lightweight-charts' crosshair tracking mode.
        // Only suppress crosshair OHLC during desktop mouse panning.
        if (ev.pointerType !== 'touch') {
          this.isDraggingChart = true;
          if (this.crosshairTimeSec !== null || this.hoveredBar !== null) {
            this.crosshairTimeSec = null;
            this.hoveredBar = null;
            this.renderLegend();
          }
        }
        this.scheduleAuxAxisRender();
      },
      { passive: true },
    );
    chartEl.addEventListener('pointermove', () => this.scheduleAuxAxisRender(), { passive: true });
    chartEl.addEventListener('pointerup', syncInteraction, { passive: true });
    this.pointerUpHandler = () => {
      if (!this.isDraggingChart) return;
      this.isDraggingChart = false;
      this.syncCrosshairToVisibleRange();
      this.renderLegend();
      this.scheduleAuxAxisRender();
    };
    window.addEventListener('pointerup', this.pointerUpHandler, { passive: true });
    window.addEventListener('pointercancel', this.pointerUpHandler, { passive: true });

    // Industry-standard TradingView / Futu double-click reset:
    // - Double-click right price scale -> reset Y-axis autoScale only (keep X zoom/scroll)
    // - Double-click main plot area OR bottom time axis -> reset BOTH X scale (ideal default span at latest bar) & Y autoScale
    const handleCanvasDoubleAction = (clientX: number) => {
      const rect = chartEl.getBoundingClientRect();
      const priceScaleW = Math.max(52, this.chart.priceScale('right').width() || 60);
      const localX = clientX - rect.left;
      if (localX >= rect.width - priceScaleW) {
        this.resetPriceAutoScale();
      } else {
        this.resetToDefaultView();
      }
    };

    chartEl.addEventListener('dblclick', (ev) => {
      handleCanvasDoubleAction(ev.clientX);
    });

    // Mobile touch double-tap support (iOS/Android browsers often suppress native dblclick on canvas)
    let lastTapAt = 0;
    let lastTapX = 0;
    let lastTapY = 0;
    chartEl.addEventListener(
      'touchend',
      (ev) => {
        if (ev.touches.length > 0 || ev.changedTouches.length !== 1) {
          lastTapAt = 0;
          return;
        }
        const touch = ev.changedTouches[0]!;
        const now = Date.now();
        const dist = Math.hypot(touch.clientX - lastTapX, touch.clientY - lastTapY);
        if (now - lastTapAt < 300 && dist < 26) {
          lastTapAt = 0;
          handleCanvasDoubleAction(touch.clientX);
        } else {
          lastTapAt = now;
          lastTapX = touch.clientX;
          lastTapY = touch.clientY;
        }
      },
      { passive: true },
    );

    // Double-clicking auxiliary price axes (ES / SPY) also resets Y auto-scale just like TradingView
    this.auxWrap.addEventListener('dblclick', () => {
      this.resetPriceAutoScale();
    });

    // Official TradingView keyboard shortcuts: Alt+R (Reset Chart View), End (Jump to Latest)
    this.keyDownHandler = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if (ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key.toLowerCase() === 'r') {
        ev.preventDefault();
        this.resetToDefaultView();
      } else if (!ev.altKey && !ev.ctrlKey && !ev.metaKey && ev.key === 'End') {
        ev.preventDefault();
        this.scrollToLatestKeepZoom();
      }
    };
    window.addEventListener('keydown', this.keyDownHandler);

    this.resizeObserver = new ResizeObserver(() => {
      this.syncAuxWrapWidth();
      this.scheduleAuxAxisRender();
    });
    this.resizeObserver.observe(this.root);

    const initHmTicker = symbolToHeatmapTicker(this.activeSymbol);
    if (initHmTicker) {
      void this.ensureOpeningDealerGexLoaded(initHmTicker);
    }
  }

  private q(role: string): HTMLElement {
    const el = this.root.querySelector<HTMLElement>(`[data-role="${role}"]`);
    if (!el) throw new Error(`Missing role ${role}`);
    return el;
  }

  onVisibleDateChange(handler: (date: string | null) => void): void {
    this.visibleDateHandler = handler;
  }

  onMappingsUpdated(handler: () => void): void {
    this.mappingsUpdatedHandler = handler;
  }

  onYehangsheQuota(handler: (quota: YehangsheQuotaInfo) => void): void {
    this.yehangsheQuotaHandler = handler;
  }

  onHeatmapViewportGap(handler: (req: HeatmapViewportGapRequest) => void): void {
    this.heatmapGapHandler = handler;
  }

  triggerHeatmapViewportGapCheck(immediate = false): void {
    if (this.heatmapGapTimer !== null) {
      window.clearTimeout(this.heatmapGapTimer);
      this.heatmapGapTimer = null;
    }
    this.heatmapGapTimer = window.setTimeout(
      () => {
        this.heatmapGapTimer = null;
        this.checkVisibleHeatmapGaps();
      },
      immediate ? 50 : 800,
    );
  }

  setHeatmapAutoFillStatus(text: string | null): void {
    if (this.isLoadingHistory || this.isLoadingDaily) return;
    if (text) {
      this.elHistoryPill.textContent = text;
      this.elHistoryPill.classList.remove('hidden');
    } else {
      this.elHistoryPill.classList.add('hidden');
    }
  }

  onStraddleViewportGap(handler: (req: StraddleViewportGapRequest) => void): void {
    this.straddleGapHandler = handler;
  }

  setStraddleAutoFillStatus(text: string | null): void {
    this.setHeatmapAutoFillStatus(text);
  }

  isStraddleVisible(): boolean {
    return this.straddleVisible;
  }

  setStraddleVisible(visible: boolean): void {
    if (this.straddleVisible === visible) return;
    this.straddleVisible = visible;
    this.rebuildStraddleSeries();
    this.renderLegend();
    if (visible) {
      this.triggerStraddleViewportGapCheck(true);
    }
  }

  mergeStraddlePoints(ticker: StraddleTicker, points: readonly AtmStraddlePoint[]): void {
    if (points.length === 0) return;
    let tickerMap = this.straddleCache.get(ticker);
    if (!tickerMap) {
      tickerMap = new Map<number, AtmStraddlePoint>();
      this.straddleCache.set(ticker, tickerMap);
    }
    const sortedSecs: number[] = [];
    for (const p of points) {
      tickerMap.set(p.timeSec, p);
      sortedSecs.push(p.timeSec);
    }
    const loaded = this.straddleRangeLoaded.get(ticker);
    if (loaded) {
      sortedSecs.sort((a, b) => a - b);
      for (const t of sortedSecs) {
        if (t > loaded.toSec && t <= loaded.toSec + 60) {
          loaded.toSec = t;
        }
      }
    }
    if (this.straddleVisible && symbolToStraddleTicker(this.activeSymbol) === ticker) {
      this.rebuildStraddleSeries();
      this.renderLegend();
    }
  }

  getLiveStraddleTarget(): { ticker: StraddleTicker; spot: number } | null {
    if (!this.straddleVisible || isHigherTimeframe(this.timeframe)) return null;
    const ticker = symbolToStraddleTicker(this.activeSymbol);
    if (!ticker) return null;
    const live = this.latestLive;
    const nowSec = Math.floor(Date.now() / 1000);
    if (live?.marketPhase !== 'CASH' && !isRegularTradingHourBar(nowSec)) return null;
    const fallbackClose = this.bars1mCache[this.bars1mCache.length - 1]?.close;
    const spot =
      ticker === 'SPX'
        ? (live?.spxPrice ?? (this.activeSymbol === 'US..SPX' ? fallbackClose : null))
        : (live?.spyPrice ?? fallbackClose);
    if (typeof spot !== 'number' || !Number.isFinite(spot) || spot <= 0) return null;
    return { ticker, spot };
  }

  triggerStraddleViewportGapCheck(immediate = false, forceTail = false): void {
    if (forceTail) {
      this.straddleRangeForceTailPending = true;
    }
    if (this.straddleGapTimer !== null) {
      window.clearTimeout(this.straddleGapTimer);
      this.straddleGapTimer = null;
    }
    if (!this.straddleVisible) {
      this.straddleRangeForceTailPending = false;
      return;
    }
    this.straddleGapTimer = window.setTimeout(
      () => {
        this.straddleGapTimer = null;
        const runForceTail = this.straddleRangeForceTailPending;
        this.straddleRangeForceTailPending = false;
        void this.checkVisibleStraddleGaps(runForceTail);
      },
      immediate ? 60 : 650,
    );
  }

  setDataProvider(provider: DataProvider): void {
    if (this.dataProvider === provider) return;
    if (
      isHigherTimeframe(this.timeframe) &&
      !this.pendingSymbolView &&
      this.hasFittedOnce &&
      this.displayBars.length > 0
    ) {
      this.pendingSymbolView = captureTimeViewport(
        this.displayBars,
        this.chart.timeScale().getVisibleLogicalRange(),
        this.isAtRightEdge,
        this.timeframe,
      );
    }
    this.dataProvider = provider;
    this.hasMoreHistory = true;
    this.dailyLoadedForSymbol = null;
    this.syncAuxWrapWidth();
    this.syncSeriesVisibilityForVolumeMode();
    this.renderLegend();
    this.updateDocumentTitle();
    this.scheduleAuxAxisRender();
  }

  private getEffectiveVolumeMode(): VolumeSourceMode {
    const isIdx = this.activeSymbol === 'US..SPX' || this.activeSymbol === 'US..NDX';
    if (!isIdx) return 'self';
    if (this.dataProvider === 'yehangshe') {
      return this.volumeSource === 'etf' || this.volumeSource === 'none' ? this.volumeSource : 'self';
    }
    return this.volumeSource === 'future' || this.volumeSource === 'etf' ? this.volumeSource : 'self';
  }

  private getVolumeLabel(mode: VolumeSourceMode): string | null {
    if (mode === 'none') return null;
    const { labels } = getAxisRotation(this.activeSymbol, this.dataProvider);
    if (mode === 'future') return `Vol(${labels.future})`;
    if (mode === 'etf') return `Vol(${labels.etf})`;
    if (this.dataProvider === 'yehangshe' && this.activeSymbol === 'US..SPX') {
      return 'Vol(Futu)';
    }
    return 'Vol';
  }

  private getVwapLabel(mode: VolumeSourceMode): string {
    const { labels } = getAxisRotation(this.activeSymbol, this.dataProvider);
    if (mode === 'future') return `VWAP(${labels.future})`;
    if (mode === 'etf') return `VWAP(${labels.etf})`;
    if (this.dataProvider === 'yehangshe' && this.activeSymbol === 'US..SPX') {
      return 'VWAP(Futu)';
    }
    return 'VWAP';
  }

  private formatBarProvenanceBadge(bar: CandleBar): string {
    if (isHigherTimeframe(this.timeframe) || (!bar.synthetic && !bar.mixedSynthSource)) {
      return '<span class="tv-leg-src real">真实</span>';
    }
    const { labels } = getAxisRotation(this.activeSymbol, this.dataProvider);
    const resolveFrom = (src: CandleBar['source'] | CandleBar['mixedSynthSource']): string => {
      if (src === 'spx-synth') return labels.index;
      if (src === 'es-synth') return labels.future;
      if (src === 'spy-synth') return labels.etf;
      return labels.etf;
    };
    if (bar.synthetic) {
      return `<span class="tv-leg-src synth">拟合 from ${resolveFrom(bar.source)}</span>`;
    }
    return `<span class="tv-leg-src mixed">真实+拟合 from ${resolveFrom(bar.mixedSynthSource)}</span>`;
  }

  private syncSeriesVisibilityForVolumeMode(): void {
    const mode = this.getEffectiveVolumeMode();
    const hasVol = mode !== 'none';
    this.volumeSeries.applyOptions({ visible: hasVol });
    const showVwap = this.vwapVisible && hasVol;
    const showLast = showVwap && this.lastBarHasVwap;
    this.vwapSeries.applyOptions({
      visible: showVwap,
      lastValueVisible: showLast,
      title: showLast ? 'VWAP' : '',
    });
  }

  setAuxAxisVisible(visible: boolean): void {
    if (this.auxAxisVisible === visible) return;
    this.auxAxisVisible = visible;
    this.syncAuxWrapWidth();
    this.scheduleAuxAxisRender();
  }

  setVolumeSource(mode: VolumeSourceMode): void {
    if (this.volumeSource === mode) {
      this.syncSeriesVisibilityForVolumeMode();
      return;
    }
    this.volumeSource = mode;
    this.syncSeriesVisibilityForVolumeMode();
    if (this.displayBars.length > 0 || this.bars1mCache.length > 0 || this.barsDailyCache.length > 0) {
      this.rebuildDisplaySeries();
    }
    this.renderLegend();
    this.scheduleAuxAxisRender();
  }

  private getProviderHeaders(): Record<string, string> {
    return {};
  }

  private getAuxColWidths(): { col1: number; col2: number } {
    const vw = this.root.clientWidth || window.innerWidth;
    if (vw <= 680) return { col1: 52, col2: 50 };
    if (vw <= 900) return { col1: 58, col2: 54 };
    return { col1: AUX_COL1_WIDTH, col2: AUX_COL2_WIDTH };
  }

  private syncAuxWrapWidth(): void {
    const { auxRoles } = getAxisRotation(this.activeSymbol, this.dataProvider);
    const { col1, col2 } = this.getAuxColWidths();
    const width = !this.auxAxisVisible
      ? 0
      : auxRoles.length === 2
        ? col1 + col2
        : auxRoles.length === 1
          ? col1
          : 0;
    this.auxWrap.style.width = `${width}px`;
    this.auxWrap.style.flexBasis = `${width}px`;
    this.auxWrap.style.display = width > 0 ? '' : 'none';
  }

  getVisibleDate(): string | null {
    return this.activeVisibleDate;
  }

  resolveMappingForDate(date: string | null): { basis: number | null; ratio: number | null; source: string } {
    if (!date) {
      return {
        basis: this.latestLive?.liveBasis ?? null,
        ratio: this.latestLive?.liveRatio ?? null,
        source: '实时',
      };
    }

    const sortedDates = Object.keys(this.dailyMappings).sort();
    const findLatestOnOrBefore = (
      field: 'basis' | 'ratio',
    ): { date: string; val: number; src: DailyMapping['basisSource'] } | null => {
      for (let i = sortedDates.length - 1; i >= 0; i--) {
        const d = sortedDates[i]!;
        if (d > date) continue;
        const m = this.dailyMappings[d]!;
        const v = field === 'basis' ? m.basis : m.ratio;
        if (v !== null) {
          return {
            date: d,
            val: v,
            src: field === 'basis' ? m.basisSource : m.ratioSource,
          };
        }
      }
      return null;
    };

    const direct = this.dailyMappings[date];
    const basisHit =
      direct && direct.basis !== null
        ? { date, val: direct.basis, src: direct.basisSource }
        : findLatestOnOrBefore('basis');
    const ratioHit =
      direct && direct.ratio !== null
        ? { date, val: direct.ratio, src: direct.ratioSource }
        : findLatestOnOrBefore('ratio');

    const primaryHit = basisHit ?? ratioHit;
    let source = '无基差';
    if (primaryHit) {
      if (primaryHit.date === date) {
        source =
          primaryHit.src === 'live-aligned'
            ? `${date} 对齐`
            : primaryHit.src === 'daily-close'
              ? `${date} 收盘`
              : `${date} 结转`;
      } else {
        source = `沿用 ${primaryHit.date}`;
      }
    }

    return {
      basis: basisHit?.val ?? null,
      ratio: ratioHit?.val ?? null,
      source,
    };
  }

  getActiveSymbol(): ChartSymbol {
    return this.activeSymbol;
  }

  getLatest1mBarTime(): number | null {
    return this.bars1mCache[this.bars1mCache.length - 1]?.time ?? null;
  }

  setActiveSymbol(symbol: ChartSymbol): void {
    if (this.activeSymbol === symbol) return;
    if (!this.pendingSymbolView && this.hasFittedOnce && this.displayBars.length > 0) {
      this.pendingSymbolView = captureTimeViewport(
        this.displayBars,
        this.chart.timeScale().getVisibleLogicalRange(),
        this.isAtRightEdge,
        this.timeframe,
      );
    }
    this.symbolSwitchSeq++;
    this.historyLoadReqId++;
    this.dailyLoadReqId++;
    if (this.loadDebounceTimer !== null) {
      window.clearTimeout(this.loadDebounceTimer);
      this.loadDebounceTimer = null;
    }
    if (this.liveTickFlushTimer !== null) {
      window.clearTimeout(this.liveTickFlushTimer);
      this.liveTickFlushTimer = null;
    }
    this.pendingLiveBar1m = null;
    this.pendingLiveUiOnly = false;
    this.lastExternalTickAtMs = 0;
    this.isLoadingHistory = false;
    this.isLoadingDaily = false;
    this.elHistoryPill.classList.add('hidden');

    this.activeSymbol = symbol;
    this.bars1mCache = [];
    this.barsDailyCache = [];
    this.dailyLoadedForSymbol = null;
    this.displayBars = [];
    this.vwapByDisplayTime.clear();
    this.dailyMappings = {};
    this.latestLive = null;
    this.latestVwapSpx = null;
    this.hoveredBar = null;
    this.crosshairX = null;
    this.crosshairY = null;
    this.crosshairTimeSec = null;
    this.isDraggingChart = false;
    this.hasFittedOnce = false;
    this.isAtRightEdge = true;
    this.hasMoreHistory = true;
    this.activeVisibleDate = null;
    this.levelSegmentsSignature = '';
    this.candleSeries.setData([]);
    this.areaSeries.setData([]);
    this.vwapSeries.setData([]);
    this.straddleByDisplayTime.clear();
    this.straddleSessionStartByDate.clear();
    this.latestStraddlePoint = null;
    this.straddleSeries.setData([]);
    this.straddleSeries.applyOptions({ visible: false });
    this.chart.priceScale('left').applyOptions({ visible: false });
    this.clearHeatmapPrimitive();
    this.vrvpRangeKey = '';
    this.vrvpPrimitive.clear();
    this.smcResult = null;
    this.smcPrimitive.clear();
    this.volumeSeries.setData([]);
    this.levelsPrimitive.setSegments([]);
    this.sessionsPrimitive.setSessions([]);
    this.nonCashPrimitive.setSpans([]);
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    this.chart.priceScale('volume').applyOptions({ autoScale: true });
    this.elResetBtn.classList.add('hidden');
    this.elLatestBtn.classList.add('hidden');
    this.syncAuxWrapWidth();
    this.syncSeriesVisibilityForVolumeMode();
    this.renderLegend();
    this.updateDocumentTitle();
    this.scheduleAuxAxisRender();
    const hmTicker = symbolToHeatmapTicker(symbol);
    if (hmTicker && (!isStockSymbol(symbol) || this.heatmapOpts.enabled)) {
      void this.ensureOpeningDealerGexLoaded(hmTicker);
    }
    if (isHigherTimeframe(this.timeframe)) {
      void this.loadDailyBarsForActiveSymbol();
    }
  }

  private getRightOffsetBars(): number {
    const w = this.root.clientWidth || window.innerWidth;
    return w <= 680 ? 8 : RIGHT_OFFSET_BARS;
  }

  private getDefaultSpanForTimeframe(tf: TimeframeKey, total: number): number {
    const chartEl = this.root.querySelector<HTMLElement>('[data-role="chart"]');
    const plotW = Math.max(240, (chartEl?.clientWidth || window.innerWidth) - 64);
    const idealBarPx = plotW <= 420 ? 6.5 : 8.2;
    const maxComfortBars = Math.max(40, Math.min(165, Math.round(plotW / idealBarPx)));
    const rightPad = this.getRightOffsetBars();
    if (tf === '1Y') return Math.min(total + rightPad, Math.max(total + 4, 24));
    if (tf === '1M' || tf === '1W') return Math.min(total + rightPad, Math.min(120, maxComfortBars));
    if (tf === '1D') return Math.min(total + rightPad, Math.min(150, maxComfortBars));
    return Math.min(total + rightPad, maxComfortBars);
  }

  private applySavedTimeViewport(saved: SavedTimeViewport): boolean {
    if (this.displayBars.length === 0) return false;
    this.lastDefaultSpan = this.getDefaultSpanForTimeframe(this.timeframe, this.displayBars.length);
    const resolved = resolveTimeViewportRange(
      this.displayBars,
      saved,
      this.timeframe,
      this.getRightOffsetBars(),
    );
    if (!resolved) return false;
    this.isAtRightEdge = resolved.isAtRightEdge;
    this.runProgrammaticScroll(() => {
      this.chart.timeScale().setVisibleLogicalRange({
        from: resolved.from,
        to: resolved.to,
      });
    });
    this.syncFloatingResetButtons({ from: resolved.from, to: resolved.to });
    this.updateActiveVisibleDate({ from: resolved.from, to: resolved.to });
    return true;
  }

  resetPriceAutoScale(): void {
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    this.chart.priceScale('volume').applyOptions({ autoScale: true });
    this.syncFloatingResetButtons();
    this.scheduleAuxAxisRender();
  }

  scrollToLatestKeepZoom(): void {
    this.pendingSymbolView = null;
    this.isAtRightEdge = true;
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    this.runProgrammaticScroll(() => {
      this.chart.timeScale().scrollToRealTime();
    });
    this.syncFloatingResetButtons();
    this.updateActiveVisibleDate();
    this.scheduleAuxAxisRender();
  }

  resetToDefaultView(): void {
    this.pendingSymbolView = null;
    if (this.displayBars.length === 0) return;
    const rightPad = this.getRightOffsetBars();
    this.isAtRightEdge = true;
    this.chart.applyOptions({
      timeScale: { rightOffset: rightPad },
      rightPriceScale: { autoScale: true },
    });
    this.chart.priceScale('right').applyOptions({ autoScale: true });
    this.chart.priceScale('volume').applyOptions({ autoScale: true });
    this.scrollToInitialRange();
    this.elResetBtn.classList.add('hidden');
    this.elLatestBtn.classList.add('hidden');
    this.updateActiveVisibleDate();
    this.scheduleAuxAxisRender();
  }

  private syncFloatingResetButtons(logicalRange?: { from: number; to: number } | null): void {
    const total = this.displayBars.length;
    if (total === 0) {
      this.elResetBtn.classList.add('hidden');
      this.elLatestBtn.classList.add('hidden');
      return;
    }
    const range = logicalRange ?? this.chart.timeScale().getVisibleLogicalRange();
    if (!range) return;
    const defaultSpan = this.lastDefaultSpan > 0
      ? this.lastDefaultSpan
      : this.getDefaultSpanForTimeframe(this.timeframe, total);
    const currentSpan = Math.max(1, range.to - range.from);
    const zoomedOffDefault = Math.abs(currentSpan - defaultSpan) / Math.max(1, defaultSpan) > 0.22;
    const yManual = !this.chart.priceScale('right').options().autoScale;
    const pannedAway = !this.isAtRightEdge;

    this.elLatestBtn.classList.toggle('hidden', !pannedAway);
    this.elResetBtn.classList.toggle('hidden', !(pannedAway || zoomedOffDefault || yManual));
  }

  private async loadDailyBarsForActiveSymbol(): Promise<void> {
    const reqSymbol = this.activeSymbol;
    if (this.isLoadingDaily) return;
    const reqId = ++this.dailyLoadReqId;
    this.isLoadingDaily = true;
    const pillTimer = window.setTimeout(() => {
      this.elHistoryPill.textContent = `⏳ 加载 ${getSymbolInfo(reqSymbol).short} 多年日线数据...`;
      this.elHistoryPill.classList.remove('hidden');
    }, 220);

    try {
      const res = await fetch(
        `/api/daily?symbol=${encodeURIComponent(reqSymbol)}&provider=${encodeURIComponent(this.dataProvider)}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as DailyHistoryResponse;
      if (data.yehangsheQuota) {
        this.yehangsheQuotaHandler?.(data.yehangsheQuota);
      }
      if (this.dailyLoadReqId !== reqId || this.activeSymbol !== reqSymbol) return;
      this.barsDailyCache = data.bars;
      this.dailyLoadedForSymbol = reqSymbol;
      this.dailyMappings = { ...this.dailyMappings, ...data.dailyMappings };

      if (isHigherTimeframe(this.timeframe)) {
        this.rebuildDisplaySeries();
        if (this.pendingSymbolView && this.displayBars.length > 0) {
          this.applySavedTimeViewport(this.pendingSymbolView);
          this.pendingSymbolView = null;
        } else {
          this.isAtRightEdge = true;
          this.scrollToInitialRange();
        }
        this.hasFittedOnce = true;
        this.renderLegend();
        this.mappingsUpdatedHandler?.();
        this.scheduleAuxAxisRender();
      } else if (this.smcOptions.enabled) {
        this.recomputeSmc(false);
      }
    } catch (err) {
      console.warn('[daily]', err);
    } finally {
      window.clearTimeout(pillTimer);
      if (this.dailyLoadReqId === reqId) {
        this.isLoadingDaily = false;
        this.elHistoryPill.classList.add('hidden');
      }
    }
  }

  setTimeframe(tf: TimeframeKey): void {
    if (this.timeframe === tf) return;
    this.pendingSymbolView = null;
    const prevHigher = isHigherTimeframe(this.timeframe);
    const nextHigher = isHigherTimeframe(tf);
    const prevRange = this.hasFittedOnce
      ? this.chart.timeScale().getVisibleLogicalRange()
      : null;
    const wasAtRight = this.isAtRightEdge;
    let anchorTime: number | null = null;
    let prevTimeSpanSec = 0;

    if (prevRange && this.displayBars.length > 0) {
      const lastIdx = this.displayBars.length - 1;
      const fromIdx = Math.max(0, Math.min(lastIdx, Math.round(prevRange.from)));
      const toIdx = Math.max(0, Math.min(lastIdx, Math.round(prevRange.to)));
      const midIdx = Math.max(0, Math.min(lastIdx, Math.round((prevRange.from + prevRange.to) / 2)));
      anchorTime = this.displayBars[midIdx]?.time ?? null;
      prevTimeSpanSec = Math.max(
        TIMEFRAME_SECONDS[tf] * 25,
        (this.displayBars[toIdx]!.time - this.displayBars[fromIdx]!.time) ||
          TIMEFRAME_SECONDS[this.timeframe] * 120,
      );
    }

    this.timeframe = tf;
    this.chart.applyOptions({
      timeScale: {
        timeVisible: !nextHigher,
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
          formatTickMark(time, tickMarkType, this.timeZone, this.timeframe),
      },
      localization: {
        timeFormatter: (time: Time) =>
          typeof time === 'number'
            ? formatEpoch(time * 1000, this.timeZone, this.timeframe)
            : String(time),
      },
    });

    if (nextHigher && this.dailyLoadedForSymbol !== this.activeSymbol) {
      this.renderLegend();
      void this.loadDailyBarsForActiveSymbol();
      return;
    }

    this.rebuildDisplaySeries();

    if (this.displayBars.length > 0) {
      if (nextHigher !== prevHigher || nextHigher) {
        const span = this.getDefaultSpanForTimeframe(tf, this.displayBars.length);
        if (wasAtRight || anchorTime === null || nextHigher !== prevHigher) {
          const targetTo = this.displayBars.length - 1 + RIGHT_OFFSET_BARS;
          this.isAtRightEdge = true;
          this.elLatestBtn.classList.add('hidden');
          this.runProgrammaticScroll(() => {
            this.chart.timeScale().setVisibleLogicalRange({
              from: targetTo - span,
              to: targetTo,
            });
          });
        } else {
          const idx = this.findClosestDisplayBarIndex(anchorTime);
          this.runProgrammaticScroll(() => {
            this.chart.timeScale().setVisibleLogicalRange({
              from: idx - span / 2,
              to: idx + span / 2,
            });
          });
        }
      } else {
        const targetSpanBars = Math.max(
          35,
          Math.min(
            this.displayBars.length + RIGHT_OFFSET_BARS,
            Math.round(prevTimeSpanSec / TIMEFRAME_SECONDS[tf]) || 130,
          ),
        );
        if (wasAtRight || anchorTime === null) {
          const targetTo = this.displayBars.length - 1 + RIGHT_OFFSET_BARS;
          this.runProgrammaticScroll(() => {
            this.chart.timeScale().setVisibleLogicalRange({
              from: targetTo - targetSpanBars,
              to: targetTo,
            });
          });
        } else {
          const idx = this.findClosestDisplayBarIndex(anchorTime);
          this.runProgrammaticScroll(() => {
            this.chart.timeScale().setVisibleLogicalRange({
              from: idx - targetSpanBars / 2,
              to: idx + targetSpanBars / 2,
            });
          });
        }
      }
      this.hasFittedOnce = true;
    }
    this.renderLegend();
    this.scheduleAuxAxisRender();
    if (!nextHigher) {
      this.triggerStraddleViewportGapCheck(false);
    }
  }

  setChartMode(mode: ChartMode): void {
    this.chartMode = mode;
    this.candleSeries.applyOptions({ visible: mode === 'candlestick' });
    this.areaSeries.applyOptions({ visible: mode === 'area' });
    this.scheduleAuxAxisRender();
  }

  setSessionFilter(mode: SessionFilterMode): void {
    if (this.sessionFilter === mode) return;
    this.pendingSymbolView = null;
    this.sessionFilter = mode;
    this.refilterAndPreserveView();
  }

  setDataFilter(mode: DataFilterMode): void {
    if (this.dataFilter === mode) return;
    this.pendingSymbolView = null;
    this.dataFilter = mode;
    this.refilterAndPreserveView();
  }

  private getFiltered1mBars(): CandleBar[] {
    let list = this.bars1mCache;
    if (this.dataFilter === 'real-only') {
      list = list.filter((b) => !b.synthetic);
    }
    if (this.sessionFilter === 'rth') {
      list = list.filter((b) => isRegularTradingHourBar(b.time));
    }
    return list;
  }

  private refilterAndPreserveView(): void {
    const wasAtRight = this.isAtRightEdge;
    const prevRange = this.hasFittedOnce
      ? this.chart.timeScale().getVisibleLogicalRange()
      : null;
    let anchorTime: number | null = null;
    const prevSpan = prevRange ? Math.max(30, prevRange.to - prevRange.from) : 140;

    if (prevRange && this.displayBars.length > 0) {
      const lastIdx = this.displayBars.length - 1;
      const midIdx = Math.max(0, Math.min(lastIdx, Math.round((prevRange.from + prevRange.to) / 2)));
      anchorTime = this.displayBars[midIdx]?.time ?? null;
    }

    this.rebuildDisplaySeries();

    if (this.displayBars.length > 0) {
      const span = Math.min(this.displayBars.length + RIGHT_OFFSET_BARS, prevSpan);
      if (wasAtRight || anchorTime === null) {
        const targetTo = this.displayBars.length - 1 + RIGHT_OFFSET_BARS;
        this.runProgrammaticScroll(() => {
          this.chart.timeScale().setVisibleLogicalRange({
            from: targetTo - span,
            to: targetTo,
          });
        });
      } else {
        const idx = this.findClosestDisplayBarIndex(anchorTime);
        this.runProgrammaticScroll(() => {
          this.chart.timeScale().setVisibleLogicalRange({
            from: idx - span / 2,
            to: idx + span / 2,
          });
        });
      }
    }
    this.renderLegend();
    this.scheduleAuxAxisRender();
    this.triggerStraddleViewportGapCheck(false);
  }

  setVwapVisible(visible: boolean): void {
    this.vwapVisible = visible;
    this.syncSeriesVisibilityForVolumeMode();
    this.renderLegend();
    this.scheduleAuxAxisRender();
  }

  setSessionsVisible(visible: boolean): void {
    this.sessionsVisible = visible;
    this.sessionsPrimitive.setVisible(visible);
  }

  setNonCashVisible(visible: boolean): void {
    this.nonCashVisible = visible;
    this.nonCashPrimitive.setVisible(visible);
  }

  setTimezone(tz: TimezoneId): void {
    this.timeZone = tz;
    this.chart.applyOptions({
      timeScale: {
        tickMarkFormatter: (time: Time, tickMarkType: TickMarkType) =>
          formatTickMark(time, tickMarkType, this.timeZone, this.timeframe),
      },
      localization: {
        timeFormatter: (time: Time) =>
          typeof time === 'number'
            ? formatEpoch(time * 1000, this.timeZone, this.timeframe)
            : String(time),
      },
    });
  }

  setDailyLevels(
    levelsByDate: Map<string, KeyLevel[]>,
    visible: boolean,
    includeMultiAssetText = false,
  ): void {
    this.levelsByDate = levelsByDate;
    this.levelsVisible = visible;
    this.levelsMultiAssetText = includeMultiAssetText;
    if (visible) {
      this.levelSegmentsSignature = '';
    }
    this.recomputeDayLevelSegments();
  }

  setHeatmapConfig(opts: Partial<HeatmapOverlayOptions>): void {
    const next = { ...this.heatmapOpts, ...opts };
    const needRefetch =
      next.enabled !== this.heatmapOpts.enabled || next.dte !== this.heatmapOpts.dte;
    this.heatmapOpts = next;
    if (!next.enabled) {
      this.clearHeatmapPrimitive();
      this.renderLegend();
      return;
    }
    if (needRefetch) {
      const hmTicker = symbolToHeatmapTicker(this.activeSymbol);
      if (hmTicker) {
        void this.ensureOpeningDealerGexLoaded(hmTicker);
      }
      this.scheduleHeatmapRefresh(true);
    } else {
      this.renderHeatmapFromCacheOrFetch();
    }
  }

  setSmcOptions(opts: SmcOptions): void {
    const prevColoring = this.smcOptions.enabled && this.smcOptions.colorCandles;
    const prevStyle = this.smcOptions.style;
    const prevBull = this.smcOptions.swingBullColor;
    const prevBear = this.smcOptions.swingBearColor;
    this.smcOptions = { ...opts };
    const nextColoring = this.smcOptions.enabled && this.smcOptions.colorCandles;

    const needCandleRefresh =
      prevColoring !== nextColoring ||
      (nextColoring &&
        (prevStyle !== this.smcOptions.style ||
          prevBull !== this.smcOptions.swingBullColor ||
          prevBear !== this.smcOptions.swingBearColor ||
          this.smcOptions.swingsLength !== opts.swingsLength));

    if (
      this.smcOptions.enabled &&
      (this.smcOptions.showWeeklyHL ||
        this.smcOptions.showMonthlyHL ||
        this.smcOptions.fvgTimeframe === '1D' ||
        this.smcOptions.fvgTimeframe === '1W' ||
        this.smcOptions.fvgTimeframe === '1M') &&
      this.dailyLoadedForSymbol !== this.activeSymbol &&
      !this.isLoadingDaily
    ) {
      void this.loadDailyBarsForActiveSymbol();
    }

    this.recomputeSmc(needCandleRefresh || nextColoring);
  }

  setVrvpOptions(opts: VrvpOptions): void {
    this.vrvpOptions = { ...opts };
    this.recomputeVrvp(undefined, true);
  }

  setFlowPulseOptions(opts: FlowPulseUiOptions): void {
    this.flowPulseOptions = { ...opts };
    this.refreshFlowPulse();
  }

  setFlowPulseMarkers(markers: readonly FlowPulseEvent[]): void {
    this.flowPulseMarkers = [...markers];
    this.refreshFlowPulse();
  }

  getDisplayBars(): readonly CandleBar[] {
    return this.displayBars;
  }

  focusTimestamp(timeSec: number): void {
    if (this.displayBars.length === 0) return;
    const idx = findClosestBarIndex(this.displayBars, timeSec);
    if (idx < 0) return;
    const ts = this.chart.timeScale();
    const cur = ts.getVisibleLogicalRange();
    const span = cur ? Math.max(24, cur.to - cur.from) : 80;
    const half = span * 0.5;
    this.isAtRightEdge = idx + half >= this.displayBars.length - 1;
    this.runProgrammaticScroll(() => {
      ts.setVisibleLogicalRange({
        from: Math.max(-5, idx - half),
        to: idx + half,
      });
    });
    this.syncFloatingResetButtons();
    this.updateActiveVisibleDate();
    this.scheduleAuxAxisRender();
  }

  private refreshFlowPulse(): void {
    if (!this.flowPulseOptions.enabled || this.displayBars.length === 0) {
      this.flowPulsePrimitive.clear();
      return;
    }
    this.flowPulsePrimitive.setData(this.flowPulseMarkers, this.displayBars, this.flowPulseOptions);
  }

  private recomputeVrvp(logicalRange?: LogicalRange | null, force = false): void {
    const volMode = this.getEffectiveVolumeMode();
    if (!this.vrvpOptions.enabled || this.displayBars.length === 0 || volMode === 'none') {
      if (this.vrvpRangeKey !== '' || force) {
        this.vrvpRangeKey = '';
        this.vrvpPrimitive.clear();
      }
      return;
    }

    const range = logicalRange ?? this.chart.timeScale().getVisibleLogicalRange();
    const maxIdx = this.displayBars.length - 1;
    const startIdx = range
      ? Math.max(0, Math.min(maxIdx, Math.floor(range.from)))
      : 0;
    const endIdx = range
      ? Math.max(startIdx, Math.min(maxIdx, Math.ceil(range.to)))
      : maxIdx;

    const key = `${startIdx}:${endIdx}:${this.displayBars.length}:${volMode}`;
    if (!force && key === this.vrvpRangeKey) return;
    this.vrvpRangeKey = key;

    const result = computeVrvp(this.displayBars, startIdx, endIdx, volMode, this.vrvpOptions);
    this.vrvpPrimitive.setData(result, this.vrvpOptions);
  }

  private recomputeSmc(refreshCandles = false): void {
    if (!this.smcOptions.enabled || this.displayBars.length === 0) {
      this.smcResult = null;
      this.smcPrimitive.clear();
      if (refreshCandles && this.displayBars.length > 0) {
        this.candleSeries.setData(this.displayBars.map((b, idx) => this.toCandlePoint(b, idx)));
      }
      return;
    }
    const dailySource =
      this.dailyLoadedForSymbol === this.activeSymbol && this.barsDailyCache.length > 0
        ? this.getEffectiveDailyBars()
        : undefined;
    this.smcResult = computeSmc(this.displayBars, this.smcOptions, this.timeframe, dailySource);
    this.smcPrimitive.setData(this.smcResult, this.displayBars.length);
    if (refreshCandles) {
      this.candleSeries.setData(this.displayBars.map((b, idx) => this.toCandlePoint(b, idx)));
    }
  }

  ingestLiveHeatmapBuckets(ticker: HeatmapTicker, incoming: readonly HeatmapBucketRecord[]): void {
    if (incoming.length === 0) return;
    const nowMs = Date.now();
    const clk = getLiveHeatmapClockState(nowMs);
    let maxIncomingSec = 0;
    for (const b of incoming) {
      if (b.timeSec > maxIncomingSec) maxIncomingSec = b.timeSec;
    }

    // Update all cached entries for this ticker
    for (const [key, entry] of this.heatmapCache.entries()) {
      if (!key.startsWith(`${ticker}|`)) continue;
      const dteKey = (key.split('|')[2] ?? '0') as HeatmapDteFilter;
      const merged = mergeHeatmapBuckets(entry.buckets, incoming, dteKey);
      entry.buckets = merged.buckets;
      entry.fetchedAtMs = nowMs;
      if (clk.inLiveWindow && maxIncomingSec > 0) {
        entry.syncedSlotSec = Math.max(entry.syncedSlotSec, maxIncomingSec);
      }
      if (merged.maxTimeSec !== null && merged.maxTimeSec > entry.toSec) {
        entry.toSec = merged.maxTimeSec;
      }
      for (const b of incoming) {
        if (!matchesHeatmapDteFilter(b.dteTd, dteKey)) continue;
        if (b.timeSec < entry.fromSec) entry.fromSec = b.timeSec;
      }
    }
    if (this.heatmapOpts.enabled && symbolToHeatmapTicker(this.activeSymbol) === ticker) {
      if (!isHigherTimeframe(this.timeframe) && this.displayBars.length > 0) {
        const preferInterval: HeatmapIntervalSec = this.timeframe === '1m' ? 60 : 300;
        const cacheKey = `${ticker}|${preferInterval}|${this.heatmapOpts.dte}`;
        const cached = this.heatmapCache.get(cacheKey);
        if (cached) {
          this.applyHeatmapBucketsToPrimitive(ticker, cached.buckets);
          return;
        }
      }
      this.renderHeatmapFromCacheOrFetch();
    }
  }

  invalidateHeatmapCache(ticker?: HeatmapTicker): void {
    if (ticker) {
      const prefix = `${ticker}|`;
      for (const key of Array.from(this.heatmapCache.keys())) {
        if (key.startsWith(prefix)) {
          this.heatmapCache.delete(key);
        }
      }
      this.openingGexLoadedTickers.delete(ticker);
      this.lastOpeningGexCheckAtMs.delete(ticker);
      if (symbolToHeatmapTicker(this.activeSymbol) === ticker) {
        void this.ensureOpeningDealerGexLoaded(ticker, true);
        if (this.heatmapOpts.enabled) {
          this.scheduleHeatmapRefresh(true);
        }
      }
      return;
    }

    this.heatmapCache.clear();
    this.openingGexLoadedTickers.clear();
    this.lastOpeningGexCheckAtMs.clear();
    const hmTicker = symbolToHeatmapTicker(this.activeSymbol);
    if (hmTicker) {
      void this.ensureOpeningDealerGexLoaded(hmTicker, true);
    }
    if (this.heatmapOpts.enabled) {
      this.scheduleHeatmapRefresh(true);
    }
  }

  refreshHeatmapIfStale(force = false): void {
    if (!this.heatmapOpts.enabled || isHigherTimeframe(this.timeframe) || this.displayBars.length === 0) {
      return;
    }
    const hmTicker = symbolToHeatmapTicker(this.activeSymbol);
    if (!hmTicker) return;

    const nowMs = Date.now();
    const clk = getLiveHeatmapClockState(nowMs);
    if (clk.isTradingDay && clk.mins >= 9 * 60 + 32) {
      const todayRec = this.openingGexByKey.get(`${hmTicker}|${clk.dateStr}`);
      const needsOpen = !todayRec;
      const needsClose = clk.mins >= 16 * 60 + 1 && todayRec?.closeTotalGexUsd == null;
      if (
        (needsOpen || needsClose) &&
        (force || nowMs - (this.lastOpeningGexCheckAtMs.get(hmTicker) ?? 0) >= 60_000)
      ) {
        this.lastOpeningGexCheckAtMs.set(hmTicker, nowMs);
        void this.ensureOpeningDealerGexLoaded(hmTicker, true);
      }
    }

    this.renderHeatmapFromCacheOrFetch({ forceTail: force, skipRenderOnHit: true });
  }

  getActiveReferenceDate(): string | null {
    const activeCrosshairTime = !this.isDraggingChart ? this.crosshairTimeSec : null;
    if (activeCrosshairTime !== null) {
      return isHigherTimeframe(this.timeframe)
        ? getEtCalendarDateKey(activeCrosshairTime)
        : getTradingDayKey(activeCrosshairTime);
    }
    return this.activeVisibleDate ?? this.latestLive?.liveTradingDate ?? null;
  }

  ingestOpeningDealerGex(record: OpeningDealerGexRecord): void {
    this.openingGexByKey.set(`${record.ticker}|${record.sessionDate}`, record);
    this.renderLegend();
  }

  private async ensureOpeningDealerGexLoaded(
    ticker: HeatmapTicker,
    force = false,
  ): Promise<void> {
    if (!force && (this.openingGexLoadedTickers.has(ticker) || this.openingGexInFlight.has(ticker))) {
      return;
    }
    this.openingGexInFlight.add(ticker);
    try {
      const res = await fetch(`/api/heatmap/opening-gex?ticker=${encodeURIComponent(ticker)}`);
      if (!res.ok) return;
      const data = (await res.json()) as OpeningDealerGexListResponse;
      for (const r of data.records ?? []) {
        this.openingGexByKey.set(`${r.ticker}|${r.sessionDate}`, r);
      }
      this.openingGexLoadedTickers.add(ticker);
      if (symbolToHeatmapTicker(this.activeSymbol) === ticker) {
        this.renderLegend();
      }
    } catch (err) {
      console.warn('[opening-gex:load]', err);
    } finally {
      this.openingGexInFlight.delete(ticker);
    }
  }

  private clearHeatmapPrimitive(): void {
    this.renderedHeatmapBuckets = [];
    this.heatmapPrimitive.setData({
      visible: false,
      showCallouts: false,
      buckets: [],
      candleTimesSec: [],
      timeframeSec: 300,
      strikeStep: 5,
      opacity: this.heatmapOpts.opacity,
      dayP50AbsGex: 1,
      dayP90AbsGex: 1,
      autoscaleRange: null,
      hoveredBucketTimeSec: null,
    });
  }

  private getHeatmapStrikeStep(ticker: HeatmapTicker): number {
    if (ticker === 'SPX') return 5;
    if (ticker === 'SPY' || ticker === 'QQQ') return 1;
    // Single stock: price-tiered best guess so the heat bands have a sensible height.
    const px = this.displayBars[this.displayBars.length - 1]?.close ?? 100;
    if (px < 25) return 0.5;
    if (px < 100) return 1;
    if (px < 200) return 2.5;
    return 5;
  }

  private getHoveredHeatmapBucketSec(): number | null {
    if (this.renderedHeatmapBuckets.length === 0) return null;
    const bar = this.hoveredBar ?? this.displayBars[this.displayBars.length - 1] ?? null;
    const targetSec = bar?.time ?? null;
    if (targetSec === null) return null;
    const dur = Math.max(60, this.heatmapActiveBucketDurSec);
    const cand = Math.floor(targetSec / dur) * dur;
    for (let i = this.renderedHeatmapBuckets.length - 1; i >= 0; i--) {
      if (this.renderedHeatmapBuckets[i]!.timeSec <= cand) {
        return this.renderedHeatmapBuckets[i]!.timeSec;
      }
    }
    return this.renderedHeatmapBuckets[0]!.timeSec;
  }

  private syncHeatmapHoverOnly(): void {
    if (!this.heatmapOpts.enabled || this.renderedHeatmapBuckets.length === 0) return;
    this.heatmapPrimitive.setHoveredBucket(this.getHoveredHeatmapBucketSec());
  }

  private scheduleHeatmapRefresh(immediate = false): void {
    if (this.heatmapFetchTimer !== null) {
      window.clearTimeout(this.heatmapFetchTimer);
      this.heatmapFetchTimer = null;
    }
    if (!this.heatmapOpts.enabled || isHigherTimeframe(this.timeframe) || this.displayBars.length === 0) {
      this.clearHeatmapPrimitive();
      return;
    }
    if (!symbolToHeatmapTicker(this.activeSymbol)) {
      this.clearHeatmapPrimitive();
      return;
    }
    if (immediate) {
      this.renderHeatmapFromCacheOrFetch();
      return;
    }
    this.heatmapFetchTimer = window.setTimeout(() => {
      this.heatmapFetchTimer = null;
      this.renderHeatmapFromCacheOrFetch();
    }, 90);
  }

  private renderHeatmapFromCacheOrFetch(opts?: {
    forceTail?: boolean;
    skipRenderOnHit?: boolean;
  }): void {
    const hmTicker = symbolToHeatmapTicker(this.activeSymbol);
    if (!this.heatmapOpts.enabled || !hmTicker || isHigherTimeframe(this.timeframe) || this.displayBars.length === 0) {
      this.clearHeatmapPrimitive();
      this.renderLegend();
      return;
    }
    const preferInterval: HeatmapIntervalSec = this.timeframe === '1m' ? 60 : 300;
    const cacheKey = `${hmTicker}|${preferInterval}|${this.heatmapOpts.dte}`;
    const minT = this.displayBars[0]!.time - 86400;
    const latestBarSec = this.displayBars[this.displayBars.length - 1]!.time;
    const maxT = latestBarSec + 3600;
    const nowMs = Date.now();

    const cached = this.heatmapCache.get(cacheKey);
    const action = !cached
      ? 'fetch-full'
      : evaluateHeatmapCacheFreshness({
          cachedFromSec: cached.fromSec,
          cachedToSec: cached.toSec,
          cachedSyncedSlotSec: cached.syncedSlotSec,
          cachedFetchedAtMs: cached.fetchedAtMs,
          minT,
          latestBarSec,
          nowMs,
          forceTail: opts?.forceTail,
        });

    if (action === 'fresh') {
      if (!opts?.skipRenderOnHit && cached) {
        this.applyHeatmapBucketsToPrimitive(hmTicker, cached.buckets);
      }
      return;
    }

    if (opts?.skipRenderOnHit && !opts?.forceTail && this.heatmapInFlightKeys.has(cacheKey)) {
      return;
    }

    if (action === 'fetch-tail' && cached && !opts?.skipRenderOnHit) {
      this.applyHeatmapBucketsToPrimitive(hmTicker, cached.buckets);
    }

    const fetchFrom =
      action === 'fetch-tail' && cached ? Math.max(minT, cached.toSec - 600) : minT;
    const fetchTo = maxT;
    const reqId = action === 'fetch-full' ? ++this.heatmapReqSeq : this.heatmapReqSeq;
    const inFlightToken = ++this.heatmapInFlightTokenSeq;
    this.heatmapInFlightKeys.add(cacheKey);
    this.heatmapInFlightTokenByKey.set(cacheKey, inFlightToken);
    const reqSym = this.activeSymbol;
    const reqDte = this.heatmapOpts.dte;
    void (async () => {
      try {
        const res = await fetch(
          `/api/heatmap/range?ticker=${encodeURIComponent(hmTicker)}&fromSec=${fetchFrom}&toSec=${fetchTo}&dte=${encodeURIComponent(reqDte)}&preferInterval=${preferInterval}`,
        );
        if (!res.ok) return;
        const payload = (await res.json()) as HeatmapRangeResponse;
        const curInterval: HeatmapIntervalSec = this.timeframe === '1m' ? 60 : 300;
        if (
          this.heatmapReqSeq !== reqId ||
          this.activeSymbol !== reqSym ||
          !this.heatmapOpts.enabled ||
          this.heatmapOpts.dte !== reqDte ||
          isHigherTimeframe(this.timeframe) ||
          curInterval !== preferInterval
        ) {
          return;
        }
        const fetchDoneMs = Date.now();
        let maxReturnedSec: number | null = null;
        for (const b of payload.buckets) {
          if (maxReturnedSec === null || b.timeSec > maxReturnedSec) {
            maxReturnedSec = b.timeSec;
          }
        }
        const bucketDur = payload.intervalSec || 300;
        const effectiveToSec = computeEffectiveHeatmapLoadedToSec(
          fetchTo,
          fetchDoneMs,
          maxReturnedSec,
          bucketDur,
        );
        const clk = getLiveHeatmapClockState(fetchDoneMs);
        const syncedSlotSec =
          clk.inLiveWindow &&
          clk.liveSlotSec !== null &&
          maxReturnedSec !== null &&
          maxReturnedSec >= clk.liveSlotSec
            ? clk.liveSlotSec
            : 0;

        const prev = this.heatmapCache.get(cacheKey);
        if (action === 'fetch-tail' && prev) {
          const merged = mergeHeatmapBuckets(prev.buckets, payload.buckets, reqDte);
          prev.buckets = merged.buckets;
          prev.toSec = Math.max(prev.toSec, effectiveToSec);
          prev.requestedToSec = Math.max(prev.requestedToSec, fetchTo);
          prev.syncedSlotSec = Math.max(prev.syncedSlotSec, syncedSlotSec);
          prev.fetchedAtMs = fetchDoneMs;
          if (merged.changed || !opts?.skipRenderOnHit) {
            this.applyHeatmapBucketsToPrimitive(hmTicker, merged.buckets);
          }
        } else {
          this.heatmapCache.set(cacheKey, {
            fromSec: fetchFrom,
            toSec: effectiveToSec,
            requestedToSec: fetchTo,
            syncedSlotSec,
            fetchedAtMs: fetchDoneMs,
            buckets: payload.buckets,
          });
          this.applyHeatmapBucketsToPrimitive(hmTicker, payload.buckets);
        }
      } catch (err) {
        console.warn('[heatmap:range]', err);
      } finally {
        if (this.heatmapInFlightTokenByKey.get(cacheKey) === inFlightToken) {
          this.heatmapInFlightKeys.delete(cacheKey);
          this.heatmapInFlightTokenByKey.delete(cacheKey);
        }
      }
    })();
  }

  private applyHeatmapBucketsToPrimitive(
    hmTicker: HeatmapTicker,
    rawRecords: readonly HeatmapBucketRecord[],
  ): void {
    if (!this.heatmapOpts.enabled || isHigherTimeframe(this.timeframe) || this.displayBars.length === 0) {
      this.clearHeatmapPrimitive();
      return;
    }

    const tfSec = TIMEFRAME_SECONDS[this.timeframe] ?? 300;
    const firstRecordInterval = rawRecords[0]?.intervalSec ?? 300;
    const targetDurSec = Math.max(firstRecordInterval, tfSec > 300 ? tfSec : firstRecordInterval);
    this.heatmapActiveBucketDurSec = targetDurSec;

    // Group raw expiration rows into target time buckets (takes latest snapshot per candle bucket if aggregated to 10m/15m/1h)
    const byTargetTime = new Map<
      number,
      { spotUsd: number | null; sessionDate: string; latestRawTime: number; strikes: Map<number, number> }
    >();

    for (const rec of rawRecords) {
      const targetTime = targetDurSec > rec.intervalSec ? Math.floor(rec.timeSec / targetDurSec) * targetDurSec : rec.timeSec;
      let grp = byTargetTime.get(targetTime);
      if (!grp) {
        grp = {
          spotUsd: rec.spotUsd,
          sessionDate: rec.sessionDate,
          latestRawTime: rec.timeSec,
          strikes: new Map<number, number>(),
        };
        byTargetTime.set(targetTime, grp);
      } else if (targetDurSec > rec.intervalSec && rec.timeSec > grp.latestRawTime) {
        // Newer 5m snapshot replaces older 5m snapshot inside the same 10m/15m/1h candle
        grp.latestRawTime = rec.timeSec;
        grp.spotUsd = rec.spotUsd ?? grp.spotUsd;
        grp.strikes.clear();
      } else if (targetDurSec > rec.intervalSec && rec.timeSec < grp.latestRawTime) {
        continue;
      }
      for (const c of rec.cells) {
        grp.strikes.set(c.strike, (grp.strikes.get(c.strike) ?? 0) + c.gex);
      }
    }

    const isEsFuture = this.activeSymbol === 'US.ESmain';
    const topN = this.heatmapOpts.topPerSide;
    const signMode = this.heatmapOpts.sign;
    const absVals: number[] = [];
    const renderedBuckets: RenderedHeatmapBucket[] = [];

    const sortedTimes = Array.from(byTargetTime.keys()).sort((a, b) => a - b);
    for (const tSec of sortedTimes) {
      const grp = byTargetTime.get(tSec)!;
      const basisOffset = isEsFuture ? this.resolveMappingForDate(grp.sessionDate).basis ?? 0 : 0;

      const posList: Array<{ strike: number; gex: number }> = [];
      const negList: Array<{ strike: number; gex: number }> = [];
      for (const [strike, gex] of grp.strikes.entries()) {
        if (gex === 0) continue;
        const mappedStrike = isEsFuture ? roundEsTick(strike + basisOffset) : strike;
        if (gex > 0) posList.push({ strike: mappedStrike, gex });
        else negList.push({ strike: mappedStrike, gex });
      }
      posList.sort((a, b) => b.gex - a.gex);
      negList.sort((a, b) => a.gex - b.gex);

      const keptPos = posList.slice(0, topN);
      const keptNeg = negList.slice(0, topN);
      const cells =
        signMode === 'pos'
          ? keptPos
          : signMode === 'neg'
            ? keptNeg
            : [...keptPos, ...keptNeg];

      for (const c of cells) absVals.push(Math.abs(c.gex));
      cells.sort((a, b) => b.strike - a.strike);

      renderedBuckets.push({
        timeSec: tSec,
        durationSec: targetDurSec,
        spotUsd: grp.spotUsd,
        cells,
      });
    }

    absVals.sort((a, b) => a - b);
    const p50 = absVals.length > 0 ? Math.max(1, absVals[Math.floor(absVals.length * 0.5)]!) : 1;
    const p90 = absVals.length > 0 ? Math.max(p50, absVals[Math.floor(absVals.length * 0.9)]!) : 1;

    this.renderedHeatmapBuckets = renderedBuckets;
    this.heatmapPrimitive.setData({
      visible: true,
      showCallouts: true,
      buckets: renderedBuckets,
      candleTimesSec: this.displayBars.map((b) => b.time),
      timeframeSec: tfSec,
      strikeStep: this.getHeatmapStrikeStep(hmTicker),
      opacity: this.heatmapOpts.opacity,
      dayP50AbsGex: p50,
      dayP90AbsGex: p90,
      autoscaleRange: null,
      hoveredBucketTimeSec: this.getHoveredHeatmapBucketSec(),
    });
    window.requestAnimationFrame(() => this.heatmapPrimitive.refresh());
    this.renderLegend();
    this.triggerHeatmapViewportGapCheck(false);
  }

  private checkVisibleHeatmapGaps(): void {
    if (
      !this.heatmapGapHandler ||
      !this.heatmapOpts.enabled ||
      isHigherTimeframe(this.timeframe) ||
      this.displayBars.length === 0 ||
      !this.hasFittedOnce ||
      this.isLoadingHistory ||
      this.pendingSymbolView !== null
    ) {
      return;
    }
    const hmTicker = symbolToHeatmapTicker(this.activeSymbol);
    if (!hmTicker) return;

    const preferInterval: HeatmapIntervalSec = this.timeframe === '1m' ? 60 : 300;
    const cacheKey = `${hmTicker}|${preferInterval}|${this.heatmapOpts.dte}`;
    const minT = this.displayBars[0]!.time - 86400;
    const maxT = this.displayBars[this.displayBars.length - 1]!.time + 3600;
    const cached = this.heatmapCache.get(cacheKey);
    if (!cached || cached.fromSec > minT || cached.requestedToSec < maxT - 3600) return;

    const logicalRange = this.chart.timeScale().getVisibleLogicalRange();
    if (!logicalRange) return;

    const fromIdx = Math.max(0, Math.floor(logicalRange.from));
    const toIdx = Math.min(this.displayBars.length - 1, Math.ceil(logicalRange.to));
    if (fromIdx > toIdx) return;

    // Leave the current and just-closed 5m buckets to the 1-credit live /snapshot poller
    const maxEligibleBucketSec = Math.floor(Date.now() / 1000 / 300) * 300 - 600;
    const tfSec = TIMEFRAME_SECONDS[this.timeframe] ?? 300;
    const stepSpan = Math.max(60, tfSec);

    const expectedByDate = new Map<string, Set<number>>();
    for (let i = fromIdx; i <= toIdx; i++) {
      const bar = this.displayBars[i]!;
      const startB = Math.floor(bar.time / 300) * 300;
      const endB = bar.time + stepSpan;
      for (let b = startB; b < endB; b += 300) {
        if (b > maxEligibleBucketSec) continue;
        const info = getEtBucketInfo(b);
        if (!info.isRth || info.dateStr < '2026-08-31') continue;
        let set = expectedByDate.get(info.dateStr);
        if (!set) {
          set = new Set<number>();
          expectedByDate.set(info.dateStr, set);
        }
        set.add(b);
      }
    }
    if (expectedByDate.size === 0) return;

    const existingByExp = new Map<string, Set<number>>();
    for (const rec of cached.buckets) {
      let set = existingByExp.get(rec.expiration);
      if (!set) {
        set = new Set<number>();
        existingByExp.set(rec.expiration, set);
      }
      set.add(Math.floor(rec.timeSec / 300) * 300);
    }

    const datesDesc = Array.from(expectedByDate.keys())
      .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
      .slice(0, 3);

    const nearestFridayIso = (day: string): string => {
      const [y, m, d] = day.split('-').map(Number);
      if (!y || !m || !d) return day;
      const dt = new Date(Date.UTC(y, m - 1, d));
      const add = (5 - dt.getUTCDay() + 7) % 7;
      dt.setUTCDate(dt.getUTCDate() + add);
      return dt.toISOString().slice(0, 10);
    };

    const tasks: HeatmapViewportGapTask[] = [];
    for (const day of datesDesc) {
      const dayBuckets = Array.from(expectedByDate.get(day)!).sort((a, b) => a - b);
      const expirations = isStockSymbol(this.activeSymbol)
        ? [nearestFridayIso(day)]
        : this.heatmapOpts.dte === '0'
          ? [day]
          : this.heatmapOpts.dte === '1'
            ? [addUsTradingDays(day, 1)]
            : this.heatmapOpts.dte === '2'
              ? [addUsTradingDays(day, 2)]
              : [day, addUsTradingDays(day, 1), addUsTradingDays(day, 2)];

      for (const expiration of expirations) {
        const expSet = existingByExp.get(expiration);
        const missing = dayBuckets.filter((b) => !expSet?.has(b));
        if (missing.length === 0) continue;

        let winStartSec = missing[0]!;
        let winEndSec = missing[0]!;
        let winBuckets: number[] = [missing[0]!];

        const flushWindow = () => {
          tasks.push({
            ticker: hmTicker,
            expiration,
            fromIso: new Date(winStartSec * 1000).toISOString(),
            toIso: new Date((winEndSec + 300) * 1000).toISOString(),
            winStart: day,
            winEnd: day,
            bucketSecs: winBuckets,
          });
        };

        for (let k = 1; k < missing.length; k++) {
          const cur = missing[k]!;
          if (cur - winEndSec <= 1800) {
            winEndSec = cur;
            winBuckets.push(cur);
          } else {
            flushWindow();
            winStartSec = cur;
            winEndSec = cur;
            winBuckets = [cur];
          }
        }
        flushWindow();
      }
    }

    if (tasks.length > 0) {
      this.heatmapGapHandler({
        ticker: hmTicker,
        dte: this.heatmapOpts.dte,
        tasks,
      });
    }
  }

  applySnapshot(snap: DashboardSnapshot): void {
    if (snap.activeSymbol && snap.activeSymbol !== this.activeSymbol) {
      return;
    }
    if (this.liveTickFlushTimer !== null) {
      window.clearTimeout(this.liveTickFlushTimer);
      this.liveTickFlushTimer = null;
    }
    this.pendingLiveBar1m = null;
    this.pendingLiveUiOnly = false;
    this.dailyMappings = { ...this.dailyMappings, ...snap.dailyMappings };
    this.latestLive = snap.live;

    if (snap.bars.length > 0) {
      const incomingFirstTime = snap.bars[0]!.time;
      const incomingLast = snap.bars[snap.bars.length - 1]!;
      const existingLast = this.bars1mCache[this.bars1mCache.length - 1] ?? null;
      const existingVolByTime = new Map<number, number>();
      if (this.activeSymbol === 'US..SPX' || this.activeSymbol === 'US..NDX') {
        for (const b of this.bars1mCache) {
          if (!b.synthetic && (b.volume ?? 0) > 0) {
            existingVolByTime.set(b.time, b.volume);
          }
        }
      }
      const preservedOlder = this.bars1mCache.filter((b) => b.time < incomingFirstTime);
      const nextBars = [
        ...preservedOlder,
        ...snap.bars.map((b) => {
          if (!b.synthetic && (b.volume ?? 0) === 0) {
            const cachedVol = existingVolByTime.get(b.time);
            if (cachedVol && cachedVol > 0) {
              return { ...b, volume: cachedVol };
            }
          }
          return b;
        }),
      ];
      if (existingLast) {
        const currentMinuteSec = Math.floor(Date.now() / 60_000) * 60;
        const hasFreshLiveTick = Date.now() - this.lastExternalTickAtMs < 10_000;
        if (existingLast.time === incomingLast.time && incomingLast.time >= currentMinuteSec) {
          nextBars[nextBars.length - 1] = {
            ...incomingLast,
            high: Math.max(incomingLast.high, existingLast.high),
            low: Math.min(incomingLast.low, existingLast.low),
            close: hasFreshLiveTick ? existingLast.close : incomingLast.close,
            volume: Math.max(incomingLast.volume, existingLast.volume),
            ...(existingLast.volEtf !== undefined || incomingLast.volEtf !== undefined
              ? { volEtf: Math.max(incomingLast.volEtf ?? 0, existingLast.volEtf ?? 0) }
              : {}),
          };
        } else if (existingLast.time > incomingLast.time && existingLast.time - incomingLast.time <= 180) {
          const newerTail = this.bars1mCache.filter(
            (b) => b.time > incomingLast.time && b.time - incomingLast.time <= 180,
          );
          nextBars.push(...newerTail);
        }
      }
      this.bars1mCache = nextBars;

      if (isHigherTimeframe(this.timeframe)) {
        if (this.dailyLoadedForSymbol !== this.activeSymbol) {
          void this.loadDailyBarsForActiveSymbol();
        } else {
          const prevRange = this.hasFittedOnce
            ? this.chart.timeScale().getVisibleLogicalRange()
            : null;
          const wasAtRightEdge = this.isAtRightEdge;
          const prevDisplayLen = this.displayBars.length;
          this.rebuildDisplaySeries();
          if (this.pendingSymbolView && this.displayBars.length > 0) {
            this.applySavedTimeViewport(this.pendingSymbolView);
            this.pendingSymbolView = null;
            this.hasFittedOnce = true;
          } else if (prevRange && this.displayBars.length > 0) {
            this.shiftVisibleRangeBy(
              prevRange,
              wasAtRightEdge ? this.displayBars.length - prevDisplayLen : 0,
            );
          }
        }
      } else {
        const prevRange = this.hasFittedOnce
          ? this.chart.timeScale().getVisibleLogicalRange()
          : null;
        const wasAtRightEdge = this.isAtRightEdge;
        const prevDisplay = this.displayBars;
        const prevLastBar = prevDisplay[prevDisplay.length - 1] ?? null;
        const prevLastIdx = prevDisplay.length - 1;

        this.rebuildDisplaySeries();

        if (this.pendingSymbolView && this.displayBars.length > 0) {
          this.applySavedTimeViewport(this.pendingSymbolView);
          this.hasFittedOnce = true;
          const earliest1mSec = this.bars1mCache[0]?.time ?? Infinity;
          if (this.hasMoreHistory && this.pendingSymbolView.fromTime < earliest1mSec) {
            void this.fetchHistoryUntilPendingViewReached();
          } else {
            this.pendingSymbolView = null;
          }
        } else if (!this.hasFittedOnce) {
          this.isAtRightEdge = true;
          this.scrollToInitialRange();
          this.hasFittedOnce = true;
        } else if (prevRange && prevLastBar) {
          const newIdxOfPrevLast = this.displayBars.findIndex((b) => b.time === prevLastBar.time);
          if (newIdxOfPrevLast >= 0) {
            const leftShift = newIdxOfPrevLast - prevLastIdx;
            const addedRight = this.displayBars.length - 1 - newIdxOfPrevLast;
            const totalShift = wasAtRightEdge ? leftShift + addedRight : leftShift;
            this.shiftVisibleRangeBy(prevRange, totalShift);
          } else {
            this.shiftVisibleRangeBy(prevRange, 0);
          }
        } else if (prevRange) {
          this.shiftVisibleRangeBy(prevRange, 0);
        }
      }
    }

    this.renderLegend();
    this.updateDocumentTitle();
    this.mappingsUpdatedHandler?.();
    this.scheduleAuxAxisRender();
    this.triggerStraddleViewportGapCheck(false);
  }

  applyTick(tick: TickEvent): void {
    if (tick.activeSymbol && tick.activeSymbol !== this.activeSymbol) {
      return;
    }
    this.dailyMappings = { ...this.dailyMappings, ...tick.dailyMappings };
    this.latestLive = tick.live;
    if (tick.lastBar) {
      this.upsert1mBar(tick.lastBar);
    }
    this.renderLegend();
    this.updateDocumentTitle();
    this.scheduleAuxAxisRender();
  }

  /**
   * Applies a direct live trade/index tick from Yehangshe/Futu WebSocket
   * into the active chart's 1m cache, Legend, and dual price axes with zero server round-trips.
   */
  applyLiveExternalTick(tick: {
    symbol: ChartSymbol;
    price: number;
    size: number;
    timeMs: number;
    volumeOnly?: boolean;
  }): void {
    const activeIsStock = isStockSymbol(this.activeSymbol);
    if (activeIsStock) {
      if (tick.symbol !== this.activeSymbol) return;
    } else if (isStockSymbol(tick.symbol)) {
      return;
    }
    const minuteSec = Math.floor(tick.timeMs / 60_000) * 60;
    const isRth = isRegularTradingHourBar(minuteSec);

    if (tick.volumeOnly) {
      if (tick.symbol !== this.activeSymbol) return;
      const isIndex = this.activeSymbol === 'US..SPX' || this.activeSymbol === 'US..NDX';
      if (isIndex && !isRth) return;
      const nativeSize = Number.isFinite(tick.size) && tick.size > 0 ? tick.size : 0;
      if (nativeSize <= 0) return;
      const last = this.bars1mCache[this.bars1mCache.length - 1];
      let nextLiveBar: CandleBar | null = null;
      if (last && last.time === minuteSec) {
        nextLiveBar = {
          ...last,
          volume: (last.volume ?? 0) + nativeSize,
        };
      } else if ((!last || minuteSec > last.time) && Number.isFinite(tick.price) && tick.price > 0) {
        nextLiveBar = {
          time: minuteSec,
          open: tick.price,
          high: tick.price,
          low: tick.price,
          close: tick.price,
          volume: nativeSize,
          volFuture: 0,
          volEtf: 0,
          source: 'spx',
          synthetic: false,
        };
      }
      if (nextLiveBar) {
        this.scheduleLiveTickFlush(nextLiveBar);
      }
      return;
    }

    if (!Number.isFinite(tick.price) || tick.price <= 0) return;
    this.lastExternalTickAtMs = Date.now();

    const mapping = this.resolveMappingForDate(getTradingDayKey(minuteSec));

    if (this.latestLive) {
      if (activeIsStock) {
        this.latestLive.spyPrice = tick.price;
        this.latestLive.spxDataTimeMs = tick.timeMs;
        if (this.latestLive.spyPrevClose && this.latestLive.spyPrevClose > 0) {
          this.latestLive.spyChangeVal = +(tick.price - this.latestLive.spyPrevClose).toFixed(4);
          this.latestLive.spyChangeRate = +(
            (this.latestLive.spyChangeVal / this.latestLive.spyPrevClose) *
            100
          ).toFixed(4);
        }
      } else if (
        (tick.symbol === 'US..SPX' && this.latestLive.family === 'spx') ||
        (tick.symbol === 'US..NDX' && this.latestLive.family === 'ndx')
      ) {
        if (isRth) {
          this.latestLive.spxPrice = tick.price;
          this.latestLive.spxDataTimeMs = tick.timeMs;
          if (this.latestLive.spxPrevClose && this.latestLive.spxPrevClose > 0) {
            this.latestLive.spxChangeVal = +(tick.price - this.latestLive.spxPrevClose).toFixed(2);
            this.latestLive.spxChangeRate = +(
              (this.latestLive.spxChangeVal / this.latestLive.spxPrevClose) *
              100
            ).toFixed(2);
          }
          if (!this.latestLive.esHalted && mapping.basis !== null) {
            const impliedFut = roundEsTick(tick.price + mapping.basis);
            this.latestLive.esImpliedPrice = impliedFut;
            this.latestLive.esPrice = impliedFut;
            if (this.latestLive.esPrevClose && this.latestLive.esPrevClose > 0) {
              this.latestLive.esChangeVal = +(impliedFut - this.latestLive.esPrevClose).toFixed(2);
              this.latestLive.esChangeRate = +(
                (this.latestLive.esChangeVal / this.latestLive.esPrevClose) *
                100
              ).toFixed(2);
            }
          }
        }
      } else if (
        (this.latestLive.family === 'spx' && tick.symbol === 'US.SPY') ||
        (this.latestLive.family === 'ndx' && tick.symbol === 'US.QQQ')
      ) {
        this.latestLive.spyPrice = tick.price;
        if (this.latestLive.spyPrevClose && this.latestLive.spyPrevClose > 0) {
          this.latestLive.spyChangeVal = +(tick.price - this.latestLive.spyPrevClose).toFixed(2);
          this.latestLive.spyChangeRate = +(
            (this.latestLive.spyChangeVal / this.latestLive.spyPrevClose) *
            100
          ).toFixed(2);
        }
        if (!isRth && mapping.ratio !== null && mapping.ratio > 0) {
          const synthIdx = +(tick.price * mapping.ratio).toFixed(2);
          this.latestLive.spxPrice = synthIdx;
          this.latestLive.spxSource = 'spy-synth';
          this.latestLive.spxDataTimeMs = tick.timeMs;
          if (this.latestLive.spxPrevClose && this.latestLive.spxPrevClose > 0) {
            this.latestLive.spxChangeVal = +(synthIdx - this.latestLive.spxPrevClose).toFixed(2);
            this.latestLive.spxChangeRate = +(
              (this.latestLive.spxChangeVal / this.latestLive.spxPrevClose) *
              100
            ).toFixed(2);
          }
          if (mapping.basis !== null) {
            const impliedFut = roundEsTick(synthIdx + mapping.basis);
            this.latestLive.esImpliedPrice = impliedFut;
            if (!this.latestLive.esHalted) {
              this.latestLive.esPrice = impliedFut;
              if (this.latestLive.esPrevClose && this.latestLive.esPrevClose > 0) {
                this.latestLive.esChangeVal = +(impliedFut - this.latestLive.esPrevClose).toFixed(2);
                this.latestLive.esChangeRate = +(
                  (this.latestLive.esChangeVal / this.latestLive.esPrevClose) *
                  100
                ).toFixed(2);
              }
            }
          }
        }
      }
    }

    const last = this.bars1mCache[this.bars1mCache.length - 1];
    let nextLiveBar: CandleBar | null = null;

    if (tick.symbol === this.activeSymbol) {
      const isIndex = this.activeSymbol === 'US..SPX' || this.activeSymbol === 'US..NDX';
      if (isIndex && !isRth) {
        return;
      }
      const targetPrice = tick.price;
      const nativeSize = Number.isFinite(tick.size) && tick.size > 0 ? tick.size : 0;
      if (last && last.time === minuteSec) {
        nextLiveBar = {
          time: minuteSec,
          open: last.open,
          high: Math.max(last.high, targetPrice),
          low: Math.min(last.low, targetPrice),
          close: targetPrice,
          volume: last.volume + nativeSize,
          volFuture: last.volFuture,
          volEtf: last.volEtf,
          source: last.synthetic ? 'spx' : last.source ?? 'spx',
          synthetic: false,
        };
      } else if (!last || minuteSec > last.time) {
        nextLiveBar = {
          time: minuteSec,
          open: targetPrice,
          high: targetPrice,
          low: targetPrice,
          close: targetPrice,
          volume: nativeSize,
          volFuture: 0,
          volEtf: 0,
          source: 'spx',
          synthetic: false,
        };
      }
    } else if (
      (this.activeSymbol === 'US..SPX' && tick.symbol === 'US.SPY') ||
      (this.activeSymbol === 'US..NDX' && tick.symbol === 'US.QQQ')
    ) {
      const spySize = Math.max(0, tick.size);
      const ratio = mapping.ratio;
      if (isRth) {
        // Cash hours: never alter real index price or native volume; only update the pure ETF volume channel.
        if (last && last.time === minuteSec && spySize > 0) {
          nextLiveBar = {
            ...last,
            volEtf: (last.volEtf ?? 0) + spySize,
          };
        }
      } else if (ratio && ratio > 0) {
        // Extended hours: synthetic index price from ETF unless es-synth already owns this minute; pure ETF volume in volEtf.
        const targetPrice = +(tick.price * ratio).toFixed(2);
        if (last && last.time === minuteSec) {
          if (last.synthetic) {
            nextLiveBar = {
              time: minuteSec,
              open: last.open,
              high: Math.max(last.high, targetPrice),
              low: Math.min(last.low, targetPrice),
              close: targetPrice,
              volume: 0,
              volFuture: last.volFuture ?? 0,
              volEtf: (last.volEtf ?? 0) + spySize,
              source: last.source ?? 'spy-synth',
              synthetic: true,
            };
          } else if (spySize > 0) {
            nextLiveBar = {
              ...last,
              volEtf: (last.volEtf ?? 0) + spySize,
            };
          }
        } else if (!last || minuteSec > last.time) {
          nextLiveBar = {
            time: minuteSec,
            open: targetPrice,
            high: targetPrice,
            low: targetPrice,
            close: targetPrice,
            volume: 0,
            volFuture: 0,
            volEtf: spySize,
            source: 'spy-synth',
            synthetic: true,
          };
        }
      }
    } else if (
      (this.activeSymbol === 'US.ESmain' && tick.symbol === 'US..SPX') ||
      (this.activeSymbol === 'US.NQmain' && tick.symbol === 'US..NDX')
    ) {
      if (isRth && mapping.basis !== null) {
        const targetPrice = roundEsTick(tick.price + mapping.basis);
        if (last && last.time === minuteSec) {
          if (last.synthetic) {
            nextLiveBar = {
              time: minuteSec,
              open: last.open,
              high: Math.max(last.high, targetPrice),
              low: Math.min(last.low, targetPrice),
              close: targetPrice,
              volume: 0,
              source: 'spx-synth',
              synthetic: true,
            };
          }
        } else if (!last || minuteSec > last.time) {
          nextLiveBar = {
            time: minuteSec,
            open: targetPrice,
            high: targetPrice,
            low: targetPrice,
            close: targetPrice,
            volume: 0,
            source: 'spx-synth',
            synthetic: true,
          };
        }
      }
    } else if (
      (this.activeSymbol === 'US.ESmain' && tick.symbol === 'US.SPY') ||
      (this.activeSymbol === 'US.NQmain' && tick.symbol === 'US.QQQ')
    ) {
      if (!isRth && mapping.basis !== null && mapping.ratio !== null && mapping.ratio > 0) {
        const targetPrice = roundEsTick(tick.price * mapping.ratio + mapping.basis);
        if (last && last.time === minuteSec) {
          if (last.synthetic && last.source === 'spy-synth') {
            nextLiveBar = {
              time: minuteSec,
              open: last.open,
              high: Math.max(last.high, targetPrice),
              low: Math.min(last.low, targetPrice),
              close: targetPrice,
              volume: 0,
              source: 'spy-synth',
              synthetic: true,
            };
          }
        } else if (!last || minuteSec > last.time) {
          nextLiveBar = {
            time: minuteSec,
            open: targetPrice,
            high: targetPrice,
            low: targetPrice,
            close: targetPrice,
            volume: 0,
            source: 'spy-synth',
            synthetic: true,
          };
        }
      }
    }

    this.scheduleLiveTickFlush(nextLiveBar);
  }

  private scheduleLiveTickFlush(bar1m: CandleBar | null): void {
    let isNewMinute = false;
    if (bar1m) {
      const last1m = this.bars1mCache[this.bars1mCache.length - 1];
      if (last1m && bar1m.time < last1m.time) return;
      if (last1m && bar1m.time === last1m.time) {
        this.bars1mCache[this.bars1mCache.length - 1] = bar1m;
      } else {
        this.bars1mCache.push(bar1m);
        isNewMinute = true;
      }
      this.pendingLiveBar1m = bar1m;
    } else {
      this.pendingLiveUiOnly = true;
    }

    if (isNewMinute) {
      if (this.liveTickFlushTimer !== null) {
        window.clearTimeout(this.liveTickFlushTimer);
        this.liveTickFlushTimer = null;
      }
      this.flushPendingLiveBar1m();
      return;
    }

    const elapsed = performance.now() - this.liveTickLastFlushMs;
    if (elapsed >= 100 && this.liveTickFlushTimer === null) {
      this.flushPendingLiveBar1m();
      return;
    }

    if (this.liveTickFlushTimer === null) {
      const delayMs = Math.max(16, 100 - elapsed);
      this.liveTickFlushTimer = window.setTimeout(() => {
        this.liveTickFlushTimer = null;
        this.flushPendingLiveBar1m();
      }, delayMs);
    }
  }

  private flushPendingLiveBar1m(): void {
    const bar1m = this.pendingLiveBar1m;
    const uiOnly = this.pendingLiveUiOnly;
    this.pendingLiveBar1m = null;
    this.pendingLiveUiOnly = false;
    this.liveTickLastFlushMs = performance.now();
    if (bar1m) {
      this.upsert1mBar(bar1m);
    }
    if (bar1m || uiOnly) {
      this.renderLegend();
      this.updateDocumentTitle();
      this.scheduleAuxAxisRender();
    }
  }

  private computeTrailingDayLastVwap(
    targetBucketTime: number,
    volMode: VolumeSourceMode,
  ): number | null {
    if (volMode === 'none' || this.bars1mCache.length === 0) return null;
    const targetDay = getTradingDayKey(targetBucketTime);
    let startIdx = this.bars1mCache.length - 1;
    while (startIdx > 0 && getTradingDayKey(this.bars1mCache[startIdx - 1]!.time) === targetDay) {
      startIdx -= 1;
    }
    let cumPV = 0;
    let cumVol = 0;
    let lastVwap: number | null = null;
    for (let i = startIdx; i < this.bars1mCache.length; i++) {
      const b = this.bars1mCache[i]!;
      if (this.dataFilter === 'real-only' && b.synthetic) continue;
      if (this.sessionFilter === 'rth' && !isRegularTradingHourBar(b.time)) continue;
      const vol = getBarSelectedVolume(b, volMode);
      if (vol > 0) {
        const typical = (b.high + b.low + b.close) / 3;
        cumPV += typical * vol;
        cumVol += vol;
        lastVwap = +(cumPV / cumVol).toFixed(2);
      }
    }
    return lastVwap;
  }

  private upsert1mBar(bar1m: CandleBar): void {
    const last1m = this.bars1mCache[this.bars1mCache.length - 1];
    if (last1m && bar1m.time < last1m.time) return;
    if (last1m && bar1m.time === last1m.time) {
      this.bars1mCache[this.bars1mCache.length - 1] = bar1m;
    } else {
      this.bars1mCache.push(bar1m);
    }

    if (isHigherTimeframe(this.timeframe)) {
      if (this.dailyLoadedForSymbol === this.activeSymbol && this.barsDailyCache.length > 0) {
        const nextDisplay = resampleDailyBars(this.getEffectiveDailyBars(), this.timeframe);
        const updatedBar = nextDisplay[nextDisplay.length - 1];
        if (updatedBar && nextDisplay.length === this.displayBars.length) {
          this.displayBars = nextDisplay;
          if (this.smcOptions.enabled) {
            this.recomputeSmc(false);
          }
          const t = updatedBar.time as UTCTimestamp;
          this.candleSeries.update(this.toCandlePoint(updatedBar, this.displayBars.length - 1));
          this.areaSeries.update({ time: t, value: updatedBar.close });
          this.volumeSeries.update(this.toVolumePoint(updatedBar));
          if (this.vrvpOptions.enabled) {
            this.recomputeVrvp(undefined, true);
          }
        }
      }
      return;
    }

    if (this.dataFilter === 'real-only' && bar1m.synthetic) return;
    if (this.sessionFilter === 'rth' && !isRegularTradingHourBar(bar1m.time)) return;

    const bucketSec = TIMEFRAME_SECONDS[this.timeframe];
    const targetBucketTime = Math.floor(bar1m.time / bucketSec) * bucketSec;
    const prevDisplayLast = this.displayBars[this.displayBars.length - 1];
    if (prevDisplayLast && prevDisplayLast.time === targetBucketTime) {
      let tailStart = this.bars1mCache.length - 1;
      while (tailStart > 0 && this.bars1mCache[tailStart - 1]!.time >= targetBucketTime) {
        tailStart -= 1;
      }
      const trailing1m: CandleBar[] = [];
      for (let i = tailStart; i < this.bars1mCache.length; i++) {
        const b = this.bars1mCache[i]!;
        if (this.dataFilter === 'real-only' && b.synthetic) continue;
        if (this.sessionFilter === 'rth' && !isRegularTradingHourBar(b.time)) continue;
        trailing1m.push(b);
      }
      const resampledTail = resampleBars(trailing1m, this.timeframe);
      const updatedBar = resampledTail[resampledTail.length - 1];
      if (!updatedBar) return;

      const lastIdx = this.displayBars.length - 1;
      this.displayBars[lastIdx] = updatedBar;
      const t = updatedBar.time as UTCTimestamp;
      this.candleSeries.update(this.toCandlePoint(updatedBar, lastIdx));
      this.areaSeries.update({ time: t, value: updatedBar.close });
      this.volumeSeries.update(this.toVolumePoint(updatedBar));

      const volMode = this.getEffectiveVolumeMode();
      if (volMode !== 'none') {
        const lastVol = getBarSelectedVolume(updatedBar, volMode);
        if (lastVol > 0) {
          const v = this.computeTrailingDayLastVwap(targetBucketTime, volMode);
          if (v !== null) {
            this.vwapByDisplayTime.set(updatedBar.time, v);
            this.vwapSeries.update({ time: t, value: v, color: '#eab308' });
            this.latestVwapSpx = v;
            this.lastBarHasVwap = true;
          }
        } else {
          this.vwapByDisplayTime.delete(updatedBar.time);
          this.lastBarHasVwap = false;
        }
      }
      if (this.vrvpOptions.enabled) {
        this.recomputeVrvp(undefined, true);
      }
      if (this.straddleVisible && !isHigherTimeframe(this.timeframe)) {
        this.rebuildStraddleSeries();
      }
      return;
    }

    const prevRange = this.hasFittedOnce
      ? this.chart.timeScale().getVisibleLogicalRange()
      : null;
    const wasAtRightEdge = this.isAtRightEdge;
    const prevDisplayLen = this.displayBars.length;

    const filtered1m = this.getFiltered1mBars();
    const nextDisplay = resampleBars(filtered1m, this.timeframe);
    const updatedBar = nextDisplay[nextDisplay.length - 1];
    if (!updatedBar) return;

    const isNewDisplayBar = nextDisplay.length > prevDisplayLen;
    this.displayBars = nextDisplay;
    if (this.smcOptions.enabled) {
      this.recomputeSmc(false);
    }

    const t = updatedBar.time as UTCTimestamp;
    this.candleSeries.update(this.toCandlePoint(updatedBar, this.displayBars.length - 1));
    this.areaSeries.update({ time: t, value: updatedBar.close });
    this.volumeSeries.update(this.toVolumePoint(updatedBar));

    const volMode = this.getEffectiveVolumeMode();
    const vwapRes = mapVwapToResampled(filtered1m, this.displayBars, this.timeframe, volMode);
    this.vwapByDisplayTime = vwapRes.byTime;
    if (isNewDisplayBar) {
      this.vwapSeries.setData(vwapRes.points);
    } else {
      const lastVwapPoint = vwapRes.points[vwapRes.points.length - 1];
      if (lastVwapPoint) {
        this.vwapSeries.update(lastVwapPoint);
      }
    }
    this.latestVwapSpx = vwapRes.lastValue;
    this.lastBarHasVwap = vwapRes.lastBarHasVwap;
    this.syncSeriesVisibilityForVolumeMode();

    if (!this.hasFittedOnce && !this.pendingSymbolView && this.displayBars.length > 0) {
      this.isAtRightEdge = true;
      this.scrollToInitialRange();
      this.hasFittedOnce = true;
    } else if (isNewDisplayBar) {
      this.nonCashPrimitive.setSpans(computeNonCashSpans(this.displayBars));
      this.sessionsPrimitive.setSessions(computeSessionBoxes(this.displayBars));
      this.recomputeDayLevelSegments();
      this.scheduleHeatmapRefresh(false);
      this.triggerStraddleViewportGapCheck(false);
      if (wasAtRightEdge && prevRange) {
        this.shiftVisibleRangeBy(prevRange, nextDisplay.length - prevDisplayLen);
      } else if (prevRange) {
        this.shiftVisibleRangeBy(prevRange, 0);
      }
    } else {
      this.sessionsPrimitive.setSessions(computeSessionBoxes(this.displayBars));
    }
    if (this.vrvpOptions.enabled) {
      this.recomputeVrvp(undefined, true);
    }
    if (this.straddleVisible && !isHigherTimeframe(this.timeframe)) {
      this.rebuildStraddleSeries();
    }
  }

  private toCandlePoint(b: CandleBar, idx?: number): CandlestickData<UTCTimestamp> {
    const customColor =
      this.smcOptions.enabled && this.smcOptions.colorCandles && idx !== undefined
        ? this.smcResult?.candleColors[idx] ?? null
        : null;
    if (customColor) {
      return {
        time: b.time as UTCTimestamp,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        color: customColor,
        wickColor: customColor,
        borderColor: customColor,
      };
    }
    return {
      time: b.time as UTCTimestamp,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
    };
  }

  private toVolumePoint(b: CandleBar): HistogramData<UTCTimestamp> {
    const mode = this.getEffectiveVolumeMode();
    const vol = getBarSelectedVolume(b, mode);
    if (mode === 'none' || vol <= 0) {
      return {
        time: b.time as UTCTimestamp,
        value: 0,
        color: 'rgba(0, 0, 0, 0)',
      };
    }
    return {
      time: b.time as UTCTimestamp,
      value: vol,
      color: b.close >= b.open ? 'rgba(8, 153, 129, 0.42)' : 'rgba(242, 54, 69, 0.42)',
    };
  }

  private getEffectiveDailyBars(): CandleBar[] {
    if (this.barsDailyCache.length === 0) return [];
    const out = this.barsDailyCache.map((b) => ({ ...b, source: 'spx' as const, synthetic: false }));
    const lastDaily = out[out.length - 1];
    const last1m = this.bars1mCache[this.bars1mCache.length - 1];
    if (lastDaily && last1m && !last1m.synthetic) {
      const dailyDate = getEtCalendarDateKey(lastDaily.time);
      const liveDate = getEtCalendarDateKey(last1m.time);
      if (liveDate === dailyDate) {
        lastDaily.high = Math.max(lastDaily.high, last1m.high);
        lastDaily.low = Math.min(lastDaily.low, last1m.low);
        lastDaily.close = last1m.close;
      }
    }
    return out;
  }

  private rebuildDisplaySeries(): void {
    const tf = this.timeframe;
    const higherTf = isHigherTimeframe(tf);
    let filtered1m: CandleBar[] = [];
    if (isHigherTimeframe(tf)) {
      this.displayBars = resampleDailyBars(this.getEffectiveDailyBars(), tf);
    } else {
      filtered1m = this.getFiltered1mBars();
      this.displayBars = resampleBars(filtered1m, tf);
    }
    const volMode = this.getEffectiveVolumeMode();
    this.syncSeriesVisibilityForVolumeMode();
    this.recomputeSmc(false);
    this.refreshFlowPulse();
    const candles: CandlestickData<UTCTimestamp>[] = [];
    const areas: AreaData<UTCTimestamp>[] = [];
    const volumes: HistogramData<UTCTimestamp>[] = [];

    for (let i = 0; i < this.displayBars.length; i++) {
      const b = this.displayBars[i]!;
      const t = b.time as UTCTimestamp;
      candles.push(this.toCandlePoint(b, i));
      areas.push({ time: t, value: b.close });
      if (volMode !== 'none') {
        volumes.push(this.toVolumePoint(b));
      }
    }

    this.candleSeries.setData(candles);
    this.areaSeries.setData(areas);
    this.volumeSeries.setData(volMode === 'none' ? [] : volumes);

    if (higherTf || volMode === 'none') {
      this.vwapByDisplayTime.clear();
      this.vwapSeries.setData([]);
      this.latestVwapSpx = null;
      this.lastBarHasVwap = false;
      this.syncSeriesVisibilityForVolumeMode();
      if (higherTf) {
        this.nonCashPrimitive.setSpans([]);
        this.sessionsPrimitive.setSessions([]);
        this.levelSegmentsSignature = '';
        this.levelsPrimitive.setSegments([]);
        this.clearHeatmapPrimitive();
      } else {
        this.nonCashPrimitive.setSpans(computeNonCashSpans(this.displayBars));
        this.sessionsPrimitive.setSessions(computeSessionBoxes(this.displayBars));
        this.levelSegmentsSignature = '';
        this.recomputeDayLevelSegments();
        this.scheduleHeatmapRefresh(false);
      }
    } else {
      const vwapRes = mapVwapToResampled(filtered1m, this.displayBars, this.timeframe, volMode);
      this.vwapByDisplayTime = vwapRes.byTime;
      this.vwapSeries.setData(vwapRes.points);
      this.latestVwapSpx = vwapRes.lastValue;
      this.lastBarHasVwap = vwapRes.lastBarHasVwap;
      this.syncSeriesVisibilityForVolumeMode();

      this.nonCashPrimitive.setSpans(computeNonCashSpans(this.displayBars));
      this.sessionsPrimitive.setSessions(computeSessionBoxes(this.displayBars));
      this.levelSegmentsSignature = '';
      this.recomputeDayLevelSegments();
      this.scheduleHeatmapRefresh(false);
    }
    this.rebuildStraddleSeries();
    if (!this.pendingSymbolView) {
      this.updateActiveVisibleDate();
    }
    this.recomputeVrvp(undefined, true);
  }

  private rebuildStraddleSeries(): void {
    this.straddleByDisplayTime.clear();
    this.straddleSessionStartByDate.clear();
    this.latestStraddlePoint = null;
    this.chart.priceScale('left').applyOptions({ visible: false });
    const ticker = symbolToStraddleTicker(this.activeSymbol);
    const higherTf = isHigherTimeframe(this.timeframe);
    const show = this.straddleVisible && !higherTf && ticker !== null && this.displayBars.length > 0;

    if (!show || !ticker) {
      this.straddleSeries.setData([]);
      this.straddleSeries.applyOptions({ visible: false });
      return;
    }

    const rthRangeByDate = new Map<string, { high: number; low: number }>();
    const allRangeByDate = new Map<string, { high: number; low: number }>();
    for (const b of this.displayBars) {
      const d = getEtCalendarDateKey(b.time);
      const curAll = allRangeByDate.get(d);
      if (!curAll) {
        allRangeByDate.set(d, { high: b.high, low: b.low });
      } else {
        if (b.high > curAll.high) curAll.high = b.high;
        if (b.low < curAll.low) curAll.low = b.low;
      }
      if (!isRegularTradingHourBar(b.time)) continue;
      const curRth = rthRangeByDate.get(d);
      if (!curRth) {
        rthRangeByDate.set(d, { high: b.high, low: b.low });
      } else {
        if (b.high > curRth.high) curRth.high = b.high;
        if (b.low < curRth.low) curRth.low = b.low;
      }
    }

    const tickerMap = this.straddleCache.get(ticker);
    const tfSec = TIMEFRAME_SECONDS[this.timeframe] ?? 60;
    const matchedPoints: Array<AtmStraddlePoint | null> = new Array(this.displayBars.length).fill(null);
    const straddleRangeByDate = new Map<string, { high: number; low: number }>();

    if (tickerMap && tickerMap.size > 0) {
      for (let i = 0; i < this.displayBars.length; i++) {
        const b = this.displayBars[i]!;
        let found: AtmStraddlePoint | null = null;
        if (tfSec <= 60) {
          found = tickerMap.get(b.time) ?? null;
        } else {
          for (let t = b.time + tfSec - 60; t >= b.time; t -= 60) {
            const p = tickerMap.get(t);
            if (p) {
              found = p;
              break;
            }
          }
        }
        if (found) {
          matchedPoints[i] = found;
          this.straddleByDisplayTime.set(b.time, found);
          this.latestStraddlePoint = found;
          const sessDate = found.sessionDate || getEtCalendarDateKey(b.time);
          if (!this.straddleSessionStartByDate.has(sessDate)) {
            this.straddleSessionStartByDate.set(sessDate, found.straddle);
          }
          const stCur = straddleRangeByDate.get(sessDate);
          if (!stCur) {
            straddleRangeByDate.set(sessDate, { high: found.straddle, low: found.straddle });
          } else {
            if (found.straddle > stCur.high) stCur.high = found.straddle;
            if (found.straddle < stCur.low) stCur.low = found.straddle;
          }
        }
      }
    }

    const lineData: Array<LineData<UTCTimestamp> | WhitespaceData<UTCTimestamp>> = [];
    for (let i = 0; i < this.displayBars.length; i++) {
      const b = this.displayBars[i]!;
      const p = matchedPoints[i];
      if (p) {
        const sessDate = p.sessionDate || getEtCalendarDateKey(b.time);
        const range = rthRangeByDate.get(sessDate) ?? allRangeByDate.get(sessDate) ?? allRangeByDate.get(getEtCalendarDateKey(b.time));
        const sessionMid = range ? (range.high + range.low) / 2 : b.close;
        const stRange = straddleRangeByDate.get(sessDate);
        const straddleMid = stRange ? (stRange.high + stRange.low) / 2 : p.straddle;
        const plottedValue = +(sessionMid + (p.straddle - straddleMid)).toFixed(4);
        const nextP = i + 1 < this.displayBars.length ? matchedPoints[i + 1] : null;
        const nextSessDate = nextP ? nextP.sessionDate || getEtCalendarDateKey(this.displayBars[i + 1]!.time) : null;
        const sameSession = nextP !== null && sessDate === nextSessDate;
        const segColor =
          i === this.displayBars.length - 1 || sameSession ? '#a855f7' : 'rgba(0, 0, 0, 0)';
        lineData.push({
          time: b.time as UTCTimestamp,
          value: plottedValue,
          color: segColor,
        });
      } else {
        lineData.push({ time: b.time as UTCTimestamp });
      }
    }

    this.straddleSeries.applyOptions({ visible: true, lastValueVisible: false });
    this.straddleSeries.setData(lineData);
  }

  private async checkVisibleStraddleGaps(forceTail = false): Promise<void> {
    if (
      !this.straddleVisible ||
      isHigherTimeframe(this.timeframe) ||
      this.displayBars.length === 0 ||
      !this.hasFittedOnce ||
      this.isLoadingHistory ||
      this.pendingSymbolView !== null
    ) {
      return;
    }
    const ticker = symbolToStraddleTicker(this.activeSymbol);
    if (!ticker) return;

    const logicalRange = this.chart.timeScale().getVisibleLogicalRange();
    if (!logicalRange) return;
    const fromIdx = Math.max(0, Math.floor(logicalRange.from));
    const toIdx = Math.min(this.displayBars.length - 1, Math.ceil(logicalRange.to));
    if (fromIdx > toIdx) return;

    const tfSec = TIMEFRAME_SECONDS[this.timeframe] ?? 60;
    const visFromSec = this.displayBars[fromIdx]!.time;
    const visToSec = this.displayBars[toIdx]!.time + Math.max(60, tfSec);

    const fetchStartedAtMs = Date.now();
    const currentMinuteSec = Math.floor(fetchStartedAtMs / 60_000) * 60;
    const targetLoadedToSec = Math.min(visToSec, currentMinuteSec);
    const loaded = this.straddleRangeLoaded.get(ticker);
    const needsHistoryFetch = !loaded || loaded.fromSec > visFromSec;
    const needsTailFetch = !needsHistoryFetch && loaded.toSec < targetLoadedToSec;
    const tailCooldownOk =
      forceTail || fetchStartedAtMs - (this.straddleTailLastFetchAtMs.get(ticker) ?? 0) >= 20_000;

    if (needsHistoryFetch || (needsTailFetch && tailCooldownOk)) {
      if (this.straddleRangeInFlight.has(ticker)) {
        if (forceTail) this.straddleRangeForceTailPending = true;
        this.straddleRangeRecheckNeeded = true;
        return;
      }
      const fetchFrom = needsHistoryFetch
        ? Math.floor(visFromSec - 86_400)
        : Math.max(Math.floor(visFromSec - 300), loaded!.toSec - 300);
      const fetchTo = needsHistoryFetch
        ? Math.ceil(visToSec + 60)
        : Math.ceil(Math.max(visToSec, currentMinuteSec) + 60);
      if (!needsHistoryFetch || fetchTo >= currentMinuteSec) {
        this.straddleTailLastFetchAtMs.set(ticker, fetchStartedAtMs);
      }
      this.straddleRangeInFlight.add(ticker);
      try {
        const res = await fetch(
          `/api/straddle/range?ticker=${encodeURIComponent(ticker)}&from=${fetchFrom}&to=${fetchTo}`,
        );
        if (res.ok) {
          const data = (await res.json()) as StraddleRangeResponse;
          const prevRange = this.straddleRangeLoaded.get(ticker);
          let maxReturnedSec: number | null = null;
          if (Array.isArray(data.points)) {
            for (const p of data.points) {
              if (maxReturnedSec === null || p.timeSec > maxReturnedSec) {
                maxReturnedSec = p.timeSec;
              }
            }
          }
          const effectiveToSec = computeEffectiveStraddleLoadedToSec(
            fetchTo,
            currentMinuteSec,
            maxReturnedSec,
          );
          this.straddleRangeLoaded.set(ticker, {
            fromSec: prevRange ? Math.min(prevRange.fromSec, fetchFrom) : fetchFrom,
            toSec: prevRange ? Math.max(prevRange.toSec, effectiveToSec) : effectiveToSec,
          });
          if (Array.isArray(data.points) && data.points.length > 0) {
            this.mergeStraddlePoints(ticker, data.points);
          } else {
            this.rebuildStraddleSeries();
          }
        }
      } catch (err) {
        console.warn('[straddle:range]', err);
      } finally {
        this.straddleRangeInFlight.delete(ticker);
      }
      if (this.straddleRangeRecheckNeeded) {
        this.straddleRangeRecheckNeeded = false;
        this.triggerStraddleViewportGapCheck(true);
        return;
      }
    }

    if (!this.straddleGapHandler) return;
    const tickerMap = this.straddleCache.get(ticker);
    const isEsFuture = this.activeSymbol === 'US.ESmain';

    const missingByDate = new Map<string, StraddleFillInputPoint[]>();
    for (const b of this.bars1mCache) {
      if (b.time < visFromSec || b.time >= visToSec) continue;
      if (b.time >= currentMinuteSec - 60) continue;
      if (!isRegularTradingHourBar(b.time)) continue;
      if (tickerMap?.has(b.time)) continue;

      const sessionDate = getEtCalendarDateKey(b.time);
      let spot = b.close;
      if (isEsFuture) {
        const basis = this.resolveMappingForDate(sessionDate).basis;
        if (basis === null) continue;
        spot = b.close - basis;
      }
      if (!Number.isFinite(spot) || spot <= 0) continue;

      let list = missingByDate.get(sessionDate);
      if (!list) {
        list = [];
        missingByDate.set(sessionDate, list);
      }
      list.push({ timeSec: b.time, sessionDate, spot });
    }

    if (missingByDate.size === 0) return;
    const targetDates = Array.from(missingByDate.keys())
      .sort((a, b) => (a > b ? -1 : a < b ? 1 : 0))
      .slice(0, 5);
    const points: StraddleFillInputPoint[] = [];
    for (const d of targetDates) {
      const list = missingByDate.get(d);
      if (list) points.push(...list);
    }
    if (points.length > 0) {
      this.straddleGapHandler({ ticker, points });
    }
  }

  private updateDocumentTitle(): void {
    if (typeof document === 'undefined') return;
    const symInfo = getSymbolInfo(this.activeSymbol);
    const live = this.latestLive;
    let price: number | null = null;
    let changeRate: number | null = null;

    if (live && live.family === symInfo.family) {
      if (symInfo.role === 'index') {
        price = live.spxPrice;
        changeRate = live.spxChangeRate;
      } else if (symInfo.role === 'future') {
        price = live.esPrice ?? live.esImpliedPrice;
        changeRate = live.esChangeRate;
      } else {
        price = live.spyPrice;
        changeRate = live.spyChangeRate;
      }
    }

    if (price === null) {
      price =
        this.bars1mCache[this.bars1mCache.length - 1]?.close ??
        this.displayBars[this.displayBars.length - 1]?.close ??
        null;
      changeRate = null;
    }

    const nextTitle = formatTabTitle(symInfo.short, price, changeRate);
    if (this.lastDocumentTitle !== nextTitle) {
      this.lastDocumentTitle = nextTitle;
      document.title = nextTitle;
    }
  }

  private renderLegend(): void {
    const symInfo = getSymbolInfo(this.activeSymbol);
    const modeTags: string[] = [];
    if (!isHigherTimeframe(this.timeframe)) {
      if (this.sessionFilter === 'rth') modeTags.push('RTH');
      if (this.dataFilter === 'real-only') modeTags.push('仅真实');
    }
    const tagSuffix = modeTags.length > 0 ? ` · ${modeTags.join('/')}` : '';
    this.elLegTitle.textContent = `${symInfo.title} · ${this.timeframe}${tagSuffix}`;
    const live = this.latestLive;
    if (live) {
      const p = phaseBadge(live.marketPhase);
      this.elLegPhase.textContent = p.text;
      this.elLegPhase.className = p.cls;
    }

    const activeCrosshairTime = !this.isDraggingChart ? this.crosshairTimeSec : null;
    const refDate =
      activeCrosshairTime !== null
        ? isHigherTimeframe(this.timeframe)
          ? getEtCalendarDateKey(activeCrosshairTime)
          : getTradingDayKey(activeCrosshairTime)
        : this.activeVisibleDate ?? live?.liveTradingDate ?? null;

    const hmTicker = symbolToHeatmapTicker(this.activeSymbol);
    const openingGexRec = hmTicker && refDate ? this.openingGexByKey.get(`${hmTicker}|${refDate}`) : undefined;
    if (openingGexRec && openingGexRec.totalGexUsd !== null) {
      const fmtGex = (v: number): string => {
        const abs = Math.abs(v);
        const s = v >= 0 ? '+' : '-';
        if (abs >= 1e9) return `${s}$${(abs / 1e9).toFixed(2)}B`;
        if (abs >= 1e6) return `${s}$${(abs / 1e6).toFixed(2)}M`;
        if (abs >= 1e3) return `${s}$${(abs / 1e3).toFixed(0)}K`;
        return `${s}$${abs.toFixed(0)}`;
      };
      const clsSuffix =
        openingGexRec.regime === 'POS_GAMMA' ? 'pos' : openingGexRec.regime === 'NEG_GAMMA' ? 'neg' : 'neutral';
      const regimeTxt =
        openingGexRec.regime === 'POS_GAMMA'
          ? '+Gamma日'
          : openingGexRec.regime === 'NEG_GAMMA'
            ? '-Gamma日'
            : '中性Gamma';
      this.elLegGamma.textContent = `${regimeTxt} · 09:31 ${fmtGex(openingGexRec.totalGexUsd)}`;
      this.elLegGamma.className = `tv-leg-gamma ${clsSuffix}`;
      const regimeCn =
        openingGexRec.regime === 'POS_GAMMA'
          ? '正Gamma日 (偏震荡/Reject)'
          : openingGexRec.regime === 'NEG_GAMMA'
            ? '负Gamma日 (偏趋势/Cross)'
            : '中性';
      const tipLines: string[] = [
        `${openingGexRec.ticker} ${openingGexRec.sessionDate} (1m 0DTE Dealer GEX)`,
        `开盘 ${openingGexRec.snapshotTimeEt ?? '09:31'} ET: ${fmtGex(openingGexRec.totalGexUsd)} (${openingGexRec.totalGexUsd.toLocaleString('en-US', { maximumFractionDigits: 0 })} USD) · ${regimeCn}`,
      ];
      const lvls: string[] = [];
      if (openingGexRec.spotUsd !== null) lvls.push(`Spot ${openingGexRec.spotUsd.toFixed(2)}`);
      if (openingGexRec.gammaFlipUsd !== null) lvls.push(`Flip ${openingGexRec.gammaFlipUsd.toFixed(2)}`);
      if (openingGexRec.kingStrikeUsd !== null) lvls.push(`King ${openingGexRec.kingStrikeUsd}`);
      if (openingGexRec.callWallStrikeUsd !== null) lvls.push(`CW ${openingGexRec.callWallStrikeUsd}`);
      if (openingGexRec.putWallStrikeUsd !== null) lvls.push(`PW ${openingGexRec.putWallStrikeUsd}`);
      if (lvls.length > 0) tipLines.push(lvls.join(' · '));
      this.elLegGamma.title = tipLines.join('\n');
    } else {
      this.elLegGamma.className = 'tv-leg-gamma hidden';
      this.elLegGamma.textContent = '';
      this.elLegGamma.title = '';
    }

    const volMode = this.getEffectiveVolumeMode();
    const volLabel = this.getVolumeLabel(volMode);
    const bar = this.hoveredBar ?? this.displayBars[this.displayBars.length - 1] ?? null;
    if (bar) {
      const isUp = bar.close >= bar.open;
      const cls = isUp ? 'up' : 'down';
      const delta = bar.close - bar.open;
      const pct = bar.open > 0 ? (delta / bar.open) * 100 : 0;
      const volHtml =
        volLabel !== null
          ? `<span class="tv-leg-pair"><span class="tv-leg-k">${volLabel}</span><span>${fmtVol(getBarSelectedVolume(bar, volMode))}</span></span>`
          : '';
      const provenanceHtml = this.formatBarProvenanceBadge(bar);
      this.elLegOhlc.innerHTML =
        `<span class="tv-leg-pair"><span class="tv-leg-k">O</span><span class="${cls}">${fmtNum(bar.open)}</span></span>` +
        `<span class="tv-leg-pair"><span class="tv-leg-k">H</span><span class="${cls}">${fmtNum(bar.high)}</span></span>` +
        `<span class="tv-leg-pair"><span class="tv-leg-k">L</span><span class="${cls}">${fmtNum(bar.low)}</span></span>` +
        `<span class="tv-leg-pair"><span class="tv-leg-k">C</span><span class="${cls}">${fmtNum(bar.close)}</span></span>` +
        `<span class="tv-leg-pair ${cls}">${fmtSigned(delta)} (${fmtSigned(pct)}%)</span>` +
        volHtml +
        provenanceHtml;
    } else {
      this.elLegOhlc.innerHTML = '';
    }

    this.renderLegendChips();

    if (!live) {
      this.elLegSub.textContent = `加载 ${symInfo.title} 行情中...`;
      return;
    }

    const { labels } = getAxisRotation(this.activeSymbol, this.dataProvider);
    const parts: string[] = [];

    if (live.spxPrice !== null && !(this.dataProvider === 'yehangshe' && this.activeSymbol === 'US.QQQ')) {
      const idxCls = (live.spxChangeVal ?? 0) >= 0 ? 'up' : 'down';
      parts.push(
        `${labels.index} <strong class="${idxCls}">${fmtNum(live.spxPrice)}</strong><span class="tv-leg-verbose"> (${fmtSigned(live.spxChangeRate)}%)</span>`,
      );
    }

    if (live.esPrice !== null && this.dataProvider === 'futu') {
      const futCls = (live.esChangeVal ?? 0) >= 0 ? 'up' : 'down';
      const haltNote =
        live.esHalted &&
        live.esImpliedPrice !== null &&
        Math.abs(live.esImpliedPrice - live.esPrice) >= 0.5
          ? `<span class="tv-leg-verbose"> (休市 · 折算 ${fmtNum(live.esImpliedPrice)})</span>`
          : live.esHalted
            ? '<span class="tv-leg-verbose"> (休市)</span>'
            : '';
      parts.push(`${labels.future} <strong class="${futCls}">${fmtNum(live.esPrice)}</strong>${haltNote}`);
    }

    if (live.spyPrice !== null) {
      const etfCls = (live.spyChangeVal ?? 0) >= 0 ? 'up' : 'down';
      const sessDelta =
        live.spySessionChangeVal !== null && live.spySessionChangeRate !== null
          ? ` · ${live.spySessionLabel} ${fmtSigned(live.spySessionChangeVal)}`
          : '';
      parts.push(
        `${labels.etf} <strong class="${etfCls}">${fmtNum(live.spyPrice)}</strong><span class="tv-leg-verbose"> (${fmtSigned(live.spyChangeRate)}%${sessDelta})</span>`,
      );
    }

    const effRefDate = refDate ?? live.liveTradingDate;
    const mapping = this.resolveMappingForDate(effRefDate);
    if (this.dataProvider === 'futu' && mapping.basis !== null) {
      const dateTag = isHigherTimeframe(this.timeframe) ? effRefDate : effRefDate.slice(5);
      parts.push(`基差 ${fmtSigned(mapping.basis)} (${dateTag})`);
    } else if (
      this.dataProvider === 'yehangshe' &&
      (this.activeSymbol === 'US..SPX' || this.activeSymbol === 'US.SPY') &&
      mapping.ratio !== null
    ) {
      const dateTag = isHigherTimeframe(this.timeframe) ? effRefDate : effRefDate.slice(5);
      parts.push(`SPX/SPY ${mapping.ratio.toFixed(3)}x (${dateTag})`);
    }
    const barVwap = bar ? this.vwapByDisplayTime.get(bar.time) ?? null : null;
    if (this.vwapVisible && volMode !== 'none' && barVwap !== null) {
      const vwapLabel = this.getVwapLabel(volMode);
      parts.push(`<span class="vwap-txt">${vwapLabel} ${fmtNum(barVwap)}</span>`);
    }

    this.elLegSub.innerHTML = parts.join(' &nbsp;·&nbsp; ');
  }

  private renderLegendChips(): void {
    const chipParts: string[] = [];

    if (this.heatmapOpts.enabled && !isHigherTimeframe(this.timeframe) && this.renderedHeatmapBuckets.length > 0) {
      const hSec = this.getHoveredHeatmapBucketSec();
      const b = hSec !== null ? this.renderedHeatmapBuckets.find((x) => x.timeSec === hSec) : undefined;
      if (b && b.cells.length > 0) {
        let topPos: { strike: number; gex: number } | null = null;
        let topNeg: { strike: number; gex: number } | null = null;
        for (const c of b.cells) {
          if (c.gex > 0 && (!topPos || c.gex > topPos.gex)) topPos = c;
          if (c.gex < 0 && (!topNeg || c.gex < topNeg.gex)) topNeg = c;
        }
        const fmtG = (v: number) => {
          const abs = Math.abs(v);
          const s = v > 0 ? '+' : '-';
          if (abs >= 1e9) return `${s}$${(abs / 1e9).toFixed(1)}B`;
          if (abs >= 1e6) return `${s}$${(abs / 1e6).toFixed(0)}M`;
          if (abs >= 1e3) return `${s}$${(abs / 1e3).toFixed(0)}K`;
          return `${s}$${abs.toFixed(0)}`;
        };
        const dteTxt = this.heatmapOpts.dte === 'all' ? 'All' : this.heatmapOpts.dte === '012' ? '0+1+2' : `${this.heatmapOpts.dte}DTE`;
        const segs: string[] = [];
        if (topPos) segs.push(`<span class="hm-leg-chip pos">+Wall ${topPos.strike} (${fmtG(topPos.gex)})</span>`);
        if (topNeg) segs.push(`<span class="hm-leg-chip neg">-Wall ${topNeg.strike} (${fmtG(topNeg.gex)})</span>`);
        if (segs.length > 0) {
          chipParts.push(`<span class="hm-leg-chip title">GEX ${dteTxt}</span> ${segs.join(' ')}`);
        }
      }
    }

    if (this.straddleVisible && !isHigherTimeframe(this.timeframe)) {
      const stPt = this.hoveredBar
        ? this.straddleByDisplayTime.get(this.hoveredBar.time)
        : (this.displayBars.length > 0
            ? this.straddleByDisplayTime.get(this.displayBars[this.displayBars.length - 1]!.time)
            : undefined) ?? this.latestStraddlePoint ?? undefined;
      if (stPt) {
        const startVal = this.straddleSessionStartByDate.get(stPt.sessionDate);
        const deltaTxt = startVal !== undefined ? `Δ ${fmtSigned(stPt.straddle - startVal)} · ` : '';
        const isApprox = stPt.source === 'do-flow-approx';
        const priceTxt = isApprox
          ? `~$${stPt.straddle.toFixed(2)}`
          : `$${stPt.straddle.toFixed(2)}`;
        const detailPrefix = isApprox ? 'Flow估算 · ' : '';
        chipParts.push(
          `<span class="straddle-leg-chip">ATM Straddle ${priceTxt} (${detailPrefix}${deltaTxt}${stPt.strike} · C ${stPt.callPrice.toFixed(2)} + P ${stPt.putPrice.toFixed(2)})</span>`,
        );
      }
    }

    this.elLegChips.innerHTML = chipParts.join(' ');
  }

  private recomputeDayLevelSegments(): void {
    if (
      !this.levelsVisible ||
      isHigherTimeframe(this.timeframe) ||
      this.displayBars.length === 0 ||
      this.levelsByDate.size === 0
    ) {
      this.levelSegmentsSignature = '';
      this.levelsPrimitive.setSegments([]);
      return;
    }

    const dayRanges: Array<{ date: string; startLogical: number; endLogical: number }> = [];
    for (let i = 0; i < this.displayBars.length; i++) {
      const date = getTradingDayKey(this.displayBars[i]!.time);
      const prev = dayRanges[dayRanges.length - 1];
      if (prev && prev.date === date) {
        prev.endLogical = i;
      } else {
        dayRanges.push({ date, startLogical: i, endLogical: i });
      }
    }

    const lastRangeIdx = dayRanges.length - 1;
    const segments: DayLevelsSegment[] = [];
    const sigParts: string[] = [];

    for (let idx = 0; idx < dayRanges.length; idx++) {
      const r = dayRanges[idx]!;
      const levels = this.levelsByDate.get(r.date);
      if (!levels || levels.length === 0) continue;

      const isLatestDay = idx === lastRangeIdx;
      const { basis, ratio } = this.resolveMappingForDate(r.date);
      const lines = buildLevelPriceLines(
        levels,
        basis,
        ratio,
        this.activeSymbol,
        this.levelsMultiAssetText,
        !isLatestDay,
      );
      if (lines.length === 0) continue;
      segments.push({
        date: r.date,
        startLogical: r.startLogical,
        endLogical: r.endLogical,
        isLatestDay,
        lines,
      });
      sigParts.push(
        `${this.activeSymbol}:${r.date}:${r.startLogical}-${r.endLogical}:${basis?.toFixed(2) ?? 'n'}:${ratio?.toFixed(4) ?? 'n'}:${this.levelsMultiAssetText ? 1 : 0}`,
      );
    }

    const sig = sigParts.join('|');
    if (sig === this.levelSegmentsSignature) return;
    this.levelSegmentsSignature = sig;
    this.levelsPrimitive.setSegments(segments);
  }

  /**
   * Resolves the active visible trading day anchored to the rightmost visible bar
   * (closest to the right Y-axis), so panning left into history smoothly switches
   * ESmain/SPY axes from 11-27 -> 11-25 -> 11-24 -> 11-23 in lockstep with the Y-axis!
   */
  private computeDominantVisibleDate(logicalRange?: { from: number; to: number } | null): {
    dominantDate: string | null;
    lastVisibleBar: CandleBar | null;
  } {
    if (this.displayBars.length === 0) {
      return { dominantDate: null, lastVisibleBar: null };
    }
    const range = logicalRange ?? this.chart.timeScale().getVisibleLogicalRange();
    const lastIdx = this.displayBars.length - 1;
    const toIdx = range ? Math.max(0, Math.min(lastIdx, Math.floor(range.to))) : lastIdx;
    const lastVisibleBar = this.displayBars[toIdx] ?? this.displayBars[lastIdx]!;

    return {
      dominantDate: isHigherTimeframe(this.timeframe)
        ? getEtCalendarDateKey(lastVisibleBar.time)
        : getTradingDayKey(lastVisibleBar.time),
      lastVisibleBar,
    };
  }

  private syncCrosshairToVisibleRange(): boolean {
    const prevTime = this.crosshairTimeSec;
    const prevHovered = this.hoveredBar;
    if (this.isDraggingChart || this.crosshairX === null || this.displayBars.length === 0) {
      this.crosshairTimeSec = null;
      this.hoveredBar = null;
      return prevTime !== null || prevHovered !== null;
    }
    const logical = this.chart.timeScale().coordinateToLogical(this.crosshairX);
    if (logical !== null && Number.isFinite(logical)) {
      const idx = Math.round(logical);
      if (idx >= 0 && idx < this.displayBars.length) {
        const bar = this.displayBars[idx]!;
        this.hoveredBar = bar;
        this.crosshairTimeSec = bar.time;
        return prevTime !== bar.time || prevHovered !== bar;
      }
    }
    this.crosshairTimeSec = null;
    this.hoveredBar = null;
    return prevTime !== null || prevHovered !== null;
  }

  private updateActiveVisibleDate(logicalRange?: { from: number; to: number } | null): void {
    const { dominantDate } = this.computeDominantVisibleDate(logicalRange);
    if (dominantDate && dominantDate !== this.activeVisibleDate) {
      this.activeVisibleDate = dominantDate;
      this.renderLegend();
      this.visibleDateHandler?.(dominantDate);
      this.scheduleHeatmapRefresh(false);
    }
  }

  private findClosestDisplayBarIndex(targetTimeSec: number): number {
    return findClosestBarIndex(this.displayBars, targetTimeSec);
  }

  private runProgrammaticScroll(fn: () => void): void {
    this.isProgrammaticScroll = true;
    try {
      fn();
    } finally {
      window.requestAnimationFrame(() => {
        this.isProgrammaticScroll = false;
      });
    }
  }

  private scrollToInitialRange(): void {
    const total = this.displayBars.length;
    if (total === 0) return;
    const rightPad = this.getRightOffsetBars();
    const targetTo = total - 1 + rightPad;
    const span = this.getDefaultSpanForTimeframe(this.timeframe, total);
    this.lastDefaultSpan = span;
    this.elResetBtn.classList.add('hidden');
    this.elLatestBtn.classList.add('hidden');
    this.runProgrammaticScroll(() => {
      this.chart.timeScale().setVisibleLogicalRange({
        from: targetTo - span,
        to: targetTo,
      });
    });
  }

  private shiftVisibleRangeBy(prevRange: { from: number; to: number } | null, delta: number): void {
    if (!prevRange) return;
    this.runProgrammaticScroll(() => {
      this.chart.timeScale().setVisibleLogicalRange({
        from: prevRange.from + delta,
        to: prevRange.to + delta,
      });
    });
  }

  private scheduleLoadMoreHistory(): void {
    if (this.loadDebounceTimer !== null) {
      window.clearTimeout(this.loadDebounceTimer);
    }
    this.loadDebounceTimer = window.setTimeout(() => {
      this.loadDebounceTimer = null;
      void this.loadMoreHistory();
    }, 120);
  }

  private async loadMoreHistory(opts?: {
    preserveCurrentViewport?: boolean;
    loadingPillText?: string;
  }): Promise<boolean> {
    if (this.isLoadingHistory || !this.hasMoreHistory || this.bars1mCache.length === 0) return false;
    const earliest1m = this.bars1mCache[0]!;
    const reqId = ++this.historyLoadReqId;
    const reqSymbol = this.activeSymbol;
    this.isLoadingHistory = true;
    this.lastLoadAttemptAt = Date.now();
    // Only show loading pill if request takes >220ms (i.e., cloud API fetch); local SQLite reads stay flicker-free!
    const pillText =
      opts?.loadingPillText ?? `⏳ 加载 ${formatEpoch(earliest1m.time * 1000, this.timeZone)} 之前历史...`;
    const pillTimer = window.setTimeout(() => {
      this.elHistoryPill.textContent = pillText;
      this.elHistoryPill.classList.remove('hidden');
    }, 220);

    try {
      const res = await fetch(
        `/api/history?symbol=${encodeURIComponent(reqSymbol)}&before=${earliest1m.time}&num=2880&provider=${encodeURIComponent(this.dataProvider)}`,
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const page = (await res.json()) as HistoryPageResponse;
      if (page.yehangsheQuota) {
        this.yehangsheQuotaHandler?.(page.yehangsheQuota);
      }
      if (this.historyLoadReqId !== reqId || this.activeSymbol !== reqSymbol) return false;
      const incoming = page.bars.filter((b) => b.time < earliest1m.time);
      this.dailyMappings = { ...this.dailyMappings, ...page.dailyMappings };

      if (incoming.length === 0) {
        this.hasMoreHistory = false;
        return false;
      }

      const prevRange = this.chart.timeScale().getVisibleLogicalRange();
      const prevDisplayLen = this.displayBars.length;

      const mergedMap = new Map<number, CandleBar>();
      for (const b of incoming) mergedMap.set(b.time, b);
      for (const b of this.bars1mCache) mergedMap.set(b.time, b);
      this.bars1mCache = Array.from(mergedMap.values()).sort((a, b) => a.time - b.time);
      this.hasMoreHistory = page.hasMore;

      this.rebuildDisplaySeries();
      const addedDisplay = this.displayBars.length - prevDisplayLen;

      if (opts?.preserveCurrentViewport !== false) {
        if (prevRange && addedDisplay > 0) {
          this.runProgrammaticScroll(() => {
            this.chart.timeScale().setVisibleLogicalRange({
              from: prevRange.from + addedDisplay,
              to: prevRange.to + addedDisplay,
            });
          });
        }
        this.syncCrosshairToVisibleRange();
        this.updateActiveVisibleDate();
        this.renderLegend();
        this.mappingsUpdatedHandler?.();
        this.scheduleAuxAxisRender();
      }
      return true;
    } catch (err) {
      console.warn('[history]', err);
      return false;
    } finally {
      window.clearTimeout(pillTimer);
      if (this.historyLoadReqId === reqId) {
        this.isLoadingHistory = false;
        this.elHistoryPill.classList.add('hidden');
        this.triggerStraddleViewportGapCheck(false);
      }
    }
  }

  private async fetchHistoryUntilPendingViewReached(): Promise<void> {
    const MAX_CATCHUP_PAGES = 25;
    const reqSymbol = this.activeSymbol;
    const reqSwitchSeq = this.symbolSwitchSeq;
    if (this.isLoadingHistory) return;

    let pagesFetched = 0;
    while (
      this.pendingSymbolView &&
      this.activeSymbol === reqSymbol &&
      this.symbolSwitchSeq === reqSwitchSeq &&
      !isHigherTimeframe(this.timeframe) &&
      this.hasMoreHistory &&
      this.bars1mCache.length > 0 &&
      this.bars1mCache[0]!.time > this.pendingSymbolView.fromTime &&
      pagesFetched < MAX_CATCHUP_PAGES
    ) {
      pagesFetched++;
      const loaded = await this.loadMoreHistory({
        preserveCurrentViewport: false,
        loadingPillText: `⏳ 同步时间至 ${formatEpoch(this.pendingSymbolView.fromTime * 1000, this.timeZone, this.timeframe)}...`,
      });
      if (
        !loaded ||
        this.activeSymbol !== reqSymbol ||
        this.symbolSwitchSeq !== reqSwitchSeq ||
        !this.pendingSymbolView
      ) {
        break;
      }
      this.applySavedTimeViewport(this.pendingSymbolView);
      this.syncCrosshairToVisibleRange();
      this.renderLegend();
      this.mappingsUpdatedHandler?.();
      this.scheduleAuxAxisRender();
    }

    if (
      this.activeSymbol === reqSymbol &&
      this.symbolSwitchSeq === reqSwitchSeq &&
      this.pendingSymbolView
    ) {
      this.applySavedTimeViewport(this.pendingSymbolView);
      this.pendingSymbolView = null;
      this.syncCrosshairToVisibleRange();
      this.renderLegend();
      this.mappingsUpdatedHandler?.();
      this.scheduleAuxAxisRender();
    }
  }

  private scheduleAuxAxisRender(): void {
    if (this.auxRafPending) return;
    this.auxRafPending = true;
    window.requestAnimationFrame(() => {
      this.auxRafPending = false;
      this.renderAuxPriceAxes();
    });
  }

  /**
   * Synchronized 2nd & 3rd Y-axes with automatic priority rotation based on active symbol:
   * - SPX/NDX active -> Aux1: ES/NQ, Aux2: SPY/QQQ
   * - ES/NQ active   -> Aux1: SPX/NDX, Aux2: SPY/QQQ
   * - SPY/QQQ active -> Aux1: SPX/NDX, Aux2: ES/NQ
   * Dynamically tracks the rightmost visible (or crosshair-hovered) trading day's exact basis & ratio.
   */
  private renderAuxPriceAxes(): void {
    if (!this.auxAxisVisible) return;
    const { mainRole, auxRoles, labels } = getAxisRotation(this.activeSymbol, this.dataProvider);
    if (auxRoles.length === 0) return;

    const canvas = this.auxCanvas;
    const rect = canvas.parentElement?.getBoundingClientRect();
    if (!rect || rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(rect.width);
    const height = Math.round(rect.height);
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const panes = this.chart.panes();
    const pane0Height = panes[0]
      ? Math.min(height, Math.round(panes[0].getHeight()))
      : Math.max(0, height - 28);
    const { col1, col2 } = this.getAuxColWidths();
    const cols: Array<{ role: AxisRole; x: number; w: number }> =
      auxRoles.length === 2
        ? [
            { role: auxRoles[0]!, x: 0, w: col1 },
            { role: auxRoles[1]!, x: col1, w: Math.max(col2, width - col1) },
          ]
        : [{ role: auxRoles[0]!, x: 0, w: Math.max(col1, width) }];
    const headerH = 22;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    ctx.fillStyle = '#fafbfd';
    ctx.fillRect(0, 0, width, headerH);

    ctx.strokeStyle = '#e0e3eb';
    ctx.lineWidth = 1;
    ctx.beginPath();
    if (cols.length === 2) {
      ctx.moveTo(col1 + 0.5, 0);
      ctx.lineTo(col1 + 0.5, height);
    }
    ctx.moveTo(0, headerH + 0.5);
    ctx.lineTo(width, headerH + 0.5);
    if (pane0Height > headerH && pane0Height < height) {
      ctx.moveTo(0, pane0Height + 0.5);
      ctx.lineTo(width, pane0Height + 0.5);
    }
    ctx.stroke();

    const { dominantDate, lastVisibleBar } = this.computeDominantVisibleDate();
    const activeCrosshairTime = !this.isDraggingChart ? this.crosshairTimeSec : null;
    const refDate =
      activeCrosshairTime !== null
        ? isHigherTimeframe(this.timeframe)
          ? getEtCalendarDateKey(activeCrosshairTime)
          : getTradingDayKey(activeCrosshairTime)
        : dominantDate ?? this.latestLive?.liveTradingDate ?? null;
    const { basis, ratio } = this.resolveMappingForDate(refDate);

    const formatHeader = (role: AxisRole): string => {
      if (role === 'future' && basis !== null) return `${labels.future} ${fmtSigned(basis, 1)}`;
      if (role === 'index' && mainRole === 'future' && basis !== null) {
        return `${labels.index} ${fmtSigned(-basis, 1)}`;
      }
      return labels[role];
    };

    ctx.font = "600 10px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillStyle = '#64748b';
    for (const col of cols) {
      ctx.fillText(formatHeader(col.role), col.x + col.w / 2, headerH / 2 + 0.5);
    }

    if (this.displayBars.length === 0 || pane0Height <= headerH + 20) {
      ctx.restore();
      return;
    }

    const activeSeries = this.chartMode === 'area' ? this.areaSeries : this.candleSeries;
    const mainTop = activeSeries.coordinateToPrice(headerH + 4);
    const mainBot = activeSeries.coordinateToPrice(pane0Height - 4);
    if (mainTop === null || mainBot === null || !Number.isFinite(mainTop) || !Number.isFinite(mainBot)) {
      ctx.restore();
      return;
    }

    const mainMin = Math.min(mainTop, mainBot);
    const mainMax = Math.max(mainTop, mainBot);
    const maxTicks = Math.max(4, Math.floor((pane0Height - headerH) / 42));

    const anchorBar = this.isAtRightEdge
      ? this.displayBars[this.displayBars.length - 1] ?? null
      : lastVisibleBar;
    const anchorDate = anchorBar
      ? isHigherTimeframe(this.timeframe)
        ? getEtCalendarDateKey(anchorBar.time)
        : getTradingDayKey(anchorBar.time)
      : refDate;
    const anchorMatchesRef = anchorDate === refDate;
    const anchorMainPrice = anchorMatchesRef ? anchorBar?.close ?? null : null;
    const anchorVwap =
      anchorMatchesRef && anchorBar ? this.vwapByDisplayTime.get(anchorBar.time) ?? null : null;

    const badgeYs: number[] = [];
    const yVwapCoord =
      this.vwapVisible && this.getEffectiveVolumeMode() !== 'none' && anchorVwap !== null
        ? activeSeries.priceToCoordinate(anchorVwap)
        : null;
    if (yVwapCoord !== null) badgeYs.push(yVwapCoord);

    const yAnchorCoord =
      anchorMainPrice !== null ? activeSeries.priceToCoordinate(anchorMainPrice) : null;
    if (yAnchorCoord !== null) badgeYs.push(yAnchorCoord);

    if (this.crosshairY !== null && this.crosshairY > headerH && this.crosshairY < pane0Height) {
      badgeYs.push(this.crosshairY);
    }

    const collidesWith = (y: number, ys: readonly number[]) => ys.some((by) => Math.abs(y - by) < 15);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, headerH + 1, width, Math.max(0, pane0Height - headerH - 1));
    ctx.clip();

    const drawRoleTicks = (colX: number, colW: number, targetRole: AxisRole) => {
      const auxLow = convertRolePrice(mainMin, mainRole, targetRole, basis, ratio, false);
      const auxHigh = convertRolePrice(mainMax, mainRole, targetRole, basis, ratio, false);
      if (auxLow === null || auxHigh === null) return;
      const minVal = Math.min(auxLow, auxHigh);
      const maxVal = Math.max(auxLow, auxHigh);
      const minStep = targetRole === 'etf' ? 0.5 : 0.25;
      const step = Math.max(minStep, computeNiceStep(maxVal - minVal, maxTicks));
      const firstTick = Math.ceil(minVal / step) * step;

      ctx.font = "400 11px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
      ctx.fillStyle = '#475569';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';

      for (let p = firstTick; p <= maxVal + step * 0.001; p += step) {
        const mappedMain = convertRolePrice(p, targetRole, mainRole, basis, ratio, false);
        if (mappedMain === null) continue;
        const y = activeSeries.priceToCoordinate(mappedMain);
        if (y === null || y < headerH + 10 || y > pane0Height - 10) continue;
        if (collidesWith(y, badgeYs)) continue;
        ctx.fillText(p.toFixed(2), colX + colW - 5, y);
      }
    };

    for (const col of cols) {
      drawRoleTicks(col.x, col.w, col.role);
    }

    const drawBadge = (
      colX: number,
      colW: number,
      y: number,
      text: string,
      bg: string,
      fg: string,
    ) => {
      if (y < headerH + 8 || y > pane0Height - 8) return;
      const h = 17;
      const top = Math.round(y - h / 2);
      ctx.fillStyle = bg;
      ctx.fillRect(colX + 1, top, colW - 2, h);
      ctx.fillStyle = fg;
      ctx.font = "600 11px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(text, colX + colW - 5, top + h / 2 + 0.5);
    };

    if (yVwapCoord !== null && anchorVwap !== null) {
      for (const col of cols) {
        const v = convertRolePrice(anchorVwap, mainRole, col.role, basis, ratio, true);
        if (v !== null) drawBadge(col.x, col.w, yVwapCoord, v.toFixed(2), '#ca8a04', '#ffffff');
      }
    }

    if (yAnchorCoord !== null && anchorMainPrice !== null) {
      const isUp = anchorBar ? anchorBar.close >= anchorBar.open : true;
      const badgeBg = isUp ? '#089981' : '#f23645';
      for (const col of cols) {
        const p = convertRolePrice(anchorMainPrice, mainRole, col.role, basis, ratio, true);
        if (p !== null) drawBadge(col.x, col.w, yAnchorCoord, p.toFixed(2), badgeBg, '#ffffff');
      }
    }

    if (this.crosshairY !== null && this.crosshairY > headerH && this.crosshairY < pane0Height) {
      const hoverMain = activeSeries.coordinateToPrice(this.crosshairY);
      if (hoverMain !== null && Number.isFinite(hoverMain)) {
        for (const col of cols) {
          const h = convertRolePrice(hoverMain, mainRole, col.role, basis, ratio, true);
          if (h !== null) drawBadge(col.x, col.w, this.crosshairY, h.toFixed(2), '#131722', '#ffffff');
        }
      }
    }

    ctx.restore();

    if (pane0Height + 6 < height) {
      ctx.font = "500 9.5px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
      ctx.fillStyle = '#787b86';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const midY = pane0Height + (height - pane0Height) / 2;
      const refLabel = refDate
        ? isHigherTimeframe(this.timeframe)
          ? refDate
          : refDate.slice(5)
        : '--';
      ctx.fillText(refLabel, cols[0]!.x + cols[0]!.w / 2, midY);
      if (cols.length === 2) {
        const isLiveDay = this.isAtRightEdge && refDate === this.latestLive?.liveTradingDate;
        const col2Label = isLiveDay
          ? this.latestLive?.spySessionLabel ?? '实时'
          : ratio !== null
            ? `${ratio.toFixed(2)}x`
            : '--';
        ctx.fillText(col2Label, cols[1]!.x + cols[1]!.w / 2, midY);
      }
    }

    ctx.restore();
  }

  destroy(): void {
    if (this.liveTickFlushTimer !== null) {
      window.clearTimeout(this.liveTickFlushTimer);
      this.liveTickFlushTimer = null;
    }
    window.removeEventListener('keydown', this.keyDownHandler);
    window.removeEventListener('pointerup', this.pointerUpHandler);
    window.removeEventListener('pointercancel', this.pointerUpHandler);
    this.resizeObserver.disconnect();
    this.chart.remove();
  }
}

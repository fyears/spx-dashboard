import { installApiAuthFetchInterceptor } from './apiAuth.ts';
import { CollectorWsClient } from './collectorWs.ts';
import {
  computeCausalCallFlexTopSignals,
  computeSkewbotFrame,
  createEmptySessionState,
  filterSkewbotDisplaySeries,
  findRichStrikes,
  isInCloseTrimWindow,
  isRthEtTimestamp,
  isSpxExtendedOptionEtTimestamp,
  reconstructReplayFrame,
  stabilizeCausalLiquidity,
  type SkewbotCloseTrimMinutes,
  type SkewbotComputedFrame,
  type SkewbotSeriesPoint,
  type SkewbotSessionState,
  type TermExpiryNode,
} from '../shared/skewbotMath.ts';
import type {
  SkewbotExpirationInfo,
  SkewbotHistoryDateInfo,
  SkewbotHistoryResponse,
  SkewbotOptionContract,
  SkewbotSavePointsRequest,
  SkewbotSpxExpirationsResponse,
  SkewbotSpxSnapshotResponse,
} from '../shared/types.ts';
import {
  CHART_PAD,
  SUBCURVE_DEFS,
  createDefaultSeriesVisibility,
  renderCurveChart,
  renderFdvChart,
  renderFlexChart,
  renderLiquidityChart,
  renderShearChart,
  renderTermChart,
  renderTiltChart,
  type AxisRange,
  type BoxSelectOverlay,
  type ChartCtrlFlags,
  type ChartHoverState,
  type ChartZoomState,
  type RenderedBounds,
  type SubcurveView,
  type TermDotPosition,
  type TermPin,
} from './skewbotCharts.ts';

installApiAuthFetchInterceptor();

const STORAGE_PREFIX = 'spx-skewbot.session.v2.';
const etDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const etHmFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const etHmsFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function getEtToday(): string {
  return etDateFmt.format(Date.now());
}

function isRthEt(ms = Date.now()): boolean {
  return isRthEtTimestamp(ms);
}

const ctrl: ChartCtrlFlags = {
  tiltQuote: true,
  tiltTxn: true,
  tiltRichness: true,
  tiltFlip: false,
  tiltSpot: true,
  flexFull: false,
  flexQuote: true,
  flexTxn: true,
  flexPeaks: true,
  flexTopShort: true,
  flexGex: false,
  flexBars: false,
  flexSpot: true,
  shearFull: false,
  shearQuote: true,
  shearTxn: true,
  shearPeaks: true,
  shearGex: false,
  shearSpot: true,
  fdvNorm: false,
  fdvWings: true,
  fdvSpot: true,
  liqOtm: true,
  liqItm: true,
  liqCalls: true,
  liqPuts: true,
  liqSpot: true,
  curveQuote: true,
  curveTxn: true,
  curveArrows: true,
  curveErr: true,
  curveOtm: true,
  curveItm: false,
  termWings: true,
  termBracket: true,
  series: createDefaultSeriesVisibility(),
};

const FDV_WING_KEYS = ['P10', 'P20', 'P40', 'C40', 'C20', 'C10'] as const;

type BooleanCtrlKey = Exclude<keyof ChartCtrlFlags, 'series'>;

const CTRL_MAP: Record<string, BooleanCtrlKey> = {
  'tilt-richness': 'tiltRichness',
  'tilt-flip': 'tiltFlip',
  'tilt-spot': 'tiltSpot',
  'flex-full': 'flexFull',
  'flex-peaks': 'flexPeaks',
  'flex-top': 'flexTopShort',
  'flex-gex': 'flexGex',
  'flex-bars': 'flexBars',
  'flex-spot': 'flexSpot',
  'shear-full': 'shearFull',
  'shear-peaks': 'shearPeaks',
  'shear-gex': 'shearGex',
  'shear-spot': 'shearSpot',
  'fdv-norm': 'fdvNorm',
  'fdv-wings': 'fdvWings',
  'fdv-spot': 'fdvSpot',
  'liq-otm': 'liqOtm',
  'liq-itm': 'liqItm',
  'liq-calls': 'liqCalls',
  'liq-puts': 'liqPuts',
  'liq-spot': 'liqSpot',
  'curve-quote': 'curveQuote',
  'curve-txn': 'curveTxn',
  'curve-arrows': 'curveArrows',
  'curve-err': 'curveErr',
  'curve-otm': 'curveOtm',
  'curve-itm': 'curveItm',
  'term-wings': 'termWings',
  'term-bracket': 'termBracket',
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const connDot = $<HTMLSpanElement>('sb-conn-dot');
const dbBadge = $<HTMLSpanElement>('sb-db-badge');
const authBanner = $<HTMLDivElement>('sb-auth-banner');
const authMsg = $<HTMLSpanElement>('sb-auth-msg');
const activeDateBadge = $<HTMLSpanElement>('sb-active-date-badge');
const datePrevBtn = $<HTMLButtonElement>('sb-date-prev-btn');
const dateNextBtn = $<HTMLButtonElement>('sb-date-next-btn');
const dateSelect = $<HTMLSelectElement>('session-date-select');
const frontSelect = $<HTMLSelectElement>('front-expiry-select');
const pollSelect = $<HTMLSelectElement>('poll-interval-select');
const timespanSelect = $<HTMLSelectElement>('timespan-select');
const refreshBtn = $<HTMLButtonElement>('sb-refresh-btn');
const clearBtn = $<HTMLButtonElement>('sb-clear-btn');
const closeTrimBadge = $<HTMLSpanElement>('sb-close-trim-badge');
const loadingOverlay = $<HTMLDivElement>('sb-loading-overlay');
const loadingTitleEl = $<HTMLDivElement>('sb-loading-title');
const loadingSubEl = $<HTMLDivElement>('sb-loading-sub');
const scrubRange = $<HTMLInputElement>('scrub-range');
const scrubTimeEl = $<HTMLSpanElement>('scrub-time');
const scrubCountEl = $<HTMLSpanElement>('scrub-count');
const scrubPlayBtn = $<HTMLButtonElement>('scrub-play-btn');

const canvases = {
  tilt: $<HTMLCanvasElement>('canvas-tilt'),
  flex: $<HTMLCanvasElement>('canvas-flex'),
  shear: $<HTMLCanvasElement>('canvas-shear'),
  fdv: $<HTMLCanvasElement>('canvas-fdv'),
  liquidity: $<HTMLCanvasElement>('canvas-liquidity'),
  curve: $<HTMLCanvasElement>('canvas-curve'),
  term: $<HTMLCanvasElement>('canvas-term'),
};

const TIME_VIEWS = new Set(['tilt', 'fdv', 'flex', 'shear', 'liquidity']);
const hovers: Record<string, ChartHoverState> = {};
const zooms: Record<string, ChartZoomState> = {};
const boundsMap: Record<string, RenderedBounds | null> = {};
const boxSelects: Record<string, BoxSelectOverlay | null> = {};
let sharedTimeRange: AxisRange | null = null;
let sharedHoverMs: number | null = null;
let expirations: SkewbotExpirationInfo[] = [];
let historyDates: SkewbotHistoryDateInfo[] = [];
let reviewDate: string | null = null; // null = Live today
let offHoursDisplayDate: string | null = null;
let session = loadLocalSession(getEtToday(), '');
let latestFrame: SkewbotComputedFrame | null = null;
let cachedTermChains: Record<string, SkewbotOptionContract[]> = {};
let lastTermFetchMs = 0;
let termPins: TermPin[] = [];
let lastTermDots: TermDotPosition[] = [];
let pollTimer: number | null = null;
let playTimer: number | null = null;
let inFlight = false;
let scrubberFollowLive = true;
let scrubberCursor = -1;
let lastDbFlushMs = 0;
const savedTimeSecs = new Set<number>();
let latestTakerNetUsd: number | null = null;
let doRuntimeActive = false;
let collectorWsClient: CollectorWsClient | null = null;
let historyReqSeq = 0;
let liveBackTermNodes: TermExpiryNode[] = [];

type SkewbotSessionDisplayMode = 'rth' | 'extended';
const CLOSE_TRIM_STORAGE_KEY = 'spx-skewbot.closeTrimMin.v1';
const SESSION_MODE_STORAGE_KEY = 'spx-skewbot.sessionMode.v1';
const HISTORY_CACHE_LIMIT = 6;
interface CachedHistoryEntry {
  frontExpiry: string;
  points: SkewbotSeriesPoint[];
  savedSecs: number[];
  pointCount: number;
}

function loadSavedCloseTrim(): SkewbotCloseTrimMinutes {
  try {
    const raw = Number(localStorage.getItem(CLOSE_TRIM_STORAGE_KEY));
    if (raw === 5 || raw === 30) return raw;
  } catch { /* ignore */ }
  return 0;
}

function saveCloseTrim(min: SkewbotCloseTrimMinutes): void {
  try {
    localStorage.setItem(CLOSE_TRIM_STORAGE_KEY, String(min));
  } catch { /* ignore */ }
}

function loadSavedSessionMode(): SkewbotSessionDisplayMode | null {
  try {
    const raw = localStorage.getItem(SESSION_MODE_STORAGE_KEY);
    if (raw === 'rth' || raw === 'extended') return raw;
  } catch { /* ignore */ }
  return null;
}

function saveSessionMode(mode: SkewbotSessionDisplayMode): void {
  try {
    localStorage.setItem(SESSION_MODE_STORAGE_KEY, mode);
  } catch { /* ignore */ }
}

let closeTrimMin: SkewbotCloseTrimMinutes = loadSavedCloseTrim();
let savedSessionMode: SkewbotSessionDisplayMode | null = loadSavedSessionMode();
const fetchedLiveDates = new Set<string>();
let historyLoading = false;
let historyLoadingLabel = '';
let historyLoadError: string | null = null;
let historyAbortCtrl: AbortController | null = null;
const historyCache = new Map<string, CachedHistoryEntry>();

function getEffectiveIncludeExtended(): boolean {
  if (savedSessionMode === 'extended') return true;
  if (savedSessionMode === 'rth') return false;
  return session.series.length > 0 && !session.series.some((p) => isRthEt(p.timeMs));
}

function syncSessionModeUi(): void {
  const activeMode: SkewbotSessionDisplayMode = getEffectiveIncludeExtended() ? 'extended' : 'rth';
  document.querySelectorAll<HTMLButtonElement>('#sb-session-mode-group .sb-seg[data-session-mode]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.sessionMode === activeMode);
  });
}

function syncCloseTrimUi(): void {
  document.querySelectorAll<HTMLButtonElement>('.sb-seg[data-close-trim]').forEach((btn) => {
    const val = Number(btn.dataset.closeTrim ?? 0);
    btn.classList.toggle('active', val === closeTrimMin);
  });
  if (closeTrimMin > 0) {
    const cutoffLabel = closeTrimMin === 5 ? '15:55' : closeTrimMin === 30 ? '15:30' : '16:00';
    closeTrimBadge.textContent = `已忽略收盘前 ${closeTrimMin}m (<${cutoffLabel} ET)`;
    closeTrimBadge.classList.remove('hidden');
  } else {
    closeTrimBadge.textContent = '';
    closeTrimBadge.classList.add('hidden');
  }
}

function setHistoryLoading(
  active: boolean,
  targetLabel = '',
  subText = '正在从数据库拉取当日 5s 隐波曲面与指标序列',
): void {
  historyLoading = active;
  historyLoadingLabel = active ? targetLabel : '';
  loadingOverlay.classList.toggle('hidden', !active);
  loadingOverlay.setAttribute('aria-busy', active ? 'true' : 'false');
  activeDateBadge.classList.toggle('loading', active);
  refreshBtn.disabled = active;
  refreshBtn.textContent = active ? '加载中...' : '↻ 刷新';
  if (active) {
    loadingTitleEl.textContent = targetLabel ? `正在加载 ${targetLabel} 数据...` : '正在加载数据...';
    loadingSubEl.textContent = subText;
  }
}

function getValidatedCachedHistory(targetDate: string): CachedHistoryEntry | null {
  if (targetDate >= getEtToday()) return null;
  const cached = historyCache.get(targetDate);
  if (!cached) return null;
  const meta = historyDates.find((d) => d.sessionDate === targetDate);
  if (meta && meta.pointCount !== cached.pointCount) {
    historyCache.delete(targetDate);
    return null;
  }
  historyCache.delete(targetDate);
  historyCache.set(targetDate, cached);
  return cached;
}

function cacheHistoryEntry(targetDate: string, entry: CachedHistoryEntry): void {
  if (targetDate >= getEtToday() || entry.points.length === 0) return;
  historyCache.delete(targetDate);
  historyCache.set(targetDate, entry);
  while (historyCache.size > HISTORY_CACHE_LIMIT) {
    const oldestKey = historyCache.keys().next().value;
    if (!oldestKey) break;
    historyCache.delete(oldestKey);
  }
}

function applyCachedHistory(targetDate: string, cached: CachedHistoryEntry, followLive: boolean): void {
  savedTimeSecs.clear();
  for (const sec of cached.savedSecs) savedTimeSecs.add(sec);
  session = createEmptySessionState(targetDate, cached.frontExpiry || targetDate);
  session.series = cached.points;
  scrubberFollowLive = followLive;
  scrubberCursor = Math.max(0, cached.points.length - 1);
  historyLoadError = null;
  dbBadge.textContent = `DB ${savedTimeSecs.size} pts`;
}

function upsertPointSorted(series: SkewbotSeriesPoint[], pt: SkewbotSeriesPoint): SkewbotSeriesPoint[] {
  const sec = Math.floor(pt.timeMs / 1000);
  const idx = series.findIndex((p) => Math.floor(p.timeMs / 1000) === sec);
  const next = [...series];
  if (idx >= 0) next[idx] = pt;
  else {
    next.push(pt);
    next.sort((a, b) => a.timeMs - b.timeMs);
  }
  return next.slice(-2400);
}

function updateTakerAndFwdKpis(p: SkewbotSeriesPoint, frameView: SkewbotComputedFrame | null): void {
  const fwdEl = document.getElementById('kpi-fwd');
  if (fwdEl) {
    const fwd = p.impliedForward ?? frameView?.impliedForward;
    fwdEl.textContent = fwd && fwd > 0 ? fwd.toFixed(2) : '--';
  }
  const takerEl = document.getElementById('kpi-taker');
  if (takerEl) {
    const net =
      p.flow !== undefined
        ? p.flow.netCallUsd + p.flow.netPutUsd
        : latestTakerNetUsd;
    if (net !== null && net !== undefined && Number.isFinite(net)) {
      const m = net / 1e6;
      takerEl.textContent = `${m >= 0 ? '+' : ''}${m.toFixed(2)}M`;
      takerEl.style.color = net >= 0 ? '#22c55e' : '#ef4444';
    } else {
      takerEl.textContent = '--';
      takerEl.style.removeProperty('color');
    }
  }
}

function loadLocalSession(sessionDate: string, frontExpiry: string): SkewbotSessionState {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + sessionDate);
    if (raw) {
      const parsed = JSON.parse(raw) as SkewbotSessionState;
      if (parsed && Array.isArray(parsed.series)) return parsed;
    }
  } catch { /* ignore */ }
  return createEmptySessionState(sessionDate, frontExpiry);
}

function saveLocalSession(s: SkewbotSessionState): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + s.sessionDate, JSON.stringify(s));
  } catch { /* ignore */ }
}

function mergeSeriesPoints(a: SkewbotSeriesPoint[], b: SkewbotSeriesPoint[]): SkewbotSeriesPoint[] {
  const bySec = new Map<number, SkewbotSeriesPoint>();
  for (const p of a) if (isSpxExtendedOptionEtTimestamp(p.timeMs)) bySec.set(Math.floor(p.timeMs / 1000), p);
  for (const p of b) if (isSpxExtendedOptionEtTimestamp(p.timeMs)) bySec.set(Math.floor(p.timeMs / 1000), p);
  return Array.from(bySec.values()).sort((x, y) => x.timeMs - y.timeMs).slice(-2400);
}

function formatGex(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return v.toFixed(0);
}

function getActiveDisplayDate(): string {
  return reviewDate ?? offHoursDisplayDate ?? session.sessionDate ?? getEtToday();
}

function renderDateSelect(): void {
  const today = getEtToday();
  const activeDate = reviewDate ?? offHoursDisplayDate;
  dateSelect.innerHTML = '';
  const liveOpt = document.createElement('option');
  liveOpt.value = '__LIVE__';
  liveOpt.textContent = `Live (${today})`;
  dateSelect.appendChild(liveOpt);
  for (const d of historyDates) {
    const opt = document.createElement('option');
    opt.value = d.sessionDate;
    opt.textContent = `${d.sessionDate} (${d.pointCount} pts)`;
    dateSelect.appendChild(opt);
  }
  if (activeDate && !historyDates.some((d) => d.sessionDate === activeDate)) {
    const tmpOpt = document.createElement('option');
    tmpOpt.value = activeDate;
    tmpOpt.textContent = `${activeDate} (加载中)`;
    dateSelect.appendChild(tmpOpt);
  }
  dateSelect.value = activeDate ?? '__LIVE__';

  if (reviewDate) {
    activeDateBadge.textContent = `回放 ${reviewDate}`;
  } else if (offHoursDisplayDate) {
    activeDateBadge.textContent = `最近 ${offHoursDisplayDate}`;
  } else {
    activeDateBadge.textContent = `LIVE ${today}`;
  }

  const idx = activeDate ? historyDates.findIndex((d) => d.sessionDate === activeDate) : -1;
  const hasOlder =
    activeDate === null ? historyDates.length > 0 : idx >= 0 && idx + 1 < historyDates.length;
  const hasNewer =
    activeDate !== null &&
    (idx > 0 || (reviewDate !== null && (idx === 0 || (isRthEt(Date.now()) && idx < 0))));
  datePrevBtn.disabled = !hasOlder;
  dateNextBtn.disabled = !hasNewer;
}

async function fetchBackendHistory(
  targetDate: string,
  opts: { showLoading?: boolean; forceRefresh?: boolean; keepLoadingOnFinish?: boolean } = {},
): Promise<void> {
  const reqId = ++historyReqSeq;
  historyAbortCtrl?.abort();
  const abortCtrl = new AbortController();
  historyAbortCtrl = abortCtrl;
  historyLoadError = null;
  if (opts.showLoading) {
    setHistoryLoading(true, targetDate, '正在从数据库拉取当日 5s 隐波曲面与指标序列');
  }
  try {
    const qs = new URLSearchParams({ date: targetDate });
    const res = await fetch(`/api/skewbot/spx/history?${qs.toString()}`, {
      signal: abortCtrl.signal,
    });
    if (reqId !== historyReqSeq) return;
    if (!res.ok) {
      historyLoadError = `HTTP ${res.status}`;
      dbBadge.textContent = 'DB 加载失败';
      return;
    }
    const data = (await res.json()) as SkewbotHistoryResponse;
    if (reqId !== historyReqSeq) return;
    if (!data.ok) {
      historyLoadError = data.error || '服务端返回失败';
      dbBadge.textContent = 'DB 加载失败';
      return;
    }
    historyDates = data.dates ?? [];
    const loaded: SkewbotSeriesPoint[] = [];
    const targetSaved = new Set<number>();
    for (const sp of data.points) {
      try {
        const parsed = JSON.parse(sp.payloadJson) as SkewbotSeriesPoint;
        if (parsed && typeof parsed.timeMs === 'number' && isSpxExtendedOptionEtTimestamp(parsed.timeMs)) {
          loaded.push(parsed);
          targetSaved.add(sp.timeSec);
        }
      } catch { /* ignore */ }
    }
    const meta = historyDates.find((d) => d.sessionDate === targetDate);
    cacheHistoryEntry(targetDate, {
      frontExpiry: data.frontExpiry,
      points: loaded,
      savedSecs: Array.from(targetSaved),
      pointCount: meta?.pointCount ?? data.points.length,
    });
    if (reviewDate === targetDate) {
      savedTimeSecs.clear();
      for (const sec of targetSaved) savedTimeSecs.add(sec);
      session = createEmptySessionState(targetDate, data.frontExpiry || targetDate);
      session.series = loaded;
      scrubberFollowLive = false;
      scrubberCursor = Math.max(0, loaded.length - 1);
    } else if (!reviewDate && offHoursDisplayDate === targetDate) {
      savedTimeSecs.clear();
      for (const sec of targetSaved) savedTimeSecs.add(sec);
      session = createEmptySessionState(targetDate, data.frontExpiry || targetDate);
      session.series = loaded;
      scrubberFollowLive = true;
      scrubberCursor = Math.max(0, loaded.length - 1);
    } else if (!reviewDate && loaded.length > 0) {
      for (const sec of targetSaved) savedTimeSecs.add(sec);
      if (!session.frontExpiry && data.frontExpiry) session.frontExpiry = data.frontExpiry;
      session.series = mergeSeriesPoints(session.series, loaded);
      saveLocalSession(session);
    }
    renderDateSelect();
    dbBadge.textContent = `DB ${savedTimeSecs.size} pts`;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') return;
    if (reqId === historyReqSeq) {
      historyLoadError = err instanceof Error ? err.message : '网络请求失败';
      dbBadge.textContent = 'DB 加载失败';
    }
  } finally {
    if (historyAbortCtrl === abortCtrl) {
      historyAbortCtrl = null;
    }
    if (reqId === historyReqSeq) {
      if (!opts.keepLoadingOnFinish) {
        setHistoryLoading(false);
      }
      renderAll();
    }
  }
}

async function flushPointsToBackend(force = false): Promise<void> {
  if (reviewDate || offHoursDisplayDate !== null || !isRthEt(Date.now()) || !session.frontExpiry || session.series.length === 0) return;
  const now = Date.now();
  if (!force && now - lastDbFlushMs < 10_000) return;
  const unsaved = session.series.filter((p) => isRthEt(p.timeMs) && !savedTimeSecs.has(Math.floor(p.timeMs / 1000)));
  if (unsaved.length === 0) return;
  lastDbFlushMs = now;
  const batch = unsaved.slice(-80);
  const body: SkewbotSavePointsRequest = {
    sessionDate: session.sessionDate,
    frontExpiry: session.frontExpiry,
    points: batch.map((p) => ({
      timeSec: Math.floor(p.timeMs / 1000),
      spot: p.spot,
      payloadJson: JSON.stringify(p),
    })),
  };
  try {
    const res = await fetch('/api/skewbot/spx/points', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.ok) {
      for (const p of batch) savedTimeSecs.add(Math.floor(p.timeMs / 1000));
      dbBadge.textContent = `DB ${savedTimeSecs.size} pts`;
    }
  } catch { /* non-fatal */ }
}

function getFilteredSeries(): SkewbotSeriesPoint[] {
  return filterSkewbotDisplaySeries(session.series, {
    closeTrimMinutes: closeTrimMin,
    timespanMs: Number(timespanSelect.value || 0),
    includeExtended: getEffectiveIncludeExtended(),
  });
}

function resetDiagnosticsUi(modeNote: string): void {
  const clearText = (id: string, text = '--') => {
    const el = document.getElementById(id);
    if (el) {
      el.textContent = text;
      el.style.removeProperty('color');
    }
  };
  clearText('kpi-spot');
  clearText('kpi-chg');
  clearText('kpi-fwd');
  clearText('kpi-straddle');
  clearText('kpi-tilt');
  clearText('kpi-flex');
  clearText('kpi-taker');
  clearText('kpi-shear');
  clearText('kpi-gex');
  clearText('kpi-regime-pill', 'REGIME: --');
  clearText('kpi-term-pill', 'Term: --');
  clearText('kpi-liq-pill', 'Liq(压力): --');
  clearText('sb-mode-note', modeNote);
  clearText('sub-tilt');
  clearText('sub-flex');
  const flexTopBadge = document.getElementById('badge-flex-top');
  if (flexTopBadge) {
    flexTopBadge.textContent = '▼ 摸顶做空';
    flexTopBadge.classList.remove('sb-badge-short-caution');
    flexTopBadge.classList.add('hidden');
  }
  clearText('badge-shear', 'Shear --');
  clearText('sub-shear');
  clearText('sub-fdv');
  clearText('sub-liq');
  clearText('side-time');
  clearText('side-regime-box');
  clearText('side-call-tilt');
  clearText('side-put-tilt');
  clearText('side-call-rich');
  clearText('side-put-rich');
  clearText('side-flex');
  clearText('side-shear');
  clearText('side-liq');
  clearText('side-gex');
  clearText('side-term-state');
  const termTable = document.getElementById('side-term-table');
  if (termTable) termTable.textContent = '等待期限数据...';
}

function updateDiagnostics(
  pts: SkewbotSeriesPoint[],
  activeIdx: number,
  frameView: SkewbotComputedFrame | null = latestFrame,
  fullRthPts: SkewbotSeriesPoint[] = pts,
): void {
  const p = pts[activeIdx];
  const f3 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(3) : '--');
  const f2 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(2) : '--');
  const activeDate = getActiveDisplayDate();
  scrubRange.max = String(Math.max(0, pts.length - 1));
  scrubRange.value = String(Math.max(0, activeIdx));
  scrubCountEl.textContent = `${pts.length} pts`;
  scrubTimeEl.textContent = p
    ? `${etDateFmt.format(new Date(p.timeMs))} ${etHmFmt.format(new Date(p.timeMs))} ET`
    : `${activeDate} --:-- ET`;
  if (!p) {
    let note: string;
    if (historyLoading) {
      note = `正在加载 ${historyLoadingLabel || activeDate} 历史数据...`;
    } else if (session.series.length > 0 && !getEffectiveIncludeExtended() && !session.series.some((x) => isRthEt(x.timeMs))) {
      note = `已有 ${session.series.length} 条盘外 GTH/Curb 记录，点击上方“含GTH”即可查看（当前“仅RTH”）`;
    } else if (session.series.length > 0 && closeTrimMin > 0) {
      note = `当前全部 ${session.series.length} 条记录均位于收盘前 ${closeTrimMin}m 忽略区间，切换为“全天”可查看`;
    } else if (historyLoadError) {
      note = `加载 ${activeDate} 失败：${historyLoadError}（可点击“↻ 刷新”重试）`;
    } else {
      note = reviewDate
        ? `历史回放 (${reviewDate}) · 暂无记录`
        : offHoursDisplayDate
          ? `非 RTH 时段 · 显示最近交易日 ${offHoursDisplayDate}`
          : `实时模式 (${activeDate}) · 等待数据...`;
    }
    resetDiagnosticsUi(note);
    return;
  }

  const liqSmoothed = stabilizeCausalLiquidity(pts);
  const liq = liqSmoothed[activeIdx] ?? p.liquidity;
  const ptDate = etDateFmt.format(new Date(p.timeMs));
  const tStr = etHmsFmt.format(new Date(p.timeMs));
  $<HTMLElement>('kpi-spot').textContent = p.spot.toFixed(2);
  updateTakerAndFwdKpis(p, frameView);
  $<HTMLElement>('kpi-straddle').textContent = p.atmStraddleIv !== null ? `${(p.atmStraddleIv * 100).toFixed(2)}%` : '--';
  $<HTMLElement>('kpi-tilt').textContent = `${f3(p.tilt.callDealer)} / ${f3(p.tilt.putDealer)}`;
  $<HTMLElement>('kpi-flex').textContent = `${f3(p.flex.fullDealer)}`;
  $<HTMLElement>('kpi-shear').textContent = `${f3(p.shear.fullDealer)}`;
  const gexEl = $<HTMLElement>('kpi-gex');
  gexEl.textContent = formatGex(p.netGexUsd);
  gexEl.style.color = p.netGexUsd >= 0 ? '#22c55e' : '#a855f7';

  const regime = frameView?.surfaceRegime ?? 'Recorded Session';
  $<HTMLElement>('kpi-regime-pill').textContent = `REGIME: ${regime.toUpperCase()}`;
  $<HTMLElement>('kpi-term-pill').textContent = `Term: ${frameView?.termState ?? '--'}`;
  $<HTMLElement>('kpi-liq-pill').textContent = `Liq(压力): C ${f2(liq.otmCalls)} · P ${f2(liq.otmPuts)}`;
  const trimNote = closeTrimMin > 0 ? ` · 已忽略收盘前 ${closeTrimMin}m` : '';
  $<HTMLElement>('sb-mode-note').textContent = (
    reviewDate
      ? `历史回放 (${reviewDate}) · 当前帧 ${tStr} ET`
      : offHoursDisplayDate
        ? `非 RTH 时段 · 显示最近交易日 ${offHoursDisplayDate} (09:30–16:00 ET)`
        : `实时录制中 · 最近刷新 ${tStr} ET · 自动落库 SQLite/D1`
  ) + trimNote;

  $<HTMLElement>('sub-tilt').textContent = `${tStr} ET · QC ${f3(p.tilt.callDealer)} / QP ${f3(p.tilt.putDealer)}`;
  $<HTMLElement>('sub-flex').textContent = `${tStr} ET · quote ${f3(p.flex.fullDealer)} · txn C ${f3(p.flex.callPaper)} / P ${f3(p.flex.putPaper)}`;
  const flexTopBadge = document.getElementById('badge-flex-top');
  if (flexTopBadge) {
    const showTopShort = Boolean(ctrl.series?.['flex:top2s'] ?? ctrl.flexTopShort) && Boolean(ctrl.flexQuote);
    let badgeText: string | null = null;
    let badgeTitle = '';
    let cautionGex = p.netGexUsd > 1e-6;
    if (showTopShort && fullRthPts.length > 0) {
      const topSigs = computeCausalCallFlexTopSignals(fullRthPts);
      let activeSigIdx = topSigs.findIndex((s) => s.timeMs === p.timeMs);
      if (activeSigIdx === -1) activeSigIdx = topSigs.length - 1;
      const curSig = activeSigIdx >= 0 ? topSigs[activeSigIdx] : undefined;
      if (curSig?.rawTriggered) {
        cautionGex = curSig.isPositiveGex;
        badgeText = cautionGex ? '▼ 摸顶做空(正GEX)' : '▼ 摸顶做空';
        badgeTitle = `QuoteCallFlex Z=${curSig.zScore?.toFixed(2) ?? '--'} (30m +2σ=${f2(curSig.upper2s)}) 且 callDealer>${f3(curSig.callDealerAvg)}；${
          cautionGex ? '当前正GEX，建议仅作多单止盈或5m超短参考' : '负/中性GEX，确认1m收线可考虑15m短空(硬止损5pt)'
        }`;
      } else {
        for (let k = activeSigIdx - 1; k >= 0; k--) {
          const prevSig = topSigs[k]!;
          const ageMs = p.timeMs - prevSig.timeMs;
          if (ageMs > 15 * 60_000) break;
          if (prevSig.episodeStart) {
            const remMin = Math.max(1, Math.ceil((15 * 60_000 - ageMs) / 60_000));
            cautionGex = prevSig.isPositiveGex;
            badgeText = cautionGex ? `▼ 摸顶(正GEX · 剩${remMin}m)` : `▼ 摸顶做空 · 剩${remMin}m`;
            badgeTitle = `最近一次「摸顶做空」信号于 ${etHmsFmt.format(new Date(prevSig.timeMs))} ET 触发（Z=${prevSig.zScore?.toFixed(2) ?? '--'}），距15m时间止盈还剩约 ${remMin} 分钟`;
            break;
          }
        }
      }
    }
    if (badgeText) {
      flexTopBadge.textContent = badgeText;
      flexTopBadge.title = badgeTitle;
      flexTopBadge.classList.toggle('sb-badge-short-caution', cautionGex);
      flexTopBadge.classList.remove('hidden');
    } else {
      flexTopBadge.classList.add('hidden');
      flexTopBadge.removeAttribute('title');
    }
  }
  $<HTMLElement>('badge-shear').textContent = `Shear ${f3(p.shear.fullDealer)}`;
  $<HTMLElement>('sub-shear').textContent = `${tStr} ET · Up ${f3(p.shear.upsideDealer)} / Dn ${f3(p.shear.downsideDealer)}`;
  $<HTMLElement>('sub-fdv').textContent = `${tStr} ET · ATM ${p.fdvSmoothed.ATM !== null ? (p.fdvSmoothed.ATM * 100).toFixed(2) + '%' : '--'}`;
  $<HTMLElement>('sub-liq').textContent = `${tStr} ET · OTM C ${f2(liq.otmCalls)} / P ${f2(liq.otmPuts)}`;

  $<HTMLElement>('side-time').textContent = `${ptDate} ${tStr} ET`;
  $<HTMLElement>('side-regime-box').textContent = `${regime} · ${
    reviewDate ? `历史回放 (${reviewDate})` : offHoursDisplayDate ? `非 RTH · 最近交易日 ${offHoursDisplayDate}` : '实时模式'
  }`;
  $<HTMLElement>('side-call-tilt').textContent = `${f3(p.tilt.callDealer)} (T ${f3(p.tilt.callPaper)})`;
  $<HTMLElement>('side-put-tilt').textContent = `${f3(p.tilt.putDealer)} (T ${f3(p.tilt.putPaper)})`;
  const frontContracts = frameView ? frameView.curvesByExpiry[frameView.frontExpiry] ?? [] : [];
  const richStrikes = frontContracts.length > 0 ? findRichStrikes(frontContracts, 2) : null;
  $<HTMLElement>('side-call-rich').textContent =
    richStrikes && richStrikes.calls.length > 0
      ? richStrikes.calls.map((r) => `${r.strike}C +${(r.edgeIv * 100).toFixed(1)}%`).join(' · ')
      : f3(p.tilt.callRichness);
  $<HTMLElement>('side-put-rich').textContent =
    richStrikes && richStrikes.puts.length > 0
      ? richStrikes.puts.map((r) => `${r.strike}P +${(r.edgeIv * 100).toFixed(1)}%`).join(' · ')
      : f3(p.tilt.putRichness);
  $<HTMLElement>('side-flex').textContent = `${f2(p.flex.callDealer)} / ${f2(p.flex.putDealer)}`;
  $<HTMLElement>('side-shear').textContent = `${f3(p.shear.fullDealer)}`;
  $<HTMLElement>('side-liq').textContent = `${f2(liq.otmCalls)} / ${f2(liq.otmPuts)}`;
  $<HTMLElement>('side-gex').textContent = formatGex(p.netGexUsd);

  if (frameView) {
    $<HTMLElement>('side-term-state').textContent = frameView.termState;
    $<HTMLElement>('side-term-table').innerHTML = frameView.termNodes
      .map((n) => `<div class="sb-term-row"><span>${n.expiry.slice(5)} (${n.dteDays}d)</span><strong>${n.deltas.ATM !== null ? (n.deltas.ATM * 100).toFixed(2) + '%' : '--'}</strong></div>`)
      .join('');
    if (frameView.prevClose > 0) {
      const diff = p.spot - frameView.prevClose;
      const pct = (diff / frameView.prevClose) * 100;
      const chgEl = $<HTMLElement>('kpi-chg');
      chgEl.textContent = `${diff >= 0 ? '+' : ''}${diff.toFixed(2)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
      chgEl.style.color = diff >= 0 ? '#22c55e' : '#ef4444';
    } else {
      const chgEl = $<HTMLElement>('kpi-chg');
      chgEl.textContent = '--';
      chgEl.style.removeProperty('color');
    }
  } else {
    const chgEl = $<HTMLElement>('kpi-chg');
    chgEl.textContent = '--';
    chgEl.style.removeProperty('color');
    $<HTMLElement>('side-term-state').textContent = '--';
    $<HTMLElement>('side-term-table').textContent = '等待期限数据...';
  }
}

function renderAll(): void {
  syncSessionModeUi();
  const pts = getFilteredSeries();
  if (scrubberFollowLive || scrubberCursor < 0 || scrubberCursor >= pts.length) {
    scrubberCursor = Math.max(0, pts.length - 1);
  }
  const viewingHistorical = reviewDate !== null || offHoursDisplayDate !== null;
  const liveTrimmed =
    !viewingHistorical &&
    closeTrimMin > 0 &&
    latestFrame !== null &&
    isInCloseTrimWindow(latestFrame.timestampMs, closeTrimMin);
  const isReplay = pts.length > 0 && (!scrubberFollowLive || viewingHistorical || liveTrimmed || scrubberCursor < pts.length - 1);
  const liveFrontEmpty = !latestFrame || (latestFrame.curvesByExpiry[latestFrame.frontExpiry] ?? []).every((c) => c.dealerIv === null && c.paperIv === null);
  const useReplayFrame =
    pts.length > 0 &&
    (viewingHistorical ||
      liveTrimmed ||
      !scrubberFollowLive ||
      scrubberCursor < pts.length - 1 ||
      (!isRthEt(Date.now()) && liveFrontEmpty));
  const replay = useReplayFrame ? reconstructReplayFrame(pts, scrubberCursor, viewingHistorical ? null : latestFrame, session.frontExpiry) : null;
  const activeFrame = replay ? replay.frame : viewingHistorical || liveTrimmed ? null : latestFrame;
  const errStats = isReplay || viewingHistorical ? {} : session.errorStats;
  const regime = activeFrame?.surfaceRegime ?? 'NEUTRAL';
  const fullRthPts = filterSkewbotDisplaySeries(session.series, {
    closeTrimMinutes: closeTrimMin,
    timespanMs: 0,
    includeExtended: false,
  });
  const opts = (view: string) => ({
    regime,
    fullSessionPts: view === 'flex' ? fullRthPts : undefined,
    scrubberIdx: scrubberCursor,
    timeRange: sharedTimeRange,
    zoom: zooms[view],
    boxSelect: boxSelects[view],
    sharedHoverMs,
    hover: hovers[view],
  });
  boundsMap.tilt = renderTiltChart(canvases.tilt, pts, ctrl, opts('tilt'));
  boundsMap.flex = renderFlexChart(canvases.flex, pts, ctrl, opts('flex'));
  boundsMap.shear = renderShearChart(canvases.shear, pts, ctrl, opts('shear'));
  boundsMap.fdv = renderFdvChart(canvases.fdv, pts, ctrl, opts('fdv'));
  boundsMap.liquidity = renderLiquidityChart(canvases.liquidity, pts, ctrl, opts('liquidity'));

  const curveRes = renderCurveChart(
    canvases.curve,
    activeFrame,
    errStats,
    ctrl,
    hovers.curve,
    zooms.curve,
    boxSelects.curve,
  );
  boundsMap.curve = curveRes.bounds;
  const curvePrefix = replay ? `${replay.curveMode} · ` : !isRthEt(Date.now()) ? '盘外快照 · ' : '';
  const curveTsMs = activeFrame ? (activeFrame.curveTimestampMs ?? activeFrame.timestampMs) : 0;
  const curveTs = curveTsMs > 0 ? `${etHmsFmt.format(new Date(curveTsMs))} ET · ${curvePrefix}` : '';
  $<HTMLElement>('sub-curve').textContent = `${curveTs}${curveRes.readout}`;
  const termRes = renderTermChart(
    canvases.term,
    activeFrame,
    ctrl,
    termPins,
    hovers.term,
    zooms.term,
    boxSelects.term,
  );
  boundsMap.term = termRes.bounds;
  const termPrefix = replay ? `${replay.termMode} · ` : !isRthEt(Date.now()) ? '盘外快照 · ' : '';
  const termMs = activeFrame?.timestampMs ?? 0;
  const termTs = termMs > 0 ? `${etHmsFmt.format(new Date(termMs))} ET · ${termPrefix}` : '';
  $<HTMLElement>('sub-term').textContent = `${termTs}${termRes.readout}`;
  lastTermDots = termRes.dots;
  updateDiagnostics(pts, scrubberCursor, activeFrame, fullRthPts);
}

function pickTermExpiries(list: SkewbotExpirationInfo[], front: string): string[] {
  const later = list.filter((e) => e.strikeTime > front);
  if (later.length <= 5) return later.map((e) => e.strikeTime);
  const picks: string[] = [];
  for (const idx of [0, 1, 3, 6, Math.min(later.length - 1, 10)]) {
    const item = later[Math.min(idx, later.length - 1)];
    if (item && !picks.includes(item.strikeTime)) picks.push(item.strikeTime);
  }
  return picks;
}

async function fetchExpirations(): Promise<void> {
  const res = await fetch('/api/skewbot/spx/expirations');
  const data = (await res.json()) as SkewbotSpxExpirationsResponse;
  if (!res.ok || !data.ok) {
    throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
  }
  expirations = data.expirations;
  const etToday = getEtToday();
  const prevVal = frontSelect.value;
  frontSelect.innerHTML = '';
  for (const exp of expirations.slice(0, 20)) {
    const opt = document.createElement('option');
    opt.value = exp.strikeTime;
    opt.textContent = `${exp.strikeTime} (${exp.dteDays}d · ${exp.cycle})`;
    frontSelect.appendChild(opt);
  }
  const defaultExp =
    expirations.find((e) => e.strikeTime >= etToday)?.strikeTime ?? expirations[0]?.strikeTime ?? '';
  frontSelect.value = expirations.some((e) => e.strikeTime === prevVal) ? prevVal : defaultExp;
}

async function pollSnapshot(forceTerm = false): Promise<void> {
  if (inFlight || reviewDate !== null) return;
  const rthNow = isRthEt(Date.now());
  if (!rthNow && !forceTerm) return;
  const etTodayCheck = getEtToday();
  if (session.sessionDate !== etTodayCheck && !offHoursDisplayDate) {
    session = createEmptySessionState(etTodayCheck, frontSelect.value || '');
    savedTimeSecs.clear();
    void fetchExpirations().catch(() => undefined);
  }
  if (doRuntimeActive && rthNow && !forceTerm && frontSelect.value === etTodayCheck) {
    return;
  }
  inFlight = true;
  try {
    if (expirations.length === 0) await fetchExpirations();
    const front = frontSelect.value;
    const now = Date.now();
    const needTerm = forceTerm || now - lastTermFetchMs >= 60_000 || Object.keys(cachedTermChains).length === 0;
    const termList = needTerm ? pickTermExpiries(expirations, front) : [];
    const qs = new URLSearchParams();
    if (front) qs.set('front', front);
    if (termList.length > 0) qs.set('termExpiries', termList.join(','));
    const res = await fetch(`/api/skewbot/spx/snapshot?${qs.toString()}`);
    const data = (await res.json()) as SkewbotSpxSnapshotResponse;
    if (!res.ok || !data.ok) {
      throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { status: res.status });
    }
    if (needTerm) {
      cachedTermChains = {};
      for (const [exp, list] of Object.entries(data.chains)) {
        if (exp !== data.frontExpiry) cachedTermChains[exp] = list;
      }
      lastTermFetchMs = now;
    } else {
      data.chains = { ...cachedTermChains, [data.frontExpiry]: data.chains[data.frontExpiry] ?? [] };
    }
    const today = getEtToday();
    if (!rthNow) {
      const frontList = data.chains[data.frontExpiry] ?? [];
      const quoteTimes = frontList.map((c) => c.updateTimeMs).filter((t): t is number => typeof t === 'number' && t > 0);
      const quoteTs = quoteTimes.length > 0 ? Math.min(data.timestampMs, Math.max(...quoteTimes)) : data.timestampMs;
      data.timestampMs = quoteTs;
      latestFrame = computeSkewbotFrame(data, createEmptySessionState(today, data.frontExpiry));
      renderAll();
      connDot.className = 'sb-dot';
      authBanner.classList.add('hidden');
      return;
    }
    if (doRuntimeActive && rthNow && data.frontExpiry === today) {
      const computed = computeSkewbotFrame(data, createEmptySessionState(today, data.frontExpiry));
      liveBackTermNodes = computed.termNodes.filter((n) => n.expiry > data.frontExpiry);
      if (latestFrame && latestFrame.frontExpiry === data.frontExpiry) {
        const frontNode = latestFrame.termNodes.find((n) => n.expiry === data.frontExpiry) ?? computed.termNodes[0];
        if (frontNode) {
          latestFrame.termNodes = [frontNode, ...liveBackTermNodes];
          latestFrame.termState = computed.termState;
        }
      }
      renderAll();
      connDot.className = 'sb-dot live';
      authBanner.classList.add('hidden');
      return;
    }
    if (offHoursDisplayDate !== null) {
      offHoursDisplayDate = null;
      session = loadLocalSession(today, data.frontExpiry);
    } else if (session.sessionDate !== today || (session.frontExpiry && session.frontExpiry !== data.frontExpiry)) {
      session = createEmptySessionState(today, data.frontExpiry);
    } else if (!session.frontExpiry) {
      session.frontExpiry = data.frontExpiry;
    }
    latestFrame = computeSkewbotFrame(data, session);
    liveBackTermNodes = latestFrame.termNodes.filter((n) => n.expiry > data.frontExpiry);
    saveLocalSession(session);
    void flushPointsToBackend(false);
    renderAll();
    connDot.className = 'sb-dot live';
    authBanner.classList.add('hidden');
  } catch (err) {
    if (doRuntimeActive) {
      renderAll();
      return;
    }
    connDot.className = 'sb-dot err';
    const status = (err as { status?: number })?.status;
    if (status === 401 || status === 403) {
      authMsg.textContent =
        err instanceof Error ? `${err.message} — 请先前往主看板完成富途 OAuth 授权。` : '富途未授权';
      authBanner.classList.remove('hidden');
    }
    renderAll();
  } finally {
    inFlight = false;
  }
}

function restartTimer(): void {
  if (pollTimer !== null) { window.clearInterval(pollTimer); pollTimer = null; }
  const ms = Number(pollSelect.value || 0);
  if (ms > 0 && reviewDate === null) {
    pollTimer = window.setInterval(() => void pollSnapshot(false), ms);
  }
}

function syncSeriesPillStyles(): void {
  const map = ctrl.series!;
  document.querySelectorAll<HTMLButtonElement>('.sb-series-pill[data-series-key]').forEach((pill) => {
    const key = pill.dataset.seriesKey ?? '';
    pill.classList.toggle('off', !map[key]);
  });
}

function syncGroupControlsFromSeries(): void {
  const m = ctrl.series!;
  ctrl.tiltQuote = Boolean(m['tilt:quoteC'] || m['tilt:quoteP']);
  ctrl.tiltTxn = Boolean(m['tilt:txnC'] || m['tilt:txnP']);
  ctrl.tiltRichness = Boolean(m['tilt:richC'] || m['tilt:richP']);
  ctrl.tiltSpot = Boolean(m['tilt:spot']);

  ctrl.fdvWings = FDV_WING_KEYS.some((k) => Boolean(m[`fdv:${k}`]));
  ctrl.fdvSpot = Boolean(m['fdv:spot']);

  const flexSplitOn = Boolean(m['flex:quoteC'] || m['flex:quoteP'] || m['flex:txnC'] || m['flex:txnP']);
  const flexFullOn = Boolean(m['flex:quoteFull'] || m['flex:txnFull']);
  ctrl.flexFull = flexFullOn && !flexSplitOn;
  ctrl.flexQuote = Boolean(m['flex:quoteC'] || m['flex:quoteP'] || m['flex:quoteFull']);
  ctrl.flexTxn = Boolean(m['flex:txnC'] || m['flex:txnP'] || m['flex:txnFull']);
  ctrl.flexTopShort = Boolean(m['flex:top2s']);
  ctrl.flexSpot = Boolean(m['flex:spot']);

  const shearSplitOn = Boolean(m['shear:quoteUp'] || m['shear:quoteDn'] || m['shear:txnUp'] || m['shear:txnDn']);
  const shearFullOn = Boolean(m['shear:quoteFull'] || m['shear:txnFull']);
  ctrl.shearFull = shearFullOn && !shearSplitOn;
  ctrl.shearQuote = Boolean(m['shear:quoteUp'] || m['shear:quoteDn'] || m['shear:quoteFull']);
  ctrl.shearTxn = Boolean(m['shear:txnUp'] || m['shear:txnDn'] || m['shear:txnFull']);
  ctrl.shearSpot = Boolean(m['shear:spot']);

  ctrl.liqOtm = Boolean(m['liquidity:otmC'] || m['liquidity:otmP']);
  ctrl.liqItm = Boolean(m['liquidity:itmC'] || m['liquidity:itmP']);
  ctrl.liqCalls = Boolean(m['liquidity:otmC'] || m['liquidity:itmC']);
  ctrl.liqPuts = Boolean(m['liquidity:otmP'] || m['liquidity:itmP']);
  ctrl.liqSpot = Boolean(m['liquidity:spot']);

  ctrl.curveQuote = Boolean(m['curve:dealerC'] || m['curve:dealerP']);
  ctrl.curveTxn = Boolean(m['curve:paperC'] || m['curve:paperP']);
  ctrl.termWings = FDV_WING_KEYS.some((k) => Boolean(m[`term:${k}`]));

  document.querySelectorAll<HTMLButtonElement>('.sb-tog[data-ctrl]').forEach((btn) => {
    const key = CTRL_MAP[btn.dataset.ctrl ?? ''];
    if (key) btn.classList.toggle('active', Boolean(ctrl[key]));
  });
  const syncSeg = (view: string, q: boolean, t: boolean) => {
    const mode = q && t ? 'both' : q ? 'quote' : t ? 'txn' : '';
    document.querySelectorAll<HTMLButtonElement>(`.sb-seg[data-mode^="${view}:"]`).forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === `${view}:${mode}`);
    });
  };
  syncSeg('tilt', ctrl.tiltQuote, ctrl.tiltTxn);
  syncSeg('flex', ctrl.flexQuote, ctrl.flexTxn);
  syncSeg('shear', ctrl.shearQuote, ctrl.shearTxn);
}

function initSeriesBars(): void {
  for (const [view, defs] of Object.entries(SUBCURVE_DEFS) as Array<[SubcurveView, typeof SUBCURVE_DEFS[SubcurveView]]>) {
    const bar = document.querySelector<HTMLDivElement>(`.sb-series-bar[data-series-bar="${view}"]`);
    if (!bar) continue;
    bar.innerHTML = '';
    for (const def of defs) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'sb-series-pill';
      btn.dataset.seriesKey = def.key;
      btn.title = `点击显示/隐藏 ${def.label}`;
      const dot = document.createElement('span');
      dot.className = 'sb-series-dot';
      dot.style.background = def.color;
      const lbl = document.createElement('span');
      lbl.textContent = def.label;
      btn.append(dot, lbl);
      btn.addEventListener('click', () => {
        ctrl.series![def.key] = !ctrl.series![def.key];
        syncGroupControlsFromSeries();
        syncSeriesPillStyles();
        renderAll();
      });
      bar.appendChild(btn);
    }
  }
  syncSeriesPillStyles();
}
initSeriesBars();

document.querySelectorAll<HTMLButtonElement>('.sb-seg[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const [view, mode] = (btn.dataset.mode ?? '').split(':');
    if (!view || !mode) return;
    document.querySelectorAll<HTMLButtonElement>(`.sb-seg[data-mode^="${view}:"]`).forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    const showQ = mode === 'both' || mode === 'quote';
    const showT = mode === 'both' || mode === 'txn';
    const m = ctrl.series!;
    if (view === 'tilt') {
      ctrl.tiltQuote = showQ;
      ctrl.tiltTxn = showT;
      m['tilt:quoteC'] = showQ;
      m['tilt:quoteP'] = showQ;
      m['tilt:txnC'] = showT;
      m['tilt:txnP'] = showT;
    } else if (view === 'flex') {
      ctrl.flexQuote = showQ;
      ctrl.flexTxn = showT;
      m['flex:quoteC'] = showQ && !ctrl.flexFull;
      m['flex:quoteP'] = showQ && !ctrl.flexFull;
      m['flex:quoteFull'] = showQ && ctrl.flexFull;
      m['flex:txnC'] = showT && !ctrl.flexFull;
      m['flex:txnP'] = showT && !ctrl.flexFull;
      m['flex:txnFull'] = showT && ctrl.flexFull;
    } else if (view === 'shear') {
      ctrl.shearQuote = showQ;
      ctrl.shearTxn = showT;
      m['shear:quoteUp'] = showQ && !ctrl.shearFull;
      m['shear:quoteDn'] = showQ && !ctrl.shearFull;
      m['shear:quoteFull'] = showQ && ctrl.shearFull;
      m['shear:txnUp'] = showT && !ctrl.shearFull;
      m['shear:txnDn'] = showT && !ctrl.shearFull;
      m['shear:txnFull'] = showT && ctrl.shearFull;
    }
    syncSeriesPillStyles();
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('#sb-session-mode-group .sb-seg[data-session-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode: SkewbotSessionDisplayMode = btn.dataset.sessionMode === 'extended' ? 'extended' : 'rth';
    savedSessionMode = mode;
    saveSessionMode(mode);
    sharedTimeRange = null;
    for (const v of TIME_VIEWS) delete zooms[v];
    clearAllHover();
    scrubberFollowLive = true;
    syncSessionModeUi();
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('.sb-tog[data-ctrl]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const ctrlName = btn.dataset.ctrl ?? '';
    const key = CTRL_MAP[ctrlName];
    if (!key) return;
    ctrl[key] = !ctrl[key];
    btn.classList.toggle('active', Boolean(ctrl[key]));
    const m = ctrl.series!;
    if (ctrlName === 'tilt-richness') {
      m['tilt:richC'] = ctrl.tiltRichness;
      m['tilt:richP'] = ctrl.tiltRichness;
    } else if (ctrlName === 'tilt-spot') {
      m['tilt:spot'] = ctrl.tiltSpot;
    } else if (ctrlName === 'flex-full') {
      m['flex:quoteC'] = ctrl.flexQuote && !ctrl.flexFull;
      m['flex:quoteP'] = ctrl.flexQuote && !ctrl.flexFull;
      m['flex:quoteFull'] = ctrl.flexQuote && ctrl.flexFull;
      m['flex:txnC'] = ctrl.flexTxn && !ctrl.flexFull;
      m['flex:txnP'] = ctrl.flexTxn && !ctrl.flexFull;
      m['flex:txnFull'] = ctrl.flexTxn && ctrl.flexFull;
    } else if (ctrlName === 'flex-top') {
      m['flex:top2s'] = ctrl.flexTopShort;
    } else if (ctrlName === 'flex-spot') {
      m['flex:spot'] = ctrl.flexSpot;
    } else if (ctrlName === 'shear-full') {
      m['shear:quoteUp'] = ctrl.shearQuote && !ctrl.shearFull;
      m['shear:quoteDn'] = ctrl.shearQuote && !ctrl.shearFull;
      m['shear:quoteFull'] = ctrl.shearQuote && ctrl.shearFull;
      m['shear:txnUp'] = ctrl.shearTxn && !ctrl.shearFull;
      m['shear:txnDn'] = ctrl.shearTxn && !ctrl.shearFull;
      m['shear:txnFull'] = ctrl.shearTxn && ctrl.shearFull;
    } else if (ctrlName === 'shear-spot') {
      m['shear:spot'] = ctrl.shearSpot;
    } else if (ctrlName === 'fdv-wings') {
      for (const k of FDV_WING_KEYS) m[`fdv:${k}`] = ctrl.fdvWings;
      m['fdv:P30'] = true;
      m['fdv:ATM'] = true;
      m['fdv:C30'] = true;
    } else if (ctrlName === 'fdv-spot') {
      m['fdv:spot'] = ctrl.fdvSpot;
    } else if (ctrlName === 'liq-otm' || ctrlName === 'liq-itm' || ctrlName === 'liq-calls' || ctrlName === 'liq-puts') {
      m['liquidity:otmC'] = ctrl.liqOtm && ctrl.liqCalls;
      m['liquidity:otmP'] = ctrl.liqOtm && ctrl.liqPuts;
      m['liquidity:itmC'] = ctrl.liqItm && ctrl.liqCalls;
      m['liquidity:itmP'] = ctrl.liqItm && ctrl.liqPuts;
    } else if (ctrlName === 'liq-spot') {
      m['liquidity:spot'] = ctrl.liqSpot;
    } else if (ctrlName === 'curve-quote') {
      m['curve:dealerC'] = ctrl.curveQuote;
      m['curve:dealerP'] = ctrl.curveQuote;
    } else if (ctrlName === 'curve-txn') {
      m['curve:paperC'] = ctrl.curveTxn;
      m['curve:paperP'] = ctrl.curveTxn;
    } else if (ctrlName === 'term-wings') {
      for (const k of FDV_WING_KEYS) m[`term:${k}`] = ctrl.termWings;
      m['term:P30'] = true;
      m['term:ATM'] = true;
      m['term:C30'] = true;
    }
    syncSeriesPillStyles();
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('#sb-session-mode-group .sb-seg[data-session-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode: SkewbotSessionDisplayMode = btn.dataset.sessionMode === 'extended' ? 'extended' : 'rth';
    savedSessionMode = mode;
    saveSessionMode(mode);
    sharedTimeRange = null;
    for (const v of TIME_VIEWS) delete zooms[v];
    clearAllHover();
    scrubberFollowLive = true;
    syncSessionModeUi();
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('.sb-expand-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    btn.closest('.sb-card')?.classList.toggle('expanded');
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('#sb-session-mode-group .sb-seg[data-session-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode: SkewbotSessionDisplayMode = btn.dataset.sessionMode === 'extended' ? 'extended' : 'rth';
    savedSessionMode = mode;
    saveSessionMode(mode);
    sharedTimeRange = null;
    for (const v of TIME_VIEWS) delete zooms[v];
    clearAllHover();
    scrubberFollowLive = true;
    syncSessionModeUi();
    renderAll();
  });
});

function clamp01(v: number): number { return Math.max(0, Math.min(1, v)); }

function zoomRange(min: number, max: number, factor: number, anchorNorm: number): AxisRange {
  const a = clamp01(anchorNorm);
  const span = Math.max(1e-9, max - min);
  const nextSpan = Math.max(1e-7, span * factor);
  const anchor = min + span * a;
  return { min: anchor - nextSpan * a, max: anchor + nextSpan * (1 - a) };
}

function panRange(min: number, max: number, deltaNorm: number): AxisRange {
  const shift = (max - min) * deltaNorm;
  return { min: min - shift, max: max - shift };
}

function clearAllHover(): void {
  sharedHoverMs = null;
  for (const k of Object.keys(canvases)) hovers[k] = { normX: 0, normY: 0, active: false };
}

function setSingleHover(
  activeView: string,
  lx: number,
  ly: number,
  rect: DOMRect,
  b: RenderedBounds | null | undefined,
): void {
  for (const k of Object.keys(canvases)) {
    if (k !== activeView) hovers[k] = { normX: 0, normY: 0, active: false };
  }
  hovers[activeView] = {
    normX: lx / Math.max(1, rect.width),
    normY: ly / Math.max(1, rect.height),
    active: true,
  };
  if (TIME_VIEWS.has(activeView) && b) {
    sharedHoverMs = b.xMin + clamp01((lx - CHART_PAD.l) / Math.max(1, b.pw)) * (b.xMax - b.xMin);
  } else if (!TIME_VIEWS.has(activeView)) {
    sharedHoverMs = null;
  }
}

function inPlotArea(lx: number, ly: number, b: RenderedBounds): boolean {
  return lx >= CHART_PAD.l && lx <= b.w - CHART_PAD.r && ly >= CHART_PAD.t && ly <= b.h - CHART_PAD.b;
}

function resetViewZoom(view?: string): void {
  clearAllHover();
  if (!view) {
    sharedTimeRange = null;
    for (const k of Object.keys(zooms)) delete zooms[k];
  } else {
    if (TIME_VIEWS.has(view)) sharedTimeRange = null;
    delete zooms[view];
  }
  renderAll();
}

type CanvasKey = keyof typeof canvases;
type DragMode = 'box' | 'pan' | 'yscale' | 'spotscale' | 'xscale';
let drag: { view: CanvasKey; mode: DragMode; sx: number; sy: number; b: RenderedBounds } | null = null;
let lastDragEndAt = 0;

function applyAxisDrag(d: NonNullable<typeof drag>, lx: number, ly: number): void {
  const z = (zooms[d.view] ??= {});
  if (d.mode === 'yscale') {
    z.yRange = zoomRange(d.b.yMin, d.b.yMax, Math.exp((ly - d.sy) * 0.008), 0.5);
  } else if (d.mode === 'spotscale' && d.b.spotMin != null && d.b.spotMax != null) {
    z.spotRange = zoomRange(d.b.spotMin, d.b.spotMax, Math.exp((ly - d.sy) * 0.008), 0.5);
  } else if (d.mode === 'xscale') {
    const xr = zoomRange(d.b.xMin, d.b.xMax, Math.exp((d.sx - lx) * 0.006), 0.5);
    if (TIME_VIEWS.has(d.view)) sharedTimeRange = xr; else z.xRange = xr;
  } else if (d.mode === 'pan') {
    const dx = (lx - d.sx) / Math.max(1, d.b.pw);
    const dy = (d.sy - ly) / Math.max(1, d.b.ph);
    const xr = panRange(d.b.xMin, d.b.xMax, dx);
    if (TIME_VIEWS.has(d.view)) sharedTimeRange = xr; else z.xRange = xr;
    z.yRange = panRange(d.b.yMin, d.b.yMax, dy);
    if (d.b.spotMin != null && d.b.spotMax != null) z.spotRange = panRange(d.b.spotMin, d.b.spotMax, dy);
  }
}

let pinch: { view: CanvasKey; b: RenderedBounds; dx0: number; dy0: number; dist0: number; mx0: number; my0: number } | null = null;
let touchDrag: { view: CanvasKey; mode: DragMode | 'pending' | 'hpan'; sx: number; sy: number; moved: boolean; b: RenderedBounds } | null = null;
let lastTap: { view: string; at: number } | null = null;

function applyTouchPinch(p: NonNullable<typeof pinch>, dx: number, dy: number, dist: number, mx: number, my: number): void {
  const z = (zooms[p.view] ??= {});
  if (dy > dx * 1.45 && p.dy0 >= 24) {
    const f = p.dy0 / Math.max(16, dy);
    const ny = 1 - (p.my0 - CHART_PAD.t) / Math.max(1, p.b.ph);
    const dny = (p.my0 - my) / Math.max(1, p.b.ph);
    const yr = zoomRange(p.b.yMin, p.b.yMax, f, ny);
    z.yRange = panRange(yr.min, yr.max, dny);
    if (p.b.spotMin != null && p.b.spotMax != null) {
      const sr = zoomRange(p.b.spotMin, p.b.spotMax, f, ny);
      z.spotRange = panRange(sr.min, sr.max, dny);
    }
  } else {
    const f = p.dist0 / Math.max(16, dist);
    const nx = (p.mx0 - CHART_PAD.l) / Math.max(1, p.b.pw);
    const dnx = (mx - p.mx0) / Math.max(1, p.b.pw);
    const xr = zoomRange(p.b.xMin, p.b.xMax, f, nx);
    const shifted = panRange(xr.min, xr.max, dnx);
    if (TIME_VIEWS.has(p.view)) sharedTimeRange = shifted; else z.xRange = shifted;
  }
}

for (const [view, canvas] of Object.entries(canvases)) {
  canvas.addEventListener('contextmenu', (ev) => ev.preventDefault());
  canvas.addEventListener('dblclick', () => resetViewZoom(view));
  canvas.addEventListener('mousemove', (ev) => {
    const r = canvas.getBoundingClientRect();
    const lx = ev.clientX - r.left, ly = ev.clientY - r.top;
    const b = boundsMap[view];
    if (b && !inPlotArea(lx, ly, b)) {
      clearAllHover();
      renderAll();
      return;
    }
    setSingleHover(view, lx, ly, r, b);
    renderAll();
  });
  canvas.addEventListener('mouseleave', () => {
    hovers[view] = { normX: 0, normY: 0, active: false };
    if (TIME_VIEWS.has(view)) sharedHoverMs = null;
    renderAll();
  });
  canvas.addEventListener('mousedown', (ev) => {
    const b = boundsMap[view];
    if (!b) return;
    const r = canvas.getBoundingClientRect();
    const lx = ev.clientX - r.left, ly = ev.clientY - r.top;
    if (inPlotArea(lx, ly, b)) {
      setSingleHover(view, lx, ly, r, b);
    }
    let mode: DragMode = 'box';
    if (ev.button === 1 || ev.button === 2 || ev.altKey) mode = 'pan';
    else if (ev.button !== 0) return;
    else if (lx < CHART_PAD.l) mode = 'yscale';
    else if (lx > b.w - CHART_PAD.r) mode = 'spotscale';
    else if (ly > b.h - CHART_PAD.b) mode = 'xscale';
    drag = { view: view as CanvasKey, mode, sx: lx, sy: ly, b };
    if (mode === 'box') boxSelects[view] = { x0: lx, y0: ly, x1: lx, y1: ly };
  });
  canvas.addEventListener('wheel', (ev) => {
    const b = boundsMap[view];
    if (!b) return;
    ev.preventDefault();
    const r = canvas.getBoundingClientRect();
    const lx = ev.clientX - r.left;
    const ly = ev.clientY - r.top;
    const factor = ev.deltaY > 0 ? 1.15 : 1 / 1.15;
    const z = (zooms[view] ??= {});
    const plotNx = (lx - CHART_PAD.l) / Math.max(1, b.pw);
    const plotNy = 1 - (ly - CHART_PAD.t) / Math.max(1, b.ph);
    if (lx < CHART_PAD.l || ev.ctrlKey) {
      z.yRange = zoomRange(b.yMin, b.yMax, factor, plotNy);
    } else if (lx > b.w - CHART_PAD.r || ev.shiftKey) {
      if (b.spotMin != null && b.spotMax != null) {
        z.spotRange = zoomRange(b.spotMin, b.spotMax, factor, plotNy);
      }
    } else if (TIME_VIEWS.has(view)) {
      sharedTimeRange = zoomRange(b.xMin, b.xMax, factor, plotNx);
    } else {
      z.xRange = zoomRange(b.xMin, b.xMax, factor, plotNx);
    }
    renderAll();
  }, { passive: false });
  canvas.addEventListener('touchstart', (ev) => {
    const b = boundsMap[view];
    if (!b) return;
    const r = canvas.getBoundingClientRect();
    if (ev.touches.length === 2) {
      ev.preventDefault();
      const t0 = ev.touches[0]!, t1 = ev.touches[1]!;
      const dx = Math.abs(t1.clientX - t0.clientX), dy = Math.abs(t1.clientY - t0.clientY);
      pinch = {
        view: view as CanvasKey, b, dx0: dx, dy0: dy, dist0: Math.max(16, Math.hypot(dx, dy)),
        mx0: (t0.clientX + t1.clientX) * 0.5 - r.left, my0: (t0.clientY + t1.clientY) * 0.5 - r.top,
      };
      touchDrag = null;
    } else if (ev.touches.length === 1) {
      const lx = ev.touches[0]!.clientX - r.left, ly = ev.touches[0]!.clientY - r.top;
      const mode: DragMode | 'pending' = lx < CHART_PAD.l ? 'yscale' : lx > b.w - CHART_PAD.r ? 'spotscale' : ly > b.h - CHART_PAD.b ? 'xscale' : 'pending';
      if (mode !== 'pending') ev.preventDefault();
      touchDrag = { view: view as CanvasKey, mode, sx: lx, sy: ly, moved: false, b };
    }
  }, { passive: false });
  canvas.addEventListener('touchmove', (ev) => {
    const r = canvas.getBoundingClientRect();
    if (ev.touches.length === 2 && pinch?.view === view) {
      ev.preventDefault();
      const t0 = ev.touches[0]!, t1 = ev.touches[1]!;
      const dx = Math.abs(t1.clientX - t0.clientX), dy = Math.abs(t1.clientY - t0.clientY);
      applyTouchPinch(pinch, dx, dy, Math.hypot(dx, dy), (t0.clientX + t1.clientX) * 0.5 - r.left, (t0.clientY + t1.clientY) * 0.5 - r.top);
      renderAll();
    } else if (ev.touches.length === 1 && touchDrag?.view === view) {
      const lx = ev.touches[0]!.clientX - r.left, ly = ev.touches[0]!.clientY - r.top;
      if (Math.hypot(lx - touchDrag.sx, ly - touchDrag.sy) > 6) touchDrag.moved = true;
      if (touchDrag.mode === 'pending') {
        const adx = Math.abs(lx - touchDrag.sx), ady = Math.abs(ly - touchDrag.sy);
        if (adx > 10 && adx > ady * 1.25) touchDrag.mode = 'hpan';
        else if (ady > 10) { touchDrag = null; return; }
        else return;
      }
      ev.preventDefault();
      if (touchDrag.mode === 'hpan') {
        const xr = panRange(touchDrag.b.xMin, touchDrag.b.xMax, (lx - touchDrag.sx) / Math.max(1, touchDrag.b.pw));
        if (TIME_VIEWS.has(view)) sharedTimeRange = xr; else (zooms[view] ??= {}).xRange = xr;
      } else {
        applyAxisDrag({ view: touchDrag.view, mode: touchDrag.mode as DragMode, sx: touchDrag.sx, sy: touchDrag.sy, b: touchDrag.b }, lx, ly);
      }
      renderAll();
    }
  }, { passive: false });
  const endTouch = (ev: TouchEvent) => {
    if (ev.touches.length < 2) pinch = null;
    if (ev.touches.length === 0 && touchDrag?.view === view) {
      if (!touchDrag.moved) {
        if (lastTap && lastTap.view === view && Date.now() - lastTap.at < 300) { lastTap = null; resetViewZoom(view); }
        else {
          lastTap = { view, at: Date.now() };
          const r = canvas.getBoundingClientRect(), b = touchDrag.b;
          if (!inPlotArea(touchDrag.sx, touchDrag.sy, b)) {
            clearAllHover();
          } else {
            setSingleHover(view, touchDrag.sx, touchDrag.sy, r, b);
          }
          renderAll();
        }
      }
      touchDrag = null;
    }
  };
  canvas.addEventListener('touchend', endTouch);
  canvas.addEventListener('touchcancel', endTouch);
}

document.addEventListener('pointerdown', (ev) => {
  if (ev.target instanceof HTMLCanvasElement) return;
  if (sharedHoverMs !== null || Object.values(hovers).some((h) => h.active)) {
    clearAllHover();
    renderAll();
  }
});

window.addEventListener('mousemove', (ev) => {
  if (!drag) return;
  const r = canvases[drag.view].getBoundingClientRect();
  const lx = ev.clientX - r.left, ly = ev.clientY - r.top;
  if (drag.mode === 'box') {
    boxSelects[drag.view] = { x0: drag.sx, y0: drag.sy, x1: lx, y1: ly };
  } else {
    applyAxisDrag(drag, lx, ly);
  }
  renderAll();
});

window.addEventListener('mouseup', (ev) => {
  if (!drag) return;
  const d = drag;
  drag = null;
  boxSelects[d.view] = null;
  const r = canvases[d.view].getBoundingClientRect();
  const lx = ev.clientX - r.left, ly = ev.clientY - r.top;
  if (Math.hypot(lx - d.sx, ly - d.sy) >= 6) lastDragEndAt = Date.now();
  if (d.mode === 'box' && Math.abs(lx - d.sx) >= 8 && Math.abs(ly - d.sy) >= 8) {
    const nx0 = clamp01((Math.min(d.sx, lx) - CHART_PAD.l) / Math.max(1, d.b.pw));
    const nx1 = clamp01((Math.max(d.sx, lx) - CHART_PAD.l) / Math.max(1, d.b.pw));
    const ny0 = clamp01(1 - (Math.max(d.sy, ly) - CHART_PAD.t) / Math.max(1, d.b.ph));
    const ny1 = clamp01(1 - (Math.min(d.sy, ly) - CHART_PAD.t) / Math.max(1, d.b.ph));
    const z = (zooms[d.view] ??= {});
    if (nx1 - nx0 > 0.01) {
      const xr = { min: d.b.xMin + nx0 * (d.b.xMax - d.b.xMin), max: d.b.xMin + nx1 * (d.b.xMax - d.b.xMin) };
      if (TIME_VIEWS.has(d.view)) sharedTimeRange = xr; else z.xRange = xr;
    }
    if (ny1 - ny0 > 0.01) {
      z.yRange = { min: d.b.yMin + ny0 * (d.b.yMax - d.b.yMin), max: d.b.yMin + ny1 * (d.b.yMax - d.b.yMin) };
      if (d.b.spotMin != null && d.b.spotMax != null) {
        z.spotRange = { min: d.b.spotMin + ny0 * (d.b.spotMax - d.b.spotMin), max: d.b.spotMin + ny1 * (d.b.spotMax - d.b.spotMin) };
      }
    }
  }
  renderAll();
});

canvases.term.addEventListener('click', (ev) => {
  if (Date.now() - lastDragEndAt < 180) return;
  const r = canvases.term.getBoundingClientRect();
  const x = ev.clientX - r.left, y = ev.clientY - r.top;
  let best: TermDotPosition | null = null, bestDist = 14;
  for (const d of lastTermDots) {
    const dist = Math.hypot(d.x - x, d.y - y);
    if (dist < bestDist) { bestDist = dist; best = d; }
  }
  if (!best) return;
  const idx = termPins.findIndex((p) => p.expiry === best!.expiry && p.deltaKey === best!.deltaKey);
  if (idx >= 0) termPins.splice(idx, 1);
  else termPins.push({ expiry: best.expiry, deltaKey: best.deltaKey });
  renderAll();
});

function stopPlay(): void {
  if (playTimer !== null) { window.clearInterval(playTimer); playTimer = null; }
  scrubPlayBtn.textContent = '▶ Play';
}

scrubRange.addEventListener('input', () => {
  stopPlay();
  scrubberFollowLive = false;
  scrubberCursor = Number(scrubRange.value);
  renderAll();
});
$<HTMLButtonElement>('scrub-prev-btn').addEventListener('click', () => {
  stopPlay();
  scrubberFollowLive = false;
  scrubberCursor = Math.max(0, scrubberCursor - 1);
  renderAll();
});
$<HTMLButtonElement>('scrub-next-btn').addEventListener('click', () => {
  stopPlay();
  scrubberFollowLive = false;
  scrubberCursor = Math.min(Math.max(0, getFilteredSeries().length - 1), scrubberCursor + 1);
  renderAll();
});
scrubPlayBtn.addEventListener('click', () => {
  if (playTimer !== null) { stopPlay(); return; }
  const initPts = getFilteredSeries();
  if (initPts.length < 2) return;
  scrubberFollowLive = false;
  if (scrubberCursor >= initPts.length - 1) scrubberCursor = 0;
  let playSimTimeMs = initPts[scrubberCursor]!.timeMs;
  scrubPlayBtn.textContent = '⏸ Pause';
  playTimer = window.setInterval(() => {
    const pts = getFilteredSeries();
    if (pts.length === 0) { stopPlay(); return; }
    const totalSpanMs = Math.max(60_000, pts[pts.length - 1]!.timeMs - pts[0]!.timeMs);
    const stepMs = Math.max(5_000, totalSpanMs / 250);
    playSimTimeMs += stepMs;
    let nextIdx = scrubberCursor;
    while (nextIdx + 1 < pts.length && pts[nextIdx + 1]!.timeMs <= playSimTimeMs) {
      nextIdx += 1;
    }
    if (nextIdx >= pts.length - 1) {
      scrubberCursor = pts.length - 1;
      renderAll();
      stopPlay();
      return;
    }
    scrubberCursor = nextIdx;
    renderAll();
  }, 100);
});
function syncDateUrlParam(targetDate: string | null): void {
  try {
    const url = new URL(window.location.href);
    if (targetDate) url.searchParams.set('date', targetDate);
    else url.searchParams.delete('date');
    window.history.replaceState(null, '', url.toString());
  } catch { /* ignore */ }
}

function switchToDate(targetDate: string | null): void {
  stopPlay();
  historyReqSeq += 1;
  historyAbortCtrl?.abort();
  historyAbortCtrl = null;
  historyLoadError = null;
  sharedTimeRange = null;
  for (const k of Object.keys(zooms)) delete zooms[k];
  savedTimeSecs.clear();
  termPins = [];
  clearAllHover();
  syncDateUrlParam(targetDate);
  if (targetDate === null) {
    reviewDate = null;
    offHoursDisplayDate = null;
    scrubberFollowLive = true;
    session = loadLocalSession(getEtToday(), '');
    scrubberCursor = Math.max(0, session.series.length - 1);
    dbBadge.textContent = `DB ${session.series.length} pts`;
    if (session.series.length === 0) {
      setHistoryLoading(true, '最新交易日', '正在同步实时数据与最近交易日记录...');
    } else {
      setHistoryLoading(false);
    }
    renderDateSelect();
    renderAll();
    restartTimer();
    void initLiveSession();
  } else {
    reviewDate = targetDate;
    offHoursDisplayDate = null;
    scrubberFollowLive = false;
    const cached = getValidatedCachedHistory(targetDate);
    if (cached) {
      applyCachedHistory(targetDate, cached, false);
      setHistoryLoading(false);
      renderDateSelect();
      renderAll();
      restartTimer();
      return;
    }
    session = createEmptySessionState(targetDate, '');
    scrubberCursor = 0;
    dbBadge.textContent = 'DB 加载中...';
    setHistoryLoading(true, targetDate, '正在从数据库拉取当日 5s 隐波曲面与指标序列');
    renderDateSelect();
    renderAll();
    restartTimer();
    void fetchBackendHistory(targetDate, { showLoading: true });
  }
}

$<HTMLButtonElement>('scrub-live-btn').addEventListener('click', () => {
  stopPlay();
  scrubberFollowLive = true;
  if (reviewDate !== null) {
    switchToDate(null);
  } else {
    renderAll();
  }
});

dateSelect.addEventListener('change', () => {
  const val = dateSelect.value;
  switchToDate(val === '__LIVE__' ? null : val);
});

datePrevBtn.addEventListener('click', () => {
  const activeDate = reviewDate ?? offHoursDisplayDate;
  if (activeDate === null) {
    if (historyDates.length > 0) switchToDate(historyDates[0]!.sessionDate);
    return;
  }
  const idx = historyDates.findIndex((d) => d.sessionDate === activeDate);
  if (idx >= 0 && idx + 1 < historyDates.length) {
    switchToDate(historyDates[idx + 1]!.sessionDate);
  }
});

dateNextBtn.addEventListener('click', () => {
  const activeDate = reviewDate ?? offHoursDisplayDate;
  if (activeDate === null) return;
  const idx = historyDates.findIndex((d) => d.sessionDate === activeDate);
  if (idx > 0) {
    switchToDate(historyDates[idx - 1]!.sessionDate);
  } else if (reviewDate !== null) {
    switchToDate(null);
  }
});

document.querySelectorAll<HTMLButtonElement>('.sb-seg[data-close-trim]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const raw = Number(btn.dataset.closeTrim ?? 0);
    const nextTrim: SkewbotCloseTrimMinutes = raw === 5 ? 5 : raw === 30 ? 30 : 0;
    if (nextTrim === closeTrimMin) return;
    const prevPts = getFilteredSeries();
    const wasAtEnd = scrubberFollowLive || prevPts.length === 0 || scrubberCursor >= prevPts.length - 1;
    const prevTimeMs = prevPts[Math.min(Math.max(0, scrubberCursor), Math.max(0, prevPts.length - 1))]?.timeMs ?? null;
    closeTrimMin = nextTrim;
    saveCloseTrim(nextTrim);
    syncCloseTrimUi();
    sharedTimeRange = null;
    for (const v of TIME_VIEWS) delete zooms[v];
    clearAllHover();
    const nextPts = getFilteredSeries();
    if (nextPts.length === 0) {
      scrubberCursor = 0;
    } else if (wasAtEnd || (prevTimeMs !== null && prevTimeMs > nextPts[nextPts.length - 1]!.timeMs)) {
      scrubberCursor = nextPts.length - 1;
    } else if (prevTimeMs !== null) {
      let bestIdx = 0;
      let bestDiff = Infinity;
      for (let i = 0; i < nextPts.length; i++) {
        const d = Math.abs(nextPts[i]!.timeMs - prevTimeMs);
        if (d < bestDiff) {
          bestDiff = d;
          bestIdx = i;
        }
      }
      scrubberCursor = bestIdx;
    }
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('#sb-session-mode-group .sb-seg[data-session-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const mode: SkewbotSessionDisplayMode = btn.dataset.sessionMode === 'extended' ? 'extended' : 'rth';
    savedSessionMode = mode;
    saveSessionMode(mode);
    sharedTimeRange = null;
    for (const v of TIME_VIEWS) delete zooms[v];
    clearAllHover();
    scrubberFollowLive = true;
    syncSessionModeUi();
    renderAll();
  });
});

$<HTMLButtonElement>('term-clear-pins-btn').addEventListener('click', () => { termPins = []; renderAll(); });
$<HTMLButtonElement>('sb-reset-view-btn').addEventListener('click', () => resetViewZoom());
$<HTMLButtonElement>('sb-mobile-menu-btn').addEventListener('click', () => {
  document.querySelector('.sb-header')?.classList.toggle('mob-open');
});
frontSelect.addEventListener('change', () => { cachedTermChains = {}; void pollSnapshot(true); });
pollSelect.addEventListener('change', restartTimer);
timespanSelect.addEventListener('change', () => { sharedTimeRange = null; renderAll(); });
refreshBtn.addEventListener('click', () => {
  if (reviewDate !== null) {
    historyCache.delete(reviewDate);
    void fetchBackendHistory(reviewDate, { showLoading: true, forceRefresh: true });
  } else if (offHoursDisplayDate !== null) {
    historyCache.delete(offHoursDisplayDate);
    void fetchBackendHistory(offHoursDisplayDate, { showLoading: true, forceRefresh: true });
  } else {
    void pollSnapshot(true);
  }
});
clearBtn.addEventListener('click', () => {
  const active = getActiveDisplayDate();
  historyCache.delete(active);
  session = createEmptySessionState(active, frontSelect.value || '');
  localStorage.removeItem(STORAGE_PREFIX + active);
  savedTimeSecs.clear();
  dbBadge.textContent = 'DB 0 pts';
  renderAll();
});
window.addEventListener('resize', renderAll);

async function fetchDoLiveSkewbot(): Promise<boolean> {
  try {
    const res = await fetch('/api/skewbot/spx/live');
    if (!res.ok) return false;
    const data = (await res.json()) as {
      ok?: boolean;
      frame?: SkewbotComputedFrame | null;
      sessionDate?: string;
      frontExpiry?: string;
    };
    if (!data.ok || !data.frame) return false;
    const today = getEtToday();
    const targetDate = data.sessionDate || today;
    if (targetDate < today) {
      return false;
    }
    doRuntimeActive = true;
    const badge = document.getElementById('sb-provider-badge');
    if (badge) badge.textContent = 'DO NBBO + FLOW';
    const frame = data.frame;
    if (reviewDate === null) {
      if (offHoursDisplayDate !== null) {
        offHoursDisplayDate = null;
      }
      if (session.sessionDate !== targetDate) {
        session = createEmptySessionState(targetDate, frame.frontExpiry);
        savedTimeSecs.clear();
      }
      if (!session.frontExpiry) session.frontExpiry = frame.frontExpiry;
      session.series = upsertPointSorted(session.series, frame.latestPoint);
      if (targetDate !== today && !fetchedLiveDates.has(targetDate)) {
        fetchedLiveDates.add(targetDate);
        void fetchBackendHistory(targetDate, { showLoading: false });
      }
      if (frame.termNodes.length <= 1 && liveBackTermNodes.length > 0) {
        const extra = liveBackTermNodes.filter((n) => n.expiry > frame.frontExpiry);
        if (extra.length > 0) {
          frame.termNodes = [...frame.termNodes, ...extra].sort((a, b) => a.expiry.localeCompare(b.expiry));
        }
      }
      latestFrame = frame;
      connDot.className = 'sb-dot live';
      authBanner.classList.add('hidden');
      if (historyLoading) setHistoryLoading(false);
      renderDateSelect();
      renderAll();
    }
    return true;
  } catch {
    return false;
  }
}

function ensureCollectorWsStarted(): void {
  if (collectorWsClient) {
    collectorWsClient.start();
    return;
  }
  collectorWsClient = new CollectorWsClient(['skewbot', 'flow', 'status'], {
    onStatus: (st) => {
      if (st.runtime === 'worker-do') {
        doRuntimeActive = true;
        const badge = document.getElementById('sb-provider-badge');
        if (badge) {
          badge.textContent =
            st.streamWsState === 'connected' ? 'DO NBBO · LIVE' : `DO · ${st.marketWindow}`;
        }
        if (st.streamWsState === 'connected' && reviewDate === null) {
          connDot.className = 'sb-dot live';
          authBanner.classList.add('hidden');
        }
      }
    },
    onFlowPulse: (msg) => {
      if (msg.result) {
        latestTakerNetUsd = msg.result.fastNet60sUsd ?? null;
      }
    },
    onSkewbot: (msg) => {
      if (reviewDate !== null) return;
      doRuntimeActive = true;
      offHoursDisplayDate = null;
      if (session.sessionDate !== msg.sessionDate) {
        session = createEmptySessionState(msg.sessionDate, msg.frontExpiry);
        savedTimeSecs.clear();
        liveBackTermNodes = [];
        void fetchExpirations().catch(() => undefined);
      }
      if (!session.frontExpiry) session.frontExpiry = msg.frontExpiry;
      session.series = upsertPointSorted(session.series, msg.frame.latestPoint);
      savedTimeSecs.add(Math.floor(msg.frame.latestPoint.timeMs / 1000));
      dbBadge.textContent = `DB ${Math.max(savedTimeSecs.size, session.series.length)} pts`;
      if (msg.frame.termNodes.length <= 1 && liveBackTermNodes.length > 0) {
        const extra = liveBackTermNodes.filter((n) => n.expiry > msg.frontExpiry);
        if (extra.length > 0) {
          msg.frame.termNodes = [...msg.frame.termNodes, ...extra].sort((a, b) => a.expiry.localeCompare(b.expiry));
          const withAtm = msg.frame.termNodes.filter((n) => n.deltas.ATM !== null);
          if (withAtm.length >= 2) {
            const diff = withAtm[withAtm.length - 1]!.deltas.ATM! - withAtm[0]!.deltas.ATM!;
            msg.frame.termState = diff > 0.006 ? 'Contango' : diff < -0.006 ? 'Backwardation' : 'Flat';
          }
        }
      }
      latestFrame = msg.frame;
      connDot.className = 'sb-dot live';
      authBanner.classList.add('hidden');
      if (historyLoading) setHistoryLoading(false);
      saveLocalSession(session);
      renderDateSelect();
      renderAll();
    },
  });
  collectorWsClient.start();
}

async function initLiveSession(): Promise<void> {
  offHoursDisplayDate = null;
  const today = getEtToday();
  session = loadLocalSession(today, '');
  if (session.series.length === 0) {
    setHistoryLoading(true, '最新交易日', '正在同步实时数据与最近交易日记录...');
  }
  renderDateSelect();
  renderAll();
  ensureCollectorWsStarted();
  await Promise.all([
    fetchExpirations().catch(() => undefined),
    fetchBackendHistory(today, { showLoading: false, keepLoadingOnFinish: true }),
    fetchDoLiveSkewbot(),
  ]);
  if (reviewDate !== null) return;
  if (!isRthEt(Date.now()) && session.series.length === 0) {
    const latest = historyDates[0]?.sessionDate;
    if (latest) {
      offHoursDisplayDate = latest;
      renderDateSelect();
      const cached = getValidatedCachedHistory(latest);
      if (cached) {
        applyCachedHistory(latest, cached, true);
        setHistoryLoading(false);
        renderDateSelect();
        renderAll();
      } else {
        await fetchBackendHistory(latest, { showLoading: true });
      }
      if (reviewDate !== null) return;
    } else {
      setHistoryLoading(false);
      renderAll();
    }
  } else {
    setHistoryLoading(false);
    renderAll();
  }
  if (reviewDate === null && offHoursDisplayDate === null && (!doRuntimeActive || !latestFrame)) {
    void pollSnapshot(true);
  } else if (isRthEt(Date.now()) && liveBackTermNodes.length === 0) {
    void pollSnapshot(true);
  }
}

const initUrlDate = new URLSearchParams(window.location.search).get('date')?.trim() ?? '';
syncCloseTrimUi();
syncSessionModeUi();
renderDateSelect();
renderAll();
restartTimer();
if (/^\d{4}-\d{2}-\d{2}$/.test(initUrlDate)) {
  switchToDate(initUrlDate);
} else {
  void initLiveSession();
}

import { installApiAuthFetchInterceptor } from './apiAuth.ts';
import { CollectorWsClient } from './collectorWs.ts';
import {
  computeSkewbotFrame,
  createEmptySessionState,
  reconstructReplayFrame,
  type SkewbotComputedFrame,
  type SkewbotSeriesPoint,
  type SkewbotSessionState,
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

const etPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function getEtToday(): string {
  return etDateFmt.format(Date.now());
}

function isRthEt(ms = Date.now()): boolean {
  let wd = '', h = 0, m = 0, s = 0;
  for (const p of etPartsFmt.formatToParts(ms)) {
    if (p.type === 'weekday') wd = p.value;
    else if (p.type === 'hour') h = Number(p.value) === 24 ? 0 : Number(p.value);
    else if (p.type === 'minute') m = Number(p.value);
    else if (p.type === 'second') s = Number(p.value);
  }
  if (wd === 'Sat' || wd === 'Sun') return false;
  const sec = h * 3600 + m * 60 + s;
  return sec >= 34200 && sec <= 57600;
}

const ctrl: ChartCtrlFlags = {
  tiltQuote: true,
  tiltTxn: true,
  tiltRichness: false,
  tiltFlip: false,
  tiltSpot: true,
  flexFull: false,
  flexQuote: true,
  flexTxn: true,
  flexPeaks: true,
  flexGex: false,
  flexBars: false,
  flexSpot: true,
  shearFull: false,
  shearQuote: true,
  shearTxn: true,
  shearPeaks: true,
  shearGex: false,
  shearSpot: true,
  fdvNorm: true,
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
};

const CTRL_MAP: Record<string, keyof ChartCtrlFlags> = {
  'tilt-richness': 'tiltRichness',
  'tilt-flip': 'tiltFlip',
  'tilt-spot': 'tiltSpot',
  'flex-full': 'flexFull',
  'flex-peaks': 'flexPeaks',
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
const dateSelect = $<HTMLSelectElement>('session-date-select');
const frontSelect = $<HTMLSelectElement>('front-expiry-select');
const pollSelect = $<HTMLSelectElement>('poll-interval-select');
const timespanSelect = $<HTMLSelectElement>('timespan-select');
const refreshBtn = $<HTMLButtonElement>('sb-refresh-btn');
const clearBtn = $<HTMLButtonElement>('sb-clear-btn');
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
  for (const p of a) if (isRthEt(p.timeMs)) bySec.set(Math.floor(p.timeMs / 1000), p);
  for (const p of b) if (isRthEt(p.timeMs)) bySec.set(Math.floor(p.timeMs / 1000), p);
  return Array.from(bySec.values()).sort((x, y) => x.timeMs - y.timeMs).slice(-2400);
}

function formatGex(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return v.toFixed(0);
}

function renderDateSelect(): void {
  const today = getEtToday();
  const prev = reviewDate ?? '__LIVE__';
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
  dateSelect.value =
    prev === '__LIVE__' || historyDates.some((d) => d.sessionDate === prev) ? prev : '__LIVE__';
}

async function fetchBackendHistory(targetDate: string): Promise<void> {
  try {
    const qs = new URLSearchParams({ date: targetDate });
    const res = await fetch(`/api/skewbot/spx/history?${qs.toString()}`);
    if (!res.ok) return;
    const data = (await res.json()) as SkewbotHistoryResponse;
    if (!data.ok) return;
    historyDates = data.dates ?? [];
    renderDateSelect();
    const loaded: SkewbotSeriesPoint[] = [];
    for (const sp of data.points) {
      try {
        const parsed = JSON.parse(sp.payloadJson) as SkewbotSeriesPoint;
        if (parsed && typeof parsed.timeMs === 'number' && isRthEt(parsed.timeMs)) {
          loaded.push(parsed);
          savedTimeSecs.add(sp.timeSec);
        }
      } catch { /* ignore */ }
    }
    if (reviewDate === targetDate) {
      session = createEmptySessionState(targetDate, data.frontExpiry || '');
      session.series = loaded;
      scrubberFollowLive = false;
      scrubberCursor = Math.max(0, loaded.length - 1);
    } else if (!reviewDate && offHoursDisplayDate === targetDate) {
      session = createEmptySessionState(targetDate, data.frontExpiry || '');
      session.series = loaded;
      scrubberFollowLive = true;
      scrubberCursor = Math.max(0, loaded.length - 1);
    } else if (!reviewDate && loaded.length > 0) {
      if (!session.frontExpiry && data.frontExpiry) session.frontExpiry = data.frontExpiry;
      session.series = mergeSeriesPoints(session.series, loaded);
      saveLocalSession(session);
    }
    dbBadge.textContent = `DB ${savedTimeSecs.size} pts`;
    renderAll();
  } catch { /* non-fatal */ }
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
  const rth = session.series.filter((p) => isRthEt(p.timeMs));
  const spanMs = Number(timespanSelect.value || 0);
  if (!(spanMs > 0) || rth.length === 0) return rth;
  const cutoff = rth[rth.length - 1]!.timeMs - spanMs;
  return rth.filter((p) => p.timeMs >= cutoff);
}

function updateDiagnostics(
  pts: SkewbotSeriesPoint[],
  activeIdx: number,
  frameView: SkewbotComputedFrame | null = latestFrame,
): void {
  const p = pts[activeIdx];
  const f3 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(3) : '--');
  const f2 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(2) : '--');
  scrubRange.max = String(Math.max(0, pts.length - 1));
  scrubRange.value = String(Math.max(0, activeIdx));
  scrubCountEl.textContent = `${pts.length} pts`;
  scrubTimeEl.textContent = p ? `${etHmFmt.format(new Date(p.timeMs))} ET` : '--:-- ET';
  if (!p) return;

  const tStr = etHmsFmt.format(new Date(p.timeMs));
  $<HTMLElement>('kpi-spot').textContent = p.spot.toFixed(2);
  updateTakerAndFwdKpis(p, frameView);
  $<HTMLElement>('kpi-straddle').textContent = p.atmStraddleIv !== null ? `${(p.atmStraddleIv * 100).toFixed(2)}%` : '--';
  $<HTMLElement>('kpi-tilt').textContent = `${f3(p.tilt.callDealer)} / ${f3(p.tilt.putDealer)}`;
  $<HTMLElement>('kpi-flex').textContent = `${f2(p.flex.fullDealer)}`;
  $<HTMLElement>('kpi-shear').textContent = `${f2(p.shear.fullDealer)}`;
  const gexEl = $<HTMLElement>('kpi-gex');
  gexEl.textContent = formatGex(p.netGexUsd);
  gexEl.style.color = p.netGexUsd >= 0 ? '#22c55e' : '#a855f7';

  const regime = frameView?.surfaceRegime ?? 'Recorded Session';
  $<HTMLElement>('kpi-regime-pill').textContent = `REGIME: ${regime.toUpperCase()}`;
  $<HTMLElement>('kpi-term-pill').textContent = `Term: ${frameView?.termState ?? '--'}`;
  $<HTMLElement>('kpi-liq-pill').textContent = `Liq(压力): C ${f2(p.liquidity.otmCalls)} · P ${f2(p.liquidity.otmPuts)}`;
  $<HTMLElement>('sb-mode-note').textContent = reviewDate
    ? `历史回放 (${reviewDate}) · 当前帧 ${tStr} ET`
    : offHoursDisplayDate
      ? `非 RTH 时段 · 显示最近交易日 ${offHoursDisplayDate} (09:30–16:00 ET)`
      : `实时录制中 · 最近刷新 ${tStr} ET · 自动落库 SQLite/D1`;

  $<HTMLElement>('sub-tilt').textContent = `${tStr} ET · QC ${f3(p.tilt.callDealer)} / QP ${f3(p.tilt.putDealer)}`;
  $<HTMLElement>('sub-flex').textContent = `${tStr} ET · quote ${f2(p.flex.fullDealer)} · txn C ${f2(p.flex.callPaper)} / P ${f2(p.flex.putPaper)}`;
  $<HTMLElement>('badge-shear').textContent = `Shear ${f2(p.shear.fullDealer)}v`;
  $<HTMLElement>('sub-shear').textContent = `${tStr} ET · Up ${f2(p.shear.upsideDealer)} / Dn ${f2(p.shear.downsideDealer)}`;
  $<HTMLElement>('sub-fdv').textContent = `${tStr} ET · ATM ${p.fdvSmoothed.ATM !== null ? (p.fdvSmoothed.ATM * 100).toFixed(2) + '%' : '--'}`;
  $<HTMLElement>('sub-liq').textContent = `${tStr} ET · OTM C ${f2(p.liquidity.otmCalls)} / P ${f2(p.liquidity.otmPuts)}`;

  $<HTMLElement>('side-time').textContent = `${tStr} ET`;
  $<HTMLElement>('side-regime-box').textContent = `${regime} · ${
    reviewDate ? `历史回放 (${reviewDate})` : offHoursDisplayDate ? `非 RTH · 最近交易日 ${offHoursDisplayDate}` : '实时模式'
  }`;
  $<HTMLElement>('side-call-tilt').textContent = `${f3(p.tilt.callDealer)} (T ${f3(p.tilt.callPaper)})`;
  $<HTMLElement>('side-put-tilt').textContent = `${f3(p.tilt.putDealer)} (T ${f3(p.tilt.putPaper)})`;
  $<HTMLElement>('side-call-rich').textContent = f3(p.tilt.callRichness);
  $<HTMLElement>('side-put-rich').textContent = f3(p.tilt.putRichness);
  $<HTMLElement>('side-flex').textContent = `${f2(p.flex.callDealer)} / ${f2(p.flex.putDealer)}`;
  $<HTMLElement>('side-shear').textContent = `${f2(p.shear.fullDealer)}`;
  $<HTMLElement>('side-liq').textContent = `${f2(p.liquidity.otmCalls)} / ${f2(p.liquidity.otmPuts)}`;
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
    }
  }
}

function renderAll(): void {
  const pts = getFilteredSeries();
  if (scrubberFollowLive || scrubberCursor < 0 || scrubberCursor >= pts.length) {
    scrubberCursor = Math.max(0, pts.length - 1);
  }
  const isReplay = pts.length > 0 && (!scrubberFollowLive || reviewDate !== null || scrubberCursor < pts.length - 1);
  const liveFrontEmpty = !latestFrame || (latestFrame.curvesByExpiry[latestFrame.frontExpiry] ?? []).every((c) => c.dealerIv === null && c.paperIv === null);
  const useReplayFrame = isReplay || (!isRthEt(Date.now()) && liveFrontEmpty && pts.length > 0);
  const replay = useReplayFrame ? reconstructReplayFrame(pts, scrubberCursor, latestFrame, session.frontExpiry) : null;
  const activeFrame = replay ? replay.frame : latestFrame;
  const errStats = isReplay || reviewDate !== null || offHoursDisplayDate !== null ? {} : session.errorStats;
  const regime = activeFrame?.surfaceRegime ?? 'NEUTRAL';
  const opts = (view: string) => ({
    regime,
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
  const curveTs = activeFrame ? `${etHmsFmt.format(new Date(activeFrame.timestampMs))} ET · ${curvePrefix}` : '';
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
  updateDiagnostics(pts, scrubberCursor, activeFrame);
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
    if (offHoursDisplayDate !== null) {
      offHoursDisplayDate = null;
      session = loadLocalSession(today, data.frontExpiry);
    } else if (session.sessionDate !== today || (session.frontExpiry && session.frontExpiry !== data.frontExpiry)) {
      session = createEmptySessionState(today, data.frontExpiry);
    } else if (!session.frontExpiry) {
      session.frontExpiry = data.frontExpiry;
    }
    latestFrame = computeSkewbotFrame(data, session);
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

document.querySelectorAll<HTMLButtonElement>('.sb-seg[data-mode]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const [view, mode] = (btn.dataset.mode ?? '').split(':');
    if (!view || !mode) return;
    document.querySelectorAll<HTMLButtonElement>(`.sb-seg[data-mode^="${view}:"]`).forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    const showQ = mode === 'both' || mode === 'quote';
    const showT = mode === 'both' || mode === 'txn';
    if (view === 'tilt') { ctrl.tiltQuote = showQ; ctrl.tiltTxn = showT; }
    if (view === 'flex') { ctrl.flexQuote = showQ; ctrl.flexTxn = showT; }
    if (view === 'shear') { ctrl.shearQuote = showQ; ctrl.shearTxn = showT; }
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('.sb-tog[data-ctrl]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const key = CTRL_MAP[btn.dataset.ctrl ?? ''];
    if (!key) return;
    ctrl[key] = !ctrl[key];
    btn.classList.toggle('active', ctrl[key]);
    renderAll();
  });
});

document.querySelectorAll<HTMLButtonElement>('.sb-expand-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    btn.closest('.sb-card')?.classList.toggle('expanded');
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
    hovers[view] = { normX: lx / Math.max(1, r.width), normY: ly / Math.max(1, r.height), active: true };
    if (TIME_VIEWS.has(view) && b) sharedHoverMs = b.xMin + clamp01((lx - CHART_PAD.l) / Math.max(1, b.pw)) * (b.xMax - b.xMin);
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
            hovers[view] = { normX: touchDrag.sx / Math.max(1, r.width), normY: touchDrag.sy / Math.max(1, r.height), active: true };
            if (TIME_VIEWS.has(view)) sharedHoverMs = b.xMin + clamp01((touchDrag.sx - CHART_PAD.l) / Math.max(1, b.pw)) * (b.xMax - b.xMin);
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
$<HTMLButtonElement>('scrub-live-btn').addEventListener('click', () => {
  stopPlay();
  scrubberFollowLive = true;
  if (reviewDate !== null) {
    reviewDate = null;
    dateSelect.value = '__LIVE__';
    restartTimer();
    void initLiveSession();
  } else {
    renderAll();
  }
});

dateSelect.addEventListener('change', () => {
  stopPlay();
  const val = dateSelect.value;
  if (val === '__LIVE__') {
    reviewDate = null;
    scrubberFollowLive = true;
    restartTimer();
    void initLiveSession();
  } else {
    reviewDate = val;
    offHoursDisplayDate = null;
    restartTimer();
    void fetchBackendHistory(val);
  }
});

$<HTMLButtonElement>('term-clear-pins-btn').addEventListener('click', () => { termPins = []; renderAll(); });
$<HTMLButtonElement>('sb-reset-view-btn').addEventListener('click', () => resetViewZoom());
$<HTMLButtonElement>('sb-mobile-menu-btn').addEventListener('click', () => {
  document.querySelector('.sb-header')?.classList.toggle('mob-open');
});
frontSelect.addEventListener('change', () => { cachedTermChains = {}; void pollSnapshot(true); });
pollSelect.addEventListener('change', restartTimer);
timespanSelect.addEventListener('change', () => { sharedTimeRange = null; renderAll(); });
refreshBtn.addEventListener('click', () => void pollSnapshot(true));
clearBtn.addEventListener('click', () => {
  session = createEmptySessionState(getEtToday(), frontSelect.value || '');
  localStorage.removeItem(STORAGE_PREFIX + session.sessionDate);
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
    doRuntimeActive = true;
    const badge = document.getElementById('sb-provider-badge');
    if (badge) badge.textContent = 'DO NBBO + FLOW';
    const frame = data.frame;
    if (reviewDate === null) {
      const targetDate = data.sessionDate || getEtToday();
      if (offHoursDisplayDate !== null && isRthEt(Date.now())) {
        offHoursDisplayDate = null;
      }
      if (session.sessionDate !== targetDate) {
        session = createEmptySessionState(targetDate, frame.frontExpiry);
        savedTimeSecs.clear();
      }
      if (!session.frontExpiry) session.frontExpiry = frame.frontExpiry;
      session.series = upsertPointSorted(session.series, frame.latestPoint);
      latestFrame = frame;
      connDot.className = 'sb-dot live';
      authBanner.classList.add('hidden');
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
        void fetchExpirations().catch(() => undefined);
      }
      if (!session.frontExpiry) session.frontExpiry = msg.frontExpiry;
      session.series = upsertPointSorted(session.series, msg.frame.latestPoint);
      savedTimeSecs.add(Math.floor(msg.frame.latestPoint.timeMs / 1000));
      dbBadge.textContent = `DB ${Math.max(savedTimeSecs.size, session.series.length)} pts`;
      latestFrame = msg.frame;
      connDot.className = 'sb-dot live';
      authBanner.classList.add('hidden');
      saveLocalSession(session);
      renderAll();
    },
  });
  collectorWsClient.start();
}

async function initLiveSession(): Promise<void> {
  offHoursDisplayDate = null;
  const today = getEtToday();
  session = loadLocalSession(today, '');
  renderAll();
  ensureCollectorWsStarted();
  await Promise.all([
    fetchExpirations().catch(() => undefined),
    fetchBackendHistory(today),
    fetchDoLiveSkewbot(),
  ]);
  if (!isRthEt(Date.now()) && !doRuntimeActive) {
    const latest = historyDates[0]?.sessionDate;
    if (latest) {
      offHoursDisplayDate = latest;
      if (latest !== today || session.series.length === 0) {
        await fetchBackendHistory(latest);
      } else {
        renderAll();
      }
    }
  }
  if (!doRuntimeActive || !isRthEt(Date.now())) {
    void pollSnapshot(true);
  }
}

renderDateSelect();
renderAll();
restartTimer();
void initLiveSession();

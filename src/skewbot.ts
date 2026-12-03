import { installApiAuthFetchInterceptor } from './apiAuth.ts';
import {
  computeSkewbotFrame,
  createEmptySessionState,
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
  renderCurveChart,
  renderFdvChart,
  renderFlexChart,
  renderLiquidityChart,
  renderShearChart,
  renderTermChart,
  renderTiltChart,
  type ChartCtrlFlags,
  type ChartHoverState,
  type TermDotPosition,
  type TermPin,
} from './skewbotCharts.ts';

installApiAuthFetchInterceptor();

const STORAGE_PREFIX = 'spx-skewbot.session.v1.';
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
};

const CTRL_MAP: Record<string, keyof ChartCtrlFlags> = {
  'tilt-richness': 'tiltRichness',
  'tilt-flip': 'tiltFlip',
  'tilt-spot': 'tiltSpot',
  'flex-full': 'flexFull',
  'flex-peaks': 'flexPeaks',
  'flex-gex': 'flexGex',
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

const hovers: Record<string, ChartHoverState> = {};
let expirations: SkewbotExpirationInfo[] = [];
let historyDates: SkewbotHistoryDateInfo[] = [];
let reviewDate: string | null = null; // null = Live today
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
  for (const p of a) bySec.set(Math.floor(p.timeMs / 1000), p);
  for (const p of b) bySec.set(Math.floor(p.timeMs / 1000), p);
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
        if (parsed && typeof parsed.timeMs === 'number') {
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
      latestFrame = null;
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
  if (reviewDate || !session.frontExpiry || session.series.length === 0) return;
  const now = Date.now();
  if (!force && now - lastDbFlushMs < 10_000) return;
  const unsaved = session.series.filter((p) => !savedTimeSecs.has(Math.floor(p.timeMs / 1000)));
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
  const spanMs = Number(timespanSelect.value || 0);
  if (!(spanMs > 0) || session.series.length === 0) return session.series;
  const cutoff = session.series[session.series.length - 1]!.timeMs - spanMs;
  return session.series.filter((p) => p.timeMs >= cutoff);
}

function updateDiagnostics(pts: SkewbotSeriesPoint[], activeIdx: number): void {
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
  $<HTMLElement>('kpi-straddle').textContent = p.atmStraddleIv !== null ? `${(p.atmStraddleIv * 100).toFixed(2)}%` : '--';
  $<HTMLElement>('kpi-tilt').textContent = `${f3(p.tilt.callDealer)} / ${f3(p.tilt.putDealer)}`;
  $<HTMLElement>('kpi-flex').textContent = `${f2(p.flex.fullDealer)}`;
  $<HTMLElement>('kpi-shear').textContent = `${f2(p.shear.fullDealer)}`;
  const gexEl = $<HTMLElement>('kpi-gex');
  gexEl.textContent = formatGex(p.netGexUsd);
  gexEl.style.color = p.netGexUsd >= 0 ? '#22c55e' : '#a855f7';

  const regime = latestFrame?.surfaceRegime ?? 'Recorded Session';
  $<HTMLElement>('kpi-regime-pill').textContent = `REGIME: ${regime.toUpperCase()}`;
  $<HTMLElement>('kpi-term-pill').textContent = `Term: ${latestFrame?.termState ?? '--'}`;
  $<HTMLElement>('kpi-liq-pill').textContent = `Liq(压力): C ${f2(p.liquidity.otmCalls)} · P ${f2(p.liquidity.otmPuts)}`;
  $<HTMLElement>('sb-mode-note').textContent = reviewDate
    ? `历史回放 (${reviewDate}) · 当前帧 ${tStr} ET`
    : `实时录制中 · 最近刷新 ${tStr} ET · 自动落库 SQLite/D1`;

  $<HTMLElement>('sub-tilt').textContent = `${tStr} ET · QC ${f3(p.tilt.callDealer)} / QP ${f3(p.tilt.putDealer)}`;
  $<HTMLElement>('sub-flex').textContent = `${tStr} ET · quote ${f2(p.flex.fullDealer)} · txn C ${f2(p.flex.callPaper)} / P ${f2(p.flex.putPaper)}`;
  $<HTMLElement>('badge-shear').textContent = `Shear ${f2(p.shear.fullDealer)}v`;
  $<HTMLElement>('sub-shear').textContent = `${tStr} ET · Up ${f2(p.shear.upsideDealer)} / Dn ${f2(p.shear.downsideDealer)}`;
  $<HTMLElement>('sub-fdv').textContent = `${tStr} ET · ATM ${p.fdvSmoothed.ATM !== null ? (p.fdvSmoothed.ATM * 100).toFixed(2) + '%' : '--'}`;
  $<HTMLElement>('sub-liq').textContent = `${tStr} ET · OTM C ${f2(p.liquidity.otmCalls)} / P ${f2(p.liquidity.otmPuts)}`;

  $<HTMLElement>('side-time').textContent = `${tStr} ET`;
  $<HTMLElement>('side-regime-box').textContent = `${regime} · ${reviewDate ? `历史回放 (${reviewDate})` : '实时模式'}`;
  $<HTMLElement>('side-call-tilt').textContent = `${f3(p.tilt.callDealer)} (T ${f3(p.tilt.callPaper)})`;
  $<HTMLElement>('side-put-tilt').textContent = `${f3(p.tilt.putDealer)} (T ${f3(p.tilt.putPaper)})`;
  $<HTMLElement>('side-call-rich').textContent = f3(p.tilt.callRichness);
  $<HTMLElement>('side-put-rich').textContent = f3(p.tilt.putRichness);
  $<HTMLElement>('side-flex').textContent = `${f2(p.flex.callDealer)} / ${f2(p.flex.putDealer)}`;
  $<HTMLElement>('side-shear').textContent = `${f2(p.shear.fullDealer)}`;
  $<HTMLElement>('side-liq').textContent = `${f2(p.liquidity.otmCalls)} / ${f2(p.liquidity.otmPuts)}`;
  $<HTMLElement>('side-gex').textContent = formatGex(p.netGexUsd);

  if (latestFrame) {
    $<HTMLElement>('side-term-state').textContent = latestFrame.termState;
    $<HTMLElement>('side-term-table').innerHTML = latestFrame.termNodes
      .map((n) => `<div class="sb-term-row"><span>${n.expiry.slice(5)} (${n.dteDays}d)</span><strong>${n.deltas.ATM !== null ? (n.deltas.ATM * 100).toFixed(2) + '%' : '--'}</strong></div>`)
      .join('');
    if (latestFrame.prevClose > 0) {
      const diff = p.spot - latestFrame.prevClose;
      const pct = (diff / latestFrame.prevClose) * 100;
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
  const regime = latestFrame?.surfaceRegime ?? 'NEUTRAL';
  const opts = (view: string) => ({ regime, scrubberIdx: scrubberCursor, hover: hovers[view] });
  renderTiltChart(canvases.tilt, pts, ctrl, opts('tilt'));
  renderFlexChart(canvases.flex, pts, ctrl, opts('flex'));
  renderShearChart(canvases.shear, pts, ctrl, opts('shear'));
  renderFdvChart(canvases.fdv, pts, ctrl, opts('fdv'));
  renderLiquidityChart(canvases.liquidity, pts, ctrl, opts('liquidity'));
  const curveReadout = renderCurveChart(
    canvases.curve,
    latestFrame,
    session.errorStats,
    ctrl,
    hovers.curve,
  );
  const curveTs = latestFrame ? `${etHmsFmt.format(new Date(latestFrame.timestampMs))} ET · ` : '';
  $<HTMLElement>('sub-curve').textContent = `${curveTs}${curveReadout}`;
  const termRes = renderTermChart(canvases.term, latestFrame, ctrl, termPins, hovers.term);
  const termMs = lastTermFetchMs || latestFrame?.timestampMs || 0;
  const termTs = termMs > 0 ? `${etHmsFmt.format(new Date(termMs))} ET · ` : '';
  $<HTMLElement>('sub-term').textContent = `${termTs}${termRes.readout}`;
  lastTermDots = termRes.dots;
  updateDiagnostics(pts, scrubberCursor);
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
    if (session.sessionDate !== today || (session.frontExpiry && session.frontExpiry !== data.frontExpiry)) {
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

for (const [view, canvas] of Object.entries(canvases)) {
  canvas.addEventListener('mousemove', (ev) => {
    const r = canvas.getBoundingClientRect();
    hovers[view] = {
      normX: (ev.clientX - r.left) / Math.max(1, r.width),
      normY: (ev.clientY - r.top) / Math.max(1, r.height),
      active: true,
    };
    renderAll();
  });
  canvas.addEventListener('mouseleave', () => {
    hovers[view] = { normX: 0, normY: 0, active: false };
    renderAll();
  });
}

canvases.term.addEventListener('click', (ev) => {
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
  scrubberFollowLive = false;
  if (scrubberCursor >= getFilteredSeries().length - 1) scrubberCursor = 0;
  scrubPlayBtn.textContent = '⏸ Pause';
  playTimer = window.setInterval(() => {
    const maxIdx = Math.max(0, getFilteredSeries().length - 1);
    if (scrubberCursor >= maxIdx) { stopPlay(); return; }
    scrubberCursor += 1;
    renderAll();
  }, 220);
});
$<HTMLButtonElement>('scrub-live-btn').addEventListener('click', () => {
  stopPlay();
  scrubberFollowLive = true;
  if (reviewDate !== null) {
    reviewDate = null;
    dateSelect.value = '__LIVE__';
    session = loadLocalSession(getEtToday(), '');
    restartTimer();
    void fetchBackendHistory(getEtToday()).then(() => pollSnapshot(true));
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
    session = loadLocalSession(getEtToday(), '');
    restartTimer();
    void fetchBackendHistory(getEtToday()).then(() => pollSnapshot(true));
  } else {
    reviewDate = val;
    restartTimer();
    void fetchBackendHistory(val);
  }
});

$<HTMLButtonElement>('term-clear-pins-btn').addEventListener('click', () => { termPins = []; renderAll(); });
frontSelect.addEventListener('change', () => { cachedTermChains = {}; void pollSnapshot(true); });
pollSelect.addEventListener('change', restartTimer);
timespanSelect.addEventListener('change', renderAll);
refreshBtn.addEventListener('click', () => void pollSnapshot(true));
clearBtn.addEventListener('click', () => {
  session = createEmptySessionState(getEtToday(), frontSelect.value || '');
  localStorage.removeItem(STORAGE_PREFIX + session.sessionDate);
  savedTimeSecs.clear();
  dbBadge.textContent = 'DB 0 pts';
  renderAll();
});
window.addEventListener('resize', renderAll);

renderDateSelect();
renderAll();
restartTimer();
void fetchBackendHistory(getEtToday()).then(() => pollSnapshot(true));

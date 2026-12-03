import { installApiAuthFetchInterceptor } from './apiAuth.ts';
import {
  computeSkewbotFrame,
  createEmptySessionState,
  type SkewbotComputedFrame,
  type SkewbotSessionState,
} from '../shared/skewbotMath.ts';
import type {
  SkewbotExpirationInfo,
  SkewbotOptionContract,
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
  'tilt-quote': 'tiltQuote',
  'tilt-txn': 'tiltTxn',
  'tilt-richness': 'tiltRichness',
  'tilt-flip': 'tiltFlip',
  'tilt-spot': 'tiltSpot',
  'flex-full': 'flexFull',
  'flex-quote': 'flexQuote',
  'flex-txn': 'flexTxn',
  'flex-peaks': 'flexPeaks',
  'flex-gex': 'flexGex',
  'flex-spot': 'flexSpot',
  'shear-full': 'shearFull',
  'shear-quote': 'shearQuote',
  'shear-txn': 'shearTxn',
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
const authBanner = $<HTMLDivElement>('sb-auth-banner');
const authMsg = $<HTMLSpanElement>('sb-auth-msg');
const frontSelect = $<HTMLSelectElement>('front-expiry-select');
const pollSelect = $<HTMLSelectElement>('poll-interval-select');
const timespanSelect = $<HTMLSelectElement>('timespan-select');
const refreshBtn = $<HTMLButtonElement>('sb-refresh-btn');
const clearBtn = $<HTMLButtonElement>('sb-clear-btn');

const canvases = {
  tilt: $<HTMLCanvasElement>('canvas-tilt'),
  flex: $<HTMLCanvasElement>('canvas-flex'),
  shear: $<HTMLCanvasElement>('canvas-shear'),
  fdv: $<HTMLCanvasElement>('canvas-fdv'),
  liquidity: $<HTMLCanvasElement>('canvas-liquidity'),
  curve: $<HTMLCanvasElement>('canvas-curve'),
  term: $<HTMLCanvasElement>('canvas-term'),
};
const readouts = {
  tilt: $<HTMLDivElement>('readout-tilt'),
  flex: $<HTMLDivElement>('readout-flex'),
  shear: $<HTMLDivElement>('readout-shear'),
  fdv: $<HTMLDivElement>('readout-fdv'),
  liquidity: $<HTMLDivElement>('readout-liquidity'),
  curve: $<HTMLDivElement>('readout-curve'),
  term: $<HTMLDivElement>('readout-term'),
};

const hovers: Record<string, ChartHoverState> = {};
let expirations: SkewbotExpirationInfo[] = [];
let session = loadSession(getEtToday(), '');
let latestFrame: SkewbotComputedFrame | null = null;
let cachedTermChains: Record<string, SkewbotOptionContract[]> = {};
let lastTermFetchMs = 0;
let termPins: TermPin[] = [];
let lastTermDots: TermDotPosition[] = [];
let pollTimer: number | null = null;
let inFlight = false;

function loadSession(sessionDate: string, frontExpiry: string): SkewbotSessionState {
  try {
    const raw = localStorage.getItem(STORAGE_PREFIX + sessionDate);
    if (raw) {
      const parsed = JSON.parse(raw) as SkewbotSessionState;
      if (parsed && Array.isArray(parsed.series)) return parsed;
    }
  } catch {
    // ignore
  }
  return createEmptySessionState(sessionDate, frontExpiry);
}

function saveSession(s: SkewbotSessionState): void {
  try {
    localStorage.setItem(STORAGE_PREFIX + s.sessionDate, JSON.stringify(s));
  } catch {
    // ignore quota errors
  }
}

function pickTermExpiries(list: SkewbotExpirationInfo[], front: string): string[] {
  const later = list.filter((e) => e.strikeTime > front);
  if (later.length <= 5) return later.map((e) => e.strikeTime);
  const picks: string[] = [];
  const targets = [0, 1, 3, 6, Math.min(later.length - 1, 10)];
  for (const idx of targets) {
    const item = later[Math.min(idx, later.length - 1)];
    if (item && !picks.includes(item.strikeTime)) picks.push(item.strikeTime);
  }
  return picks;
}

function formatGex(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return v.toFixed(0);
}

function getFilteredSeries() {
  const spanMs = Number(timespanSelect.value || 0);
  if (!(spanMs > 0) || session.series.length === 0) return session.series;
  const cutoff = session.series[session.series.length - 1]!.timeMs - spanMs;
  return session.series.filter((p) => p.timeMs >= cutoff);
}

function renderAll(): void {
  const pts = getFilteredSeries();
  readouts.tilt.textContent = renderTiltChart(canvases.tilt, pts, ctrl, hovers.tilt);
  readouts.flex.textContent = renderFlexChart(canvases.flex, pts, ctrl, hovers.flex);
  readouts.shear.textContent = renderShearChart(canvases.shear, pts, ctrl, hovers.shear);
  readouts.fdv.textContent = renderFdvChart(canvases.fdv, pts, ctrl, hovers.fdv);
  readouts.liquidity.textContent = renderLiquidityChart(
    canvases.liquidity,
    pts,
    ctrl,
    hovers.liquidity,
  );
  readouts.curve.textContent = renderCurveChart(
    canvases.curve,
    latestFrame,
    session.errorStats,
    ctrl,
    hovers.curve,
  );
  const termRes = renderTermChart(canvases.term, latestFrame, ctrl, termPins, hovers.term);
  readouts.term.textContent = termRes.readout;
  lastTermDots = termRes.dots;
}

function updateKpis(frame: SkewbotComputedFrame): void {
  $<HTMLElement>('kpi-spot').textContent = frame.spot.toFixed(2);
  const chgEl = $<HTMLElement>('kpi-chg');
  if (frame.prevClose > 0) {
    const diff = frame.spot - frame.prevClose;
    const pct = (diff / frame.prevClose) * 100;
    chgEl.textContent = `${diff >= 0 ? '+' : ''}${diff.toFixed(2)} (${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%)`;
    chgEl.style.color = diff >= 0 ? '#22c55e' : '#ef4444';
  }
  $<HTMLElement>('kpi-straddle').textContent =
    frame.atmStraddleIv !== null ? `${(frame.atmStraddleIv * 100).toFixed(2)}%` : '--';
  const gexEl = $<HTMLElement>('kpi-gex');
  gexEl.textContent = formatGex(frame.netGexUsd);
  gexEl.style.color = frame.netGexUsd >= 0 ? '#22c55e' : '#a855f7';
  $<HTMLElement>('kpi-term').textContent = frame.termState;
  $<HTMLElement>('kpi-regime').textContent = frame.surfaceRegime;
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
  if (inFlight) return;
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
    saveSession(session);
    updateKpis(latestFrame);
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
  if (pollTimer !== null) {
    window.clearInterval(pollTimer);
    pollTimer = null;
  }
  const ms = Number(pollSelect.value || 0);
  if (ms > 0) {
    pollTimer = window.setInterval(() => void pollSnapshot(false), ms);
  }
}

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
    const card = btn.closest('.sb-card');
    if (card) {
      card.classList.toggle('expanded');
      renderAll();
    }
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
  const x = ev.clientX - r.left;
  const y = ev.clientY - r.top;
  let best: TermDotPosition | null = null;
  let bestDist = 14;
  for (const d of lastTermDots) {
    const dist = Math.hypot(d.x - x, d.y - y);
    if (dist < bestDist) {
      bestDist = dist;
      best = d;
    }
  }
  if (!best) return;
  const idx = termPins.findIndex(
    (p) => p.expiry === best!.expiry && p.deltaKey === best!.deltaKey,
  );
  if (idx >= 0) termPins.splice(idx, 1);
  else termPins.push({ expiry: best.expiry, deltaKey: best.deltaKey });
  renderAll();
});

$<HTMLButtonElement>('term-clear-pins-btn').addEventListener('click', () => {
  termPins = [];
  renderAll();
});
frontSelect.addEventListener('change', () => {
  cachedTermChains = {};
  void pollSnapshot(true);
});
pollSelect.addEventListener('change', restartTimer);
timespanSelect.addEventListener('change', renderAll);
refreshBtn.addEventListener('click', () => void pollSnapshot(true));
clearBtn.addEventListener('click', () => {
  session = createEmptySessionState(getEtToday(), frontSelect.value || '');
  localStorage.removeItem(STORAGE_PREFIX + session.sessionDate);
  renderAll();
});
window.addEventListener('resize', renderAll);

renderAll();
restartTimer();
void pollSnapshot(true);

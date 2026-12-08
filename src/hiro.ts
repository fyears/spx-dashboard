import {
  computeCausalHiroSignals,
  filterHiroDisplaySeries,
  type CausalHiroSignalPoint,
  type HiroSeriesPoint,
} from '../shared/hiroMath.ts';
import type { SkewbotCloseTrimMinutes } from '../shared/skewbotMath.ts';
import type {
  HiroBackfillResponse,
  HiroGexLevelsSummary,
  HiroHistoryDateInfo,
  HiroHistoryResponse,
  HiroLiveResponse,
} from '../shared/types.ts';
import { installApiAuthFetchInterceptor } from './apiAuth.ts';
import { CollectorWsClient, type CollectorWsConnectionState } from './collectorWs.ts';
import {
  fmtUsdCompact,
  formatEtHms,
  renderCallPutHiroChart,
  renderCumulativeHiroChart,
  renderVelocityHiroChart,
  resolveTimeAtCanvasX,
  type HiroBoxSelect,
  type HiroCtrlFlags,
  type HiroRenderedBounds,
  type HiroTimeRange,
} from './hiroCharts.ts';

installApiAuthFetchInterceptor();

function $<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
}

function getEtToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function parseStoredHiroSeries(points: HiroHistoryResponse['points']): HiroSeriesPoint[] {
  const out: HiroSeriesPoint[] = [];
  for (const row of points) {
    try {
      const parsed = JSON.parse(row.payloadJson) as Partial<HiroSeriesPoint>;
      if (parsed && typeof parsed.timeMs === 'number' && Number.isFinite(parsed.hiroAll)) {
        out.push(parsed as HiroSeriesPoint);
      }
    } catch {
      // ignore malformed point
    }
  }
  out.sort((a, b) => a.timeMs - b.timeMs);
  return out;
}

function upsertSortedPoint(list: HiroSeriesPoint[], pt: HiroSeriesPoint): HiroSeriesPoint[] {
  const sec = Math.floor(pt.timeMs / 1000);
  const idx = list.findIndex((x) => Math.floor(x.timeMs / 1000) === sec);
  if (idx >= 0) {
    const next = list.slice();
    next[idx] = pt;
    return next;
  }
  if (list.length === 0 || pt.timeMs > list[list.length - 1]!.timeMs) {
    return [...list, pt];
  }
  const next = [...list, pt];
  next.sort((a, b) => a.timeMs - b.timeMs);
  return next;
}

function findNearestIndex(pts: readonly HiroSeriesPoint[], targetMs: number): number {
  if (pts.length === 0) return -1;
  let lo = 0;
  let hi = pts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (pts[mid]!.timeMs < targetMs) lo = mid + 1;
    else hi = mid;
  }
  if (lo > 0 && Math.abs(pts[lo - 1]!.timeMs - targetMs) < Math.abs(pts[lo]!.timeMs - targetMs)) {
    return lo - 1;
  }
  return lo;
}

const connDot = $<HTMLSpanElement>('hr-conn-dot');
const providerBadge = $<HTMLSpanElement>('hr-provider-badge');
const dbBadge = $<HTMLSpanElement>('hr-db-badge');
const activeDateBadge = $<HTMLSpanElement>('hr-active-date-badge');

const kpiSpot = $<HTMLElement>('kpi-spot');
const kpiChg = $<HTMLElement>('kpi-chg');
const kpiHiroAll = $<HTMLElement>('kpi-hiro-all');
const kpiHiro0dte = $<HTMLElement>('kpi-hiro-0dte');
const kpiHiroRest = $<HTMLElement>('kpi-hiro-rest');
const kpiD5m = $<HTMLElement>('kpi-d5m');
const kpiCp = $<HTMLElement>('kpi-cp');
const kpiSweep = $<HTMLElement>('kpi-sweep');
const kpiGex = $<HTMLElement>('kpi-gex');
const kpiRegimePill = $<HTMLSpanElement>('kpi-regime-pill');
const kpiRatioPill = $<HTMLSpanElement>('kpi-ratio-pill');
const kpiPkgPill = $<HTMLSpanElement>('kpi-pkg-pill');
const kpiSweepPill = $<HTMLSpanElement>('kpi-sweep-pill');
const closeTrimBadge = $<HTMLSpanElement>('hr-close-trim-badge');
const modeNote = $<HTMLSpanElement>('hr-mode-note');

const datePrevBtn = $<HTMLButtonElement>('hr-date-prev-btn');
const dateSelect = $<HTMLSelectElement>('session-date-select');
const dateNextBtn = $<HTMLButtonElement>('hr-date-next-btn');
const refreshBtn = $<HTMLButtonElement>('hr-refresh-btn');
const backfillBtn = $<HTMLButtonElement>('hr-backfill-btn');
const resetViewBtn = $<HTMLButtonElement>('hr-reset-view-btn');
const mobileMenuBtn = $<HTMLButtonElement>('hr-mobile-menu-btn');
const headerEl = document.querySelector<HTMLElement>('.hr-header');
const timespanSelect = $<HTMLSelectElement>('timespan-select');

const errorBanner = $<HTMLDivElement>('hr-error-banner');
const errorMsg = $<HTMLSpanElement>('hr-error-msg');
const errorCloseBtn = $<HTMLButtonElement>('hr-error-close');
const loadingOverlay = $<HTMLDivElement>('hr-loading-overlay');
const loadingTitleEl = $<HTMLDivElement>('hr-loading-title');
const loadingSubEl = $<HTMLDivElement>('hr-loading-sub');

const sideTime = $<HTMLSpanElement>('side-time');
const sideRegimeBox = $<HTMLDivElement>('side-regime-box');
const sideSpot = $<HTMLElement>('side-spot');
const sideHiroAll = $<HTMLElement>('side-hiro-all');
const sideHiro0dte = $<HTMLElement>('side-hiro-0dte');
const sideHiroRest = $<HTMLElement>('side-hiro-rest');
const sideCallHiro = $<HTMLElement>('side-call-hiro');
const sidePutHiro = $<HTMLElement>('side-put-hiro');
const sideVel15 = $<HTMLElement>('side-vel-1-5');
const sideVel15Z = $<HTMLElement>('side-vel-15-z');
const sideSourceTag = $<HTMLSpanElement>('side-source-tag');
const sideTrades = $<HTMLElement>('side-trades');
const sideContracts = $<HTMLElement>('side-contracts');
const sideSinglePrem = $<HTMLElement>('side-single-prem');
const sidePkgStats = $<HTMLElement>('side-pkg-stats');
const sideSweepHiro = $<HTMLElement>('side-sweep-hiro');
const sideNbboIv = $<HTMLElement>('side-nbbo-iv');
const sideSigCount = $<HTMLSpanElement>('side-sig-count');
const sideEventList = $<HTMLDivElement>('side-event-list');

const subCum = $<HTMLSpanElement>('sub-cum');
const subCp = $<HTMLSpanElement>('sub-cp');
const subVel = $<HTMLSpanElement>('sub-vel');

const scrubPrevBtn = $<HTMLButtonElement>('scrub-prev-btn');
const scrubPlayBtn = $<HTMLButtonElement>('scrub-play-btn');
const scrubNextBtn = $<HTMLButtonElement>('scrub-next-btn');
const scrubLiveBtn = $<HTMLButtonElement>('scrub-live-btn');
const scrubTimeEl = $<HTMLSpanElement>('scrub-time');
const scrubRange = $<HTMLInputElement>('scrub-range');
const scrubCountEl = $<HTMLSpanElement>('scrub-count');

const canvases = {
  cum: $<HTMLCanvasElement>('canvas-cum'),
  cp: $<HTMLCanvasElement>('canvas-cp'),
  vel: $<HTMLCanvasElement>('canvas-vel'),
};

const CLOSE_TRIM_STORAGE_KEY = 'spx-hiro.closeTrimMin.v1';
const INCLUDE_CURB_STORAGE_KEY = 'spx-hiro.includeCurb.v1';

function loadCloseTrim(): SkewbotCloseTrimMinutes {
  try {
    const v = Number(localStorage.getItem(CLOSE_TRIM_STORAGE_KEY));
    if (v === 5 || v === 30) return v;
  } catch {
    // ignore
  }
  return 0;
}

function loadIncludeCurb(): boolean {
  try {
    const v = localStorage.getItem(INCLUDE_CURB_STORAGE_KEY);
    if (v === '0') return false;
  } catch {
    // ignore
  }
  return true;
}

const ctrl: HiroCtrlFlags = {
  cumAll: true,
  cum0dte: true,
  cumRest: true,
  cumSpot: true,
  cumWalls: true,
  cumDiv: true,
  cpScope: 'all',
  cpSpot: true,
  vel5m: true,
  vel15m: true,
  velBands: true,
  velSpot: true,
};

let rawSeries: HiroSeriesPoint[] = [];
let displaySeries: HiroSeriesPoint[] = [];
let causalSignals: CausalHiroSignalPoint[] = [];
let gexLevels: HiroGexLevelsSummary | null = null;
let d1Dates: HiroHistoryDateInfo[] = [];
let r2Dates: string[] = [];
let combinedDateOptions: string[] = [];

const initialDateParam = new URLSearchParams(window.location.search).get('date')?.trim() ?? '';
let activeDate = /^\d{4}-\d{2}-\d{2}$/.test(initialDateParam) ? initialDateParam : getEtToday();
let autoJumpDone = /^\d{4}-\d{2}-\d{2}$/.test(initialDateParam);
let closeTrimMin: SkewbotCloseTrimMinutes = loadCloseTrim();
let includeCurb = loadIncludeCurb();
let windowSpanMs = 0;
let manualTimeRange: HiroTimeRange | null = null;
let hoverMs: number | null = null;
let scrubberFollowLive = true;
let scrubberCursor = -1;
let playTimer: number | null = null;
let collectorWsClient: CollectorWsClient | null = null;
let reqSeq = 0;
let latestSourceTag = '--';
let wsState: CollectorWsConnectionState = 'disconnected';
let dragView: keyof typeof canvases | null = null;
let dragBox: HiroBoxSelect | null = null;
const renderedBounds: Record<keyof typeof canvases, HiroRenderedBounds | null> = {
  cum: null,
  cp: null,
  vel: null,
};

function showError(msg: string): void {
  errorMsg.textContent = msg;
  errorBanner.classList.remove('hidden');
}

function hideError(): void {
  errorBanner.classList.add('hidden');
}

function setLoading(active: boolean, title = '正在加载数据...', sub = '正在从 D1 读取当日 5s HIRO 序列与 GEX 墙位'): void {
  loadingOverlay.classList.toggle('hidden', !active);
  loadingOverlay.setAttribute('aria-busy', active ? 'true' : 'false');
  activeDateBadge.classList.toggle('loading', active);
  refreshBtn.disabled = active;
  backfillBtn.disabled = active;
  if (active) {
    loadingTitleEl.textContent = title;
    loadingSubEl.textContent = sub;
  }
}

function syncCloseTrimUi(): void {
  document.querySelectorAll<HTMLButtonElement>('#hr-close-trim-group .hr-seg[data-close-trim]').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.closeTrim ?? 0) === closeTrimMin);
  });
  document.querySelectorAll<HTMLButtonElement>('#hr-curb-group .hr-seg[data-curb]').forEach((btn) => {
    const isCurbBtn = btn.dataset.curb === '1';
    btn.classList.toggle('active', isCurbBtn ? includeCurb && closeTrimMin === 0 : !includeCurb || closeTrimMin > 0);
  });
  if (closeTrimMin > 0) {
    const cutoffLabel = closeTrimMin === 5 ? '15:55' : '15:30';
    closeTrimBadge.textContent = `尾盘截断 -${closeTrimMin}m (<${cutoffLabel} ET)`;
    closeTrimBadge.classList.remove('hidden');
  } else {
    closeTrimBadge.classList.add('hidden');
  }
}

function rebuildDerivedSeries(): void {
  const prevLen = displaySeries.length;
  displaySeries = filterHiroDisplaySeries(rawSeries, closeTrimMin, { includeCurb });
  causalSignals = computeCausalHiroSignals(displaySeries);

  if (displaySeries.length === 0) {
    scrubberCursor = -1;
  } else if (scrubberFollowLive || scrubberCursor < 0 || scrubberCursor >= displaySeries.length) {
    scrubberCursor = displaySeries.length - 1;
  } else if (displaySeries.length !== prevLen && scrubberCursor >= prevLen - 1) {
    scrubberCursor = displaySeries.length - 1;
  }

  scrubRange.max = String(Math.max(0, displaySeries.length - 1));
  scrubRange.value = String(Math.max(0, scrubberCursor));
  scrubCountEl.textContent = `${displaySeries.length} pts`;
  renderEventList();
}

function getEffectiveTimeRange(): HiroTimeRange | null {
  if (manualTimeRange) return manualTimeRange;
  if (windowSpanMs > 0 && displaySeries.length > 1) {
    const maxTs = displaySeries[displaySeries.length - 1]!.timeMs;
    const minTs = Math.max(displaySeries[0]!.timeMs, maxTs - windowSpanMs);
    return { min: minTs, max: maxTs };
  }
  return null;
}

function renderDateOptions(): void {
  const today = getEtToday();
  const d1Map = new Map(d1Dates.map((d) => [d.sessionDate, d]));
  const r2Set = new Set(r2Dates);
  const allSet = new Set<string>([today, activeDate, ...d1Map.keys(), ...r2Set]);
  combinedDateOptions = Array.from(allSet).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));

  dateSelect.innerHTML = '';
  for (const d of combinedDateOptions) {
    const opt = document.createElement('option');
    opt.value = d;
    const d1Info = d1Map.get(d);
    const hasR2 = r2Set.has(d);
    const suffix =
      d === today
        ? d1Info
          ? ` (Live · ${d1Info.pointCount})`
          : ' (今日)'
        : d1Info
          ? ` (${d1Info.pointCount} pts${hasR2 ? ' · R2' : ''})`
          : hasR2
            ? ' (R2可补录)'
            : ' (空)';
    opt.textContent = `${d}${suffix}`;
    dateSelect.appendChild(opt);
  }
  dateSelect.value = activeDate;

  const idx = combinedDateOptions.indexOf(activeDate);
  datePrevBtn.disabled = idx < 0 || idx >= combinedDateOptions.length - 1;
  dateNextBtn.disabled = idx <= 0;
  backfillBtn.title = r2Set.has(activeDate)
    ? `从 R2 重建 ${activeDate} 5s HIRO 序列并写入 D1`
    : `尝试从 R2 查找并补录 ${activeDate}`;
}

function setSignedValueColor(el: HTMLElement, val: number): void {
  el.classList.toggle('pos-val', val > 0);
  el.classList.toggle('neg-val', val < 0);
}

function getActiveCursorIndex(): number {
  if (displaySeries.length === 0) return -1;
  if (hoverMs !== null) {
    const hIdx = findNearestIndex(displaySeries, hoverMs);
    if (hIdx >= 0) return hIdx;
  }
  return Math.max(0, Math.min(displaySeries.length - 1, scrubberCursor));
}

function updateTelemetryUi(idx: number): void {
  const today = getEtToday();
  const isToday = activeDate === today;
  const d1Count = d1Dates.find((d) => d.sessionDate === activeDate)?.pointCount ?? rawSeries.length;
  dbBadge.textContent = `DB ${Math.max(d1Count, rawSeries.length)} pts`;
  activeDateBadge.textContent = isToday ? `${activeDate} · LIVE` : `${activeDate} · 回放`;

  if (wsState === 'connected' && isToday) {
    connDot.className = 'hr-dot live';
    providerBadge.textContent = 'DO LIVE · 5s';
  } else if (isToday && wsState === 'connecting') {
    connDot.className = 'hr-dot';
    providerBadge.textContent = 'WS 连接中';
  } else {
    connDot.className = 'hr-dot';
    providerBadge.textContent = `R2/D1 ${latestSourceTag}`;
  }

  scrubLiveBtn.classList.toggle('hr-btn-cyan', scrubberFollowLive);

  // GEX summary bar
  if (gexLevels) {
    const net = gexLevels.netGexUsd;
    const regime = net === null ? 'UNKNOWN' : net >= 0 ? 'POS_GAMMA' : 'NEG_GAMMA';
    kpiGex.textContent = net !== null ? fmtUsdCompact(net, true) : '--';
    if (net !== null) setSignedValueColor(kpiGex, net);
    const parts = [
      regime,
      gexLevels.callWall !== null ? `CW ${gexLevels.callWall.toFixed(0)}` : null,
      gexLevels.putWall !== null ? `PW ${gexLevels.putWall.toFixed(0)}` : null,
      gexLevels.gammaFlip !== null ? `Flip ${gexLevels.gammaFlip.toFixed(0)}` : null,
      gexLevels.kingStrike !== null ? `King ${gexLevels.kingStrike.toFixed(0)}` : null,
    ].filter(Boolean);
    kpiRegimePill.textContent = parts.join(' · ');
    kpiRegimePill.className = `hr-regime-pill ${regime === 'POS_GAMMA' ? 'pos' : regime === 'NEG_GAMMA' ? 'neg' : ''}`;
  } else {
    kpiGex.textContent = '--';
    kpiRegimePill.textContent = 'GEX: 无记录';
    kpiRegimePill.className = 'hr-regime-pill';
  }

  if (idx < 0 || displaySeries.length === 0) {
    scrubTimeEl.textContent = '--:--:-- ET';
    sideTime.textContent = '--:--:-- ET';
    kpiSpot.textContent = '--';
    kpiChg.textContent = '';
    kpiHiroAll.textContent = '--';
    kpiHiro0dte.textContent = '--';
    kpiHiroRest.textContent = '--';
    kpiD5m.textContent = '--';
    kpiCp.textContent = '--';
    kpiSweep.textContent = '--';
    sideRegimeBox.textContent = r2Dates.includes(activeDate)
      ? `${activeDate} 尚无 D1 HIRO 数据，但检测到 R2 流历史分区，可点击「⚡ 补录当日」重建。`
      : `${activeDate} 暂无 HIRO 观测点。`;
    modeNote.textContent = r2Dates.includes(activeDate) ? 'R2 存在原始流历史 · 支持一键补录' : '无数据';
    return;
  }

  const pt = displaySeries[idx]!;
  const sig = causalSignals[idx];
  const openSpot = displaySeries[0]!.spot;
  const spotChg = openSpot > 0 ? pt.spot - openSpot : 0;
  const spotPct = openSpot > 0 ? (spotChg / openSpot) * 100 : 0;
  const etTimeStr = `${formatEtHms(pt.timeMs)} ET`;

  scrubTimeEl.textContent = etTimeStr;
  sideTime.textContent = etTimeStr;
  subCum.textContent = `${etTimeStr} · ${fmtUsdCompact(pt.hiroAll)}`;
  subCp.textContent = `C ${fmtUsdCompact(pt.hiroAllCall)} / P ${fmtUsdCompact(pt.hiroAllPut)}`;
  const zLabel = sig?.z5m !== null && sig?.z5m !== undefined ? `Z ${sig.z5m >= 0 ? '+' : ''}${sig.z5m.toFixed(2)}σ` : 'Z 预热中';
  subVel.textContent = `5m ${fmtUsdCompact(pt.d5mAll)} · ${zLabel}`;

  kpiSpot.textContent = pt.spot.toFixed(2);
  kpiChg.textContent = `${spotChg >= 0 ? '+' : ''}${spotChg.toFixed(2)} (${spotPct >= 0 ? '+' : ''}${spotPct.toFixed(2)}%)`;
  setSignedValueColor(kpiChg, spotChg);

  kpiHiroAll.textContent = fmtUsdCompact(pt.hiroAll);
  setSignedValueColor(kpiHiroAll, pt.hiroAll);
  kpiHiro0dte.textContent = fmtUsdCompact(pt.hiro0dte);
  setSignedValueColor(kpiHiro0dte, pt.hiro0dte);
  kpiHiroRest.textContent = fmtUsdCompact(pt.hiroRest);
  setSignedValueColor(kpiHiroRest, pt.hiroRest);
  kpiD5m.textContent = `${fmtUsdCompact(pt.d5mAll)} (${zLabel})`;
  setSignedValueColor(kpiD5m, pt.d5mAll);
  kpiCp.textContent = `${fmtUsdCompact(pt.hiroAllCall)} / ${fmtUsdCompact(pt.hiroAllPut)}`;
  kpiSweep.textContent = fmtUsdCompact(pt.cumSweepHiroUsd);
  setSignedValueColor(kpiSweep, pt.cumSweepHiroUsd);

  const zeroDteShare = pt.cumContractsAll > 0 ? (pt.cumContracts0dte / pt.cumContractsAll) * 100 : 0;
  const sweepShare = Math.abs(pt.hiroAll) > 1e3 ? (Math.abs(pt.cumSweepHiroUsd) / Math.max(1, Math.abs(pt.hiroAll))) * 100 : 0;
  kpiRatioPill.textContent = `0DTE张数占比 ${zeroDteShare.toFixed(1)}% (${pt.cumContracts0dte.toLocaleString()} / ${pt.cumContractsAll.toLocaleString()})`;
  kpiPkgPill.textContent = `多腿隔离 ${pt.cumPackageContracts.toLocaleString()}张 · ${fmtUsdCompact(pt.cumPackagePremiumUsd, false)}`;
  kpiSweepPill.textContent = `Sweep 占比 ~${Math.min(100, sweepShare).toFixed(1)}%`;

  // Sidebar fields
  sideSpot.textContent = `${pt.spot.toFixed(2)}${pt.impliedForward ? ` (Fwd ${pt.impliedForward.toFixed(1)})` : ''}`;
  sideHiroAll.textContent = fmtUsdCompact(pt.hiroAll);
  setSignedValueColor(sideHiroAll, pt.hiroAll);
  sideHiro0dte.textContent = fmtUsdCompact(pt.hiro0dte);
  setSignedValueColor(sideHiro0dte, pt.hiro0dte);
  sideHiroRest.textContent = fmtUsdCompact(pt.hiroRest);
  setSignedValueColor(sideHiroRest, pt.hiroRest);
  sideCallHiro.textContent = fmtUsdCompact(pt.hiroAllCall);
  setSignedValueColor(sideCallHiro, pt.hiroAllCall);
  sidePutHiro.textContent = fmtUsdCompact(pt.hiroAllPut);
  setSignedValueColor(sidePutHiro, pt.hiroAllPut);
  sideVel15.textContent = `${fmtUsdCompact(pt.d1mAll)} / ${fmtUsdCompact(pt.d5mAll)}`;
  sideVel15Z.textContent = `${fmtUsdCompact(pt.d15mAll)} / ${zLabel}`;

  sideSourceTag.textContent = latestSourceTag;
  sideTrades.textContent = pt.cumTradesAll.toLocaleString();
  sideContracts.textContent = `${pt.cumContractsAll.toLocaleString()} (${zeroDteShare.toFixed(0)}%)`;
  sideSinglePrem.textContent = fmtUsdCompact(pt.cumSingleLegPremiumUsd, false);
  sidePkgStats.textContent = `${pt.cumPackageContracts.toLocaleString()} / ${fmtUsdCompact(pt.cumPackagePremiumUsd, false)}`;
  sideSweepHiro.textContent = fmtUsdCompact(pt.cumSweepHiroUsd);
  sideNbboIv.textContent = `${pt.nbboFallbackCount.toLocaleString()} / ${pt.atmIv ? `${(pt.atmIv * 100).toFixed(1)}%` : '--'}`;

  const flowDirDesc =
    pt.d5mAll > 25e6
      ? '做市商短线净买入对冲加速（偏多买盘压力）'
      : pt.d5mAll < -25e6
        ? '做市商短线净卖出对冲加速（偏空卖盘压力）'
        : '过去 5 分钟对冲流处于中性震荡区间';
  const gexDesc =
    pt.netGexUsd !== null
      ? pt.netGexUsd >= 0
        ? ' · 正 Gamma（高波动易被做市商均值回归吸收）'
        : ' · 负 Gamma（做市商顺势追涨杀跌放大波动）'
      : '';
  sideRegimeBox.textContent = `${flowDirDesc}${gexDesc}`;
  modeNote.textContent = isToday
    ? `实时采集 · 5s 同步 D1 & R2 (${displaySeries.length} pts)`
    : `历史回放 (${activeDate}) · 严格因果无前瞻 (${displaySeries.length} pts)`;
}

function renderEventList(): void {
  const events: Array<{ idx: number; timeMs: number; tag: string; isBull: boolean; detail: string }> = [];
  let lastSurgeMs = -Infinity;
  for (let i = 0; i < causalSignals.length; i++) {
    const s = causalSignals[i]!;
    const pt = displaySeries[i]!;
    if (s.divergence) {
      events.push({
        idx: i,
        timeMs: pt.timeMs,
        tag: s.divergence === 'BULL_DIV' ? 'BULL DIV' : 'BEAR DIV',
        isBull: s.divergence === 'BULL_DIV',
        detail: `Spot ${pt.spot.toFixed(1)} · d15m ${fmtUsdCompact(pt.d15mAll)}`,
      });
    } else if (s.surgeDirection && pt.timeMs - lastSurgeMs >= 180_000) {
      lastSurgeMs = pt.timeMs;
      events.push({
        idx: i,
        timeMs: pt.timeMs,
        tag: s.surgeDirection === 'BULL' ? '+2σ SURGE' : '-2σ SURGE',
        isBull: s.surgeDirection === 'BULL',
        detail: `Z ${s.z5m !== null ? s.z5m.toFixed(2) : '--'} · 5m ${fmtUsdCompact(pt.d5mAll)}`,
      });
    }
  }

  sideSigCount.textContent = String(events.length);
  if (events.length === 0) {
    sideEventList.innerHTML = '<div class="hr-empty-note">暂无 30m ±2σ 脉冲或价格背离信号</div>';
    return;
  }

  sideEventList.innerHTML = '';
  for (const ev of events.slice(-40).reverse()) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'hr-event-row';
    btn.innerHTML = `<span><span class="hr-event-tag ${ev.isBull ? 'bull' : 'bear'}">${ev.tag}</span> ${formatEtHms(ev.timeMs)}</span><span>${ev.detail}</span>`;
    btn.addEventListener('click', () => {
      scrubberFollowLive = false;
      scrubberCursor = ev.idx;
      scrubRange.value = String(ev.idx);
      hoverMs = null;
      renderAll();
    });
    sideEventList.appendChild(btn);
  }
}

function renderAll(): void {
  const timeRange = getEffectiveTimeRange();
  const idx = getActiveCursorIndex();
  updateTelemetryUi(idx);

  renderedBounds.cum = renderCumulativeHiroChart(canvases.cum, displaySeries, causalSignals, {
    ctrl,
    timeRange,
    hoverMs,
    cursorIdx: idx,
    gexLevels,
    boxSelect: dragView === 'cum' ? dragBox : null,
  });
  renderedBounds.cp = renderCallPutHiroChart(canvases.cp, displaySeries, {
    ctrl,
    timeRange,
    hoverMs,
    cursorIdx: idx,
    boxSelect: dragView === 'cp' ? dragBox : null,
  });
  renderedBounds.vel = renderVelocityHiroChart(canvases.vel, displaySeries, causalSignals, {
    ctrl,
    timeRange,
    hoverMs,
    cursorIdx: idx,
    boxSelect: dragView === 'vel' ? dragBox : null,
  });
}

async function fetchLiveSeed(): Promise<void> {
  if (activeDate !== getEtToday()) return;
  try {
    const res = await fetch('/api/hiro/spx/live');
    if (!res.ok) return;
    const data = (await res.json()) as HiroLiveResponse;
    if (data.ok && data.sessionDate === activeDate && data.point) {
      const pt = data.point as HiroSeriesPoint;
      if (typeof pt.timeMs === 'number' && Number.isFinite(pt.hiroAll)) {
        rawSeries = upsertSortedPoint(rawSeries, pt);
        rebuildDerivedSeries();
        renderAll();
      }
    }
  } catch {
    // ignore live seed error
  }
}

async function loadHistoryForDate(targetDate: string, allowAutoJump = false): Promise<void> {
  const mySeq = ++reqSeq;
  activeDate = targetDate;
  manualTimeRange = null;
  hoverMs = null;
  scrubberFollowLive = targetDate === getEtToday();
  setLoading(true, `正在加载 ${targetDate} 数据...`);
  hideError();

  try {
    const res = await fetch(`/api/hiro/spx/history?date=${encodeURIComponent(targetDate)}`);
    const data = (await res.json()) as HiroHistoryResponse;
    if (mySeq !== reqSeq) return;
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }

    d1Dates = data.dates ?? [];
    r2Dates = data.r2AvailableDates ?? [];
    gexLevels = data.gexLevels ?? null;

    let points = parseStoredHiroSeries(data.points ?? []);
    latestSourceTag = data.points?.[data.points.length - 1]?.source ?? '--';

    if (allowAutoJump && !autoJumpDone && points.length === 0 && targetDate === getEtToday()) {
      autoJumpDone = true;
      const latestD1 = d1Dates[0]?.sessionDate;
      const latestR2 = r2Dates[0];
      const fallback = latestD1 ?? latestR2;
      if (fallback && fallback !== targetDate) {
        await loadHistoryForDate(fallback, false);
        return;
      }
    }
    autoJumpDone = true;

    rawSeries = points;
    renderDateOptions();
    rebuildDerivedSeries();
    renderAll();

    if (activeDate === getEtToday()) {
      void fetchLiveSeed();
    }
  } catch (err) {
    if (mySeq !== reqSeq) return;
    showError(`加载 HIRO 历史失败：${err instanceof Error ? err.message : String(err)}`);
    rawSeries = [];
    renderDateOptions();
    rebuildDerivedSeries();
    renderAll();
  } finally {
    if (mySeq === reqSeq) {
      setLoading(false);
    }
  }
}

async function triggerBackfillSelectedDate(): Promise<void> {
  hideError();
  setLoading(
    true,
    `正在从 R2 重建 ${activeDate} HIRO...`,
    '逐行流式读取 R2 Curated/Raw Flow 与 Ticks 并写入 D1，请稍候...',
  );
  try {
    const res = await fetch('/api/hiro/spx/backfill', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date: activeDate, stepSec: 5 }),
    });
    const data = (await res.json()) as HiroBackfillResponse;
    if (!res.ok || !data.ok) {
      throw new Error(data.error || `HTTP ${res.status}`);
    }
    const item = data.results[0];
    if (item && item.written === 0) {
      showError(`${activeDate} 补录完成但写入 0 条（原因：${item.skipped ?? '无有效 RTH/Curb Flow'}，扫描 Flow ${item.flowRows} 条）。`);
    }
    await loadHistoryForDate(activeDate, false);
  } catch (err) {
    setLoading(false);
    showError(`R2 补录失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

function stopPlayback(): void {
  if (playTimer !== null) {
    window.clearInterval(playTimer);
    playTimer = null;
  }
  scrubPlayBtn.textContent = '▶ Play';
}

function togglePlayback(): void {
  if (playTimer !== null) {
    stopPlayback();
    return;
  }
  if (displaySeries.length === 0) return;
  scrubberFollowLive = false;
  if (scrubberCursor >= displaySeries.length - 1 || scrubberCursor < 0) {
    scrubberCursor = 0;
  }
  scrubPlayBtn.textContent = '⏸ Pause';
  playTimer = window.setInterval(() => {
    if (scrubberCursor >= displaySeries.length - 1) {
      stopPlayback();
      return;
    }
    scrubberCursor += 1;
    scrubRange.value = String(scrubberCursor);
    renderAll();
  }, 110);
}

function setupCanvasInteractions(key: keyof typeof canvases): void {
  const canvas = canvases[key];

  canvas.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0 || displaySeries.length === 0) return;
    const rect = canvas.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    dragView = key;
    dragBox = { x0: cssX, x1: cssX };
  });

  canvas.addEventListener('mousemove', (ev) => {
    const rect = canvas.getBoundingClientRect();
    const cssX = ev.clientX - rect.left;
    if (dragView === key && dragBox) {
      dragBox.x1 = cssX;
      renderAll();
      return;
    }
    const t = resolveTimeAtCanvasX(renderedBounds[key], cssX);
    if (t !== null) {
      hoverMs = t;
      renderAll();
    }
  });

  canvas.addEventListener('mouseup', (ev) => {
    if (dragView !== key || !dragBox) return;
    const rect = canvas.getBoundingClientRect();
    dragBox.x1 = ev.clientX - rect.left;
    const t0 = resolveTimeAtCanvasX(renderedBounds[key], dragBox.x0);
    const t1 = resolveTimeAtCanvasX(renderedBounds[key], dragBox.x1);
    dragView = null;
    dragBox = null;
    if (t0 !== null && t1 !== null && Math.abs(t1 - t0) >= 60_000) {
      manualTimeRange = { min: Math.min(t0, t1), max: Math.max(t0, t1) };
    }
    renderAll();
  });

  canvas.addEventListener('mouseleave', () => {
    if (dragView === key) {
      dragView = null;
      dragBox = null;
    }
    hoverMs = null;
    renderAll();
  });

  canvas.addEventListener(
    'wheel',
    (ev) => {
      if (displaySeries.length < 2) return;
      ev.preventDefault();
      const bounds = renderedBounds[key];
      const rect = canvas.getBoundingClientRect();
      const cssX = ev.clientX - rect.left;
      const anchorMs = resolveTimeAtCanvasX(bounds, cssX) ?? (bounds ? 0.5 * (bounds.xMin + bounds.xMax) : null);
      if (!bounds || anchorMs === null) return;

      const curMin = bounds.xMin;
      const curMax = bounds.xMax;
      const curSpan = Math.max(120_000, curMax - curMin);
      const factor = ev.deltaY < 0 ? 0.8 : 1.25;
      const fullMin = displaySeries[0]!.timeMs;
      const fullMax = displaySeries[displaySeries.length - 1]!.timeMs;
      const fullSpan = Math.max(120_000, fullMax - fullMin);
      const nextSpan = Math.max(120_000, Math.min(fullSpan, curSpan * factor));
      if (nextSpan >= fullSpan * 0.99) {
        manualTimeRange = null;
      } else {
        const frac = (anchorMs - curMin) / curSpan;
        let nextMin = anchorMs - frac * nextSpan;
        let nextMax = nextMin + nextSpan;
        if (nextMin < fullMin) {
          nextMin = fullMin;
          nextMax = nextMin + nextSpan;
        }
        if (nextMax > fullMax) {
          nextMax = fullMax;
          nextMin = Math.max(fullMin, nextMax - nextSpan);
        }
        manualTimeRange = { min: nextMin, max: nextMax };
      }
      renderAll();
    },
    { passive: false },
  );

  canvas.addEventListener('dblclick', () => {
    manualTimeRange = null;
    renderAll();
  });
}

function wireControls(): void {
  syncCloseTrimUi();

  errorCloseBtn.addEventListener('click', hideError);
  mobileMenuBtn.addEventListener('click', () => {
    headerEl?.classList.toggle('mob-open');
  });

  dateSelect.addEventListener('change', () => {
    stopPlayback();
    void loadHistoryForDate(dateSelect.value, false);
  });

  datePrevBtn.addEventListener('click', () => {
    const idx = combinedDateOptions.indexOf(activeDate);
    if (idx >= 0 && idx < combinedDateOptions.length - 1) {
      stopPlayback();
      void loadHistoryForDate(combinedDateOptions[idx + 1]!, false);
    }
  });

  dateNextBtn.addEventListener('click', () => {
    const idx = combinedDateOptions.indexOf(activeDate);
    if (idx > 0) {
      stopPlayback();
      void loadHistoryForDate(combinedDateOptions[idx - 1]!, false);
    }
  });

  refreshBtn.addEventListener('click', () => {
    void loadHistoryForDate(activeDate, false);
  });

  backfillBtn.addEventListener('click', () => {
    void triggerBackfillSelectedDate();
  });

  resetViewBtn.addEventListener('click', () => {
    manualTimeRange = null;
    renderAll();
  });

  timespanSelect.addEventListener('change', () => {
    windowSpanMs = Number(timespanSelect.value) || 0;
    manualTimeRange = null;
    renderAll();
  });

  document.querySelectorAll<HTMLButtonElement>('#hr-close-trim-group .hr-seg[data-close-trim]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const val = Number(btn.dataset.closeTrim ?? 0);
      closeTrimMin = val === 5 || val === 30 ? val : 0;
      try {
        localStorage.setItem(CLOSE_TRIM_STORAGE_KEY, String(closeTrimMin));
      } catch {
        // ignore
      }
      syncCloseTrimUi();
      rebuildDerivedSeries();
      renderAll();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('#hr-curb-group .hr-seg[data-curb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      includeCurb = btn.dataset.curb === '1';
      try {
        localStorage.setItem(INCLUDE_CURB_STORAGE_KEY, includeCurb ? '1' : '0');
      } catch {
        // ignore
      }
      syncCloseTrimUi();
      rebuildDerivedSeries();
      renderAll();
    });
  });

  // Series & option toggles
  document.querySelectorAll<HTMLButtonElement>('[data-ctrl]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const k = btn.dataset.ctrl;
      if (k === 'cum-all') ctrl.cumAll = !ctrl.cumAll;
      else if (k === 'cum-0dte') ctrl.cum0dte = !ctrl.cum0dte;
      else if (k === 'cum-rest') ctrl.cumRest = !ctrl.cumRest;
      else if (k === 'cum-spot') ctrl.cumSpot = !ctrl.cumSpot;
      else if (k === 'cum-walls') ctrl.cumWalls = !ctrl.cumWalls;
      else if (k === 'cum-div') ctrl.cumDiv = !ctrl.cumDiv;
      else if (k === 'cp-spot') ctrl.cpSpot = !ctrl.cpSpot;
      else if (k === 'vel-5m') ctrl.vel5m = !ctrl.vel5m;
      else if (k === 'vel-15m') ctrl.vel15m = !ctrl.vel15m;
      else if (k === 'vel-bands') ctrl.velBands = !ctrl.velBands;
      else if (k === 'vel-spot') ctrl.velSpot = !ctrl.velSpot;
      btn.classList.toggle('active');
      renderAll();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('[data-cp-scope]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const scope = btn.dataset.cpScope;
      if (scope === 'all' || scope === '0dte' || scope === 'rest') {
        ctrl.cpScope = scope;
        document.querySelectorAll<HTMLButtonElement>('[data-cp-scope]').forEach((b) =>
          b.classList.toggle('active', b.dataset.cpScope === scope),
        );
        renderAll();
      }
    });
  });

  document.querySelectorAll<HTMLButtonElement>('.hr-expand-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const card = btn.closest('.hr-card');
      card?.classList.toggle('expanded');
      window.requestAnimationFrame(() => renderAll());
    });
  });

  // Scrubber
  scrubRange.addEventListener('input', () => {
    stopPlayback();
    scrubberFollowLive = false;
    scrubberCursor = Number(scrubRange.value) || 0;
    renderAll();
  });
  scrubPrevBtn.addEventListener('click', () => {
    stopPlayback();
    scrubberFollowLive = false;
    scrubberCursor = Math.max(0, scrubberCursor - 1);
    scrubRange.value = String(scrubberCursor);
    renderAll();
  });
  scrubNextBtn.addEventListener('click', () => {
    stopPlayback();
    scrubberFollowLive = false;
    scrubberCursor = Math.min(Math.max(0, displaySeries.length - 1), scrubberCursor + 1);
    scrubRange.value = String(scrubberCursor);
    renderAll();
  });
  scrubPlayBtn.addEventListener('click', togglePlayback);
  scrubLiveBtn.addEventListener('click', () => {
    stopPlayback();
    scrubberFollowLive = true;
    scrubberCursor = Math.max(0, displaySeries.length - 1);
    scrubRange.value = String(scrubberCursor);
    const today = getEtToday();
    if (activeDate !== today) {
      void loadHistoryForDate(today, false);
    } else {
      renderAll();
    }
  });

  for (const key of Object.keys(canvases) as Array<keyof typeof canvases>) {
    setupCanvasInteractions(key);
  }

  const ro = new ResizeObserver(() => {
    renderAll();
  });
  ro.observe(document.body);
}

function startLiveWs(): void {
  collectorWsClient = new CollectorWsClient(['hiro', 'ticks', 'status'], {
    onConnectionChange(state) {
      wsState = state;
      updateTelemetryUi(getActiveCursorIndex());
    },
    onHiro(msg) {
      if (msg.sessionDate !== activeDate) return;
      if (activeDate !== getEtToday()) return;
      if (!msg.point || typeof msg.point.hiroAll !== 'number') return;
      latestSourceTag = 'do-flow';
      rawSeries = upsertSortedPoint(rawSeries, msg.point);
      rebuildDerivedSeries();
      renderAll();
    },
  });
  collectorWsClient.start();
}

wireControls();
startLiveWs();
void loadHistoryForDate(activeDate, !autoJumpDone);

import type { CausalHiroSignalPoint, HiroSeriesPoint } from '../shared/hiroMath.ts';
import type { HiroGexLevelsSummary } from '../shared/types.ts';

const GAP_BREAK_MS = 5 * 60_000;
export const HIRO_CHART_PAD = { l: 58, r: 56, t: 16, b: 22 };

export interface HiroTimeRange {
  min: number;
  max: number;
}

export interface HiroRenderedBounds {
  w: number;
  h: number;
  pw: number;
  ph: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

export interface HiroBoxSelect {
  x0: number;
  x1: number;
}

export interface HiroCtrlFlags {
  cumAll: boolean;
  cum0dte: boolean;
  cumRest: boolean;
  cumSpot: boolean;
  cumWalls: boolean;
  cumDiv: boolean;
  cpScope: 'all' | '0dte' | 'rest';
  cpSpot: boolean;
  vel5m: boolean;
  vel15m: boolean;
  velBands: boolean;
  velSpot: boolean;
}

export function formatEtHm(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function formatEtHms(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function fmtUsdCompact(v: number, signed = true): string {
  if (!Number.isFinite(v)) return '--';
  const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : v < 0 ? '-' : '';
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(1)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function setupCanvas(canvas: HTMLCanvasElement): { ctx: CanvasRenderingContext2D; w: number; h: number } | null {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(200, Math.floor(rect.width));
  const h = Math.max(160, Math.floor(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h };
}

function niceExtent(values: number[], includeZero = true): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const v of values) {
    if (!Number.isFinite(v)) continue;
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) {
    return [-1e6, 1e6];
  }
  if (includeZero) {
    lo = Math.min(lo, 0);
    hi = Math.max(hi, 0);
  }
  const span = hi - lo;
  const pad = span > 1e-6 ? span * 0.08 : Math.max(1e6, Math.abs(hi) * 0.1 || 1e6);
  return [lo - pad, hi + pad];
}

function resolveSpotRange(pts: readonly HiroSeriesPoint[]): [number, number] {
  let lo = Infinity;
  let hi = -Infinity;
  for (const p of pts) {
    if (p.spot > 0 && Number.isFinite(p.spot)) {
      if (p.spot < lo) lo = p.spot;
      if (p.spot > hi) hi = p.spot;
    }
  }
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return [5900, 6100];
  const span = Math.max(2, hi - lo);
  return [lo - span * 0.08, hi + span * 0.08];
}

function drawGridAndAxes(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
  spotMin?: number,
  spotMax?: number,
): HiroRenderedBounds {
  const pad = HIRO_CHART_PAD;
  const pw = Math.max(40, w - pad.l - pad.r);
  const ph = Math.max(40, h - pad.t - pad.b);

  ctx.fillStyle = '#060911';
  ctx.fillRect(0, 0, w, h);

  // Horizontal Y grid + left labels + optional right spot labels
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  const yTicks = 4;
  for (let i = 0; i <= yTicks; i++) {
    const frac = i / yTicks;
    const py = pad.t + ph * (1 - frac);
    const val = yMin + (yMax - yMin) * frac;

    ctx.strokeStyle = 'rgba(24, 34, 53, 0.72)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad.l, py);
    ctx.lineTo(w - pad.r, py);
    ctx.stroke();

    ctx.fillStyle = '#7c8da6';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    ctx.fillText(fmtUsdCompact(val, true), pad.l - 5, py);

    if (spotMin !== undefined && spotMax !== undefined) {
      const sVal = spotMin + (spotMax - spotMin) * frac;
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'left';
      ctx.fillText(sVal.toFixed(1), w - pad.r + 5, py);
    }
  }

  // Zero reference line
  if (yMin < 0 && yMax > 0) {
    const zeroY = pad.t + ph * (1 - (0 - yMin) / (yMax - yMin));
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.42)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(pad.l, zeroY);
    ctx.lineTo(w - pad.r, zeroY);
    ctx.stroke();
    ctx.restore();
  }

  // Vertical time grid + labels
  const spanMs = Math.max(60_000, xMax - xMin);
  const stepCandidates = [5 * 60_000, 10 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000];
  let tickMs = 60 * 60_000;
  for (const c of stepCandidates) {
    if (spanMs / c <= 8) {
      tickMs = c;
      break;
    }
  }
  const firstTick = Math.ceil(xMin / tickMs) * tickMs;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'top';
  for (let t = firstTick; t <= xMax; t += tickMs) {
    const px = pad.l + ((t - xMin) / spanMs) * pw;
    ctx.strokeStyle = 'rgba(24, 34, 53, 0.55)';
    ctx.beginPath();
    ctx.moveTo(px, pad.t);
    ctx.lineTo(px, pad.t + ph);
    ctx.stroke();

    ctx.fillStyle = '#7c8da6';
    ctx.fillText(formatEtHm(t), px, pad.t + ph + 5);
  }

  // Plot border
  ctx.strokeStyle = '#182235';
  ctx.lineWidth = 1;
  ctx.strokeRect(pad.l, pad.t, pw, ph);

  return { w, h, pw, ph, xMin, xMax, yMin, yMax };
}

function mapX(tsMs: number, xMin: number, xMax: number, pw: number): number {
  const span = Math.max(1, xMax - xMin);
  return HIRO_CHART_PAD.l + ((tsMs - xMin) / span) * pw;
}

function mapY(val: number, yMin: number, yMax: number, ph: number): number {
  const span = Math.max(1e-6, yMax - yMin);
  return HIRO_CHART_PAD.t + ph * (1 - (val - yMin) / span);
}

function drawLineSeries<T extends { timeMs: number }>(
  ctx: CanvasRenderingContext2D,
  pts: readonly T[],
  getVal: (p: T) => number | null,
  xMin: number,
  xMax: number,
  yMin: number,
  yMax: number,
  pw: number,
  ph: number,
  color: string,
  opts?: { lineWidth?: number; dashed?: number[] },
): void {
  ctx.save();
  ctx.beginPath();
  ctx.rect(HIRO_CHART_PAD.l, HIRO_CHART_PAD.t, pw, ph);
  ctx.clip();

  ctx.strokeStyle = color;
  ctx.lineWidth = opts?.lineWidth ?? 1.6;
  if (opts?.dashed) ctx.setLineDash(opts.dashed);

  let drawing = false;
  let prevTs = 0;
  ctx.beginPath();
  for (const p of pts) {
    if (p.timeMs < xMin - GAP_BREAK_MS || p.timeMs > xMax + GAP_BREAK_MS) continue;
    const v = getVal(p);
    if (v === null || !Number.isFinite(v)) {
      drawing = false;
      continue;
    }
    const px = mapX(p.timeMs, xMin, xMax, pw);
    const py = mapY(v, yMin, yMax, ph);
    if (!drawing || p.timeMs - prevTs > GAP_BREAK_MS) {
      ctx.moveTo(px, py);
      drawing = true;
    } else {
      ctx.lineTo(px, py);
    }
    prevTs = p.timeMs;
  }
  ctx.stroke();
  ctx.restore();
}

function drawLegendPills(
  ctx: CanvasRenderingContext2D,
  items: ReadonlyArray<{ label: string; color: string; value?: string }>,
): void {
  let x = HIRO_CHART_PAD.l + 8;
  const y = HIRO_CHART_PAD.t + 6;
  ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  for (const item of items) {
    const txt = item.value ? `${item.label} ${item.value}` : item.label;
    const tw = ctx.measureText(txt).width + 16;
    ctx.fillStyle = 'rgba(9, 13, 22, 0.82)';
    ctx.strokeStyle = 'rgba(30, 41, 59, 0.85)';
    ctx.lineWidth = 1;
    ctx.fillRect(x, y, tw, 16);
    ctx.strokeRect(x, y, tw, 16);

    ctx.fillStyle = item.color;
    ctx.beginPath();
    ctx.arc(x + 6, y + 8, 2.7, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = '#e2e8f0';
    ctx.fillText(txt, x + 12, y + 8);
    x += tw + 5;
  }
}

function drawCrosshairAndBox(
  ctx: CanvasRenderingContext2D,
  bounds: HiroRenderedBounds,
  hoverMs: number | null,
  cursorMs: number | null,
  boxSelect: HiroBoxSelect | null,
): void {
  const pad = HIRO_CHART_PAD;
  const targetMs = hoverMs ?? cursorMs;
  if (targetMs !== null && targetMs >= bounds.xMin && targetMs <= bounds.xMax) {
    const px = mapX(targetMs, bounds.xMin, bounds.xMax, bounds.pw);
    ctx.save();
    ctx.strokeStyle = hoverMs !== null ? 'rgba(34, 211, 238, 0.65)' : 'rgba(245, 158, 11, 0.5)';
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(px, pad.t);
    ctx.lineTo(px, pad.t + bounds.ph);
    ctx.stroke();
    ctx.restore();
  }

  if (boxSelect) {
    const xL = Math.max(pad.l, Math.min(boxSelect.x0, boxSelect.x1));
    const xR = Math.min(pad.l + bounds.pw, Math.max(boxSelect.x0, boxSelect.x1));
    if (xR - xL >= 4) {
      ctx.save();
      ctx.fillStyle = 'rgba(34, 211, 238, 0.14)';
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.7)';
      ctx.lineWidth = 1;
      ctx.fillRect(xL, pad.t, xR - xL, bounds.ph);
      ctx.strokeRect(xL, pad.t, xR - xL, bounds.ph);
      ctx.restore();
    }
  }
}

export function renderCumulativeHiroChart(
  canvas: HTMLCanvasElement,
  pts: readonly HiroSeriesPoint[],
  signals: readonly CausalHiroSignalPoint[],
  opts: {
    ctrl: HiroCtrlFlags;
    timeRange: HiroTimeRange | null;
    hoverMs: number | null;
    cursorIdx: number;
    gexLevels: HiroGexLevelsSummary | null;
    boxSelect: HiroBoxSelect | null;
  },
): HiroRenderedBounds | null {
  const setup = setupCanvas(canvas);
  if (!setup) return null;
  const { ctx, w, h } = setup;

  if (pts.length === 0) {
    const emptyBounds = drawGridAndAxes(ctx, w, h, Date.now() - 3600_000, Date.now(), -10e6, 10e6);
    ctx.fillStyle = '#7c8da6';
    ctx.font = '12px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('暂无该交易日 HIRO 数据 — 可点击右上角「⚡ 补录当日」从 R2 重建', w / 2, h / 2);
    return emptyBounds;
  }

  const xMin = opts.timeRange ? opts.timeRange.min : pts[0]!.timeMs;
  const xMax = Math.max(xMin + 60_000, opts.timeRange ? opts.timeRange.max : pts[pts.length - 1]!.timeMs);
  const vis = pts.filter((p) => p.timeMs >= xMin - GAP_BREAK_MS && p.timeMs <= xMax + GAP_BREAK_MS);
  const srcPts = vis.length > 0 ? vis : pts;

  const vals: number[] = [];
  for (const p of srcPts) {
    if (opts.ctrl.cumAll) vals.push(p.hiroAll);
    if (opts.ctrl.cum0dte) vals.push(p.hiro0dte);
    if (opts.ctrl.cumRest) vals.push(p.hiroRest);
  }
  const [yMin, yMax] = niceExtent(vals, true);
  const [spotMin, spotMax] = resolveSpotRange(srcPts);
  const bounds = drawGridAndAxes(
    ctx,
    w,
    h,
    xMin,
    xMax,
    yMin,
    yMax,
    opts.ctrl.cumSpot ? spotMin : undefined,
    opts.ctrl.cumSpot ? spotMax : undefined,
  );

  // Optional GEX walls on right spot axis
  if (opts.ctrl.cumWalls && opts.ctrl.cumSpot && opts.gexLevels) {
    const wallSpecs: Array<{ label: string; strike: number | null; color: string }> = [
      { label: 'CW', strike: opts.gexLevels.callWall, color: 'rgba(34, 197, 94, 0.72)' },
      { label: 'PW', strike: opts.gexLevels.putWall, color: 'rgba(239, 68, 68, 0.72)' },
      { label: 'Flip', strike: opts.gexLevels.gammaFlip, color: 'rgba(245, 158, 11, 0.78)' },
      { label: 'King', strike: opts.gexLevels.kingStrike, color: 'rgba(168, 85, 247, 0.72)' },
    ];
    ctx.save();
    ctx.font = '9px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (const wl of wallSpecs) {
      if (wl.strike === null || !Number.isFinite(wl.strike)) continue;
      if (wl.strike < spotMin || wl.strike > spotMax) continue;
      const py = mapY(wl.strike, spotMin, spotMax, bounds.ph);
      ctx.strokeStyle = wl.color;
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(HIRO_CHART_PAD.l, py);
      ctx.lineTo(HIRO_CHART_PAD.l + bounds.pw, py);
      ctx.stroke();

      ctx.fillStyle = wl.color;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'bottom';
      ctx.fillText(`${wl.label} ${wl.strike.toFixed(0)}`, HIRO_CHART_PAD.l + bounds.pw - 4, py - 2);
    }
    ctx.restore();
  }

  if (opts.ctrl.cumRest) {
    drawLineSeries(ctx, pts, (p) => p.hiroRest, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#a855f7', { lineWidth: 1.4 });
  }
  if (opts.ctrl.cum0dte) {
    drawLineSeries(ctx, pts, (p) => p.hiro0dte, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#f59e0b', { lineWidth: 1.6 });
  }
  if (opts.ctrl.cumAll) {
    drawLineSeries(ctx, pts, (p) => p.hiroAll, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#22d3ee', { lineWidth: 2.0 });
  }
  if (opts.ctrl.cumSpot) {
    drawLineSeries(ctx, pts, (p) => (p.spot > 0 ? p.spot : null), xMin, xMax, spotMin, spotMax, bounds.pw, bounds.ph, '#f8fafc', {
      lineWidth: 1.3,
      dashed: [4, 3],
    });
  }

  // Causal divergence markers
  if (opts.ctrl.cumDiv && signals.length === pts.length) {
    ctx.save();
    for (let i = 0; i < signals.length; i++) {
      const sig = signals[i]!;
      const pt = pts[i]!;
      if (!sig.divergence || pt.timeMs < xMin || pt.timeMs > xMax) continue;
      const px = mapX(pt.timeMs, xMin, xMax, bounds.pw);
      const py = mapY(pt.hiroAll, yMin, yMax, bounds.ph);
      const isBull = sig.divergence === 'BULL_DIV';
      ctx.fillStyle = isBull ? '#22c55e' : '#ef4444';
      ctx.beginPath();
      if (isBull) {
        ctx.moveTo(px, py - 7);
        ctx.lineTo(px - 5, py + 2);
        ctx.lineTo(px + 5, py + 2);
      } else {
        ctx.moveTo(px, py + 7);
        ctx.lineTo(px - 5, py - 2);
        ctx.lineTo(px + 5, py - 2);
      }
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();
  }

  const activePt = pts[Math.max(0, Math.min(pts.length - 1, opts.cursorIdx))] ?? pts[pts.length - 1]!;
  const legend: Array<{ label: string; color: string; value?: string }> = [];
  if (opts.ctrl.cumAll) legend.push({ label: 'All', color: '#22d3ee', value: fmtUsdCompact(activePt.hiroAll) });
  if (opts.ctrl.cum0dte) legend.push({ label: '0DTE', color: '#f59e0b', value: fmtUsdCompact(activePt.hiro0dte) });
  if (opts.ctrl.cumRest) legend.push({ label: 'Rest', color: '#a855f7', value: fmtUsdCompact(activePt.hiroRest) });
  if (opts.ctrl.cumSpot) legend.push({ label: 'SPX', color: '#f8fafc', value: activePt.spot.toFixed(2) });
  drawLegendPills(ctx, legend);

  drawCrosshairAndBox(ctx, bounds, opts.hoverMs, activePt.timeMs, opts.boxSelect);
  return bounds;
}

export function renderCallPutHiroChart(
  canvas: HTMLCanvasElement,
  pts: readonly HiroSeriesPoint[],
  opts: {
    ctrl: HiroCtrlFlags;
    timeRange: HiroTimeRange | null;
    hoverMs: number | null;
    cursorIdx: number;
    boxSelect: HiroBoxSelect | null;
  },
): HiroRenderedBounds | null {
  const setup = setupCanvas(canvas);
  if (!setup) return null;
  const { ctx, w, h } = setup;
  if (pts.length === 0) {
    return drawGridAndAxes(ctx, w, h, Date.now() - 3600_000, Date.now(), -10e6, 10e6);
  }

  const xMin = opts.timeRange ? opts.timeRange.min : pts[0]!.timeMs;
  const xMax = Math.max(xMin + 60_000, opts.timeRange ? opts.timeRange.max : pts[pts.length - 1]!.timeMs);
  const vis = pts.filter((p) => p.timeMs >= xMin - GAP_BREAK_MS && p.timeMs <= xMax + GAP_BREAK_MS);
  const srcPts = vis.length > 0 ? vis : pts;

  const getCall = (p: HiroSeriesPoint) =>
    opts.ctrl.cpScope === '0dte' ? p.hiro0dteCall : opts.ctrl.cpScope === 'rest' ? p.hiroRestCall : p.hiroAllCall;
  const getPut = (p: HiroSeriesPoint) =>
    opts.ctrl.cpScope === '0dte' ? p.hiro0dtePut : opts.ctrl.cpScope === 'rest' ? p.hiroRestPut : p.hiroAllPut;

  const vals: number[] = [];
  for (const p of srcPts) {
    vals.push(getCall(p), getPut(p));
  }
  const [yMin, yMax] = niceExtent(vals, true);
  const [spotMin, spotMax] = resolveSpotRange(srcPts);
  const bounds = drawGridAndAxes(
    ctx,
    w,
    h,
    xMin,
    xMax,
    yMin,
    yMax,
    opts.ctrl.cpSpot ? spotMin : undefined,
    opts.ctrl.cpSpot ? spotMax : undefined,
  );

  drawLineSeries(ctx, pts, getCall, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#22c55e', { lineWidth: 1.7 });
  drawLineSeries(ctx, pts, getPut, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#ec4899', { lineWidth: 1.7 });
  if (opts.ctrl.cpSpot) {
    drawLineSeries(ctx, pts, (p) => (p.spot > 0 ? p.spot : null), xMin, xMax, spotMin, spotMax, bounds.pw, bounds.ph, '#f8fafc', {
      lineWidth: 1.15,
      dashed: [3, 3],
    });
  }

  const activePt = pts[Math.max(0, Math.min(pts.length - 1, opts.cursorIdx))] ?? pts[pts.length - 1]!;
  drawLegendPills(ctx, [
    { label: 'Call', color: '#22c55e', value: fmtUsdCompact(getCall(activePt)) },
    { label: 'Put', color: '#ec4899', value: fmtUsdCompact(getPut(activePt)) },
  ]);
  drawCrosshairAndBox(ctx, bounds, opts.hoverMs, activePt.timeMs, opts.boxSelect);
  return bounds;
}

export function renderVelocityHiroChart(
  canvas: HTMLCanvasElement,
  pts: readonly HiroSeriesPoint[],
  signals: readonly CausalHiroSignalPoint[],
  opts: {
    ctrl: HiroCtrlFlags;
    timeRange: HiroTimeRange | null;
    hoverMs: number | null;
    cursorIdx: number;
    boxSelect: HiroBoxSelect | null;
  },
): HiroRenderedBounds | null {
  const setup = setupCanvas(canvas);
  if (!setup) return null;
  const { ctx, w, h } = setup;
  if (pts.length === 0) {
    return drawGridAndAxes(ctx, w, h, Date.now() - 3600_000, Date.now(), -10e6, 10e6);
  }

  const xMin = opts.timeRange ? opts.timeRange.min : pts[0]!.timeMs;
  const xMax = Math.max(xMin + 60_000, opts.timeRange ? opts.timeRange.max : pts[pts.length - 1]!.timeMs);

  const vals: number[] = [];
  const visPts: HiroSeriesPoint[] = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    if (p.timeMs < xMin - GAP_BREAK_MS || p.timeMs > xMax + GAP_BREAK_MS) continue;
    visPts.push(p);
    if (opts.ctrl.vel5m) vals.push(p.d5mAll);
    if (opts.ctrl.vel15m) vals.push(p.d15mAll);
    const sig = signals[i];
    if (opts.ctrl.velBands && sig) {
      if (sig.upper2SigmaUsd !== null) vals.push(sig.upper2SigmaUsd);
      if (sig.lower2SigmaUsd !== null) vals.push(sig.lower2SigmaUsd);
    }
  }
  const srcPts = visPts.length > 0 ? visPts : pts;
  const [yMin, yMax] = niceExtent(vals, true);
  const [spotMin, spotMax] = resolveSpotRange(srcPts);
  const bounds = drawGridAndAxes(
    ctx,
    w,
    h,
    xMin,
    xMax,
    yMin,
    yMax,
    opts.ctrl.velSpot ? spotMin : undefined,
    opts.ctrl.velSpot ? spotMax : undefined,
  );

  // Draw causal 5m velocity area histogram
  if (opts.ctrl.vel5m) {
    const zeroY = mapY(0, yMin, yMax, bounds.ph);
    const barW = Math.max(1.5, Math.min(6, bounds.pw / Math.max(30, srcPts.length)));
    ctx.save();
    ctx.beginPath();
    ctx.rect(HIRO_CHART_PAD.l, HIRO_CHART_PAD.t, bounds.pw, bounds.ph);
    ctx.clip();
    for (const p of srcPts) {
      const px = mapX(p.timeMs, xMin, xMax, bounds.pw);
      const py = mapY(p.d5mAll, yMin, yMax, bounds.ph);
      ctx.fillStyle = p.d5mAll >= 0 ? 'rgba(34, 211, 238, 0.34)' : 'rgba(239, 68, 68, 0.34)';
      ctx.fillRect(px - barW * 0.5, Math.min(zeroY, py), barW, Math.max(1, Math.abs(py - zeroY)));
    }
    ctx.restore();
    drawLineSeries(ctx, pts, (p) => p.d5mAll, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#22d3ee', { lineWidth: 1.5 });
  }

  if (opts.ctrl.vel15m) {
    drawLineSeries(ctx, pts, (p) => p.d15mAll, xMin, xMax, yMin, yMax, bounds.pw, bounds.ph, '#60a5fa', { lineWidth: 1.4 });
  }

  if (opts.ctrl.velBands && signals.length === pts.length) {
    drawLineSeries(
      ctx,
      signals,
      (s) => s.upper2SigmaUsd,
      xMin,
      xMax,
      yMin,
      yMax,
      bounds.pw,
      bounds.ph,
      'rgba(245, 158, 11, 0.85)',
      { lineWidth: 1.15, dashed: [3, 3] },
    );
    drawLineSeries(
      ctx,
      signals,
      (s) => s.lower2SigmaUsd,
      xMin,
      xMax,
      yMin,
      yMax,
      bounds.pw,
      bounds.ph,
      'rgba(245, 158, 11, 0.85)',
      { lineWidth: 1.15, dashed: [3, 3] },
    );
  }

  if (opts.ctrl.velSpot) {
    drawLineSeries(ctx, pts, (p) => (p.spot > 0 ? p.spot : null), xMin, xMax, spotMin, spotMax, bounds.pw, bounds.ph, '#f8fafc', {
      lineWidth: 1.15,
      dashed: [3, 3],
    });
  }

  const idx = Math.max(0, Math.min(pts.length - 1, opts.cursorIdx));
  const activePt = pts[idx] ?? pts[pts.length - 1]!;
  const activeSig = signals[idx];
  const zTxt = activeSig?.z5m !== null && activeSig?.z5m !== undefined ? `${activeSig.z5m >= 0 ? '+' : ''}${activeSig.z5m.toFixed(2)}σ` : '--';
  drawLegendPills(ctx, [
    { label: '5m', color: '#22d3ee', value: fmtUsdCompact(activePt.d5mAll) },
    { label: '15m', color: '#60a5fa', value: fmtUsdCompact(activePt.d15mAll) },
    { label: 'Z(30m)', color: '#f59e0b', value: zTxt },
  ]);
  drawCrosshairAndBox(ctx, bounds, opts.hoverMs, activePt.timeMs, opts.boxSelect);
  return bounds;
}

export function resolveTimeAtCanvasX(bounds: HiroRenderedBounds | null, cssX: number): number | null {
  if (!bounds) return null;
  const rel = (cssX - HIRO_CHART_PAD.l) / Math.max(1, bounds.pw);
  if (rel < 0 || rel > 1) return null;
  return bounds.xMin + rel * (bounds.xMax - bounds.xMin);
}

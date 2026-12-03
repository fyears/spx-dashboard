import {
  FDV_KEYS,
  type CurveErrorStat,
  type FdvKey,
  type SkewbotComputedFrame,
  type SkewbotSeriesPoint,
} from '../shared/skewbotMath.ts';

export interface ChartHoverState {
  normX: number;
  normY: number;
  active: boolean;
}

export interface ChartCtrlFlags {
  tiltQuote: boolean;
  tiltTxn: boolean;
  tiltRichness: boolean;
  tiltFlip: boolean;
  tiltSpot: boolean;
  flexFull: boolean;
  flexQuote: boolean;
  flexTxn: boolean;
  flexPeaks: boolean;
  flexGex: boolean;
  flexSpot: boolean;
  shearFull: boolean;
  shearQuote: boolean;
  shearTxn: boolean;
  shearPeaks: boolean;
  shearGex: boolean;
  shearSpot: boolean;
  fdvNorm: boolean;
  fdvWings: boolean;
  fdvSpot: boolean;
  liqOtm: boolean;
  liqItm: boolean;
  liqCalls: boolean;
  liqPuts: boolean;
  liqSpot: boolean;
  curveQuote: boolean;
  curveTxn: boolean;
  curveArrows: boolean;
  curveErr: boolean;
  curveOtm: boolean;
  curveItm: boolean;
  termWings: boolean;
  termBracket: boolean;
}

export interface TermPin {
  expiry: string;
  deltaKey: FdvKey;
}

export const FDV_COLORS: Record<FdvKey, string> = {
  P10: '#ef4444',
  P20: '#f87171',
  P30: '#fb923c',
  P40: '#facc15',
  ATM: '#38bdf8',
  C40: '#a3e635',
  C30: '#22c55e',
  C20: '#34d399',
  C10: '#10b981',
};

const PAD = { l: 42, r: 54, t: 22, b: 22 };

function formatEtHm(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function setupCanvas(canvas: HTMLCanvasElement) {
  const rect = canvas.getBoundingClientRect();
  const w = Math.max(200, Math.floor(rect.width));
  const h = Math.max(160, Math.floor(rect.height));
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = '#060911';
  ctx.fillRect(0, 0, w, h);
  return { ctx, w, h, pw: w - PAD.l - PAD.r, ph: h - PAD.t - PAD.b };
}

interface SeriesDef {
  label: string;
  color: string;
  dashed?: boolean;
  width?: number;
  getValue: (p: SkewbotSeriesPoint) => number | null;
}

function drawYAxisGrid(
  ctx: CanvasRenderingContext2D,
  pw: number,
  ph: number,
  minY: number,
  maxY: number,
  fmt: (v: number) => string,
  refLine?: number,
): (v: number) => number {
  const span = Math.max(1e-6, maxY - minY);
  const toY = (v: number) => PAD.t + ph - ((v - minY) / span) * ph;
  ctx.save();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.09)';
  ctx.setLineDash([2, 3]);
  ctx.lineWidth = 1;
  ctx.fillStyle = '#64748b';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'right';
  for (let i = 0; i <= 4; i++) {
    const val = minY + (span * i) / 4;
    const y = toY(val);
    ctx.beginPath();
    ctx.moveTo(PAD.l, y);
    ctx.lineTo(PAD.l + pw, y);
    ctx.stroke();
    ctx.fillText(fmt(val), PAD.l - 5, y + 3);
  }
  ctx.restore();
  if (refLine !== undefined && refLine >= minY && refLine <= maxY) {
    const ry = toY(refLine);
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.25)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, ry);
    ctx.lineTo(PAD.l + pw, ry);
    ctx.stroke();
    ctx.restore();
  }
  ctx.strokeStyle = '#182235';
  ctx.strokeRect(PAD.l, PAD.t, pw, ph);
  return toY;
}

function drawInlineLegend(
  ctx: CanvasRenderingContext2D,
  items: Array<{ label: string; color: string }>,
): void {
  let x = PAD.l + 6;
  const y = 12;
  ctx.save();
  ctx.font = '10px ui-monospace, sans-serif';
  ctx.textAlign = 'left';
  for (const it of items.slice(0, 7)) {
    ctx.fillStyle = it.color;
    ctx.beginPath();
    ctx.arc(x, y - 3, 2.8, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#cbd5e1';
    ctx.fillText(it.label, x + 6, y);
    x += ctx.measureText(it.label).width + 16;
  }
  ctx.restore();
}

function drawRightTag(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  text: string,
  borderColor: string,
  textColor: string,
): void {
  ctx.save();
  ctx.font = '9px ui-monospace, monospace';
  const tw = Math.min(50, ctx.measureText(text).width + 6);
  const ry = Math.max(PAD.t + 6, Math.min(PAD.t + 200, y));
  ctx.fillStyle = '#090d16';
  ctx.strokeStyle = borderColor;
  ctx.lineWidth = 1;
  ctx.fillRect(x + 2, ry - 7, tw, 13);
  ctx.strokeRect(x + 2, ry - 7, tw, 13);
  ctx.fillStyle = textColor;
  ctx.textAlign = 'left';
  ctx.fillText(text, x + 5, ry + 2);
  ctx.restore();
}

function drawSpotRightAxis(
  ctx: CanvasRenderingContext2D,
  pts: SkewbotSeriesPoint[],
  toX: (i: number) => number,
  pw: number,
  ph: number,
  showSpot: boolean,
): void {
  if (!showSpot || pts.length === 0) return;
  const spots = pts.map((p) => p.spot).filter((v) => v > 0);
  if (spots.length === 0) return;
  let minS = Math.min(...spots);
  let maxS = Math.max(...spots);
  if (maxS - minS < 0.5) {
    minS -= 1;
    maxS += 1;
  } else {
    const pad = (maxS - minS) * 0.1;
    minS -= pad;
    maxS += pad;
  }
  const toY = (s: number) => PAD.t + ph - ((s - minS) / (maxS - minS)) * ph;
  ctx.save();
  ctx.strokeStyle = 'rgba(248, 250, 252, 0.72)';
  ctx.lineWidth = 1.25;
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = toX(i);
    const y = toY(p.spot);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = '#60a5fa';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'left';
  for (let i = 0; i <= 4; i++) {
    const val = minS + ((maxS - minS) * i) / 4;
    ctx.fillText(val.toFixed(0), PAD.l + pw + 5, toY(val) + 3);
  }
  ctx.restore();
}

function drawFloatingTooltip(
  ctx: CanvasRenderingContext2D,
  w: number,
  ph: number,
  hx: number,
  p: SkewbotSeriesPoint,
  regime: string,
): void {
  const boxW = 216;
  const boxH = 74;
  const bx = hx + 12 + boxW > w - PAD.r ? Math.max(PAD.l + 4, hx - boxW - 12) : hx + 12;
  const by = PAD.t + Math.max(8, ph * 0.25);
  const f3 = (v: number | null) => (v !== null && Number.isFinite(v) ? v.toFixed(3) : '--');
  const f2 = (v: number | null) => (v !== null && Number.isFinite(v) ? v.toFixed(2) : '--');
  ctx.save();
  ctx.fillStyle = 'rgba(11, 16, 27, 0.92)';
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1;
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.strokeRect(bx, by, boxW, boxH);
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText(`${formatEtHm(p.timeMs)} ET · SPX ${p.spot.toFixed(2)} · ${regime}`, bx + 7, by + 14);
  ctx.fillStyle = '#4ade80';
  ctx.fillText(`Call Tilt ${f3(p.tilt.callDealer)} (T ${f3(p.tilt.callPaper)})`, bx + 7, by + 29);
  ctx.fillStyle = '#c084fc';
  ctx.fillText(`Put  Tilt ${f3(p.tilt.putDealer)} (T ${f3(p.tilt.putPaper)})`, bx + 7, by + 43);
  ctx.fillStyle = '#38bdf8';
  ctx.fillText(`Quote Flex ${f2(p.flex.fullDealer)} · Txn C/P ${f2(p.flex.callPaper)}/${f2(p.flex.putPaper)}`, bx + 7, by + 56);
  ctx.fillStyle = '#94a3b8';
  ctx.fillText(`Liq(压力) C ${f2(p.liquidity.otmCalls)} · P ${f2(p.liquidity.otmPuts)}`, bx + 7, by + 68);
  ctx.restore();
}

function renderTimeChartCore(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  series: SeriesDef[],
  opts: {
    fmtY: (v: number) => string;
    refLine?: number;
    alarmLine?: number;
    impulseBars?: boolean;
    showSpot: boolean;
    showGex?: boolean;
    peakKind?: 'flex' | 'shear';
    regime?: string;
    scrubberIdx?: number;
    hover?: ChartHoverState;
  },
): void {
  const geom = setupCanvas(canvas);
  if (!geom) return;
  const { ctx, w, h, pw, ph } = geom;
  if (pts.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, sans-serif';
    ctx.fillText('等待 SPX 数据...', PAD.l + 12, PAD.t + 26);
    return;
  }

  const legendItems = series.slice(0, 5).map((s) => ({ label: s.label, color: s.color }));
  if (opts.peakKind) legendItems.push({ label: 'Alarm/⚡', color: '#f59e0b' });
  if (opts.showSpot) legendItems.push({ label: 'Spot', color: '#f8fafc' });
  drawInlineLegend(ctx, legendItems);

  const vals: number[] = [];
  if (opts.refLine !== undefined) vals.push(opts.refLine);
  for (const s of series) {
    for (const p of pts) {
      const v = s.getValue(p);
      if (v !== null && Number.isFinite(v)) vals.push(v);
    }
  }
  let minY = vals.length > 0 ? Math.min(...vals) : 0;
  let maxY = vals.length > 0 ? Math.max(...vals) : 1;
  if (maxY - minY < 1e-4) {
    minY -= 0.1;
    maxY += 0.1;
  } else {
    const pad = (maxY - minY) * 0.14;
    minY -= pad;
    maxY += pad;
  }
  const toY = drawYAxisGrid(ctx, pw, ph, minY, maxY, opts.fmtY, opts.refLine);
  const n = pts.length;
  const toX = (i: number) => PAD.l + (n === 1 ? pw * 0.5 : (i / (n - 1)) * pw);

  // Optional GEX background histogram
  if (opts.showGex) {
    const gexMax = Math.max(1, ...pts.map((p) => Math.abs(p.netGexUsd)));
    const midY = PAD.t + ph * 0.5;
    const bw = Math.max(2, pw / Math.max(1, n));
    for (let i = 0; i < n; i++) {
      const g = pts[i]!.netGexUsd;
      const barH = (Math.abs(g) / gexMax) * (ph * 0.36);
      ctx.fillStyle = g >= 0 ? 'rgba(34, 197, 94, 0.2)' : 'rgba(168, 85, 247, 0.24)';
      ctx.fillRect(toX(i) - bw * 0.5, g >= 0 ? midY - barH : midY, bw, barH);
    }
  }

  // Impulse bars for Flex (green Call / purple Put rising from baseline 1.0)
  if (opts.impulseBars) {
    const baseY = toY(Math.max(minY, Math.min(maxY, 1.0)));
    const bw = Math.max(1.8, Math.min(5, (pw / Math.max(1, n)) * 0.65));
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      const x = toX(i);
      const cVal = p.flex.callDealer ?? 1.0;
      const pVal = p.flex.putDealer ?? 1.0;
      const cH = Math.abs(toY(cVal) - baseY);
      const pH = Math.abs(toY(pVal) - baseY);
      ctx.fillStyle = 'rgba(34, 197, 94, 0.35)';
      ctx.fillRect(x - bw * 0.6, Math.min(baseY, toY(cVal)), bw * 0.6, Math.max(1, cH));
      ctx.fillStyle = 'rgba(168, 85, 247, 0.38)';
      ctx.fillRect(x, Math.min(baseY, toY(pVal)), bw * 0.6, Math.max(1, pH));
    }
  }

  if (opts.alarmLine !== undefined && opts.alarmLine >= minY && opts.alarmLine <= maxY) {
    const ay = toY(opts.alarmLine);
    ctx.save();
    ctx.strokeStyle = 'rgba(245, 158, 11, 0.72)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, ay);
    ctx.lineTo(PAD.l + pw, ay);
    ctx.stroke();
    ctx.fillStyle = '#f59e0b';
    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(`alarm ${opts.fmtY(opts.alarmLine)}`, PAD.l + 6, ay - 4);
    ctx.restore();
  }

  for (const s of series) {
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width ?? 1.5;
    if (s.dashed) ctx.setLineDash([4, 3]);
    ctx.beginPath();
    let open = false;
    let lastVal: number | null = null;
    pts.forEach((p, i) => {
      const v = s.getValue(p);
      if (v === null || !Number.isFinite(v)) {
        open = false;
        return;
      }
      lastVal = v;
      const x = toX(i);
      const y = toY(v);
      if (!open) {
        ctx.moveTo(x, y);
        open = true;
      } else {
        ctx.lineTo(x, y);
      }
    });
    ctx.stroke();
    ctx.restore();
    if (lastVal !== null && series.length <= 4) {
      drawRightTag(ctx, PAD.l + pw, toY(lastVal), opts.fmtY(lastVal), s.color, s.color);
    }
  }

  if (opts.peakKind) {
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      const hit = opts.peakKind === 'flex' ? p.flexPeak : p.shearPeak;
      if (!hit) continue;
      const x = toX(i);
      ctx.save();
      ctx.strokeStyle = 'rgba(245, 158, 11, 0.65)';
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, PAD.t);
      ctx.lineTo(x, PAD.t + ph);
      ctx.stroke();
      ctx.fillStyle = '#f59e0b';
      ctx.fillRect(x - 21, PAD.t + 16, 42, 13);
      ctx.fillStyle = '#090d16';
      ctx.font = 'bold 9px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('⚡重定价', x, PAD.t + 26);
      ctx.restore();
    }
  }

  drawSpotRightAxis(ctx, pts, toX, pw, ph, opts.showSpot);
  ctx.fillStyle = '#64748b';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  const step = Math.max(1, Math.floor(n / 5));
  for (let i = 0; i < n; i += step) ctx.fillText(formatEtHm(pts[i]!.timeMs), toX(i), h - 6);
  if (n > 1) ctx.fillText(formatEtHm(pts[n - 1]!.timeMs), toX(n - 1), h - 6);

  const scrubIdx =
    opts.scrubberIdx !== undefined && opts.scrubberIdx >= 0 && opts.scrubberIdx < n
      ? opts.scrubberIdx
      : null;
  if (scrubIdx !== null) {
    const sx = toX(scrubIdx);
    ctx.save();
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.65)';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(sx, PAD.t);
    ctx.lineTo(sx, PAD.t + ph);
    ctx.stroke();
    ctx.restore();
  }
  if (opts.hover?.active) {
    const rel = Math.max(0, Math.min(1, (opts.hover.normX * w - PAD.l) / Math.max(1, pw)));
    const activeIdx = Math.max(0, Math.min(n - 1, Math.round(rel * (n - 1))));
    const hx = toX(activeIdx);
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.38)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, PAD.t);
    ctx.lineTo(hx, PAD.t + ph);
    ctx.stroke();
    ctx.restore();
    drawFloatingTooltip(ctx, w, ph, hx, pts[activeIdx]!, opts.regime ?? 'NEUTRAL');
  }
}

export interface TimeRenderOpts {
  regime?: string;
  scrubberIdx?: number;
  hover?: ChartHoverState;
}

export function renderTiltChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): void {
  const s: SeriesDef[] = [];
  const flip = ctrl.tiltFlip ? -1 : 1;
  if (ctrl.tiltQuote) {
    s.push({ label: 'Quote C', color: '#22c55e', width: 1.7, getValue: (p) => p.tilt.callDealer });
    s.push({
      label: 'Quote P',
      color: '#a855f7',
      width: 1.7,
      getValue: (p) => (p.tilt.putDealer !== null ? p.tilt.putDealer * flip : null),
    });
  }
  if (ctrl.tiltTxn) {
    s.push({ label: 'Txn C', color: '#06b6d4', dashed: true, width: 1.2, getValue: (p) => p.tilt.callPaper });
    s.push({
      label: 'Txn P',
      color: '#ec4899',
      dashed: true,
      width: 1.2,
      getValue: (p) => (p.tilt.putPaper !== null ? p.tilt.putPaper * flip : null),
    });
  }
  if (ctrl.tiltRichness) {
    s.push({ label: 'Rich C', color: '#60a5fa', dashed: true, getValue: (p) => p.tilt.callRichness });
    s.push({ label: 'Rich P', color: '#f59e0b', dashed: true, getValue: (p) => p.tilt.putRichness });
  }
  renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(3),
    refLine: 0,
    showSpot: ctrl.tiltSpot,
    ...opts,
  });
}

export function renderFlexChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): void {
  const s: SeriesDef[] = [];
  if (ctrl.flexFull) {
    if (ctrl.flexQuote) s.push({ label: 'Quote Full', color: '#a855f7', width: 1.8, getValue: (p) => p.flex.fullDealer });
    if (ctrl.flexTxn) s.push({ label: 'Txn Full', color: '#ec4899', dashed: true, width: 1.3, getValue: (p) => p.flex.fullPaper });
  } else {
    if (ctrl.flexQuote) {
      s.push({ label: 'Quote C', color: '#22c55e', width: 1.6, getValue: (p) => p.flex.callDealer });
      s.push({ label: 'Quote P', color: '#a855f7', width: 1.6, getValue: (p) => p.flex.putDealer });
    }
    if (ctrl.flexTxn) {
      s.push({ label: 'Txn C', color: '#06b6d4', width: 1.2, getValue: (p) => p.flex.callPaper });
      s.push({ label: 'Txn P', color: '#ec4899', width: 1.2, getValue: (p) => p.flex.putPaper });
    }
  }
  renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 1.0,
    alarmLine: ctrl.flexPeaks ? 1.25 : undefined,
    impulseBars: true,
    showSpot: ctrl.flexSpot,
    showGex: ctrl.flexGex,
    peakKind: ctrl.flexPeaks ? 'flex' : undefined,
    ...opts,
  });
}

export function renderShearChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): void {
  const s: SeriesDef[] = [];
  if (ctrl.shearFull) {
    if (ctrl.shearQuote) s.push({ label: 'Quote Full', color: '#a855f7', getValue: (p) => p.shear.fullDealer });
    if (ctrl.shearTxn) s.push({ label: 'Txn Full', color: '#ec4899', dashed: true, getValue: (p) => p.shear.fullPaper });
  } else {
    if (ctrl.shearQuote) {
      s.push({ label: 'Quote Up', color: '#22c55e', getValue: (p) => p.shear.upsideDealer });
      s.push({ label: 'Quote Dn', color: '#a855f7', getValue: (p) => p.shear.downsideDealer });
    }
    if (ctrl.shearTxn) {
      s.push({ label: 'Txn Up', color: '#06b6d4', dashed: true, width: 1.2, getValue: (p) => p.shear.upsidePaper });
      s.push({ label: 'Txn Dn', color: '#ec4899', dashed: true, width: 1.2, getValue: (p) => p.shear.downsidePaper });
    }
  }
  renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 0,
    showSpot: ctrl.shearSpot,
    showGex: ctrl.shearGex,
    peakKind: ctrl.shearPeaks ? 'shear' : undefined,
    ...opts,
  });
}

export function renderFdvChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): void {
  const keys: readonly FdvKey[] = ctrl.fdvWings ? FDV_KEYS : ['P30', 'ATM', 'C30'];
  const s: SeriesDef[] = keys.map((k) => ({
    label: k,
    color: FDV_COLORS[k],
    width: k === 'ATM' ? 2.0 : 1.3,
    getValue: (p) => {
      const v = p.fdvSmoothed[k];
      if (v === null) return null;
      if (!ctrl.fdvNorm) return v * 100;
      const atm = p.fdvSmoothed.ATM;
      return atm && atm > 0 ? v / atm : null;
    },
  }));
  renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => (ctrl.fdvNorm ? v.toFixed(3) : `${v.toFixed(1)}%`),
    refLine: ctrl.fdvNorm ? 1.0 : undefined,
    showSpot: ctrl.fdvSpot,
    ...opts,
  });
}

export function renderLiquidityChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): void {
  const s: SeriesDef[] = [];
  if (ctrl.liqOtm && ctrl.liqCalls) {
    s.push({ label: 'OTM C', color: '#22c55e', getValue: (p) => p.liquidity.otmCalls });
  }
  if (ctrl.liqOtm && ctrl.liqPuts) {
    s.push({ label: 'OTM P', color: '#a855f7', getValue: (p) => p.liquidity.otmPuts });
  }
  if (ctrl.liqItm && ctrl.liqCalls) {
    s.push({ label: 'ITM C', color: '#06b6d4', dashed: true, getValue: (p) => p.liquidity.itmCalls });
  }
  if (ctrl.liqItm && ctrl.liqPuts) {
    s.push({ label: 'ITM P', color: '#ec4899', dashed: true, getValue: (p) => p.liquidity.itmPuts });
  }
  renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 0,
    showSpot: ctrl.liqSpot,
    ...opts,
  });
}

export function renderCurveChart(
  canvas: HTMLCanvasElement,
  frame: SkewbotComputedFrame | null,
  errorStats: Record<string, CurveErrorStat>,
  ctrl: ChartCtrlFlags,
  hover?: ChartHoverState,
): string {
  const geom = setupCanvas(canvas);
  if (!geom) return '';
  const { ctx, w, h, pw, ph } = geom;
  const raw = frame ? frame.curvesByExpiry[frame.frontExpiry] ?? [] : [];
  const contracts = raw.filter(
    (c) => (c.isOtm && ctrl.curveOtm) || (!c.isOtm && ctrl.curveItm),
  );
  if (!frame || contracts.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, sans-serif';
    ctx.fillText('历史回放模式或等待 Curve 实时链...', PAD.l + 12, PAD.t + 26);
    return '--';
  }
  drawInlineLegend(ctx, [
    { label: 'Dealer C', color: '#22c55e' },
    { label: 'Dealer P', color: '#a855f7' },
    { label: 'Paper', color: '#ec4899' },
    { label: 'ATM Avg', color: '#eab308' },
  ]);
  const strikes = contracts.map((c) => c.strike);
  const minK = Math.min(...strikes);
  const maxK = Math.max(...strikes);
  const spanK = Math.max(5, maxK - minK);
  const ivs: number[] = [];
  for (const c of contracts) {
    if (ctrl.curveQuote && c.dealerIv !== null) ivs.push(c.dealerIv * 100);
    if (ctrl.curveTxn && c.paperIv !== null) ivs.push(c.paperIv * 100);
    if (ctrl.curveArrows && c.bidIv !== null) ivs.push(c.bidIv * 100);
    if (ctrl.curveArrows && c.askIv !== null) ivs.push(c.askIv * 100);
  }
  const minIv = Math.max(0, (ivs.length ? Math.min(...ivs) : 5) - 2);
  const maxIv = Math.min(200, (ivs.length ? Math.max(...ivs) : 35) + 2);
  const toX = (k: number) => PAD.l + ((k - minK) / spanK) * pw;
  const toY = drawYAxisGrid(ctx, pw, ph, minIv, maxIv, (v) => `${v.toFixed(0)}%`);

  ctx.save();
  if (frame.spot >= minK && frame.spot <= maxK) {
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.55)';
    ctx.lineWidth = 1.1;
    const sx = toX(frame.spot);
    ctx.beginPath();
    ctx.moveTo(sx, PAD.t);
    ctx.lineTo(sx, PAD.t + ph);
    ctx.stroke();
  }
  if (frame.sessionAvgStraddleIv !== null) {
    const sy = toY(frame.sessionAvgStraddleIv * 100);
    ctx.strokeStyle = 'rgba(234, 179, 8, 0.8)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, sy);
    ctx.lineTo(PAD.l + pw, sy);
    ctx.stroke();
  }
  ctx.restore();

  // Glowing smile path for Dealer quotes
  if (ctrl.curveQuote) {
    for (const right of ['PUT', 'CALL'] as const) {
      const sidePts = contracts
        .filter((c) => c.right === right && c.dealerIv !== null)
        .sort((a, b) => a.strike - b.strike);
      if (sidePts.length >= 2) {
        ctx.save();
        ctx.strokeStyle = right === 'CALL' ? '#22c55e' : '#a855f7';
        ctx.lineWidth = 1.8;
        ctx.beginPath();
        sidePts.forEach((c, idx) => {
          const x = toX(c.strike);
          const y = toY(c.dealerIv! * 100);
          if (idx === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();
        ctx.restore();
      }
    }
  }

  for (const c of contracts) {
    const x = toX(c.strike);
    const baseCol = c.right === 'CALL' ? '#22c55e' : '#a855f7';
    if (ctrl.curveErr) {
      const st = errorStats[`${c.strike}|${c.right}`];
      if (st && st.count > 0) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.beginPath();
        ctx.moveTo(x, toY(st.minIv * 100));
        ctx.lineTo(x, toY(st.maxIv * 100));
        ctx.stroke();
      }
    }
    if (ctrl.curveArrows) {
      ctx.fillStyle = baseCol;
      ctx.font = '8px sans-serif';
      ctx.textAlign = 'center';
      if (c.bidIv !== null) ctx.fillText('▲', x, toY(c.bidIv * 100) + 4);
      if (c.askIv !== null) ctx.fillText('▼', x, toY(c.askIv * 100) + 2);
    }
    if (ctrl.curveQuote && c.dealerIv !== null) {
      ctx.fillStyle = baseCol;
      ctx.beginPath();
      ctx.arc(x, toY(c.dealerIv * 100), 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (ctrl.curveTxn && c.paperIv !== null) {
      ctx.fillStyle = c.right === 'CALL' ? '#06b6d4' : '#ec4899';
      ctx.beginPath();
      ctx.arc(x, toY(c.paperIv * 100), 2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  ctx.fillStyle = '#64748b';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  for (let i = 0; i <= 5; i++) {
    const k = minK + (spanK * i) / 5;
    ctx.fillText(k.toFixed(0), toX(k), h - 6);
  }
  const targetK = hover?.active
    ? minK + Math.max(0, Math.min(1, (hover.normX * w - PAD.l) / Math.max(1, pw))) * spanK
    : frame.spot;
  let nearest = contracts[0]!;
  for (const c of contracts) {
    if (Math.abs(c.strike - targetK) < Math.abs(nearest.strike - targetK)) nearest = c;
  }
  const f = (v: number | null | undefined) => (v !== null && v !== undefined ? `${(v * 100).toFixed(2)}%` : '--');
  const cAt = contracts.find((c) => c.strike === nearest.strike && c.right === 'CALL');
  const pAt = contracts.find((c) => c.strike === nearest.strike && c.right === 'PUT');
  return `K=${nearest.strike} · C ${f(cAt?.dealerIv)}/${f(cAt?.paperIv)} · P ${f(pAt?.dealerIv)}/${f(pAt?.paperIv)}`;
}

export interface TermDotPosition {
  expiry: string;
  deltaKey: FdvKey;
  x: number;
  y: number;
  ivPct: number;
}

export function renderTermChart(
  canvas: HTMLCanvasElement,
  frame: SkewbotComputedFrame | null,
  ctrl: ChartCtrlFlags,
  pins: TermPin[],
  hover?: ChartHoverState,
): { readout: string; dots: TermDotPosition[] } {
  const geom = setupCanvas(canvas);
  if (!geom) return { readout: '--', dots: [] };
  const { ctx, w, h, pw, ph } = geom;
  const nodes = frame?.termNodes ?? [];
  if (nodes.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, sans-serif';
    ctx.fillText('正在加载 Term 期限结构...', PAD.l + 12, PAD.t + 26);
    return { readout: '--', dots: [] };
  }
  drawInlineLegend(ctx, [
    { label: '.30Δ Put', color: '#fb923c' },
    { label: 'ATM', color: '#38bdf8' },
    { label: '.70Δ Call', color: '#22c55e' },
  ]);
  const keys: readonly FdvKey[] = ctrl.termWings ? FDV_KEYS : ['P30', 'ATM', 'C30'];
  const vals: number[] = [];
  for (const n of nodes) {
    for (const k of keys) {
      const v = n.deltas[k];
      if (v !== null) vals.push(v * 100);
    }
  }
  const minIv = Math.max(0, (vals.length ? Math.min(...vals) : 8) - 1.5);
  const maxIv = Math.min(200, (vals.length ? Math.max(...vals) : 30) + 1.5);
  const toY = drawYAxisGrid(ctx, pw, ph, minIv, maxIv, (v) => `${v.toFixed(1)}%`);
  const toX = (i: number) => PAD.l + (nodes.length === 1 ? pw * 0.5 : ((i + 0.5) / nodes.length) * pw);

  if (ctrl.termBracket) {
    const brackets: Array<{ key: FdvKey; color: string }> = [
      { key: 'P30', color: '#fb923c' },
      { key: 'ATM', color: '#38bdf8' },
      { key: 'C30', color: '#22c55e' },
    ];
    for (const b of brackets) {
      ctx.save();
      ctx.strokeStyle = b.color;
      ctx.lineWidth = 1.4;
      ctx.setLineDash([5, 4]);
      ctx.beginPath();
      let open = false;
      nodes.forEach((n, i) => {
        const v = n.deltas[b.key];
        if (v === null) { open = false; return; }
        const x = toX(i);
        const y = toY(v * 100);
        if (!open) { ctx.moveTo(x, y); open = true; }
        else ctx.lineTo(x, y);
      });
      ctx.stroke();
      ctx.restore();
    }
  }

  const dots: TermDotPosition[] = [];
  nodes.forEach((n, i) => {
    const x = toX(i);
    for (const k of keys) {
      const v = n.deltas[k];
      if (v === null) continue;
      const ivPct = v * 100;
      const y = toY(ivPct);
      dots.push({ expiry: n.expiry, deltaKey: k, x, y, ivPct });
      ctx.fillStyle = FDV_COLORS[k];
      ctx.beginPath();
      ctx.arc(x, y, k === 'ATM' ? 4 : 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#64748b';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${n.expiry.slice(5)} (${n.dteDays}d)`, x, h - 6);
  });

  for (const pin of pins) {
    const match = dots.find((d) => d.expiry === pin.expiry && d.deltaKey === pin.deltaKey);
    if (!match) continue;
    ctx.save();
    ctx.strokeStyle = FDV_COLORS[pin.deltaKey];
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, match.y);
    ctx.lineTo(PAD.l + pw, match.y);
    ctx.stroke();
    ctx.restore();
  }

  let active = nodes[0]!;
  if (hover?.active) {
    const hx = hover.normX * w;
    let bestDist = Infinity;
    nodes.forEach((n, i) => {
      const d = Math.abs(toX(i) - hx);
      if (d < bestDist) { bestDist = d; active = n; }
    });
  }
  const f = (v: number | null) => (v !== null ? `${(v * 100).toFixed(2)}%` : '--');
  return { readout: `${active.expiry} (${active.dteDays}d) · P30 ${f(active.deltas.P30)} · ATM ${f(active.deltas.ATM)} · C30 ${f(active.deltas.C30)}`, dots };
}

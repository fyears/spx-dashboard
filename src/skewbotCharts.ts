import {
  FDV_KEYS,
  computeCausalFlexAlarmThreshold,
  detectCausalPeakSeries,
  type CurveErrorStat,
  type FdvKey,
  type SkewbotComputedFrame,
  type SkewbotSeriesPoint,
} from '../shared/skewbotMath.ts';

const GAP_BREAK_MS = 5 * 60 * 1000;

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
  flexBars: boolean;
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
  P25: '#fb7185',
  P30: '#fb923c',
  P40: '#facc15',
  ATM: '#38bdf8',
  C40: '#a3e635',
  C30: '#22c55e',
  C25: '#4ade80',
  C20: '#34d399',
  C10: '#10b981',
};

export interface AxisRange {
  min: number;
  max: number;
}

export interface ChartZoomState {
  xRange?: AxisRange | null;
  yRange?: AxisRange | null;
  spotRange?: AxisRange | null;
}

export interface BoxSelectOverlay {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface RenderedBounds {
  w: number;
  h: number;
  pw: number;
  ph: number;
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
  spotMin?: number;
  spotMax?: number;
}

export const CHART_PAD = { l: 42, r: 54, t: 22, b: 22 };
const PAD = CHART_PAD;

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
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.55)';
    ctx.lineWidth = 1.15;
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, ry);
    ctx.lineTo(PAD.l + pw, ry);
    ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = '#0f172a';
    ctx.fillRect(2, ry - 6, PAD.l - 5, 12);
    ctx.fillStyle = '#e2e8f0';
    ctx.font = 'bold 10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.fillText(fmt(refLine), PAD.l - 5, ry + 3);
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

function drawBoxSelectOverlay(ctx: CanvasRenderingContext2D, box?: BoxSelectOverlay | null): void {
  if (!box) return;
  const x = Math.min(box.x0, box.x1);
  const y = Math.min(box.y0, box.y1);
  const bw = Math.abs(box.x1 - box.x0);
  const bh = Math.abs(box.y1 - box.y0);
  if (bw < 3 && bh < 3) return;
  ctx.save();
  ctx.fillStyle = 'rgba(34, 211, 238, 0.14)';
  ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
  ctx.lineWidth = 1;
  ctx.fillRect(x, y, bw, bh);
  ctx.strokeRect(x, y, bw, bh);
  ctx.restore();
}

function drawSpotRightAxis(
  ctx: CanvasRenderingContext2D,
  pts: SkewbotSeriesPoint[],
  toX: (ms: number) => number,
  pw: number,
  ph: number,
  showSpot: boolean,
  spotRange?: AxisRange | null,
  splitIdx?: number,
): AxisRange | null {
  if (!showSpot || pts.length === 0) return null;
  const spots = pts.map((p) => p.spot).filter((v) => v > 0);
  if (spots.length === 0) return null;
  let minS = spotRange ? spotRange.min : Math.min(...spots);
  let maxS = spotRange ? spotRange.max : Math.max(...spots);
  if (!spotRange) {
    if (maxS - minS < 0.5) { minS -= 1; maxS += 1; }
    else { const pad = (maxS - minS) * 0.1; minS -= pad; maxS += pad; }
  }
  const spanS = Math.max(0.1, maxS - minS);
  const toY = (s: number) => PAD.t + ph - ((s - minS) / spanS) * ph;
  const endPast = splitIdx !== undefined && splitIdx >= 0 && splitIdx < pts.length ? splitIdx : pts.length - 1;
  const strokeSpotSeg = (from: number, to: number, color: string, dashed: boolean) => {
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD.l, PAD.t, pw, ph);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = dashed ? 1.0 : 1.25;
    if (dashed) ctx.setLineDash([3, 3]);
    ctx.beginPath();
    let prevMs: number | null = null;
    for (let i = from; i <= to; i++) {
      const p = pts[i]!;
      const x = toX(p.timeMs), y = toY(p.spot);
      if (prevMs === null || p.timeMs - prevMs > GAP_BREAK_MS) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      prevMs = p.timeMs;
    }
    ctx.stroke();
    ctx.restore();
  };
  strokeSpotSeg(0, endPast, 'rgba(248, 250, 252, 0.78)', false);
  if (endPast < pts.length - 1) {
    strokeSpotSeg(endPast, pts.length - 1, 'rgba(148, 163, 184, 0.25)', true);
  }
  ctx.save();
  ctx.fillStyle = '#60a5fa';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'left';
  for (let i = 0; i <= 4; i++) {
    const val = minS + (spanS * i) / 4;
    ctx.fillText(val.toFixed(0), PAD.l + pw + 5, toY(val) + 3);
  }
  ctx.restore();
  return { min: minS, max: maxS };
}

function drawFloatingTooltip(
  ctx: CanvasRenderingContext2D,
  w: number,
  ph: number,
  hx: number,
  p: SkewbotSeriesPoint,
  regime: string,
): void {
  const boxW = 230;
  const boxH = p.flow ? 88 : 74;
  const bx = hx + 12 + boxW > w - PAD.r ? Math.max(PAD.l + 4, hx - boxW - 12) : hx + 12;
  const by = PAD.t + Math.max(8, ph * 0.25);
  const f3 = (v: number | null) => (v !== null && Number.isFinite(v) ? v.toFixed(3) : '--');
  const f2 = (v: number | null) => (v !== null && Number.isFinite(v) ? v.toFixed(2) : '--');
  const fUsd = (v: number) => {
    const abs = Math.abs(v);
    if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
    return `${v.toFixed(0)}`;
  };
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
  ctx.fillText(`Flex ${f3(p.flex.fullDealer)} · Txn ${f3(p.flex.callPaper)}/${f3(p.flex.putPaper)} · Sh ${f3(p.shear.fullDealer)}`, bx + 7, by + 56);
  ctx.fillStyle = '#94a3b8';
  ctx.fillText(`Liq(压力) C ${f2(p.liquidity.otmCalls)} · P ${f2(p.liquidity.otmPuts)}`, bx + 7, by + 68);
  if (p.flow) {
    ctx.fillStyle = '#fbbf24';
    ctx.fillText(`Taker Net C $${fUsd(p.flow.netCallUsd)} · P $${fUsd(p.flow.netPutUsd)} (${p.flow.tradeCount})`, bx + 7, by + 81);
  }
  ctx.restore();
}

function renderTimeChartCore(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  series: SeriesDef[],
  opts: {
    fmtY: (v: number) => string;
    refLine?: number;
    areaBaseline?: number;
    alarmLine?: number;
    impulseBars?: boolean;
    showSpot: boolean;
    showGex?: boolean;
    peakKind?: 'flex' | 'shear';
    regime?: string;
    scrubberIdx?: number;
    timeRange?: AxisRange | null;
    zoom?: ChartZoomState;
    boxSelect?: BoxSelectOverlay | null;
    sharedHoverMs?: number | null;
    hover?: ChartHoverState;
  },
): RenderedBounds | null {
  const geom = setupCanvas(canvas);
  if (!geom) return null;
  const { ctx, w, h, pw, ph } = geom;
  if (pts.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, sans-serif';
    ctx.fillText('等待 SPX 数据...', PAD.l + 12, PAD.t + 26);
    return null;
  }

  const legendItems = series.slice(0, 5).map((s) => ({ label: s.label, color: s.color }));
  if (opts.peakKind) legendItems.push({ label: 'Alarm/⚡', color: '#f59e0b' });
  if (opts.showSpot) legendItems.push({ label: 'Spot', color: '#f8fafc' });
  drawInlineLegend(ctx, legendItems);

  const rawMinMs = pts[0]!.timeMs;
  const rawMaxMs = pts[pts.length - 1]!.timeMs;
  let xMin = opts.timeRange ? opts.timeRange.min : rawMinMs;
  let xMax = opts.timeRange ? opts.timeRange.max : rawMaxMs;
  if (xMax - xMin < 1000) { xMin -= 15_000; xMax += 15_000; }
  const visiblePts = pts.filter((p) => p.timeMs >= xMin && p.timeMs <= xMax);
  const scalePts = visiblePts.length > 0 ? visiblePts : pts;

  const vals: number[] = [];
  if (opts.refLine !== undefined && !opts.zoom?.yRange) vals.push(opts.refLine);
  for (const s of series) {
    for (const p of scalePts) {
      const v = s.getValue(p);
      if (v !== null && Number.isFinite(v)) vals.push(v);
    }
  }
  let minY = opts.zoom?.yRange ? opts.zoom.yRange.min : vals.length > 0 ? Math.min(...vals) : 0;
  let maxY = opts.zoom?.yRange ? opts.zoom.yRange.max : vals.length > 0 ? Math.max(...vals) : 1;
  if (!opts.zoom?.yRange) {
    if (maxY - minY < 1e-4) { minY -= 0.1; maxY += 0.1; }
    else { const pad = (maxY - minY) * 0.14; minY -= pad; maxY += pad; }
  }
  const toY = drawYAxisGrid(ctx, pw, ph, minY, maxY, opts.fmtY, opts.refLine);
  const toX = (ms: number) => PAD.l + ((ms - xMin) / Math.max(1, xMax - xMin)) * pw;
  const n = pts.length;

  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD.l, PAD.t, pw, ph);
  ctx.clip();

  const isReplay = opts.scrubberIdx !== undefined && opts.scrubberIdx >= 0 && opts.scrubberIdx < n - 1;
  const splitIdx = isReplay ? opts.scrubberIdx! : n - 1;

  if (opts.showGex) {
    const gexMax = Math.max(1, ...scalePts.map((p) => Math.abs(p.netGexUsd)));
    const midY = PAD.t + ph * 0.5;
    const bw = Math.max(2, Math.min(8, pw / Math.max(1, scalePts.length)));
    pts.forEach((p, idx) => {
      const g = p.netGexUsd;
      const barH = (Math.abs(g) / gexMax) * (ph * 0.36);
      ctx.fillStyle = idx > splitIdx ? 'rgba(148, 163, 184, 0.08)' : g >= 0 ? 'rgba(34, 197, 94, 0.2)' : 'rgba(168, 85, 247, 0.24)';
      ctx.fillRect(toX(p.timeMs) - bw * 0.5, g >= 0 ? midY - barH : midY, bw, barH);
    });
  }

  if (opts.impulseBars) {
    const bottomY = PAD.t + ph;
    const getImpCall = (p: SkewbotSeriesPoint) => p.repricingImpulse?.call ?? Math.max(0, (p.flex.callDealer ?? 1.0) - 1.0);
    const getImpPut = (p: SkewbotSeriesPoint) => p.repricingImpulse?.put ?? Math.max(0, (p.flex.putDealer ?? 1.0) - 1.0);
    const impMax = Math.max(0.01, ...scalePts.map((p) => Math.max(getImpCall(p), getImpPut(p))));
    const bw = Math.max(1.8, Math.min(5, (pw / Math.max(1, scalePts.length)) * 0.65));
    pts.forEach((p, idx) => {
      const x = toX(p.timeMs), fut = idx > splitIdx;
      const cH = Math.min(ph * 0.34, Math.max(0, getImpCall(p) / impMax) * (ph * 0.32));
      const pH = Math.min(ph * 0.34, Math.max(0, getImpPut(p) / impMax) * (ph * 0.32));
      if (cH > 0) {
        ctx.fillStyle = fut ? 'rgba(148, 163, 184, 0.11)' : 'rgba(34, 197, 94, 0.32)';
        ctx.fillRect(x - bw * 0.6, bottomY - cH, bw * 0.6, Math.max(1, cH));
      }
      if (pH > 0) {
        ctx.fillStyle = fut ? 'rgba(148, 163, 184, 0.11)' : 'rgba(168, 85, 247, 0.36)';
        ctx.fillRect(x, bottomY - pH, bw * 0.6, Math.max(1, pH));
      }
    });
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

  const strokeSeriesSeg = (s: SeriesDef, from: number, to: number, color: string, lw: number, dash?: number[]) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    if (dash) ctx.setLineDash(dash);
    ctx.beginPath();
    let prevMs: number | null = null;
    for (let i = from; i <= to; i++) {
      const p = pts[i]!;
      const v = s.getValue(p);
      if (v === null || !Number.isFinite(v)) { prevMs = null; continue; }
      const x = toX(p.timeMs), y = toY(v);
      if (prevMs === null || p.timeMs - prevMs > GAP_BREAK_MS) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
      prevMs = p.timeMs;
    }
    ctx.stroke();
    ctx.restore();
  };

  if (opts.areaBaseline !== undefined) {
    const baseY = toY(Math.max(minY, Math.min(maxY, opts.areaBaseline)));
    const hexToRgba = (hex: string, alpha: number): string => {
      const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex);
      return m
        ? `rgba(${parseInt(m[1]!, 16)}, ${parseInt(m[2]!, 16)}, ${parseInt(m[3]!, 16)}, ${alpha})`
        : `rgba(168, 85, 247, ${alpha})`;
    };
    for (const s of series) {
      if (s.dashed) continue;
      ctx.save();
      ctx.fillStyle = hexToRgba(s.color, 0.12);
      let seg: Array<{ x: number; y: number }> = [];
      let prevMs: number | null = null;
      const flushSeg = () => {
        if (seg.length < 2) { seg = []; return; }
        ctx.beginPath();
        ctx.moveTo(seg[0]!.x, baseY);
        for (const pt of seg) ctx.lineTo(pt.x, pt.y);
        ctx.lineTo(seg[seg.length - 1]!.x, baseY);
        ctx.closePath();
        ctx.fill();
        seg = [];
      };
      for (let i = 0; i <= splitIdx; i++) {
        const p = pts[i]!;
        const v = s.getValue(p);
        if (v === null || !Number.isFinite(v)) { flushSeg(); prevMs = null; continue; }
        if (prevMs !== null && p.timeMs - prevMs > GAP_BREAK_MS) flushSeg();
        seg.push({ x: toX(p.timeMs), y: toY(v) });
        prevMs = p.timeMs;
      }
      flushSeg();
      ctx.restore();
    }
  }

  for (const s of series) {
    strokeSeriesSeg(s, 0, splitIdx, s.color, s.width ?? 1.5, s.dashed ? [4, 3] : undefined);
    if (isReplay) strokeSeriesSeg(s, splitIdx, n - 1, 'rgba(148, 163, 184, 0.25)', 1.1, [3, 3]);
  }

  if (opts.peakKind) {
    const peaks = detectCausalPeakSeries(pts, opts.peakKind);
    for (let i = 0; i <= splitIdx; i++) {
      if (!peaks[i]) continue;
      const x = toX(pts[i]!.timeMs);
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
  ctx.restore(); // end plot clip

  if (series.length <= 4) {
    const activePt = pts[splitIdx];
    if (activePt) {
      for (const s of series) {
        const lv = s.getValue(activePt);
        if (lv !== null && Number.isFinite(lv)) {
          drawRightTag(ctx, PAD.l + pw, toY(lv), opts.fmtY(lv), s.color, s.color);
        }
      }
    }
  }

  const spotBounds = drawSpotRightAxis(ctx, pts, toX, pw, ph, opts.showSpot, opts.zoom?.spotRange, splitIdx);
  ctx.fillStyle = '#64748b';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  for (let i = 0; i <= 5; i++) {
    const tMs = xMin + ((xMax - xMin) * i) / 5;
    ctx.fillText(formatEtHm(tMs), toX(tMs), h - 6);
  }

  const scrubPt = pts[splitIdx];
  if (isReplay && scrubPt && scrubPt.timeMs >= xMin && scrubPt.timeMs <= xMax) {
    const sx = toX(scrubPt.timeMs);
    ctx.save();
    ctx.strokeStyle = 'rgba(34, 211, 238, 0.85)';
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(sx, PAD.t);
    ctx.lineTo(sx, PAD.t + ph);
    ctx.stroke();
    ctx.fillStyle = '#0891b2';
    ctx.fillRect(Math.min(PAD.l + pw - 38, Math.max(PAD.l, sx - 18)), PAD.t, 36, 12);
    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 9px ui-monospace, monospace';
    ctx.textAlign = 'center';
    ctx.fillText(formatEtHm(scrubPt.timeMs), Math.min(PAD.l + pw - 19, Math.max(PAD.l + 18, sx)), PAD.t + 9);
    ctx.restore();
  }

  const hoverMs =
    opts.sharedHoverMs ??
    (opts.hover?.active
      ? xMin + Math.max(0, Math.min(1, (opts.hover.normX * w - PAD.l) / Math.max(1, pw))) * (xMax - xMin)
      : null);
  if (hoverMs !== null && hoverMs >= xMin && hoverMs <= xMax) {
    let bestPt = scalePts[0]!;
    let bestDist = Infinity;
    for (const p of scalePts) {
      const d = Math.abs(p.timeMs - hoverMs);
      if (d < bestDist) { bestDist = d; bestPt = p; }
    }
    const hx = toX(bestPt.timeMs);
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.38)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, PAD.t);
    ctx.lineTo(hx, PAD.t + ph);
    ctx.stroke();
    ctx.restore();
    drawFloatingTooltip(ctx, w, ph, hx, bestPt, opts.regime ?? 'NEUTRAL');
  }

  drawBoxSelectOverlay(ctx, opts.boxSelect);
  return {
    w,
    h,
    pw,
    ph,
    xMin,
    xMax,
    yMin: minY,
    yMax: maxY,
    spotMin: spotBounds?.min,
    spotMax: spotBounds?.max,
  };
}

export interface TimeRenderOpts {
  regime?: string;
  scrubberIdx?: number;
  timeRange?: AxisRange | null;
  zoom?: ChartZoomState;
  boxSelect?: BoxSelectOverlay | null;
  sharedHoverMs?: number | null;
  hover?: ChartHoverState;
}

export function renderTiltChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): RenderedBounds | null {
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
  return renderTimeChartCore(canvas, pts, s, {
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
): RenderedBounds | null {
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
  const alarmVal = ctrl.flexPeaks ? computeCausalFlexAlarmThreshold(pts) : undefined;
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(3),
    refLine: 1.0,
    areaBaseline: 1.0,
    alarmLine: alarmVal,
    impulseBars: ctrl.flexBars,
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
): RenderedBounds | null {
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
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(3),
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
): RenderedBounds | null {
  const keys: readonly FdvKey[] = ctrl.fdvWings ? FDV_KEYS : ['P30', 'ATM', 'C30'];
  const s: SeriesDef[] = keys.map((k) => ({
    label: k,
    color: FDV_COLORS[k],
    width: k === 'ATM' ? 2.0 : 1.3,
    getValue: (p) => {
      const v = p.fdvSmoothed[k] ?? null;
      if (v === null) return null;
      if (!ctrl.fdvNorm) return v * 100;
      const atm = p.fdvSmoothed.ATM ?? null;
      return atm && atm > 0 ? v / atm : null;
    },
  }));
  return renderTimeChartCore(canvas, pts, s, {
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
): RenderedBounds | null {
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
  return renderTimeChartCore(canvas, pts, s, {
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
  zoom?: ChartZoomState,
  boxSelect?: BoxSelectOverlay | null,
): { readout: string; bounds: RenderedBounds | null } {
  const geom = setupCanvas(canvas);
  if (!geom) return { readout: '--', bounds: null };
  const { ctx, w, h, pw, ph } = geom;
  const raw = frame ? frame.curvesByExpiry[frame.frontExpiry] ?? [] : [];
  const contracts = raw.filter(
    (c) => (c.isOtm && ctrl.curveOtm) || (!c.isOtm && ctrl.curveItm),
  );
  if (!frame || contracts.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, sans-serif';
    ctx.fillText('历史回放模式或等待 Curve 实时链...', PAD.l + 12, PAD.t + 26);
    return { readout: '--', bounds: null };
  }
  drawInlineLegend(ctx, [
    { label: 'Dealer C', color: '#22c55e' },
    { label: 'Dealer P', color: '#a855f7' },
    { label: 'Paper', color: '#ec4899' },
    { label: 'ATM Avg', color: '#eab308' },
  ]);
  const strikes = contracts.map((c) => c.strike);
  const minK = zoom?.xRange ? zoom.xRange.min : Math.min(...strikes);
  const maxK = zoom?.xRange ? zoom.xRange.max : Math.max(...strikes);
  const spanK = Math.max(5, maxK - minK);
  const visible = contracts.filter((c) => c.strike >= minK && c.strike <= maxK);
  const scaleList = visible.length > 0 ? visible : contracts;
  const ivs: number[] = [];
  for (const c of scaleList) {
    if (ctrl.curveQuote && c.dealerIv !== null) ivs.push(c.dealerIv * 100);
    if (ctrl.curveTxn && c.paperIv !== null) ivs.push(c.paperIv * 100);
    if (ctrl.curveArrows && c.bidIv !== null) ivs.push(c.bidIv * 100);
    if (ctrl.curveArrows && c.askIv !== null) ivs.push(c.askIv * 100);
  }
  const minIv = zoom?.yRange ? zoom.yRange.min : Math.max(0, (ivs.length ? Math.min(...ivs) : 5) - 2);
  const maxIv = zoom?.yRange ? zoom.yRange.max : Math.min(200, (ivs.length ? Math.max(...ivs) : 35) + 2);
  const toX = (k: number) => PAD.l + ((k - minK) / spanK) * pw;
  const toY = drawYAxisGrid(ctx, pw, ph, minIv, maxIv, (v) => `${v.toFixed(0)}%`);
  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD.l, PAD.t, pw, ph);
  ctx.clip();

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
  ctx.restore(); // end Curve plot clip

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
  let nearest = scaleList[0]!;
  for (const c of scaleList) {
    if (Math.abs(c.strike - targetK) < Math.abs(nearest.strike - targetK)) nearest = c;
  }
  if (hover?.active) {
    const hx = toX(nearest.strike);
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.35)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, PAD.t);
    ctx.lineTo(hx, PAD.t + ph);
    ctx.stroke();
    ctx.restore();
  }
  drawBoxSelectOverlay(ctx, boxSelect);
  const f = (v: number | null | undefined) => (v !== null && v !== undefined ? `${(v * 100).toFixed(2)}%` : '--');
  const cAt = contracts.find((c) => c.strike === nearest.strike && c.right === 'CALL');
  const pAt = contracts.find((c) => c.strike === nearest.strike && c.right === 'PUT');
  return {
    readout: `K=${nearest.strike} · C ${f(cAt?.dealerIv)}/${f(cAt?.paperIv)} · P ${f(pAt?.dealerIv)}/${f(pAt?.paperIv)}`,
    bounds: { w, h, pw, ph, xMin: minK, xMax: maxK, yMin: minIv, yMax: maxIv },
  };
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
  zoom?: ChartZoomState,
  boxSelect?: BoxSelectOverlay | null,
): { readout: string; dots: TermDotPosition[]; bounds: RenderedBounds | null } {
  const geom = setupCanvas(canvas);
  if (!geom) return { readout: '--', dots: [], bounds: null };
  const { ctx, w, h, pw, ph } = geom;
  const nodes = frame?.termNodes ?? [];
  if (nodes.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = '11px ui-monospace, sans-serif';
    ctx.fillText('正在加载 Term 期限结构...', PAD.l + 12, PAD.t + 26);
    return { readout: '--', dots: [], bounds: null };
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
      const v = n.deltas[k] ?? null;
      if (v !== null) vals.push(v * 100);
    }
  }
  const xMin = zoom?.xRange ? zoom.xRange.min : -0.5;
  const xMax = zoom?.xRange ? zoom.xRange.max : Math.max(0.5, nodes.length - 0.5);
  const minIv = zoom?.yRange ? zoom.yRange.min : Math.max(0, (vals.length ? Math.min(...vals) : 8) - 1.5);
  const maxIv = zoom?.yRange ? zoom.yRange.max : Math.min(200, (vals.length ? Math.max(...vals) : 30) + 1.5);
  const toY = drawYAxisGrid(ctx, pw, ph, minIv, maxIv, (v) => `${v.toFixed(1)}%`);
  const toX = (i: number) => PAD.l + ((i - xMin) / Math.max(0.2, xMax - xMin)) * pw;
  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD.l, PAD.t, pw, ph);
  ctx.clip();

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
        const v = n.deltas[b.key] ?? null;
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
      const v = n.deltas[k] ?? null;
      if (v === null) continue;
      const ivPct = v * 100;
      const y = toY(ivPct);
      dots.push({ expiry: n.expiry, deltaKey: k, x, y, ivPct });
      ctx.fillStyle = FDV_COLORS[k];
      ctx.beginPath();
      ctx.arc(x, y, k === 'ATM' ? 4 : 2.8, 0, Math.PI * 2);
      ctx.fill();
    }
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
  ctx.restore(); // end Term plot clip

  ctx.fillStyle = '#64748b';
  ctx.font = '10px ui-monospace, monospace';
  ctx.textAlign = 'center';
  nodes.forEach((n, i) => {
    const x = toX(i);
    if (x >= PAD.l && x <= PAD.l + pw) {
      ctx.fillText(`${n.expiry.slice(5)} (${n.dteDays}d)`, x, h - 6);
    }
  });

  drawBoxSelectOverlay(ctx, boxSelect);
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
  return {
    readout: `${active.expiry} (${active.dteDays}d) · P30 ${f(active.deltas.P30)} · ATM ${f(active.deltas.ATM)} · C30 ${f(active.deltas.C30)}`,
    dots,
    bounds: { w, h, pw, ph, xMin, xMax, yMin: minIv, yMax: maxIv },
  };
}

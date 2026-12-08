import {
  FDV_DISPLAY_KEYS,
  type CausalCallFlexTopPoint,
  computeCausalCallFlexTopSignals,
  computeCausalFlexAlarmThreshold,
  detectCausalPeakSeries,
  detectCausalRichnessArrows,
  findRichStrikes,
  stabilizeCausalLiquidity,
  stabilizeCausalSeriesValues,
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
  flexTopShort: boolean;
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
  series?: Record<string, boolean>;
}

export type SubcurveView = 'tilt' | 'fdv' | 'flex' | 'shear' | 'liquidity' | 'curve' | 'term';

export interface SubcurveDef {
  key: string;
  label: string;
  color: string;
  defaultOn: boolean;
}

export const SUBCURVE_DEFS: Record<SubcurveView, readonly SubcurveDef[]> = {
  tilt: [
    { key: 'tilt:quoteC', label: 'Quote C', color: '#22c55e', defaultOn: true },
    { key: 'tilt:quoteP', label: 'Quote P', color: '#a855f7', defaultOn: true },
    { key: 'tilt:txnC', label: 'Txn C', color: '#06b6d4', defaultOn: true },
    { key: 'tilt:txnP', label: 'Txn P', color: '#ec4899', defaultOn: true },
    { key: 'tilt:richC', label: '▲ Rich C', color: '#38bdf8', defaultOn: true },
    { key: 'tilt:richP', label: '▼ Rich P', color: '#f59e0b', defaultOn: true },
    { key: 'tilt:spot', label: 'Spot', color: '#f8fafc', defaultOn: true },
  ],
  fdv: [
    ...FDV_DISPLAY_KEYS.map((k) => ({
      key: `fdv:${k}`,
      label: k,
      color:
        k === 'P10' ? '#ef4444'
        : k === 'P20' ? '#f87171'
        : k === 'P30' ? '#fb923c'
        : k === 'P40' ? '#facc15'
        : k === 'ATM' ? '#38bdf8'
        : k === 'C40' ? '#a3e635'
        : k === 'C30' ? '#22c55e'
        : k === 'C20' ? '#34d399'
        : '#10b981',
      defaultOn: true,
    })),
    { key: 'fdv:spot', label: 'Spot', color: '#f8fafc', defaultOn: true },
  ],
  flex: [
    { key: 'flex:quoteC', label: 'Quote C', color: '#22c55e', defaultOn: true },
    { key: 'flex:top2s', label: '30m +2σ', color: '#f97316', defaultOn: true },
    { key: 'flex:quoteP', label: 'Quote P', color: '#a855f7', defaultOn: true },
    { key: 'flex:quoteFull', label: 'Quote Full', color: '#c084fc', defaultOn: false },
    { key: 'flex:txnC', label: 'Txn C', color: '#06b6d4', defaultOn: true },
    { key: 'flex:txnP', label: 'Txn P', color: '#ec4899', defaultOn: true },
    { key: 'flex:txnFull', label: 'Txn Full', color: '#f472b6', defaultOn: false },
    { key: 'flex:spot', label: 'Spot', color: '#f8fafc', defaultOn: true },
  ],
  shear: [
    { key: 'shear:quoteUp', label: 'Quote Up', color: '#22c55e', defaultOn: true },
    { key: 'shear:quoteDn', label: 'Quote Dn', color: '#a855f7', defaultOn: true },
    { key: 'shear:quoteFull', label: 'Quote Full', color: '#c084fc', defaultOn: false },
    { key: 'shear:txnUp', label: 'Txn Up', color: '#06b6d4', defaultOn: true },
    { key: 'shear:txnDn', label: 'Txn Dn', color: '#ec4899', defaultOn: true },
    { key: 'shear:txnFull', label: 'Txn Full', color: '#f472b6', defaultOn: false },
    { key: 'shear:spot', label: 'Spot', color: '#f8fafc', defaultOn: true },
  ],
  liquidity: [
    { key: 'liquidity:otmC', label: 'OTM C', color: '#22c55e', defaultOn: true },
    { key: 'liquidity:otmP', label: 'OTM P', color: '#a855f7', defaultOn: true },
    { key: 'liquidity:itmC', label: 'ITM C', color: '#06b6d4', defaultOn: true },
    { key: 'liquidity:itmP', label: 'ITM P', color: '#ec4899', defaultOn: true },
    { key: 'liquidity:spot', label: 'Spot', color: '#f8fafc', defaultOn: true },
  ],
  curve: [
    { key: 'curve:dealerC', label: 'Dealer C', color: '#22c55e', defaultOn: true },
    { key: 'curve:dealerP', label: 'Dealer P', color: '#a855f7', defaultOn: true },
    { key: 'curve:paperC', label: 'Paper C', color: '#06b6d4', defaultOn: true },
    { key: 'curve:paperP', label: 'Paper P', color: '#ec4899', defaultOn: true },
    { key: 'curve:atmAvg', label: 'ATM Avg', color: '#eab308', defaultOn: true },
  ],
  term: FDV_DISPLAY_KEYS.map((k) => ({
    key: `term:${k}`,
    label: k,
    color:
      k === 'P10' ? '#ef4444'
      : k === 'P20' ? '#f87171'
      : k === 'P30' ? '#fb923c'
      : k === 'P40' ? '#facc15'
      : k === 'ATM' ? '#38bdf8'
      : k === 'C40' ? '#a3e635'
      : k === 'C30' ? '#22c55e'
      : k === 'C20' ? '#34d399'
      : '#10b981',
    defaultOn: true,
  })),
};

export function createDefaultSeriesVisibility(): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const defs of Object.values(SUBCURVE_DEFS)) {
    for (const d of defs) out[d.key] = d.defaultOn;
  }
  return out;
}

function isSeriesVisible(ctrl: ChartCtrlFlags, key: string, fallback: boolean): boolean {
  if (ctrl.series && Object.prototype.hasOwnProperty.call(ctrl.series, key)) {
    return Boolean(ctrl.series[key]);
  }
  return fallback;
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

export const CHART_PAD = { l: 42, r: 54, t: 12, b: 22 };
const PAD = CHART_PAD;

function formatEtHm(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function formatEtHms(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function fmtCompactUsd(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(0)}K`;
  return v.toFixed(0);
}

function drawFilledTriangle(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  dir: 'up' | 'down',
  color: string,
  size = 4.2,
): void {
  ctx.save();
  ctx.fillStyle = color;
  ctx.strokeStyle = '#060911';
  ctx.lineWidth = 1;
  ctx.beginPath();
  if (dir === 'up') {
    ctx.moveTo(x, y - size);
    ctx.lineTo(x - size * 0.85, y + size * 0.65);
    ctx.lineTo(x + size * 0.85, y + size * 0.65);
  } else {
    ctx.moveTo(x, y + size);
    ctx.lineTo(x - size * 0.85, y - size * 0.65);
    ctx.lineTo(x + size * 0.85, y - size * 0.65);
  }
  ctx.closePath();
  ctx.fill();
  ctx.stroke();
  ctx.restore();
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
  fillArea?: boolean;
  width?: number;
  getValue: (p: SkewbotSeriesPoint, idx: number) => number | null;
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
  const strokeSpotSeg = (from: number, to: number, color: string, width: number) => {
    ctx.save();
    ctx.beginPath();
    ctx.rect(PAD.l, PAD.t, pw, ph);
    ctx.clip();
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.setLineDash([]);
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
  strokeSpotSeg(0, endPast, 'rgba(248, 250, 252, 0.78)', 1.25);
  if (endPast < pts.length - 1) {
    strokeSpotSeg(endPast, pts.length - 1, 'rgba(148, 163, 184, 0.22)', 1.0);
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

interface TooltipRow {
  label: string;
  value: string;
  color: string;
  rightLabel?: string;
  rightValue?: string;
  rightColor?: string;
}

interface ChartTooltipData {
  header: string;
  rows: TooltipRow[];
}

function drawIsolatedTooltip(
  ctx: CanvasRenderingContext2D,
  w: number,
  ph: number,
  hx: number,
  data: ChartTooltipData,
): void {
  if (data.rows.length === 0) return;
  ctx.save();
  ctx.font = '10px ui-monospace, monospace';
  const hasTwoCols = data.rows.some((r) => r.rightLabel !== undefined);
  let leftColW = 0;
  let rightColW = 0;
  let maxSingleW = ctx.measureText(data.header).width;
  for (const r of data.rows) {
    const lt = `${r.label} ${r.value}`;
    const lw = ctx.measureText(lt).width;
    if (lw > leftColW) leftColW = lw;
    if (r.rightLabel !== undefined) {
      const rt = `${r.rightLabel} ${r.rightValue ?? '--'}`;
      const rw = ctx.measureText(rt).width;
      if (rw > rightColW) rightColW = rw;
    } else if (lw > maxSingleW) {
      maxSingleW = lw;
    }
  }
  const colGap = hasTwoCols ? 14 : 0;
  const twoColW = leftColW + colGap + rightColW;
  const contentW = Math.max(maxSingleW, hasTwoCols ? twoColW : 0);
  const boxW = Math.min(w - PAD.l - PAD.r - 8, Math.max(168, Math.ceil(contentW) + 16));
  const rowH = 13;
  const boxH = 22 + data.rows.length * rowH;
  const bx = hx + 12 + boxW > w - PAD.r ? Math.max(PAD.l + 4, hx - boxW - 12) : Math.max(PAD.l + 4, hx + 12);
  const by = Math.max(PAD.t + 4, Math.min(PAD.t + ph - boxH - 4, PAD.t + 10));

  ctx.fillStyle = 'rgba(11, 16, 27, 0.94)';
  ctx.strokeStyle = '#334155';
  ctx.lineWidth = 1;
  ctx.fillRect(bx, by, boxW, boxH);
  ctx.strokeRect(bx, by, boxW, boxH);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#f8fafc';
  ctx.fillText(data.header, bx + 7, by + 14);

  const rightX = bx + 7 + leftColW + colGap;
  data.rows.forEach((r, idx) => {
    const ry = by + 28 + idx * rowH;
    ctx.fillStyle = r.color;
    ctx.fillText(`${r.label} ${r.value}`, bx + 7, ry);
    if (r.rightLabel !== undefined) {
      ctx.fillStyle = r.rightColor ?? r.color;
      ctx.fillText(`${r.rightLabel} ${r.rightValue ?? '--'}`, rightX, ry);
    }
  });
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
    extraScaleValues?: Array<number | null>;
    regime?: string;
    scrubberIdx?: number;
    timeRange?: AxisRange | null;
    zoom?: ChartZoomState;
    boxSelect?: BoxSelectOverlay | null;
    sharedHoverMs?: number | null;
    hover?: ChartHoverState;
    arrowOverlay?: (
      ctx: CanvasRenderingContext2D,
      toX: (ms: number) => number,
      toY: (v: number) => number,
      splitIdx: number,
      plotBox: { left: number; right: number; top: number; bottom: number },
    ) => void;
    buildTooltip?: (p: SkewbotSeriesPoint, idx: number) => ChartTooltipData | null;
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

  const rawMinMs = pts[0]!.timeMs;
  const rawMaxMs = pts[pts.length - 1]!.timeMs;
  let xMin = opts.timeRange ? opts.timeRange.min : rawMinMs;
  let xMax = opts.timeRange ? opts.timeRange.max : rawMaxMs;
  if (xMax - xMin < 1000) { xMin -= 15_000; xMax += 15_000; }
  const visibleIdx: number[] = [];
  for (let i = 0; i < pts.length; i++) {
    const t = pts[i]!.timeMs;
    if (t >= xMin && t <= xMax) visibleIdx.push(i);
  }
  const scaleIdx = visibleIdx.length > 0 ? visibleIdx : pts.map((_, i) => i);
  const scalePts = scaleIdx.map((i) => pts[i]!);

  const vals: number[] = [];
  if (opts.refLine !== undefined && !opts.zoom?.yRange) vals.push(opts.refLine);
  for (const s of series) {
    for (const idx of scaleIdx) {
      const v = s.getValue(pts[idx]!, idx);
      if (v !== null && Number.isFinite(v)) vals.push(v);
    }
  }
  if (opts.extraScaleValues) {
    for (const idx of scaleIdx) {
      const ev = opts.extraScaleValues[idx];
      if (ev !== null && ev !== undefined && Number.isFinite(ev)) vals.push(ev);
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

  const strokeSeriesSeg = (s: SeriesDef, from: number, to: number, color: string, lw: number) => {
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.setLineDash([]);
    ctx.beginPath();
    let prevMs: number | null = null;
    for (let i = from; i <= to; i++) {
      const p = pts[i]!;
      const v = s.getValue(p, i);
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
      if (!s.fillArea) continue;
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
        const v = s.getValue(p, i);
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
    strokeSeriesSeg(s, 0, splitIdx, s.color, s.width ?? 1.5);
    if (isReplay) strokeSeriesSeg(s, splitIdx, n - 1, 'rgba(148, 163, 184, 0.22)', 1.1);
  }

  if (opts.arrowOverlay) {
    opts.arrowOverlay(ctx, toX, toY, splitIdx, {
      left: PAD.l,
      right: PAD.l + pw,
      top: PAD.t,
      bottom: PAD.t + ph,
    });
  }

  if (opts.peakKind) {
    const peaks = detectCausalPeakSeries(pts, opts.peakKind);
    const peakLineCol = opts.peakKind === 'flex' ? 'rgba(56, 189, 248, 0.72)' : 'rgba(245, 158, 11, 0.72)';
    const peakTagCol = opts.peakKind === 'flex' ? '#38bdf8' : '#f59e0b';
    for (let i = 0; i <= splitIdx; i++) {
      if (!peaks[i]) continue;
      const x = toX(pts[i]!.timeMs);
      ctx.save();
      ctx.strokeStyle = peakLineCol;
      ctx.lineWidth = 1.1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(x, PAD.t);
      ctx.lineTo(x, PAD.t + ph);
      ctx.stroke();
      ctx.restore();
      drawFilledTriangle(ctx, x, PAD.t + 6, 'down', peakTagCol, 3.8);
    }
  }
  ctx.restore(); // end plot clip

  if (series.length <= 4) {
    const activePt = pts[splitIdx];
    if (activePt) {
      for (const s of series) {
        const lv = s.getValue(activePt, splitIdx);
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
    let bestIdx = scaleIdx[0]!;
    let bestDist = Infinity;
    for (const idx of scaleIdx) {
      const d = Math.abs(pts[idx]!.timeMs - hoverMs);
      if (d < bestDist) { bestDist = d; bestIdx = idx; }
    }
    const bestPt = pts[bestIdx]!;
    const hx = toX(bestPt.timeMs);
    ctx.save();
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.38)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, PAD.t);
    ctx.lineTo(hx, PAD.t + ph);
    ctx.stroke();
    ctx.restore();
    if (opts.hover?.active && opts.buildTooltip) {
      const tip = opts.buildTooltip(bestPt, bestIdx);
      if (tip) drawIsolatedTooltip(ctx, w, ph, hx, tip);
    }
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
  fullSessionPts?: SkewbotSeriesPoint[];
  scrubberIdx?: number;
  timeRange?: AxisRange | null;
  zoom?: ChartZoomState;
  boxSelect?: BoxSelectOverlay | null;
  sharedHoverMs?: number | null;
  hover?: ChartHoverState;
}

function buildRunningCausalAvg(vals: Array<number | null>): Array<number | null> {
  let sum = 0;
  let cnt = 0;
  return vals.map((v) => {
    if (v !== null && Number.isFinite(v)) {
      sum += v;
      cnt += 1;
    }
    return cnt > 0 ? sum / cnt : null;
  });
}

export function renderTiltChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): RenderedBounds | null {
  const s: SeriesDef[] = [];
  const flip = ctrl.tiltFlip ? -1 : 1;
  const showQC = isSeriesVisible(ctrl, 'tilt:quoteC', ctrl.tiltQuote);
  const showQP = isSeriesVisible(ctrl, 'tilt:quoteP', ctrl.tiltQuote);
  const showTC = isSeriesVisible(ctrl, 'tilt:txnC', ctrl.tiltTxn);
  const showTP = isSeriesVisible(ctrl, 'tilt:txnP', ctrl.tiltTxn);
  const showRichC = isSeriesVisible(ctrl, 'tilt:richC', ctrl.tiltRichness);
  const showRichP = isSeriesVisible(ctrl, 'tilt:richP', ctrl.tiltRichness);
  const showSpot = isSeriesVisible(ctrl, 'tilt:spot', ctrl.tiltSpot);

  const qC = stabilizeCausalSeriesValues(pts, (p) => p.tilt.callDealer);
  const qP = stabilizeCausalSeriesValues(pts, (p) => (p.tilt.putDealer !== null ? p.tilt.putDealer * flip : null));
  const tC = stabilizeCausalSeriesValues(pts, (p) => p.tilt.callPaper);
  const tP = stabilizeCausalSeriesValues(pts, (p) => (p.tilt.putPaper !== null ? p.tilt.putPaper * flip : null));

  if (showQC) s.push({ label: 'Quote C', color: '#22c55e', width: 1.7, getValue: (_p, idx) => qC[idx] ?? null });
  if (showQP) s.push({ label: 'Quote P', color: '#a855f7', width: 1.7, getValue: (_p, idx) => qP[idx] ?? null });
  if (showTC) s.push({ label: 'Txn C', color: '#06b6d4', width: 1.25, getValue: (_p, idx) => tC[idx] ?? null });
  if (showTP) s.push({ label: 'Txn P', color: '#ec4899', width: 1.25, getValue: (_p, idx) => tP[idx] ?? null });

  const avgC = showQC ? buildRunningCausalAvg(qC) : [];
  const avgP = showQP ? buildRunningCausalAvg(qP) : [];
  const richArrowsC = showRichC ? detectCausalRichnessArrows(pts, 'call') : [];
  const richArrowsP = showRichP ? detectCausalRichnessArrows(pts, 'put') : [];

  const f3 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(3) : '--');
  const fS3 = (v: number | null | undefined) =>
    v !== null && v !== undefined && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(3)}` : '--';

  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 0,
    showSpot,
    arrowOverlay: (ctx, toX, toY, splitIdx) => {
      const strokeAvg = (arr: Array<number | null>, col: string) => {
        if (arr.length < 2) return;
        ctx.save();
        ctx.strokeStyle = col;
        ctx.lineWidth = 1.1;
        ctx.setLineDash([4, 3]);
        ctx.beginPath();
        let open = false;
        for (let i = 0; i <= splitIdx; i++) {
          const v = arr[i];
          if (v === null || v === undefined || !Number.isFinite(v)) { open = false; continue; }
          const x = toX(pts[i]!.timeMs), y = toY(v);
          if (!open) { ctx.moveTo(x, y); open = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
        ctx.restore();
      };
      if (showQC) strokeAvg(avgC, 'rgba(34, 197, 94, 0.45)');
      if (showQP) strokeAvg(avgP, 'rgba(168, 85, 247, 0.45)');

      if (showRichC) {
        for (let i = 0; i <= splitIdx; i++) {
          if (!richArrowsC[i]) continue;
          const qv = qC[i] ?? null;
          const tv = tC[i] ?? null;
          const anchor = tv ?? qv;
          if (anchor === null) continue;
          const x = toX(pts[i]!.timeMs);
          if (qv !== null && tv !== null) {
            ctx.save();
            ctx.strokeStyle = 'rgba(56, 189, 248, 0.78)';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(x, toY(qv));
            ctx.lineTo(x, toY(tv));
            ctx.stroke();
            ctx.restore();
          }
          drawFilledTriangle(ctx, x, toY(anchor) - 4, 'up', '#38bdf8', 4.4);
        }
      }
      if (showRichP) {
        for (let i = 0; i <= splitIdx; i++) {
          if (!richArrowsP[i]) continue;
          const qv = qP[i] ?? null;
          const tv = tP[i] ?? null;
          const anchor = tv ?? qv;
          if (anchor === null) continue;
          const x = toX(pts[i]!.timeMs);
          if (qv !== null && tv !== null) {
            ctx.save();
            ctx.strokeStyle = 'rgba(245, 158, 11, 0.78)';
            ctx.lineWidth = 1.4;
            ctx.beginPath();
            ctx.moveTo(x, toY(qv));
            ctx.lineTo(x, toY(tv));
            ctx.stroke();
            ctx.restore();
          }
          drawFilledTriangle(
            ctx,
            x,
            toY(anchor) + (ctrl.tiltFlip ? -4 : 4),
            ctrl.tiltFlip ? 'up' : 'down',
            '#f59e0b',
            4.4,
          );
        }
      }
    },
    buildTooltip: (p, idx) => {
      const rows: TooltipRow[] = [];
      if (showQC) rows.push({ label: 'Quote C', value: f3(qC[idx] ?? p.tilt.callDealer), color: '#22c55e' });
      if (showQP) {
        const qp = qP[idx] ?? (p.tilt.putDealer !== null ? p.tilt.putDealer * flip : null);
        rows.push({ label: 'Quote P', value: f3(qp), color: '#a855f7' });
      }
      if (showTC) rows.push({ label: 'Txn C  ', value: f3(tC[idx] ?? p.tilt.callPaper), color: '#06b6d4' });
      if (showTP) {
        const tp = tP[idx] ?? (p.tilt.putPaper !== null ? p.tilt.putPaper * flip : null);
        rows.push({ label: 'Txn P  ', value: f3(tp), color: '#ec4899' });
      }
      if (showRichC && p.tilt.callRichness !== null) {
        rows.push({ label: 'Rich C (T−Q)', value: fS3(p.tilt.callRichness), color: '#38bdf8' });
      }
      if (showRichP && p.tilt.putRichness !== null) {
        rows.push({ label: 'Rich P (Q−T)', value: fS3(p.tilt.putRichness), color: '#f59e0b' });
      }
      return {
        header: `${formatEtHms(p.timeMs)} ET${showSpot ? ` · SPX ${p.spot.toFixed(2)}` : ''}`,
        rows,
      };
    },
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
  const showQC = isSeriesVisible(ctrl, 'flex:quoteC', ctrl.flexQuote && !ctrl.flexFull);
  const showQP = isSeriesVisible(ctrl, 'flex:quoteP', ctrl.flexQuote && !ctrl.flexFull);
  const showQF = isSeriesVisible(ctrl, 'flex:quoteFull', ctrl.flexQuote && ctrl.flexFull);
  const showTC = isSeriesVisible(ctrl, 'flex:txnC', ctrl.flexTxn && !ctrl.flexFull);
  const showTP = isSeriesVisible(ctrl, 'flex:txnP', ctrl.flexTxn && !ctrl.flexFull);
  const showTF = isSeriesVisible(ctrl, 'flex:txnFull', ctrl.flexTxn && ctrl.flexFull);
  const showSpot = isSeriesVisible(ctrl, 'flex:spot', ctrl.flexSpot);
  const showTopShort = isSeriesVisible(ctrl, 'flex:top2s', ctrl.flexTopShort) && showQC;

  const qC = stabilizeCausalSeriesValues(pts, (p) => p.flex.callDealer);
  const qP = stabilizeCausalSeriesValues(pts, (p) => p.flex.putDealer);
  const qF = stabilizeCausalSeriesValues(pts, (p) => p.flex.fullDealer);
  const tC = stabilizeCausalSeriesValues(pts, (p) => p.flex.callPaper);
  const tP = stabilizeCausalSeriesValues(pts, (p) => p.flex.putPaper);
  const tF = stabilizeCausalSeriesValues(pts, (p) => p.flex.fullPaper);

  const topSigs: Array<CausalCallFlexTopPoint | null> = (() => {
    if (!showTopShort || pts.length === 0) return pts.map(() => null);
    const basePts = opts.fullSessionPts && opts.fullSessionPts.length > 0 ? opts.fullSessionPts : pts;
    const computed = computeCausalCallFlexTopSignals(basePts);
    if (basePts === pts) return computed;
    const byMs = new Map<number, CausalCallFlexTopPoint>();
    for (const sig of computed) byMs.set(sig.timeMs, sig);
    return pts.map((p) => byMs.get(p.timeMs) ?? null);
  })();
  const getQC = (idx: number): number | null => topSigs[idx]?.flexCall ?? qC[idx] ?? null;

  if (showQC) s.push({ label: 'Quote C', color: '#22c55e', fillArea: true, width: 1.7, getValue: (_p, idx) => getQC(idx) });
  if (showQP) s.push({ label: 'Quote P', color: '#a855f7', fillArea: true, width: 1.7, getValue: (_p, idx) => qP[idx] ?? null });
  if (showQF) s.push({ label: 'Quote Full', color: '#c084fc', fillArea: true, width: 1.8, getValue: (_p, idx) => qF[idx] ?? null });
  if (showTC) s.push({ label: 'Txn C', color: '#06b6d4', width: 1.25, getValue: (_p, idx) => tC[idx] ?? null });
  if (showTP) s.push({ label: 'Txn P', color: '#ec4899', width: 1.25, getValue: (_p, idx) => tP[idx] ?? null });
  if (showTF) s.push({ label: 'Txn Full', color: '#f472b6', width: 1.3, getValue: (_p, idx) => tF[idx] ?? null });

  const alarmVal = ctrl.flexPeaks ? computeCausalFlexAlarmThreshold(pts) : undefined;
  const f2 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(2) : '--');
  const f3 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(3) : '--');
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 1.0,
    areaBaseline: 1.0,
    alarmLine: alarmVal,
    impulseBars: ctrl.flexBars,
    showSpot,
    showGex: ctrl.flexGex,
    peakKind: ctrl.flexPeaks ? 'flex' : undefined,
    extraScaleValues: showTopShort ? topSigs.map((x) => x?.upper2s ?? null) : undefined,
    arrowOverlay: (ctx, toX, toY, splitIdx, plotBox) => {
      if (!showTopShort || pts.length === 0) return;
      const strokeUpper = (from: number, to: number, color: string) => {
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.35;
        ctx.setLineDash([5, 3]);
        ctx.beginPath();
        let prevMs: number | null = null;
        for (let i = from; i <= to; i++) {
          const p = pts[i]!;
          const v = topSigs[i]?.upper2s ?? null;
          if (v === null || !Number.isFinite(v)) { prevMs = null; continue; }
          const x = toX(p.timeMs), y = toY(v);
          if (prevMs === null || p.timeMs - prevMs > GAP_BREAK_MS) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
          prevMs = p.timeMs;
        }
        ctx.stroke();
        ctx.restore();
      };
      strokeUpper(0, splitIdx, 'rgba(249, 115, 22, 0.88)');
      if (splitIdx < pts.length - 1) strokeUpper(splitIdx, pts.length - 1, 'rgba(148, 163, 184, 0.25)');

      const rowRightX = [-Infinity, -Infinity, -Infinity];
      ctx.save();
      ctx.font = 'bold 10px system-ui, -apple-system, sans-serif';
      for (let i = 0; i <= splitIdx; i++) {
        const sig = topSigs[i];
        if (!sig?.episodeStart) continue;
        const x = toX(pts[i]!.timeMs);
        const lineCol = sig.isPositiveGex ? 'rgba(234, 179, 8, 0.72)' : 'rgba(249, 115, 22, 0.76)';
        ctx.strokeStyle = lineCol;
        ctx.lineWidth = 1.25;
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(x, plotBox.top);
        ctx.lineTo(x, plotBox.bottom);
        ctx.stroke();
        ctx.setLineDash([]);

        const fv = getQC(i) ?? pts[i]!.flex.callDealer;
        if (fv !== null && Number.isFinite(fv)) {
          ctx.fillStyle = sig.isPositiveGex ? '#facc15' : '#f97316';
          ctx.strokeStyle = '#060911';
          ctx.lineWidth = 1.2;
          ctx.beginPath();
          ctx.arc(x, toY(fv), 3.6, 0, Math.PI * 2);
          ctx.fill();
          ctx.stroke();
        }

        const label = sig.isPositiveGex ? '▼ 摸顶(正GEX)' : '▼ 摸顶做空';
        const pillW = Math.ceil(ctx.measureText(label).width) + 10;
        const pillH = 16;
        const px = Math.max(plotBox.left + 4, Math.min(plotBox.right - pillW - 4, x - pillW * 0.5));
        let row = rowRightX.findIndex((rx) => px >= rx + 6);
        if (row === -1) row = 0;
        const py = Math.min(plotBox.bottom - pillH - 4, plotBox.top + 8 + row * (pillH + 3));
        rowRightX[row] = px + pillW;

        ctx.fillStyle = sig.isPositiveGex ? 'rgba(113, 63, 18, 0.92)' : 'rgba(124, 45, 18, 0.92)';
        ctx.strokeStyle = sig.isPositiveGex ? '#eab308' : '#f97316';
        ctx.lineWidth = 1;
        ctx.fillRect(px, py, pillW, pillH);
        ctx.strokeRect(px, py, pillW, pillH);
        ctx.fillStyle = sig.isPositiveGex ? '#fef08a' : '#fed7aa';
        ctx.textAlign = 'left';
        ctx.fillText(label, px + 5, py + 11.5);
      }
      ctx.restore();
    },
    buildTooltip: (p, idx) => {
      const rows: TooltipRow[] = [];
      if (showQC) rows.push({ label: 'Quote C', value: f2(getQC(idx) ?? p.flex.callDealer), color: '#22c55e' });
      const sig = topSigs[idx];
      if (showTopShort && sig) {
        const zStr = sig.zScore !== null ? `Z${sig.zScore >= 0 ? '+' : ''}${sig.zScore.toFixed(2)}` : 'Z --';
        rows.push({ label: '30m +2σ', value: `${f2(sig.upper2s)} (${zStr})`, color: '#f97316' });
        rows.push({
          label: 'Tilt C ',
          value:
            sig.callDealerAvg === null
              ? '均值预热中'
              : sig.tiltAligned
                ? `高于均值 ✓ (${f3(sig.callDealerAvg)})`
                : `未超均值 ✕ (${f3(sig.callDealerAvg)})`,
          color: sig.tiltAligned ? '#4ade80' : '#94a3b8',
        });
        if (sig.rawTriggered) {
          rows.push({
            label: '提示   ',
            value: sig.isPositiveGex ? '▼ 摸顶做空 (正GEX慎空/多单止盈)' : '▼ 摸顶做空 (等1m收线 · 15m平)',
            color: sig.isPositiveGex ? '#fbbf24' : '#fb923c',
          });
        }
      }
      if (showQP) rows.push({ label: 'Quote P', value: f2(qP[idx] ?? p.flex.putDealer), color: '#a855f7' });
      if (showQF) rows.push({ label: 'Quote Full', value: f2(qF[idx] ?? p.flex.fullDealer), color: '#c084fc' });
      if (showTC) rows.push({ label: 'Txn C  ', value: f2(tC[idx] ?? p.flex.callPaper), color: '#06b6d4' });
      if (showTP) rows.push({ label: 'Txn P  ', value: f2(tP[idx] ?? p.flex.putPaper), color: '#ec4899' });
      if (showTF) rows.push({ label: 'Txn Full', value: f2(tF[idx] ?? p.flex.fullPaper), color: '#f472b6' });
      if (ctrl.flexGex) rows.push({ label: 'Net GEX', value: `$${fmtCompactUsd(p.netGexUsd)}`, color: '#94a3b8' });
      return {
        header: `${formatEtHms(p.timeMs)} ET${showSpot ? ` · SPX ${p.spot.toFixed(2)}` : ''}`,
        rows,
      };
    },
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
  const showQU = isSeriesVisible(ctrl, 'shear:quoteUp', ctrl.shearQuote && !ctrl.shearFull);
  const showQD = isSeriesVisible(ctrl, 'shear:quoteDn', ctrl.shearQuote && !ctrl.shearFull);
  const showQF = isSeriesVisible(ctrl, 'shear:quoteFull', ctrl.shearQuote && ctrl.shearFull);
  const showTU = isSeriesVisible(ctrl, 'shear:txnUp', ctrl.shearTxn && !ctrl.shearFull);
  const showTD = isSeriesVisible(ctrl, 'shear:txnDn', ctrl.shearTxn && !ctrl.shearFull);
  const showTF = isSeriesVisible(ctrl, 'shear:txnFull', ctrl.shearTxn && ctrl.shearFull);
  const showSpot = isSeriesVisible(ctrl, 'shear:spot', ctrl.shearSpot);

  const qU = stabilizeCausalSeriesValues(pts, (p) => p.shear.upsideDealer);
  const qD = stabilizeCausalSeriesValues(pts, (p) => p.shear.downsideDealer);
  const qF = stabilizeCausalSeriesValues(pts, (p) => p.shear.fullDealer);
  const tU = stabilizeCausalSeriesValues(pts, (p) => p.shear.upsidePaper);
  const tD = stabilizeCausalSeriesValues(pts, (p) => p.shear.downsidePaper);
  const tF = stabilizeCausalSeriesValues(pts, (p) => p.shear.fullPaper);

  if (showQU) s.push({ label: 'Quote Up', color: '#22c55e', width: 1.7, getValue: (_p, idx) => qU[idx] ?? null });
  if (showQD) s.push({ label: 'Quote Dn', color: '#a855f7', width: 1.7, getValue: (_p, idx) => qD[idx] ?? null });
  if (showQF) s.push({ label: 'Quote Full', color: '#c084fc', width: 1.8, getValue: (_p, idx) => qF[idx] ?? null });
  if (showTU) s.push({ label: 'Txn Up', color: '#06b6d4', width: 1.25, getValue: (_p, idx) => tU[idx] ?? null });
  if (showTD) s.push({ label: 'Txn Dn', color: '#ec4899', width: 1.25, getValue: (_p, idx) => tD[idx] ?? null });
  if (showTF) s.push({ label: 'Txn Full', color: '#f472b6', width: 1.3, getValue: (_p, idx) => tF[idx] ?? null });

  const f3 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(3) : '--');
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(3),
    refLine: 0,
    showSpot,
    showGex: ctrl.shearGex,
    peakKind: ctrl.shearPeaks ? 'shear' : undefined,
    buildTooltip: (p, idx) => {
      const rows: TooltipRow[] = [];
      if (showQU) rows.push({ label: 'Quote Up', value: f3(qU[idx] ?? p.shear.upsideDealer), color: '#22c55e' });
      if (showQD) rows.push({ label: 'Quote Dn', value: f3(qD[idx] ?? p.shear.downsideDealer), color: '#a855f7' });
      if (showQF) rows.push({ label: 'Quote Full', value: f3(qF[idx] ?? p.shear.fullDealer), color: '#c084fc' });
      if (showTU) rows.push({ label: 'Txn Up  ', value: f3(tU[idx] ?? p.shear.upsidePaper), color: '#06b6d4' });
      if (showTD) rows.push({ label: 'Txn Dn  ', value: f3(tD[idx] ?? p.shear.downsidePaper), color: '#ec4899' });
      if (showTF) rows.push({ label: 'Txn Full', value: f3(tF[idx] ?? p.shear.fullPaper), color: '#f472b6' });
      if (ctrl.shearGex) rows.push({ label: 'Net GEX', value: `$${fmtCompactUsd(p.netGexUsd)}`, color: '#94a3b8' });
      return {
        header: `${formatEtHms(p.timeMs)} ET${showSpot ? ` · SPX ${p.spot.toFixed(2)}` : ''}`,
        rows,
      };
    },
    ...opts,
  });
}

export function renderFdvChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): RenderedBounds | null {
  const keys = FDV_DISPLAY_KEYS.filter((k) =>
    isSeriesVisible(ctrl, `fdv:${k}`, ctrl.fdvWings || k === 'P30' || k === 'ATM' || k === 'C30'),
  );
  const keySet = new Set<FdvKey>(keys);
  const showSpot = isSeriesVisible(ctrl, 'fdv:spot', ctrl.fdvSpot);
  const s: SeriesDef[] = keys.map((k) => ({
    label: k,
    color: FDV_COLORS[k],
    width: k === 'ATM' ? 2.0 : 1.35,
    getValue: (p) => {
      const v = p.fdvSmoothed[k] ?? null;
      if (v === null) return null;
      if (!ctrl.fdvNorm) return v * 100;
      const atm = p.fdvSmoothed.ATM ?? null;
      return atm && atm > 0 ? v / atm : null;
    },
  }));
  const fmtNode = (p: SkewbotSeriesPoint, k: FdvKey): string => {
    const v = p.fdvSmoothed[k] ?? null;
    if (v === null || !Number.isFinite(v)) return '--';
    if (!ctrl.fdvNorm) return `${(v * 100).toFixed(2)}%`;
    const atm = p.fdvSmoothed.ATM ?? null;
    return atm && atm > 0 ? `${(v / atm).toFixed(3)} (${(v * 100).toFixed(1)}%)` : `${(v * 100).toFixed(1)}%`;
  };
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => (ctrl.fdvNorm ? v.toFixed(3) : `${v.toFixed(1)}%`),
    refLine: ctrl.fdvNorm ? 1.0 : undefined,
    showSpot,
    buildTooltip: (p) => {
      const rows: TooltipRow[] = [];
      if (keySet.has('ATM')) {
        rows.push({ label: 'ATM', value: fmtNode(p, 'ATM'), color: FDV_COLORS.ATM });
      }
      const pairs: Array<[FdvKey, FdvKey]> = [
        ['P40', 'C40'],
        ['P30', 'C30'],
        ['P20', 'C20'],
        ['P10', 'C10'],
      ];
      for (const [pk, ck] of pairs) {
        const hasP = keySet.has(pk);
        const hasC = keySet.has(ck);
        if (hasP && hasC) {
          rows.push({
            label: pk,
            value: fmtNode(p, pk),
            color: FDV_COLORS[pk],
            rightLabel: ck,
            rightValue: fmtNode(p, ck),
            rightColor: FDV_COLORS[ck],
          });
        } else if (hasP) {
          rows.push({ label: pk, value: fmtNode(p, pk), color: FDV_COLORS[pk] });
        } else if (hasC) {
          rows.push({ label: ck, value: fmtNode(p, ck), color: FDV_COLORS[ck] });
        }
      }
      return {
        header: `${formatEtHms(p.timeMs)} ET${showSpot ? ` · SPX ${p.spot.toFixed(2)}` : ''}${ctrl.fdvNorm ? ' · ATM norm' : ''}`,
        rows,
      };
    },
    ...opts,
  });
}

export function renderLiquidityChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  opts: TimeRenderOpts = {},
): RenderedBounds | null {
  const liqSmoothed = stabilizeCausalLiquidity(pts);
  const s: SeriesDef[] = [];
  const showOtmC = isSeriesVisible(ctrl, 'liquidity:otmC', ctrl.liqOtm && ctrl.liqCalls);
  const showOtmP = isSeriesVisible(ctrl, 'liquidity:otmP', ctrl.liqOtm && ctrl.liqPuts);
  const showItmC = isSeriesVisible(ctrl, 'liquidity:itmC', ctrl.liqItm && ctrl.liqCalls);
  const showItmP = isSeriesVisible(ctrl, 'liquidity:itmP', ctrl.liqItm && ctrl.liqPuts);
  const showSpot = isSeriesVisible(ctrl, 'liquidity:spot', ctrl.liqSpot);

  if (showOtmC) {
    s.push({ label: 'OTM C', color: '#22c55e', width: 1.65, getValue: (_p, idx) => liqSmoothed[idx]?.otmCalls ?? null });
  }
  if (showOtmP) {
    s.push({ label: 'OTM P', color: '#a855f7', width: 1.65, getValue: (_p, idx) => liqSmoothed[idx]?.otmPuts ?? null });
  }
  if (showItmC) {
    s.push({ label: 'ITM C', color: '#06b6d4', width: 1.3, getValue: (_p, idx) => liqSmoothed[idx]?.itmCalls ?? null });
  }
  if (showItmP) {
    s.push({ label: 'ITM P', color: '#ec4899', width: 1.3, getValue: (_p, idx) => liqSmoothed[idx]?.itmPuts ?? null });
  }
  const f2 = (v: number | null | undefined) => (v !== null && v !== undefined && Number.isFinite(v) ? v.toFixed(2) : '--');
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 0,
    showSpot,
    buildTooltip: (p, idx) => {
      const lq = liqSmoothed[idx] ?? p.liquidity;
      const rows: TooltipRow[] = [];
      if (showOtmC) rows.push({ label: 'OTM C', value: f2(lq.otmCalls), color: '#22c55e' });
      if (showOtmP) rows.push({ label: 'OTM P', value: f2(lq.otmPuts), color: '#a855f7' });
      if (showItmC) rows.push({ label: 'ITM C', value: f2(lq.itmCalls), color: '#06b6d4' });
      if (showItmP) rows.push({ label: 'ITM P', value: f2(lq.itmPuts), color: '#ec4899' });
      return {
        header: `${formatEtHms(p.timeMs)} ET${showSpot ? ` · SPX ${p.spot.toFixed(2)}` : ''}`,
        rows,
      };
    },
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

  const showDealerC = isSeriesVisible(ctrl, 'curve:dealerC', ctrl.curveQuote);
  const showDealerP = isSeriesVisible(ctrl, 'curve:dealerP', ctrl.curveQuote);
  const showPaperC = isSeriesVisible(ctrl, 'curve:paperC', ctrl.curveTxn);
  const showPaperP = isSeriesVisible(ctrl, 'curve:paperP', ctrl.curveTxn);
  const showAtmAvg = isSeriesVisible(ctrl, 'curve:atmAvg', true);

  const spotRef = frame.curveSpot ?? frame.spot;
  const fwdRef = frame.impliedForward > 0 ? frame.impliedForward : spotRef;
  const strikes = contracts.map((c) => c.strike);
  const minK = zoom?.xRange ? zoom.xRange.min : Math.min(...strikes);
  const maxK = zoom?.xRange ? zoom.xRange.max : Math.max(...strikes);
  const spanK = Math.max(5, maxK - minK);
  const visible = contracts.filter((c) => c.strike >= minK && c.strike <= maxK);
  const scaleList = visible.length > 0 ? visible : contracts;

  const atmIv = frame.atmStraddleIv ?? 0.25;
  const tFront = contracts[0]?.tYears || 0.001;
  const sigSqrtT = Math.max(0.002, atmIv * Math.sqrt(tFront));
  const coreIvs: number[] = [];
  const allIvs: number[] = [];
  for (const c of scaleList) {
    const isCoreStrike = Math.abs(Math.log(Math.max(1, c.strike) / Math.max(1, fwdRef)) / sigSqrtT) <= 2.5;
    const dVis = c.right === 'CALL' ? showDealerC : showDealerP;
    const pVis = c.right === 'CALL' ? showPaperC : showPaperP;
    const pushIv = (iv: number | null) => {
      if (iv === null || !Number.isFinite(iv)) return;
      const pct = iv * 100;
      allIvs.push(pct);
      if (isCoreStrike && pct <= 150) coreIvs.push(pct);
    };
    if (dVis) pushIv(c.dealerIv);
    if (pVis) pushIv(c.paperIv);
    if (ctrl.curveArrows && dVis) {
      pushIv(c.bidIv);
      pushIv(c.askIv);
    }
  }
  const ivs = coreIvs.length >= 2 ? coreIvs : allIvs;
  const minIv = zoom?.yRange ? zoom.yRange.min : Math.max(0, (ivs.length ? Math.min(...ivs) : 5) - 2);
  const maxIv = zoom?.yRange ? zoom.yRange.max : Math.min(200, (ivs.length ? Math.max(...ivs) : 35) + 2);
  const toX = (k: number) => PAD.l + ((k - minK) / spanK) * pw;
  const toY = drawYAxisGrid(ctx, pw, ph, minIv, maxIv, (v) => `${v.toFixed(0)}%`);
  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD.l, PAD.t, pw, ph);
  ctx.clip();

  ctx.save();
  if (spotRef >= minK && spotRef <= maxK) {
    ctx.strokeStyle = 'rgba(248, 250, 252, 0.55)';
    ctx.lineWidth = 1.1;
    ctx.setLineDash([]);
    const sx = toX(spotRef);
    ctx.beginPath();
    ctx.moveTo(sx, PAD.t);
    ctx.lineTo(sx, PAD.t + ph);
    ctx.stroke();
  }
  if (showAtmAvg && frame.sessionAvgStraddleIv !== null) {
    const sy = toY(frame.sessionAvgStraddleIv * 100);
    ctx.strokeStyle = 'rgba(234, 179, 8, 0.85)';
    ctx.lineWidth = 1.25;
    ctx.setLineDash([]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, sy);
    ctx.lineTo(PAD.l + pw, sy);
    ctx.stroke();
  }
  ctx.restore();

  const strokeSmileBranch = (
    right: 'CALL' | 'PUT',
    isOtm: boolean,
    color: string,
    lw: number,
    pickIv: (c: (typeof contracts)[number]) => number | null,
  ) => {
    const sidePts = contracts
      .filter((c) => c.right === right && c.isOtm === isOtm && pickIv(c) !== null)
      .sort((a, b) => a.strike - b.strike);
    if (sidePts.length < 2) return;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.lineWidth = lw;
    ctx.setLineDash([]);
    ctx.beginPath();
    sidePts.forEach((c, idx) => {
      const x = toX(c.strike);
      const y = toY(pickIv(c)! * 100);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.stroke();
    ctx.restore();
  };

  for (const otmFlag of [true, false]) {
    const lwDealer = otmFlag ? 1.8 : 1.2;
    const lwPaper = otmFlag ? 1.45 : 1.05;
    if (showDealerP) strokeSmileBranch('PUT', otmFlag, '#a855f7', lwDealer, (c) => c.dealerIv);
    if (showDealerC) strokeSmileBranch('CALL', otmFlag, '#22c55e', lwDealer, (c) => c.dealerIv);
    if (showPaperP) strokeSmileBranch('PUT', otmFlag, '#ec4899', lwPaper, (c) => c.paperIv);
    if (showPaperC) strokeSmileBranch('CALL', otmFlag, '#06b6d4', lwPaper, (c) => c.paperIv);
  }

  for (const c of contracts) {
    const x = toX(c.strike);
    const baseCol = c.right === 'CALL' ? '#22c55e' : '#a855f7';
    const dVis = c.right === 'CALL' ? showDealerC : showDealerP;
    const pVis = c.right === 'CALL' ? showPaperC : showPaperP;
    if (ctrl.curveErr && dVis) {
      const st = errorStats[`${c.strike}|${c.right}`];
      if (st && st.count > 0) {
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.beginPath();
        ctx.moveTo(x, toY(st.minIv * 100));
        ctx.lineTo(x, toY(st.maxIv * 100));
        ctx.stroke();
      }
    }
    if (ctrl.curveArrows && dVis) {
      ctx.fillStyle = baseCol;
      ctx.font = '8px sans-serif';
      ctx.textAlign = 'center';
      if (c.bidIv !== null) ctx.fillText('▲', x, toY(c.bidIv * 100) + 4);
      if (c.askIv !== null) ctx.fillText('▼', x, toY(c.askIv * 100) + 2);
    }
    if (dVis && c.dealerIv !== null) {
      ctx.fillStyle = baseCol;
      ctx.beginPath();
      ctx.arc(x, toY(c.dealerIv * 100), 3, 0, Math.PI * 2);
      ctx.fill();
    }
    if (pVis && c.paperIv !== null) {
      ctx.fillStyle = c.right === 'CALL' ? '#06b6d4' : '#ec4899';
      ctx.beginPath();
      ctx.arc(x, toY(c.paperIv * 100), 2.2, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  const richStrikes = findRichStrikes(contracts, 6);
  for (const r of [...richStrikes.calls, ...richStrikes.puts]) {
    const isC = r.right === 'CALL';
    if (!(isC ? showDealerC && showPaperC : showDealerP && showPaperP)) continue;
    const rx = toX(r.strike);
    const y0 = toY(r.dealerIv * 100);
    const y1 = toY(r.paperIv * 100);
    const col = isC ? '#38bdf8' : '#f59e0b';
    ctx.save();
    ctx.strokeStyle = col;
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(rx, y0);
    ctx.lineTo(rx, y1);
    ctx.stroke();
    ctx.restore();
    drawFilledTriangle(ctx, rx, y1 - 3, 'up', col, 4);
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
    : spotRef;
  let nearest = scaleList[0]!;
  for (const c of scaleList) {
    if (Math.abs(c.strike - targetK) < Math.abs(nearest.strike - targetK)) nearest = c;
  }
  const cAt = contracts.find((c) => c.strike === nearest.strike && c.right === 'CALL');
  const pAt = contracts.find((c) => c.strike === nearest.strike && c.right === 'PUT');
  const f = (v: number | null | undefined) => (v !== null && v !== undefined ? `${(v * 100).toFixed(2)}%` : '--');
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
    const rows: TooltipRow[] = [];
    if (showDealerC && cAt) {
      rows.push({ label: 'Dealer C', value: f(cAt.dealerIv), color: '#22c55e' });
      if (ctrl.curveArrows && (cAt.bidIv !== null || cAt.askIv !== null)) {
        rows.push({ label: 'B/A C   ', value: `${f(cAt.bidIv)} / ${f(cAt.askIv)}`, color: '#86efac' });
      }
    }
    if (showPaperC && cAt?.paperIv !== null && cAt?.paperIv !== undefined) {
      rows.push({ label: 'Paper C ', value: f(cAt.paperIv), color: '#06b6d4' });
    }
    if (showDealerP && pAt) {
      rows.push({ label: 'Dealer P', value: f(pAt.dealerIv), color: '#a855f7' });
      if (ctrl.curveArrows && (pAt.bidIv !== null || pAt.askIv !== null)) {
        rows.push({ label: 'B/A P   ', value: `${f(pAt.bidIv)} / ${f(pAt.askIv)}`, color: '#d8b4fe' });
      }
    }
    if (showPaperP && pAt?.paperIv !== null && pAt?.paperIv !== undefined) {
      rows.push({ label: 'Paper P ', value: f(pAt.paperIv), color: '#ec4899' });
    }
    drawIsolatedTooltip(ctx, w, ph, hx, {
      header: `K=${nearest.strike} · ${nearest.strike >= fwdRef ? 'Call OTM' : 'Put OTM'}`,
      rows,
    });
  }
  drawBoxSelectOverlay(ctx, boxSelect);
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

  const keys = FDV_DISPLAY_KEYS.filter((k) =>
    isSeriesVisible(ctrl, `term:${k}`, ctrl.termWings || k === 'P30' || k === 'ATM' || k === 'C30'),
  );
  const vals: number[] = [];
  for (const n of nodes) {
    for (const k of keys) {
      const v = n.deltas[k] ?? null;
      if (v !== null) vals.push(v * 100);
    }
  }

  // Maturity-aware sqrt(DTE) X-axis with minimum gap floor to keep labels legible
  let nodeXs: number[];
  let defaultXMin: number;
  let defaultXMax: number;
  if (nodes.length === 1) {
    nodeXs = [0];
    defaultXMin = -1;
    defaultXMax = 1;
  } else {
    const rawX = nodes.map((n) => Math.sqrt(Math.max(0, n.dteDays)));
    const rawSpan = Math.max(1, rawX[rawX.length - 1]! - rawX[0]!);
    const minGap = Math.max(0.45, rawSpan * 0.11);
    nodeXs = [rawX[0]!];
    for (let i = 1; i < rawX.length; i++) {
      nodeXs.push(Math.max(rawX[i]!, nodeXs[i - 1]! + minGap));
    }
    defaultXMin = nodeXs[0]! - minGap * 0.6;
    defaultXMax = nodeXs[nodeXs.length - 1]! + minGap * 0.6;
  }

  const xMin = zoom?.xRange ? zoom.xRange.min : defaultXMin;
  const xMax = zoom?.xRange ? zoom.xRange.max : defaultXMax;
  const minIv = zoom?.yRange ? zoom.yRange.min : Math.max(0, (vals.length ? Math.min(...vals) : 8) - 1.5);
  const maxIv = zoom?.yRange ? zoom.yRange.max : Math.min(200, (vals.length ? Math.max(...vals) : 30) + 1.5);
  const toY = drawYAxisGrid(ctx, pw, ph, minIv, maxIv, (v) => `${v.toFixed(1)}%`);
  const toX = (xv: number) => PAD.l + ((xv - xMin) / Math.max(0.2, xMax - xMin)) * pw;
  ctx.save();
  ctx.beginPath();
  ctx.rect(PAD.l, PAD.t, pw, ph);
  ctx.clip();

  if (ctrl.termBracket && nodes.length >= 2) {
    for (const key of keys) {
      const isCore = key === 'P30' || key === 'ATM' || key === 'C30';
      ctx.save();
      ctx.strokeStyle = FDV_COLORS[key];
      ctx.lineWidth = isCore ? 1.85 : 1.15;
      ctx.setLineDash([]);
      ctx.beginPath();
      let open = false;
      nodes.forEach((n, i) => {
        const v = n.deltas[key] ?? null;
        if (v === null) { open = false; return; }
        const x = toX(nodeXs[i]!);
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
    const x = toX(nodeXs[i]!);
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

  if (nodes.length === 1) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px ui-monospace, sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText('当前仅含 0DTE 到期日快照', PAD.l + 8, PAD.t + 16);
  }

  for (const pin of pins) {
    const match = dots.find((d) => d.expiry === pin.expiry && d.deltaKey === pin.deltaKey);
    if (!match) continue;
    ctx.save();
    ctx.strokeStyle = FDV_COLORS[pin.deltaKey];
    ctx.globalAlpha = 0.65;
    ctx.lineWidth = 1.1;
    ctx.setLineDash([]);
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
    const x = toX(nodeXs[i]!);
    if (x >= PAD.l && x <= PAD.l + pw) {
      ctx.fillText(`${n.expiry.slice(5)} (${n.dteDays}d)`, x, h - 6);
    }
  });

  drawBoxSelectOverlay(ctx, boxSelect);
  let active = nodes[0]!;
  let activeIdx = 0;
  if (hover?.active) {
    const hx = hover.normX * w;
    let bestDist = Infinity;
    nodes.forEach((n, i) => {
      const d = Math.abs(toX(nodeXs[i]!) - hx);
      if (d < bestDist) { bestDist = d; active = n; activeIdx = i; }
    });
  }
  const f = (v: number | null) => (v !== null ? `${(v * 100).toFixed(2)}%` : '--');
  if (hover?.active) {
    const keySet = new Set<FdvKey>(keys);
    const rows: TooltipRow[] = [];
    if (keySet.has('ATM')) {
      rows.push({ label: 'ATM', value: f(active.deltas.ATM), color: FDV_COLORS.ATM });
    }
    const pairs: Array<[FdvKey, FdvKey]> = [
      ['P40', 'C40'],
      ['P30', 'C30'],
      ['P20', 'C20'],
      ['P10', 'C10'],
    ];
    for (const [pk, ck] of pairs) {
      const hasP = keySet.has(pk);
      const hasC = keySet.has(ck);
      if (hasP && hasC) {
        rows.push({
          label: pk,
          value: f(active.deltas[pk]),
          color: FDV_COLORS[pk],
          rightLabel: ck,
          rightValue: f(active.deltas[ck]),
          rightColor: FDV_COLORS[ck],
        });
      } else if (hasP) {
        rows.push({ label: pk, value: f(active.deltas[pk]), color: FDV_COLORS[pk] });
      } else if (hasC) {
        rows.push({ label: ck, value: f(active.deltas[ck]), color: FDV_COLORS[ck] });
      }
    }
    drawIsolatedTooltip(ctx, w, ph, toX(nodeXs[activeIdx]!), {
      header: `${active.expiry} (${active.dteDays}d)`,
      rows,
    });
  }
  return {
    readout: `${active.expiry} (${active.dteDays}d) · P30 ${f(active.deltas.P30)} · ATM ${f(active.deltas.ATM)} · C30 ${f(active.deltas.C30)}`,
    dots,
    bounds: { w, h, pw, ph, xMin, xMax, yMin: minIv, yMax: maxIv },
  };
}

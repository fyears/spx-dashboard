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
  C30: '#34d399',
  C20: '#6ee7b7',
  C10: '#10b981',
};

const PAD = { l: 46, r: 52, t: 18, b: 22 };

function formatEtHm(ms: number): string {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'America/New_York',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

function setupCanvas(canvas: HTMLCanvasElement): {
  ctx: CanvasRenderingContext2D;
  w: number;
  h: number;
  pw: number;
  ph: number;
} | null {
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
  ctx.clearRect(0, 0, w, h);
  return { ctx, w, h, pw: w - PAD.l - PAD.r, ph: h - PAD.t - PAD.b };
}

interface SeriesDef {
  label: string;
  color: string;
  dashed?: boolean;
  width?: number;
  fillBaseline?: number;
  getValue: (p: SkewbotSeriesPoint) => number | null;
}

function drawYAxisGrid(
  ctx: CanvasRenderingContext2D,
  w: number,
  pw: number,
  ph: number,
  minY: number,
  maxY: number,
  fmt: (v: number) => string,
  refLine?: number,
): (v: number) => number {
  const span = Math.max(1e-6, maxY - minY);
  const toY = (v: number) => PAD.t + ph - ((v - minY) / span) * ph;
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.12)';
  ctx.lineWidth = 1;
  ctx.fillStyle = '#8b9bb4';
  ctx.font = '10px monospace';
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
  if (refLine !== undefined && refLine >= minY && refLine <= maxY) {
    const ry = toY(refLine);
    ctx.save();
    ctx.strokeStyle = 'rgba(226, 232, 240, 0.38)';
    ctx.setLineDash([4, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, ry);
    ctx.lineTo(PAD.l + pw, ry);
    ctx.stroke();
    ctx.restore();
  }
  ctx.strokeStyle = '#222b3d';
  ctx.strokeRect(PAD.l, PAD.t, pw, ph);
  void w;
  return toY;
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
  ctx.strokeStyle = 'rgba(248, 250, 252, 0.58)';
  ctx.lineWidth = 1.15;
  ctx.beginPath();
  pts.forEach((p, i) => {
    const x = toX(i);
    const y = toY(p.spot);
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();
  ctx.fillStyle = 'rgba(248, 250, 252, 0.72)';
  ctx.font = '10px monospace';
  ctx.textAlign = 'left';
  ctx.fillText(maxS.toFixed(0), PAD.l + pw + 4, PAD.t + 10);
  ctx.fillText(minS.toFixed(0), PAD.l + pw + 4, PAD.t + ph);
  ctx.restore();
}

function renderTimeChartCore(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  series: SeriesDef[],
  opts: {
    fmtY: (v: number) => string;
    refLine?: number;
    showSpot: boolean;
    showGex?: boolean;
    peakKind?: 'flex' | 'shear';
    hover?: ChartHoverState;
  },
): string {
  const geom = setupCanvas(canvas);
  if (!geom) return '';
  const { ctx, w, h, pw, ph } = geom;
  if (pts.length === 0) {
    ctx.fillStyle = '#8b9bb4';
    ctx.font = '12px sans-serif';
    ctx.fillText('等待 SPX 快照数据...', PAD.l + 12, PAD.t + 26);
    return '等待数据...';
  }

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
    const pad = (maxY - minY) * 0.12;
    minY -= pad;
    maxY += pad;
  }
  const toY = drawYAxisGrid(ctx, w, pw, ph, minY, maxY, opts.fmtY, opts.refLine);
  const n = pts.length;
  const toX = (i: number) => PAD.l + (n === 1 ? pw * 0.5 : (i / (n - 1)) * pw);

  // Optional GEX background histogram
  if (opts.showGex) {
    const gexMax = Math.max(1, ...pts.map((p) => Math.abs(p.netGexUsd)));
    const midY = PAD.t + ph * 0.5;
    for (let i = 0; i < n; i++) {
      const g = pts[i]!.netGexUsd;
      const barH = (Math.abs(g) / gexMax) * (ph * 0.36);
      ctx.fillStyle = g >= 0 ? 'rgba(34, 197, 94, 0.18)' : 'rgba(168, 85, 247, 0.22)';
      const bw = Math.max(2, pw / Math.max(1, n));
      ctx.fillRect(toX(i) - bw * 0.5, g >= 0 ? midY - barH : midY, bw, barH);
    }
  }

  for (const s of series) {
    if (s.fillBaseline !== undefined) {
      const baseY = toY(Math.max(minY, Math.min(maxY, s.fillBaseline)));
      ctx.save();
      ctx.fillStyle = s.color;
      ctx.globalAlpha = 0.2;
      ctx.beginPath();
      let started = false;
      let lastX = PAD.l;
      pts.forEach((p, i) => {
        const v = s.getValue(p);
        if (v === null || !Number.isFinite(v)) return;
        const x = toX(i);
        const y = toY(v);
        if (!started) {
          ctx.moveTo(x, baseY);
          ctx.lineTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
        lastX = x;
      });
      if (started) {
        ctx.lineTo(lastX, baseY);
        ctx.closePath();
        ctx.fill();
      }
      ctx.restore();
    }
    ctx.save();
    ctx.strokeStyle = s.color;
    ctx.lineWidth = s.width ?? 1.5;
    if (s.dashed) ctx.setLineDash([4, 3]);
    ctx.beginPath();
    let open = false;
    pts.forEach((p, i) => {
      const v = s.getValue(p);
      if (v === null || !Number.isFinite(v)) {
        open = false;
        return;
      }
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
  }

  if (opts.peakKind) {
    ctx.save();
    ctx.fillStyle = '#facc15';
    for (let i = 0; i < n; i++) {
      const p = pts[i]!;
      const hit = opts.peakKind === 'flex' ? p.flexPeak : p.shearPeak;
      if (!hit) continue;
      const x = toX(i);
      ctx.beginPath();
      ctx.arc(x, PAD.t + 8, 3.5, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.restore();
  }

  drawSpotRightAxis(ctx, pts, toX, pw, ph, opts.showSpot);

  // X time labels
  ctx.fillStyle = '#8b9bb4';
  ctx.font = '10px monospace';
  ctx.textAlign = 'center';
  const step = Math.max(1, Math.floor(n / 5));
  for (let i = 0; i < n; i += step) {
    ctx.fillText(formatEtHm(pts[i]!.timeMs), toX(i), h - 6);
  }
  if (n > 1) ctx.fillText(formatEtHm(pts[n - 1]!.timeMs), toX(n - 1), h - 6);

  // Hover index
  let activeIdx = n - 1;
  if (opts.hover?.active) {
    const rel = Math.max(0, Math.min(1, (opts.hover.normX * w - PAD.l) / Math.max(1, pw)));
    activeIdx = Math.max(0, Math.min(n - 1, Math.round(rel * (n - 1))));
    const hx = toX(activeIdx);
    ctx.save();
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.45)';
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.moveTo(hx, PAD.t);
    ctx.lineTo(hx, PAD.t + ph);
    ctx.stroke();
    ctx.restore();
  }

  const ap = pts[activeIdx]!;
  const parts = [`${formatEtHm(ap.timeMs)} ET`, `SPX ${ap.spot.toFixed(2)}`];
  for (const s of series.slice(0, 5)) {
    const v = s.getValue(ap);
    parts.push(`${s.label}: ${v !== null && Number.isFinite(v) ? opts.fmtY(v) : '--'}`);
  }
  return parts.join('  |  ');
}

export function renderTiltChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  hover?: ChartHoverState,
): string {
  const s: SeriesDef[] = [];
  const flip = ctrl.tiltFlip ? -1 : 1;
  if (ctrl.tiltQuote) {
    s.push({ label: 'QC', color: '#22c55e', width: 1.7, getValue: (p) => p.tilt.callDealer });
    s.push({
      label: 'QP',
      color: '#ef4444',
      width: 1.7,
      getValue: (p) => (p.tilt.putDealer !== null ? p.tilt.putDealer * flip : null),
    });
  }
  if (ctrl.tiltTxn) {
    s.push({ label: 'TC', color: '#86efac', dashed: true, width: 1.2, getValue: (p) => p.tilt.callPaper });
    s.push({
      label: 'TP',
      color: '#fca5a5',
      dashed: true,
      width: 1.2,
      getValue: (p) => (p.tilt.putPaper !== null ? p.tilt.putPaper * flip : null),
    });
  }
  if (ctrl.tiltRichness) {
    s.push({ label: 'RichC', color: '#38bdf8', dashed: true, getValue: (p) => p.tilt.callRichness });
    s.push({ label: 'RichP', color: '#f59e0b', dashed: true, getValue: (p) => p.tilt.putRichness });
  }
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(3),
    refLine: 0,
    showSpot: ctrl.tiltSpot,
    hover,
  });
}

export function renderFlexChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  hover?: ChartHoverState,
): string {
  const s: SeriesDef[] = [];
  if (ctrl.flexFull) {
    if (ctrl.flexQuote) s.push({ label: 'QFull', color: '#38bdf8', fillBaseline: 1, getValue: (p) => p.flex.fullDealer });
    if (ctrl.flexTxn) s.push({ label: 'TFull', color: '#facc15', dashed: true, getValue: (p) => p.flex.fullPaper });
  } else {
    if (ctrl.flexQuote) {
      s.push({ label: 'QCall', color: '#22c55e', fillBaseline: 1, getValue: (p) => p.flex.callDealer });
      s.push({ label: 'QPut', color: '#ef4444', fillBaseline: 1, getValue: (p) => p.flex.putDealer });
    }
    if (ctrl.flexTxn) {
      s.push({ label: 'TCall', color: '#86efac', dashed: true, width: 1.2, getValue: (p) => p.flex.callPaper });
      s.push({ label: 'TPut', color: '#fca5a5', dashed: true, width: 1.2, getValue: (p) => p.flex.putPaper });
    }
  }
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(3),
    refLine: 1.0,
    showSpot: ctrl.flexSpot,
    showGex: ctrl.flexGex,
    peakKind: ctrl.flexPeaks ? 'flex' : undefined,
    hover,
  });
}

export function renderShearChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  hover?: ChartHoverState,
): string {
  const s: SeriesDef[] = [];
  if (ctrl.shearFull) {
    if (ctrl.shearQuote) s.push({ label: 'QFull', color: '#38bdf8', getValue: (p) => p.shear.fullDealer });
    if (ctrl.shearTxn) s.push({ label: 'TFull', color: '#facc15', dashed: true, getValue: (p) => p.shear.fullPaper });
  } else {
    if (ctrl.shearQuote) {
      s.push({ label: 'QUp', color: '#22c55e', getValue: (p) => p.shear.upsideDealer });
      s.push({ label: 'QDn', color: '#ef4444', getValue: (p) => p.shear.downsideDealer });
    }
    if (ctrl.shearTxn) {
      s.push({ label: 'TUp', color: '#86efac', dashed: true, width: 1.2, getValue: (p) => p.shear.upsidePaper });
      s.push({ label: 'TDn', color: '#fca5a5', dashed: true, width: 1.2, getValue: (p) => p.shear.downsidePaper });
    }
  }
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 0,
    showSpot: ctrl.shearSpot,
    showGex: ctrl.shearGex,
    peakKind: ctrl.shearPeaks ? 'shear' : undefined,
    hover,
  });
}

export function renderFdvChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  hover?: ChartHoverState,
): string {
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
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => (ctrl.fdvNorm ? v.toFixed(3) : `${v.toFixed(1)}%`),
    refLine: ctrl.fdvNorm ? 1.0 : undefined,
    showSpot: ctrl.fdvSpot,
    hover,
  });
}

export function renderLiquidityChart(
  canvas: HTMLCanvasElement,
  pts: SkewbotSeriesPoint[],
  ctrl: ChartCtrlFlags,
  hover?: ChartHoverState,
): string {
  const s: SeriesDef[] = [];
  if (ctrl.liqOtm && ctrl.liqCalls) {
    s.push({ label: 'OTM C', color: '#22c55e', getValue: (p) => p.liquidity.otmCalls });
  }
  if (ctrl.liqOtm && ctrl.liqPuts) {
    s.push({ label: 'OTM P', color: '#ef4444', getValue: (p) => p.liquidity.otmPuts });
  }
  if (ctrl.liqItm && ctrl.liqCalls) {
    s.push({ label: 'ITM C', color: '#86efac', dashed: true, getValue: (p) => p.liquidity.itmCalls });
  }
  if (ctrl.liqItm && ctrl.liqPuts) {
    s.push({ label: 'ITM P', color: '#fca5a5', dashed: true, getValue: (p) => p.liquidity.itmPuts });
  }
  return renderTimeChartCore(canvas, pts, s, {
    fmtY: (v) => v.toFixed(2),
    refLine: 0,
    showSpot: ctrl.liqSpot,
    hover,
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
    ctx.fillStyle = '#8b9bb4';
    ctx.font = '12px sans-serif';
    ctx.fillText('等待 Curve 期权链数据...', PAD.l + 12, PAD.t + 26);
    return '等待 Curve 数据...';
  }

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
  const toY = drawYAxisGrid(ctx, w, pw, ph, minIv, maxIv, (v) => `${v.toFixed(0)}%`);

  // Horizontal 10% reference lines
  ctx.save();
  ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
  for (let lv = 10; lv <= 80; lv += 10) {
    if (lv > minIv && lv < maxIv) {
      const y = toY(lv);
      ctx.beginPath();
      ctx.moveTo(PAD.l, y);
      ctx.lineTo(PAD.l + pw, y);
      ctx.stroke();
    }
  }
  // Vertical white spot line & yellow dashed 0DTE ATM straddle average
  if (frame.spot >= minK && frame.spot <= maxK) {
    ctx.strokeStyle = 'rgba(255,255,255,0.65)';
    ctx.lineWidth = 1.2;
    const sx = toX(frame.spot);
    ctx.beginPath();
    ctx.moveTo(sx, PAD.t);
    ctx.lineTo(sx, PAD.t + ph);
    ctx.stroke();
  }
  if (frame.sessionAvgStraddleIv !== null) {
    const sy = toY(frame.sessionAvgStraddleIv * 100);
    ctx.strokeStyle = 'rgba(234, 179, 8, 0.85)';
    ctx.setLineDash([5, 4]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, sy);
    ctx.lineTo(PAD.l + pw, sy);
    ctx.stroke();
  }
  ctx.restore();

  for (const c of contracts) {
    const x = toX(c.strike);
    const baseCol = c.right === 'CALL' ? '#22c55e' : '#ef4444';
    if (ctrl.curveErr) {
      const st = errorStats[`${c.strike}|${c.right}`];
      if (st && st.count > 0) {
        const yMin = toY(st.minIv * 100);
        const yMax = toY(st.maxIv * 100);
        const yAvg = toY((st.sumIv / st.count) * 100);
        ctx.strokeStyle = 'rgba(148, 163, 184, 0.35)';
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(x, yMin);
        ctx.lineTo(x, yMax);
        ctx.moveTo(x - 3, yAvg);
        ctx.lineTo(x + 3, yAvg);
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
      ctx.arc(x, toY(c.dealerIv * 100), 3.2, 0, Math.PI * 2);
      ctx.fill();
    }
    if (ctrl.curveTxn && c.paperIv !== null) {
      ctx.save();
      ctx.fillStyle = c.right === 'CALL' ? '#bbf7d0' : '#fecaca';
      ctx.globalAlpha = 0.65;
      ctx.beginPath();
      ctx.arc(x, toY(c.paperIv * 100), 2.1, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  }

  ctx.fillStyle = '#8b9bb4';
  ctx.font = '10px monospace';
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
  const atK = contracts.filter((c) => c.strike === nearest.strike);
  const callAt = atK.find((c) => c.right === 'CALL');
  const putAt = atK.find((c) => c.right === 'PUT');
  const fmtIv = (v: number | null | undefined) => (v !== null && v !== undefined ? `${(v * 100).toFixed(2)}%` : '--');
  return `Strike ${nearest.strike}  |  Call Q/T: ${fmtIv(callAt?.dealerIv)} / ${fmtIv(callAt?.paperIv)}  |  Put Q/T: ${fmtIv(putAt?.dealerIv)} / ${fmtIv(putAt?.paperIv)}`;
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
  if (!geom) return { readout: '', dots: [] };
  const { ctx, w, h, pw, ph } = geom;
  const nodes = frame?.termNodes ?? [];
  if (nodes.length === 0) {
    ctx.fillStyle = '#8b9bb4';
    ctx.font = '12px sans-serif';
    ctx.fillText('正在加载 Term 期限结构...', PAD.l + 12, PAD.t + 26);
    return { readout: '等待 Term 数据...', dots: [] };
  }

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
  const toY = drawYAxisGrid(ctx, w, pw, ph, minIv, maxIv, (v) => `${v.toFixed(1)}%`);
  const toX = (i: number) => PAD.l + (nodes.length === 1 ? pw * 0.5 : ((i + 0.5) / nodes.length) * pw);

  if (ctrl.termBracket) {
    const brackets: Array<{ key: FdvKey; color: string }> = [
      { key: 'P30', color: '#fb923c' },
      { key: 'ATM', color: '#38bdf8' },
      { key: 'C30', color: '#34d399' },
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
        if (v === null) {
          open = false;
          return;
        }
        const x = toX(i);
        const y = toY(v * 100);
        if (!open) {
          ctx.moveTo(x, y);
          open = true;
        } else {
          ctx.lineTo(x, y);
        }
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
      ctx.arc(x, y, k === 'ATM' ? 4 : 3, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.fillStyle = '#8b9bb4';
    ctx.font = '10px monospace';
    ctx.textAlign = 'center';
    ctx.fillText(`${n.expiry.slice(5)} (${n.dteDays}d)`, x, h - 6);
  });

  // Render pinned horizontal reference lines
  for (const pin of pins) {
    const match = dots.find((d) => d.expiry === pin.expiry && d.deltaKey === pin.deltaKey);
    if (!match) continue;
    ctx.save();
    ctx.strokeStyle = FDV_COLORS[pin.deltaKey];
    ctx.lineWidth = 1;
    ctx.setLineDash([2, 2]);
    ctx.beginPath();
    ctx.moveTo(PAD.l, match.y);
    ctx.lineTo(PAD.l + pw, match.y);
    ctx.stroke();
    ctx.restore();
  }

  let activeNode = nodes[0]!;
  if (hover?.active) {
    const hx = hover.normX * w;
    let best = 0;
    let bestDist = Infinity;
    nodes.forEach((_, i) => {
      const d = Math.abs(toX(i) - hx);
      if (d < bestDist) {
        bestDist = d;
        best = i;
      }
    });
    activeNode = nodes[best]!;
  }
  const f = (v: number | null) => (v !== null ? `${(v * 100).toFixed(2)}%` : '--');
  const readout = `${activeNode.expiry} (${activeNode.dteDays}d)  |  P30: ${f(activeNode.deltas.P30)}  |  ATM: ${f(activeNode.deltas.ATM)}  |  C30: ${f(activeNode.deltas.C30)}`;
  return { readout, dots };
}

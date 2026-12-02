import type {
  AutoscaleInfo,
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  Logical,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';

export interface RenderedHeatmapCell {
  strike: number;
  gex: number;
  diff5m?: number | null;
  diff1h?: number | null;
}

export interface RenderedHeatmapBucket {
  timeSec: number;
  durationSec?: number;
  spotUsd: number | null;
  cells: RenderedHeatmapCell[];
}

export interface HeatmapRenderConfig {
  visible?: boolean;
  showCallouts?: boolean;
  showCalloutDiff?: boolean;
  buckets: RenderedHeatmapBucket[];
  candleTimesSec: number[];
  timeframeSec: number;
  strikeStep: number;
  opacity: number;
  dayP50AbsGex: number;
  dayP90AbsGex: number;
  autoscaleRange: { minValue: number; maxValue: number } | null;
  hoveredBucketTimeSec: number | null;
}

interface RibbonNode {
  timeSec: number;
  durationSec: number;
  xLeft: number;
  xCenter: number;
  xRight: number;
  w: number;
  intensity: number;
  halfH: number;
  gex: number;
  isLastBucket: boolean;
}

interface RibbonRun {
  strike: number;
  positive: boolean;
  yMid: number;
  peakIntensity: number;
  nodes: RibbonNode[];
}

interface RibbonVertex {
  x: number;
  halfH: number;
  intensity: number;
}

interface PositionedColumn {
  x: number;
  w: number;
}

interface WallCallout {
  y: number;
  label: string;
  positive: boolean;
  absGex: number;
}

function lowerBound(arr: readonly number[], target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid]! < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lowerBoundBuckets(buckets: readonly RenderedHeatmapBucket[], targetSec: number): number {
  let lo = 0;
  let hi = buckets.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (buckets[mid]!.timeSec < targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lerp(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function formatCompactGex(val: number): string {
  const abs = Math.abs(val);
  const sign = val > 0 ? '+' : '-';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(0)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(0)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function formatCompactDelta(val: number | null | undefined): string {
  if (val == null || !Number.isFinite(val)) return '--';
  const abs = Math.abs(val);
  if (abs < 1) return '0';
  const sign = val > 0 ? '+' : '-';
  if (abs >= 1e9) return `${sign}${(abs / 1e9).toFixed(1)}B`;
  if (abs >= 1e6) return `${sign}${(abs / 1e6).toFixed(0)}M`;
  if (abs >= 1e3) return `${sign}${(abs / 1e3).toFixed(0)}K`;
  return `${sign}${abs.toFixed(0)}`;
}

function computeHybridIntensity(
  absGex: number,
  bucketMax: number,
  dayP50AbsGex: number,
  dayP90AbsGex: number,
): number {
  const localNorm = Math.log1p((absGex / Math.max(1, bucketMax)) * 6) / Math.log1p(6);
  const safeP50 = Math.max(1, dayP50AbsGex);
  const dayRatio = Math.max(1.2, dayP90AbsGex / safeP50);
  const dayNorm = Math.min(
    1,
    Math.log1p((absGex / safeP50) * 1.5) / Math.log1p(dayRatio * 1.5),
  );
  return Math.max(0.1, Math.min(1, 0.65 * localNorm + 0.35 * dayNorm));
}

function traceRibbonPath(
  ctx: CanvasRenderingContext2D,
  verts: readonly RibbonVertex[],
  yMidPx: number,
  hRatio: number,
  vRatio: number,
  thicknessScale: number,
): void {
  const m = verts.length;
  if (m < 3) return;
  const vx = (i: number) => verts[i]!.x * hRatio;
  const topY = (i: number) => yMidPx - verts[i]!.halfH * thicknessScale * vRatio;
  const botY = (i: number) => yMidPx + verts[i]!.halfH * thicknessScale * vRatio;

  ctx.beginPath();
  ctx.moveTo(vx(0), yMidPx);
  for (let i = 1; i <= m - 3; i++) {
    const mx = (vx(i) + vx(i + 1)) * 0.5;
    const my = (topY(i) + topY(i + 1)) * 0.5;
    ctx.quadraticCurveTo(vx(i), topY(i), mx, my);
  }
  ctx.quadraticCurveTo(vx(m - 2), topY(m - 2), vx(m - 1), yMidPx);

  for (let i = m - 2; i >= 2; i--) {
    const mx = (vx(i) + vx(i - 1)) * 0.5;
    const my = (botY(i) + botY(i - 1)) * 0.5;
    ctx.quadraticCurveTo(vx(i), botY(i), mx, my);
  }
  ctx.quadraticCurveTo(vx(1), botY(1), vx(0), yMidPx);
  ctx.closePath();
}

function buildHorizontalRibbonGradient(
  ctx: CanvasRenderingContext2D,
  verts: readonly RibbonVertex[],
  yMidPx: number,
  hRatio: number,
  colorAtIntensity: (intensity: number) => string,
): CanvasGradient | null {
  const x0Px = verts[0]!.x * hRatio;
  const xNPx = verts[verts.length - 1]!.x * hRatio;
  const span = xNPx - x0Px;
  if (!(span > 0.5)) return null;

  const grad = ctx.createLinearGradient(x0Px, yMidPx, xNPx, yMidPx);
  let lastOffset = 0;
  for (let i = 0; i < verts.length; i++) {
    const rawOffset = (verts[i]!.x * hRatio - x0Px) / span;
    const offset = Math.max(lastOffset, clamp01(rawOffset));
    lastOffset = offset;
    grad.addColorStop(offset, colorAtIntensity(verts[i]!.intensity));
  }
  return grad;
}

/**
 * Lightweight Charts v5 primitive rendering 5-minute Dealer GEX Heatmap as
 * smooth, continuous luminous bright-yellow (+GEX) and purple (-GEX) ribbons.
 */
export class GexHeatmapPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;
  private config: HeatmapRenderConfig = {
    showCalloutDiff: false,
    buckets: [],
    candleTimesSec: [],
    timeframeSec: 300,
    strikeStep: 5,
    opacity: 0.3,
    dayP50AbsGex: 1,
    dayP90AbsGex: 1,
    autoscaleRange: null,
    hoveredBucketTimeSec: null,
  };
  private ribbons: RibbonRun[] = [];
  private hoveredCol: PositionedColumn | null = null;
  private wallCallouts: WallCallout[] = [];
  private cachedPaneViews: readonly IPrimitivePaneView[] | null = null;
  private lastViewKey = '';

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdateFn = param.requestUpdate;
    this.lastViewKey = '';
    this.updateAllViews();
    this.requestUpdateFn();
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdateFn = null;
    this.lastViewKey = '';
  }

  autoscaleInfo(): AutoscaleInfo | null {
    return this.config.autoscaleRange ? { priceRange: this.config.autoscaleRange } : null;
  }

  refresh(): void {
    this.lastViewKey = '';
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  setData(config: HeatmapRenderConfig): void {
    this.config = config;
    this.lastViewKey = '';
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  setHoveredBucket(timeSec: number | null): void {
    if (this.config.hoveredBucketTimeSec === timeSec) return;
    this.config = { ...this.config, hoveredBucketTimeSec: timeSec };
    this.lastViewKey = '';
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  setShowCalloutDiff(show: boolean): void {
    const next = Boolean(show);
    if (Boolean(this.config.showCalloutDiff) === next) return;
    this.config = { ...this.config, showCalloutDiff: next };
    this.lastViewKey = '';
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  updateAllViews(): void {
    const {
      visible = true,
      showCallouts = true,
      showCalloutDiff = false,
      buckets,
      candleTimesSec,
      strikeStep,
      dayP50AbsGex,
      dayP90AbsGex,
      hoveredBucketTimeSec,
    } = this.config;
    if (!visible || !this.chart || !this.series || buckets.length === 0 || candleTimesSec.length === 0) {
      this.ribbons = [];
      this.hoveredCol = null;
      this.wallCallouts = [];
      this.lastViewKey = '';
      return;
    }

    const ts = this.chart.timeScale();
    const visRange = ts.getVisibleLogicalRange();
    const barSpacing = ts.options().barSpacing ?? 6;

    const lastBucket = buckets[buckets.length - 1]!;
    const refStrike = lastBucket.spotUsd ?? lastBucket.cells[0]?.strike ?? 0;
    const refY0 = refStrike > 0 ? this.series.priceToCoordinate(refStrike) : null;
    const refY1 = refStrike > 0 ? this.series.priceToCoordinate(refStrike + strikeStep) : null;
    const viewKey = [
      visRange ? `${visRange.from.toFixed(2)},${visRange.to.toFixed(2)}` : 'full',
      barSpacing.toFixed(2),
      candleTimesSec.length,
      buckets.length,
      lastBucket.timeSec,
      hoveredBucketTimeSec ?? '',
      showCalloutDiff ? '1' : '0',
      refY0 !== null ? refY0.toFixed(1) : 'n',
      refY1 !== null ? refY1.toFixed(1) : 'n',
    ].join('|');
    if (viewKey === this.lastViewKey) {
      return;
    }
    this.lastViewKey = viewKey;

    const halfBar = barSpacing * 0.5;
    const stepHalf = Math.max(0.25, strikeStep * 0.5);
    const lastBucketTimeSec = lastBucket.timeSec;

    // Cache priceToCoordinate(strike) and strike row gap once per frame instead of per-cell
    const yCache = new Map<number, number | null>();
    const getStrikeY = (strike: number): number | null => {
      let y = yCache.get(strike);
      if (y === undefined) {
        const raw = this.series!.priceToCoordinate(strike);
        y = raw !== null && Number.isFinite(raw) ? raw : null;
        yCache.set(strike, y);
      }
      return y;
    };

    let frameRawGap = Math.max(12, strikeStep * 4);
    if (refStrike > 0) {
      const yTopRef = this.series.priceToCoordinate(refStrike + stepHalf);
      const yBotRef = this.series.priceToCoordinate(refStrike - stepHalf);
      if (yTopRef !== null && yBotRef !== null && Number.isFinite(yTopRef) && Number.isFinite(yBotRef)) {
        frameRawGap = Math.abs(yBotRef - yTopRef);
      }
    }
    const maxHalf = Math.min(6.0, Math.max(2.6, frameRawGap * 0.22));

    let startBucketIdx = 0;
    let maxVisTimeSec = Infinity;
    if (visRange) {
      const fromIdx = Math.max(0, Math.floor(visRange.from) - 6);
      const toIdx = Math.min(candleTimesSec.length - 1, Math.ceil(visRange.to) + 6);
      if (fromIdx <= toIdx) {
        const minVisTimeSec = candleTimesSec[fromIdx]! - 3600;
        maxVisTimeSec = candleTimesSec[toIdx]! + 3600;
        startBucketIdx = lowerBoundBuckets(buckets, minVisTimeSec);
      }
    }

    const nodesByTrack = new Map<string, { strike: number; positive: boolean; yMid: number; nodes: RibbonNode[] }>();
    let nextHovered: PositionedColumn | null = null;
    let activeBucket: RenderedHeatmapBucket | null = null;

    const processBucket = (bucket: RenderedHeatmapBucket) => {
      const startSec = bucket.timeSec;
      const durSec = bucket.durationSec ?? 300;
      const endSec = startSec + durSec;
      const startIdx = lowerBound(candleTimesSec, startSec);
      if (startIdx >= candleTimesSec.length) return;

      let endIdx = lowerBound(candleTimesSec, endSec) - 1;
      if (endIdx < startIdx) {
        if (candleTimesSec[startIdx]! >= endSec) return;
        endIdx = startIdx;
      }

      const x1 = ts.logicalToCoordinate(startIdx as Logical);
      const x2 = ts.logicalToCoordinate(endIdx as Logical);
      if (x1 === null && x2 === null) return;

      const xLeft = (x1 ?? x2!) - halfBar;
      const xRight = (x2 ?? x1!) + halfBar;
      const xCenter = (xLeft + xRight) * 0.5;
      const colW = Math.max(1.5, xRight - xLeft);

      if (hoveredBucketTimeSec !== null && hoveredBucketTimeSec >= startSec && hoveredBucketTimeSec < endSec) {
        nextHovered = { x: xLeft, w: colW };
        activeBucket = bucket;
      }

      let bucketMax = dayP50AbsGex * 0.5;
      for (const cell of bucket.cells) {
        const a = Math.abs(cell.gex);
        if (a > bucketMax) bucketMax = a;
      }

      const isLastBucket = startSec === lastBucketTimeSec;
      for (const cell of bucket.cells) {
        if (cell.gex === 0) continue;
        const yMid = getStrikeY(cell.strike);
        if (yMid === null) continue;

        const intensity = computeHybridIntensity(
          Math.abs(cell.gex),
          bucketMax,
          dayP50AbsGex,
          dayP90AbsGex,
        );
        const halfH = 0.9 + (maxHalf - 0.9) * Math.pow(intensity, 0.88);

        const positive = cell.gex > 0;
        const key = `${cell.strike}:${positive ? 1 : 0}`;
        let track = nodesByTrack.get(key);
        if (!track) {
          track = { strike: cell.strike, positive, yMid, nodes: [] };
          nodesByTrack.set(key, track);
        }
        track.nodes.push({
          timeSec: startSec,
          durationSec: durSec,
          xLeft,
          xCenter,
          xRight,
          w: colW,
          intensity,
          halfH,
          gex: cell.gex,
          isLastBucket,
        });
      }
    };

    for (let bi = startBucketIdx; bi < buckets.length; bi++) {
      const bucket = buckets[bi]!;
      if (bucket.timeSec > maxVisTimeSec) break;
      processBucket(bucket);
    }

    if (hoveredBucketTimeSec !== null && !activeBucket) {
      const hi = lowerBoundBuckets(buckets, hoveredBucketTimeSec);
      const cand = buckets[hi] ?? (hi > 0 ? buckets[hi - 1] : undefined);
      if (cand && hoveredBucketTimeSec >= cand.timeSec && hoveredBucketTimeSec < cand.timeSec + (cand.durationSec ?? 300)) {
        activeBucket = cand;
      }
    }

    const nextRibbons: RibbonRun[] = [];
    for (const track of nodesByTrack.values()) {
      const sorted = track.nodes;
      if (sorted.length === 0) continue;

      // Split into contiguous runs when gap exceeds the interval duration
      let runStart = 0;
      for (let i = 1; i <= sorted.length; i++) {
        const isSplit =
          i === sorted.length ||
          sorted[i]!.timeSec - sorted[i - 1]!.timeSec >
            Math.max(sorted[i - 1]!.durationSec, sorted[i]!.durationSec) + 5;
        if (!isSplit) continue;

        const slice = sorted.slice(runStart, i);
        runStart = i;

        // 1-pass 3-point temporal smoothing so thickness and luminance glide seamlessly
        if (slice.length >= 2) {
          const origHalf = slice.map((n) => n.halfH);
          const origInt = slice.map((n) => n.intensity);
          for (let j = 0; j < slice.length; j++) {
            if (j === 0) {
              slice[j]!.halfH = 0.75 * origHalf[0]! + 0.25 * origHalf[1]!;
              slice[j]!.intensity = 0.75 * origInt[0]! + 0.25 * origInt[1]!;
            } else if (j === slice.length - 1) {
              slice[j]!.halfH = 0.75 * origHalf[j]! + 0.25 * origHalf[j - 1]!;
              slice[j]!.intensity = 0.75 * origInt[j]! + 0.25 * origInt[j - 1]!;
            } else {
              slice[j]!.halfH =
                0.2 * origHalf[j - 1]! + 0.6 * origHalf[j]! + 0.2 * origHalf[j + 1]!;
              slice[j]!.intensity =
                0.2 * origInt[j - 1]! + 0.6 * origInt[j]! + 0.2 * origInt[j + 1]!;
            }
          }
        }

        let peakIntensity = 0;
        for (const n of slice) {
          if (n.intensity > peakIntensity) peakIntensity = n.intensity;
        }
        nextRibbons.push({
          strike: track.strike,
          positive: track.positive,
          yMid: track.yMid,
          peakIntensity,
          nodes: slice,
        });
      }
    }

    // Draw stronger gamma walls on top of weaker ribbons
    nextRibbons.sort((a, b) => a.peakIntensity - b.peakIntensity);

    // Top wall callouts for active/hovered bucket (fallback to latest bucket)
    const calloutBucket = showCallouts ? activeBucket ?? buckets[buckets.length - 1] ?? null : null;
    const nextCallouts: WallCallout[] = [];
    if (calloutBucket && calloutBucket.cells.length > 0) {
      let calloutBucketMax = dayP50AbsGex * 0.5;
      for (const cell of calloutBucket.cells) {
        const a = Math.abs(cell.gex);
        if (a > calloutBucketMax) calloutBucketMax = a;
      }
      const minThreshold = calloutBucketMax * 0.2;
      const posTop = calloutBucket.cells
        .filter((c) => c.gex >= minThreshold)
        .sort((a, b) => b.gex - a.gex)
        .slice(0, 3);
      const negTop = calloutBucket.cells
        .filter((c) => c.gex <= -minThreshold)
        .sort((a, b) => a.gex - b.gex)
        .slice(0, 3);

      const candidates: WallCallout[] = [];
      for (const c of [...posTop, ...negTop]) {
        const y = this.series.priceToCoordinate(c.strike);
        if (y === null || !Number.isFinite(y)) continue;
        candidates.push({
          y,
          label: showCalloutDiff
            ? `${c.strike} ${formatCompactGex(c.gex)} | 5m:${formatCompactDelta(c.diff5m)} 1h:${formatCompactDelta(c.diff1h)}`
            : `${c.strike} ${formatCompactGex(c.gex)}`,
          positive: c.gex > 0,
          absGex: Math.abs(c.gex),
        });
      }
      candidates.sort((a, b) => b.absGex - a.absGex);
      for (const item of candidates) {
        if (nextCallouts.some((kept) => Math.abs(item.y - kept.y) < 17)) continue;
        nextCallouts.push(item);
      }
      nextCallouts.sort((a, b) => a.y - b.y);
    }

    this.ribbons = nextRibbons;
    this.hoveredCol = nextHovered;
    this.wallCallouts = nextCallouts;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    if (this.cachedPaneViews) return this.cachedPaneViews;
    const self = this;
    const renderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (self.ribbons.length === 0 && !self.hoveredCol && self.wallCallouts.length === 0) return;

        const opacity = self.config.opacity;
        target.useBitmapCoordinateSpace(
          ({ context, bitmapSize, horizontalPixelRatio: h, verticalPixelRatio: v }) => {
            context.save();
            context.globalCompositeOperation = 'source-over';

            for (const run of self.ribbons) {
              const nodes = run.nodes;
              if (nodes.length === 0) continue;
              const yMidPx = run.yMid * v;
              const maxSpanHalfPx = 14 * v;
              if (yMidPx + maxSpanHalfPx < 0 || yMidPx - maxSpanHalfPx > bitmapSize.height) {
                continue;
              }

              const first = nodes[0]!;
              const last = nodes[nodes.length - 1]!;
              const leftPx = first.xLeft * h;
              const rightPx = (last.xRight + 6) * h;
              if (rightPx < 0 || leftPx > bitmapSize.width) {
                continue;
              }

              const verts: RibbonVertex[] = [{ x: first.xLeft, halfH: 0, intensity: 0 }];
              for (const n of nodes) {
                verts.push({ x: n.xCenter, halfH: n.halfH, intensity: n.intensity });
              }
              if (last.isLastBucket) {
                verts.push({
                  x: last.xRight,
                  halfH: last.halfH * 0.45,
                  intensity: last.intensity * 0.9,
                });
                verts.push({
                  x: last.xRight + Math.min(3.5, last.halfH * 0.6),
                  halfH: 0,
                  intensity: 0,
                });
              } else {
                verts.push({ x: last.xRight, halfH: 0, intensity: 0 });
              }

              if (run.positive) {
                // Shell 1: outer bright-yellow luminous aura
                const g1 = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) =>
                  t <= 0
                    ? 'rgba(255, 250, 28, 0)'
                    : `rgba(255, 250, 28, ${Math.min(0.42, opacity * (0.08 + 0.24 * t)).toFixed(3)})`,
                );
                if (g1) {
                  traceRibbonPath(context, verts, yMidPx, h, v, 1.5);
                  context.fillStyle = g1;
                  context.fill();
                }

                // Shell 2: main vivid lemon-yellow fluid ribbon (zero orange/amber tint)
                const g2 = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) => {
                  if (t <= 0) return 'rgba(255, 244, 0, 0)';
                  const gCh = lerp(244, 238, t);
                  const a = Math.min(0.92, opacity * (0.34 + 0.48 * t));
                  return `rgba(255, ${gCh}, 0, ${a.toFixed(3)})`;
                });
                if (g2) {
                  traceRibbonPath(context, verts, yMidPx, h, v, 0.95);
                  context.fillStyle = g2;
                  context.fill();
                }

                // Shell 3: saturated bright-yellow inner core
                const g3 = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) =>
                  t <= 0
                    ? 'rgba(255, 235, 0, 0)'
                    : `rgba(255, 235, 0, ${Math.min(0.98, opacity * (0.55 + 0.4 * t)).toFixed(3)})`,
                );
                if (g3) {
                  traceRibbonPath(context, verts, yMidPx, h, v, 0.42);
                  context.fillStyle = g3;
                  context.fill();
                }

                if (run.peakIntensity >= 0.62) {
                  const spineGrad = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) =>
                    t < 0.45
                      ? 'rgba(255, 252, 130, 0)'
                      : `rgba(255, 252, 130, ${Math.min(0.85, opacity * 0.65 * t).toFixed(3)})`,
                  );
                  if (spineGrad) {
                    context.beginPath();
                    context.moveTo(verts[0]!.x * h, yMidPx);
                    context.lineTo(verts[verts.length - 1]!.x * h, yMidPx);
                    context.strokeStyle = spineGrad;
                    context.lineWidth = Math.max(1, Math.round(v));
                    context.stroke();
                  }
                }
              } else {
                // Shell 1: outer purple luminous aura
                const g1 = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) =>
                  t <= 0
                    ? 'rgba(192, 132, 252, 0)'
                    : `rgba(192, 132, 252, ${Math.min(0.38, opacity * (0.07 + 0.22 * t)).toFixed(3)})`,
                );
                if (g1) {
                  traceRibbonPath(context, verts, yMidPx, h, v, 1.5);
                  context.fillStyle = g1;
                  context.fill();
                }

                // Shell 2: main vivid purple fluid ribbon
                const g2 = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) => {
                  if (t <= 0) return 'rgba(168, 85, 247, 0)';
                  const rCh = lerp(168, 147, t);
                  const gCh = lerp(85, 51, t);
                  const bCh = lerp(247, 234, t);
                  const a = Math.min(0.88, opacity * (0.28 + 0.46 * t));
                  return `rgba(${rCh}, ${gCh}, ${bCh}, ${a.toFixed(3)})`;
                });
                if (g2) {
                  traceRibbonPath(context, verts, yMidPx, h, v, 0.95);
                  context.fillStyle = g2;
                  context.fill();
                }

                // Shell 3: vivid deep purple core
                const g3 = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) =>
                  t <= 0
                    ? 'rgba(126, 34, 206, 0)'
                    : `rgba(126, 34, 206, ${Math.min(0.95, opacity * (0.48 + 0.42 * t)).toFixed(3)})`,
                );
                if (g3) {
                  traceRibbonPath(context, verts, yMidPx, h, v, 0.42);
                  context.fillStyle = g3;
                  context.fill();
                }

                if (run.peakIntensity >= 0.62) {
                  const spineGrad = buildHorizontalRibbonGradient(context, verts, yMidPx, h, (t) =>
                    t < 0.45
                      ? 'rgba(233, 213, 255, 0)'
                      : `rgba(233, 213, 255, ${Math.min(0.75, opacity * 0.55 * t).toFixed(3)})`,
                  );
                  if (spineGrad) {
                    context.beginPath();
                    context.moveTo(verts[0]!.x * h, yMidPx);
                    context.lineTo(verts[verts.length - 1]!.x * h, yMidPx);
                    context.strokeStyle = spineGrad;
                    context.lineWidth = Math.max(1, Math.round(v));
                    context.stroke();
                  }
                }
              }
            }

            if (self.hoveredCol) {
              const hx = Math.round(self.hoveredCol.x * h);
              const hw = Math.max(1, Math.round(self.hoveredCol.w * h));
              context.fillStyle = 'rgba(41, 98, 255, 0.045)';
              context.fillRect(hx, 0, hw, bitmapSize.height);
              context.strokeStyle = 'rgba(41, 98, 255, 0.18)';
              context.lineWidth = Math.max(1, Math.round(h));
              context.beginPath();
              context.moveTo(hx + 0.5, 0);
              context.lineTo(hx + 0.5, bitmapSize.height);
              context.moveTo(hx + hw - 0.5, 0);
              context.lineTo(hx + hw - 0.5, bitmapSize.height);
              context.stroke();
            }

            context.restore();
          },
        );

        if (self.wallCallouts.length > 0) {
          target.useMediaCoordinateSpace(({ context, mediaSize }) => {
            context.save();
            context.font =
              "600 10px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', 'Segoe UI', sans-serif";
            context.textAlign = 'right';
            context.textBaseline = 'middle';

            const rightX = mediaSize.width - 8;
            for (const w of self.wallCallouts) {
              if (w.y < 14 || w.y > mediaSize.height - 14) continue;
              const textW = context.measureText(w.label).width;
              const pillW = textW + 10;
              const pillH = 16;
              const pillX = rightX - pillW;
              const pillY = w.y - pillH * 0.5;

              context.fillStyle = w.positive ? '#fff200' : '#9333ea';
              context.strokeStyle = w.positive ? '#d9c500' : '#7e22ce';
              context.lineWidth = 1;
              context.beginPath();
              if (typeof context.roundRect === 'function') {
                context.roundRect(pillX, pillY, pillW, pillH, 3);
              } else {
                const r = 3;
                context.moveTo(pillX + r, pillY);
                context.arcTo(pillX + pillW, pillY, pillX + pillW, pillY + pillH, r);
                context.arcTo(pillX + pillW, pillY + pillH, pillX, pillY + pillH, r);
                context.arcTo(pillX, pillY + pillH, pillX, pillY, r);
                context.arcTo(pillX, pillY, pillX + pillW, pillY, r);
                context.closePath();
              }
              context.fill();
              context.stroke();

              context.fillStyle = w.positive ? '#131722' : '#ffffff';
              context.fillText(w.label, rightX - 5, w.y + 0.5);
            }
            context.restore();
          });
        }
      },
    };

    this.cachedPaneViews = [
      {
        zOrder: (): PrimitivePaneViewZOrder => 'bottom',
        renderer: () => renderer,
      },
    ];
    return this.cachedPaneViews;
  }
}

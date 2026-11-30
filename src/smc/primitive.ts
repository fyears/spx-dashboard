import type {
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
import type {
  SmcEqualHL,
  SmcFvg,
  SmcLabelSize,
  SmcLineStyle,
  SmcMtfLevel,
  SmcOrderBlock,
  SmcPremiumDiscount,
  SmcResult,
  SmcStrongWeakLine,
  SmcStructureLine,
  SmcSwingPoint,
} from './types.ts';

function hexToRgba(hex: string, alpha: number): string {
  const clean = hex.trim().replace('#', '');
  if (clean.length === 3) {
    const r = parseInt(clean[0]! + clean[0]!, 16);
    const g = parseInt(clean[1]! + clean[1]!, 16);
    const b = parseInt(clean[2]! + clean[2]!, 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  } else if (clean.length >= 6) {
    const r = parseInt(clean.slice(0, 2), 16);
    const g = parseInt(clean.slice(2, 4), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    }
  }
  return hex;
}

function fontForSize(size: SmcLabelSize, bold = true): string {
  const px = size === 'Tiny' ? 9.5 : size === 'Small' ? 10.5 : 12;
  const weight = bold ? '600' : '500';
  return `${weight} ${px}px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', 'Segoe UI', sans-serif`;
}

function setDashForStyle(
  ctx: CanvasRenderingContext2D,
  style: SmcLineStyle,
  h: number,
): void {
  if (style === 'dashed') {
    ctx.setLineDash([Math.round(5 * h), Math.round(4 * h)]);
  } else if (style === 'dotted') {
    ctx.setLineDash([Math.round(2 * h), Math.round(3 * h)]);
  } else {
    ctx.setLineDash([]);
  }
}

interface PosBox {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  fill: string;
  border: string | null;
  extendRight?: boolean;
}

interface PosFvg {
  x1: number;
  x2: number;
  yTop: number;
  yMid: number;
  yBtm: number;
  fill: string;
  border: string;
}

interface PosLineLabel {
  x1: number;
  x2: number;
  y1: number;
  y2: number;
  color: string;
  style: SmcLineStyle;
  label: string;
  labelX: number;
  labelY: number;
  labelAlign: CanvasTextAlign;
  labelBaseline: CanvasTextBaseline;
  font: string;
}

interface PosPointLabel {
  x: number;
  y: number;
  color: string;
  label: string;
  baseline: CanvasTextBaseline;
  font: string;
}

export class SmcPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;

  private result: SmcResult | null = null;
  private barCount = 0;

  private posBoxes: PosBox[] = [];
  private posFvgs: PosFvg[] = [];
  private posLines: PosLineLabel[] = [];
  private posPoints: PosPointLabel[] = [];
  private posZoneLabels: PosPointLabel[] = [];

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.series = param.series;
    this.requestUpdateFn = param.requestUpdate;
    this.updateAllViews();
    this.requestUpdateFn();
  }

  detached(): void {
    this.chart = null;
    this.series = null;
    this.requestUpdateFn = null;
  }

  setData(result: SmcResult | null, barCount: number): void {
    this.result = result;
    this.barCount = barCount;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  clear(): void {
    this.result = null;
    this.barCount = 0;
    this.posBoxes = [];
    this.posFvgs = [];
    this.posLines = [];
    this.posPoints = [];
    this.posZoneLabels = [];
    this.requestUpdateFn?.();
  }

  private indexToX(idx: number): number | null {
    if (!this.chart || this.barCount === 0) return null;
    const ts = this.chart.timeScale();
    const direct = ts.logicalToCoordinate(idx as Logical);
    if (direct !== null && Number.isFinite(direct)) return direct;

    const barSpacing = ts.options().barSpacing ?? 6;
    const lastIdx = this.barCount - 1;
    const lastX = ts.logicalToCoordinate(lastIdx as Logical);
    if (lastX !== null && Number.isFinite(lastX)) {
      return lastX + (idx - lastIdx) * barSpacing;
    }

    const firstX = ts.logicalToCoordinate(0 as Logical);
    if (firstX !== null && Number.isFinite(firstX)) {
      return firstX + idx * barSpacing;
    }
    return null;
  }

  private priceToY(price: number): number | null {
    if (!this.series) return null;
    const y = this.series.priceToCoordinate(price);
    return y !== null && Number.isFinite(y) ? y : null;
  }

  updateAllViews(): void {
    this.posBoxes = [];
    this.posFvgs = [];
    this.posLines = [];
    this.posPoints = [];
    this.posZoneLabels = [];

    if (!this.chart || !this.series || !this.result || this.barCount === 0) {
      return;
    }

    const res = this.result;

    // 1. Premium / Discount / Equilibrium Zones
    if (res.premiumDiscount) {
      const pd: SmcPremiumDiscount = res.premiumDiscount;
      const x1 = this.indexToX(pd.startIndex);
      const x2 = this.indexToX(pd.endIndex);
      if (x1 !== null && x2 !== null && x2 > x1) {
        const yPremTop = this.priceToY(pd.premiumTop);
        const yPremBtm = this.priceToY(pd.premiumBottom);
        const yEqTop = this.priceToY(pd.eqTop);
        const yEqBtm = this.priceToY(pd.eqBottom);
        const yEqMid = this.priceToY(pd.eqMid);
        const yDiscTop = this.priceToY(pd.discountTop);
        const yDiscBtm = this.priceToY(pd.discountBottom);

        if (yPremTop !== null && yPremBtm !== null) {
          this.posBoxes.push({
            x1,
            x2,
            y1: yPremTop,
            y2: yPremBtm,
            fill: hexToRgba(pd.premiumColor, 0.2),
            border: null,
          });
          this.posZoneLabels.push({
            x: (x1 + x2) * 0.5,
            y: yPremTop - 3,
            color: pd.premiumColor,
            label: 'Premium',
            baseline: 'bottom',
            font: fontForSize('Small', true),
          });
        }

        if (yEqTop !== null && yEqBtm !== null && yEqMid !== null) {
          this.posBoxes.push({
            x1,
            x2,
            y1: yEqTop,
            y2: yEqBtm,
            fill: hexToRgba('#787b86', 0.2),
            border: null,
          });
          this.posZoneLabels.push({
            x: x2 + 4,
            y: yEqMid,
            color: pd.eqColor,
            label: 'Equilibrium',
            baseline: 'middle',
            font: fontForSize('Small', true),
          });
        }

        if (yDiscTop !== null && yDiscBtm !== null) {
          this.posBoxes.push({
            x1,
            x2,
            y1: yDiscTop,
            y2: yDiscBtm,
            fill: hexToRgba(pd.discountColor, 0.2),
            border: null,
          });
          this.posZoneLabels.push({
            x: (x1 + x2) * 0.5,
            y: yDiscBtm + 3,
            color: pd.discountColor,
            label: 'Discount',
            baseline: 'top',
            font: fontForSize('Small', true),
          });
        }
      }
    }

    // 2. Order Blocks
    for (const ob of res.orderBlocks) {
      this.pushOrderBlock(ob);
    }

    // 3. Fair Value Gaps
    for (const fvg of res.fvgs) {
      this.pushFvg(fvg);
    }

    // 4. Structures (BOS / CHoCH)
    for (const st of res.structures) {
      this.pushStructureLine(st);
    }

    // 5. Swing Points (HH / LH / HL / LL)
    for (const sp of res.swingPoints) {
      this.pushSwingPoint(sp);
    }

    // 6. Strong / Weak High & Low
    for (const sw of res.strongWeakLines) {
      this.pushStrongWeakLine(sw);
    }

    // 7. EQH / EQL
    for (const eq of res.equalHLs) {
      this.pushEqualHL(eq);
    }

    // 8. MTF Highs & Lows (PDH/PDL, PWH/PWL, PMH/PML)
    for (const mtf of res.mtfLevels) {
      this.pushMtfLevel(mtf);
    }
  }

  private pushOrderBlock(ob: SmcOrderBlock): void {
    const x1 = this.indexToX(ob.startIndex);
    const x2 = this.indexToX(ob.endIndex);
    const y1 = this.priceToY(ob.top);
    const y2 = this.priceToY(ob.bottom);
    if (x1 === null || x2 === null || y1 === null || y2 === null) return;

    this.posBoxes.push({
      x1,
      x2: Math.max(x1 + 4, x2),
      y1,
      y2,
      fill: hexToRgba(ob.fillColor, 0.2),
      border: hexToRgba(ob.borderColor, 0.45),
      extendRight: !ob.mitigated,
    });
  }

  private pushFvg(fvg: SmcFvg): void {
    const x1 = this.indexToX(fvg.startIndex);
    const x2 = this.indexToX(fvg.endIndex);
    const yTop = this.priceToY(fvg.top);
    const yMid = this.priceToY(fvg.mid);
    const yBtm = this.priceToY(fvg.bottom);
    if (x1 === null || x2 === null || yTop === null || yMid === null || yBtm === null) return;

    this.posFvgs.push({
      x1,
      x2: Math.max(x1 + 4, x2),
      yTop,
      yMid,
      yBtm,
      fill: hexToRgba(fvg.color, 0.3),
      border: hexToRgba(fvg.color, 0.55),
    });
  }

  private pushStructureLine(st: SmcStructureLine): void {
    const x1 = this.indexToX(st.startIndex);
    const x2 = this.indexToX(st.endIndex);
    const y = this.priceToY(st.price);
    if (x1 === null || x2 === null || y === null) return;

    this.posLines.push({
      x1,
      x2,
      y1: y,
      y2: y,
      color: st.color,
      style: st.dashed ? 'dashed' : 'solid',
      label: st.label,
      labelX: (x1 + x2) * 0.5,
      labelY: st.direction === 'bull' ? y - 3 : y + 3,
      labelAlign: 'center',
      labelBaseline: st.direction === 'bull' ? 'bottom' : 'top',
      font: fontForSize(st.size, true),
    });
  }

  private pushSwingPoint(sp: SmcSwingPoint): void {
    const x = this.indexToX(sp.index);
    const y = this.priceToY(sp.price);
    if (x === null || y === null) return;

    this.posPoints.push({
      x,
      y: sp.direction === 'high' ? y - 4 : y + 4,
      color: sp.color,
      label: sp.label,
      baseline: sp.direction === 'high' ? 'bottom' : 'top',
      font: fontForSize('Small', true),
    });
  }

  private pushStrongWeakLine(sw: SmcStrongWeakLine): void {
    const x1 = this.indexToX(sw.startIndex);
    const x2 = this.indexToX(sw.endIndex);
    const y = this.priceToY(sw.price);
    if (x1 === null || x2 === null || y === null) return;

    this.posLines.push({
      x1,
      x2,
      y1: y,
      y2: y,
      color: sw.color,
      style: 'solid',
      label: sw.label,
      labelX: x2,
      labelY: sw.direction === 'high' ? y - 3 : y + 3,
      labelAlign: 'right',
      labelBaseline: sw.direction === 'high' ? 'bottom' : 'top',
      font: fontForSize('Tiny', true),
    });
  }

  private pushEqualHL(eq: SmcEqualHL): void {
    const x1 = this.indexToX(eq.startIndex);
    const x2 = this.indexToX(eq.endIndex);
    const y1 = this.priceToY(eq.startPrice);
    const y2 = this.priceToY(eq.endPrice);
    if (x1 === null || x2 === null || y1 === null || y2 === null) return;

    const isHigh = eq.label === 'EQH';
    this.posLines.push({
      x1,
      x2,
      y1,
      y2,
      color: eq.color,
      style: 'dotted',
      label: eq.label,
      labelX: (x1 + x2) * 0.5,
      labelY: isHigh ? y2 - 3 : y2 + 3,
      labelAlign: 'center',
      labelBaseline: isHigh ? 'bottom' : 'top',
      font: fontForSize(eq.size, true),
    });
  }

  private pushMtfLevel(mtf: SmcMtfLevel): void {
    const x1 = this.indexToX(mtf.startIndex);
    const x2 = this.indexToX(mtf.endIndex);
    const y = this.priceToY(mtf.price);
    if (x1 === null || x2 === null || y === null) return;

    this.posLines.push({
      x1,
      x2,
      y1: y,
      y2: y,
      color: mtf.color,
      style: mtf.style,
      label: mtf.label,
      labelX: x2 + 4,
      labelY: y,
      labelAlign: 'left',
      labelBaseline: 'middle',
      font: fontForSize('Small', true),
    });
  }

  paneViews(): readonly IPrimitivePaneView[] {
    const self = this;

    // 1. Background layer: Zones, Order Blocks, Fair Value Gaps
    const bgRenderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (self.posBoxes.length === 0 && self.posFvgs.length === 0) return;

        target.useBitmapCoordinateSpace(({ context, bitmapSize, horizontalPixelRatio: h, verticalPixelRatio: v }) => {
          context.save();

          for (const box of self.posBoxes) {
            const rawRight = box.extendRight ? bitmapSize.width : Math.round(box.x2 * h);
            const left = Math.max(-2, Math.round(box.x1 * h));
            const right = Math.min(bitmapSize.width + 2, rawRight);
            if (right <= left) continue;

            const top = Math.round(Math.min(box.y1, box.y2) * v);
            const bottom = Math.round(Math.max(box.y1, box.y2) * v);
            const height = Math.max(2, bottom - top);
            if (top > bitmapSize.height || top + height < 0) continue;

            context.fillStyle = box.fill;
            context.fillRect(left, top, right - left, height);

            if (box.border) {
              context.strokeStyle = box.border;
              context.lineWidth = Math.max(1, Math.round(v));
              context.strokeRect(left + 0.5, top + 0.5, Math.max(1, right - left - 1), Math.max(1, height - 1));
            }
          }

          for (const fvg of self.posFvgs) {
            const left = Math.max(-2, Math.round(fvg.x1 * h));
            const right = Math.min(bitmapSize.width + 2, Math.round(fvg.x2 * h));
            if (right <= left) continue;

            const top = Math.round(Math.min(fvg.yTop, fvg.yBtm) * v);
            const bottom = Math.round(Math.max(fvg.yTop, fvg.yBtm) * v);
            const mid = Math.round(fvg.yMid * v);
            const height = Math.max(2, bottom - top);
            if (top > bitmapSize.height || top + height < 0) continue;

            // Upper & lower FVG half-boxes (matching LuxAlgo dual-box FVG design)
            context.fillStyle = fvg.fill;
            context.fillRect(left, top, right - left, height);

            context.strokeStyle = fvg.border;
            context.lineWidth = Math.max(1, Math.round(v));
            context.strokeRect(left + 0.5, top + 0.5, Math.max(1, right - left - 1), Math.max(1, height - 1));

            if (mid > top + 1 && mid < bottom - 1) {
              context.beginPath();
              context.moveTo(left, mid + 0.5);
              context.lineTo(right, mid + 0.5);
              context.stroke();
            }
          }

          context.restore();
        });
      },
    };

    // 2. Foreground layer: Structure lines, Swing points, Strong/Weak HL, EQH/EQL, MTF lines & labels
    const fgRenderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (
          self.posLines.length === 0 &&
          self.posPoints.length === 0 &&
          self.posZoneLabels.length === 0
        ) {
          return;
        }

        target.useBitmapCoordinateSpace(({ context, bitmapSize, horizontalPixelRatio: h, verticalPixelRatio: v }) => {
          if (self.posLines.length === 0) return;
          context.save();
          for (const ln of self.posLines) {
            const x1 = Math.round(ln.x1 * h);
            const x2 = Math.round(ln.x2 * h);
            if (Math.max(x1, x2) < 0 || Math.min(x1, x2) > bitmapSize.width) continue;
            const y1 = Math.round(ln.y1 * v) + 0.5;
            const y2 = Math.round(ln.y2 * v) + 0.5;
            if (Math.max(y1, y2) < -20 || Math.min(y1, y2) > bitmapSize.height + 20) continue;

            context.strokeStyle = ln.color;
            context.lineWidth = Math.max(1, Math.round(v));
            setDashForStyle(context, ln.style, h);
            context.beginPath();
            context.moveTo(x1, y1);
            context.lineTo(x2, y2);
            context.stroke();
          }
          context.restore();
        });

        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          context.save();

          for (const ln of self.posLines) {
            if (
              ln.labelX < -80 ||
              ln.labelX > mediaSize.width + 80 ||
              ln.labelY < -20 ||
              ln.labelY > mediaSize.height + 20
            ) {
              continue;
            }
            context.font = ln.font;
            context.textAlign = ln.labelAlign;
            context.textBaseline = ln.labelBaseline;
            context.fillStyle = ln.color;
            context.fillText(ln.label, ln.labelX, ln.labelY);
          }

          for (const pt of self.posPoints) {
            if (
              pt.x < -40 ||
              pt.x > mediaSize.width + 40 ||
              pt.y < -20 ||
              pt.y > mediaSize.height + 20
            ) {
              continue;
            }
            context.font = pt.font;
            context.textAlign = 'center';
            context.textBaseline = pt.baseline;
            context.fillStyle = pt.color;
            context.fillText(pt.label, pt.x, pt.y);
          }

          for (const zl of self.posZoneLabels) {
            if (
              zl.x < -80 ||
              zl.x > mediaSize.width + 80 ||
              zl.y < -20 ||
              zl.y > mediaSize.height + 20
            ) {
              continue;
            }
            context.font = zl.font;
            context.textAlign = zl.baseline === 'middle' ? 'left' : 'center';
            context.textBaseline = zl.baseline;
            context.fillStyle = zl.color;
            context.fillText(zl.label, zl.x, zl.y);
          }

          context.restore();
        });
      },
    };

    return [
      {
        zOrder: (): PrimitivePaneViewZOrder => 'bottom',
        renderer: () => bgRenderer,
      },
      {
        zOrder: (): PrimitivePaneViewZOrder => 'normal',
        renderer: () => fgRenderer,
      },
    ];
  }
}

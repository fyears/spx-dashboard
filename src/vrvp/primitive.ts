import type {
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesApi,
  ISeriesPrimitive,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  SeriesType,
  Time,
} from 'lightweight-charts';
import { DEFAULT_VRVP_OPTIONS } from './types.ts';
import type { VrvpOptions, VrvpResult } from './types.ts';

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

interface PosBar {
  yTop: number;
  yBtm: number;
  upRatio: number;
  downRatio: number;
  totalRatio: number;
  inValueArea: boolean;
}

export class VrvpPrimitive implements ISeriesPrimitive<Time> {
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;

  private result: VrvpResult | null = null;
  private options: VrvpOptions = { ...DEFAULT_VRVP_OPTIONS };

  private posBars: PosBar[] = [];
  private pocY: number | null = null;
  private vahY: number | null = null;
  private valY: number | null = null;

  attached(param: SeriesAttachedParameter<Time>): void {
    this.series = param.series;
    this.requestUpdateFn = param.requestUpdate;
    this.updateAllViews();
    this.requestUpdateFn();
  }

  detached(): void {
    this.series = null;
    this.requestUpdateFn = null;
  }

  setData(result: VrvpResult | null, options: VrvpOptions): void {
    this.result = result;
    this.options = { ...options };
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  clear(): void {
    this.result = null;
    this.posBars = [];
    this.pocY = null;
    this.vahY = null;
    this.valY = null;
    this.requestUpdateFn?.();
  }

  private priceToY(price: number): number | null {
    if (!this.series || !Number.isFinite(price)) return null;
    const coord = this.series.priceToCoordinate(price);
    if (coord === null || !Number.isFinite(coord)) return null;
    return coord as number;
  }

  updateAllViews(): void {
    this.posBars = [];
    this.pocY = null;
    this.vahY = null;
    this.valY = null;

    if (!this.result || !this.options.enabled || !this.series) return;

    const { rows, maxRowVol, pocPrice, vahPrice, valPrice } = this.result;
    if (maxRowVol <= 0 || rows.length === 0) return;

    for (const row of rows) {
      if (row.totalVol <= 0) continue;
      const y1 = this.priceToY(row.high);
      const y2 = this.priceToY(row.low);
      if (y1 === null || y2 === null) continue;
      this.posBars.push({
        yTop: Math.min(y1, y2),
        yBtm: Math.max(y1, y2),
        upRatio: row.upVol / maxRowVol,
        downRatio: row.downVol / maxRowVol,
        totalRatio: row.totalVol / maxRowVol,
        inValueArea: row.inValueArea,
      });
    }

    this.pocY = this.priceToY(pocPrice);
    this.vahY = this.priceToY(vahPrice);
    this.valY = this.priceToY(valPrice);
  }

  paneViews(): readonly IPrimitivePaneView[] {
    const self = this;

    const bgRenderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (self.posBars.length === 0 || !self.options.enabled) return;

        target.useBitmapCoordinateSpace(
          ({ context, bitmapSize, horizontalPixelRatio: h, verticalPixelRatio: v }) => {
            context.save();
            const maxBarWidth = Math.max(4, Math.round(bitmapSize.width * (self.options.widthPercent / 100)));
            const isRight = self.options.placement === 'right';
            const gapPx = Math.max(1, Math.round(v));

            for (const bar of self.posBars) {
              const rawTop = Math.round(bar.yTop * v);
              const rawBtm = Math.round(bar.yBtm * v);
              const rawH = rawBtm - rawTop;
              const barH = rawH >= 3 ? rawH - gapPx : Math.max(1, rawH);
              const top = rawTop;
              if (top > bitmapSize.height || top + barH < 0) continue;

              const alpha = bar.inValueArea ? self.options.opacity : self.options.opacity * 0.42;

              if (self.options.volumeMode === 'total') {
                const w = Math.max(Math.round(h), Math.round(bar.totalRatio * maxBarWidth));
                const x = isRight ? bitmapSize.width - w : 0;
                context.fillStyle = hexToRgba(self.options.totalColor, alpha);
                context.fillRect(x, top, w, barH);
              } else {
                const totalW = Math.max(Math.round(h), Math.round(bar.totalRatio * maxBarWidth));
                const upW = Math.round((bar.upRatio / Math.max(1e-12, bar.totalRatio)) * totalW);
                const downW = Math.max(0, totalW - upW);

                if (isRight) {
                  // Anchor from right edge inward: up volume at outer right, down volume stacked to its left
                  if (upW > 0) {
                    context.fillStyle = hexToRgba(self.options.upColor, alpha);
                    context.fillRect(bitmapSize.width - upW, top, upW, barH);
                  }
                  if (downW > 0) {
                    context.fillStyle = hexToRgba(self.options.downColor, alpha);
                    context.fillRect(bitmapSize.width - upW - downW, top, downW, barH);
                  }
                } else {
                  if (upW > 0) {
                    context.fillStyle = hexToRgba(self.options.upColor, alpha);
                    context.fillRect(0, top, upW, barH);
                  }
                  if (downW > 0) {
                    context.fillStyle = hexToRgba(self.options.downColor, alpha);
                    context.fillRect(upW, top, downW, barH);
                  }
                }
              }
            }

            context.restore();
          },
        );
      },
    };

    const fgRenderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (!self.result || !self.options.enabled) return;
        const { showPoc, showVaLines, showLabels } = self.options;
        if (!showPoc && !showVaLines) return;

        target.useBitmapCoordinateSpace(
          ({ context, bitmapSize, horizontalPixelRatio: h, verticalPixelRatio: v }) => {
            context.save();
            const isRight = self.options.placement === 'right';
            const padX = Math.round(6 * h);
            const minLabelGap = Math.round(16 * v);

            const drawLineAndBadge = (
              cssY: number | null,
              color: string,
              dashed: boolean,
              labelText: string,
              skipLabel = false,
            ) => {
              if (cssY === null) return;
              const y = Math.round(cssY * v) + 0.5;
              if (y < -4 || y > bitmapSize.height + 4) return;

              context.save();
              context.strokeStyle = hexToRgba(color, dashed ? 0.72 : 0.92);
              context.lineWidth = Math.max(1, Math.round((dashed ? 1.1 : 1.5) * v));
              if (dashed) {
                context.setLineDash([Math.round(5 * h), Math.round(4 * h)]);
              } else {
                context.setLineDash([]);
              }
              context.beginPath();
              context.moveTo(0, y);
              context.lineTo(bitmapSize.width, y);
              context.stroke();
              context.restore();

              if (showLabels && !skipLabel) {
                const fontSize = Math.round(10 * v);
                context.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', 'Segoe UI', sans-serif`;
                const textW = context.measureText(labelText).width;
                const boxPadX = Math.round(5 * h);
                const boxW = textW + boxPadX * 2;
                const boxH = Math.round(14 * v);
                const boxX = isRight ? bitmapSize.width - boxW - padX : padX;
                const boxY = Math.max(2, Math.min(bitmapSize.height - boxH - 2, Math.round(y - boxH * 0.5)));

                context.fillStyle = hexToRgba(color, 0.9);
                context.fillRect(boxX, boxY, boxW, boxH);
                context.fillStyle = '#ffffff';
                context.textAlign = 'left';
                context.textBaseline = 'middle';
                context.fillText(labelText, boxX + boxPadX, boxY + boxH * 0.5 + 0.5);
              }
            };

            const pocPxY = self.pocY !== null ? self.pocY * v : null;
            const vahPxY = self.vahY !== null ? self.vahY * v : null;
            const valPxY = self.valY !== null ? self.valY * v : null;

            if (showVaLines) {
              const skipVah =
                showPoc && pocPxY !== null && vahPxY !== null && Math.abs(vahPxY - pocPxY) < minLabelGap;
              const skipVal =
                showPoc && pocPxY !== null && valPxY !== null && Math.abs(valPxY - pocPxY) < minLabelGap;
              drawLineAndBadge(
                self.vahY,
                self.options.vahColor,
                true,
                `VAH ${self.result!.vahPrice.toFixed(2)}`,
                skipVah,
              );
              drawLineAndBadge(
                self.valY,
                self.options.valColor,
                true,
                `VAL ${self.result!.valPrice.toFixed(2)}`,
                skipVal,
              );
            }

            if (showPoc) {
              drawLineAndBadge(
                self.pocY,
                self.options.pocColor,
                false,
                `POC ${self.result!.pocPrice.toFixed(2)}`,
              );
            }

            context.restore();
          },
        );
      },
    };

    const bgView: IPrimitivePaneView = {
      zOrder(): PrimitivePaneViewZOrder {
        return 'bottom';
      },
      renderer(): IPrimitivePaneRenderer {
        return bgRenderer;
      },
    };

    const fgView: IPrimitivePaneView = {
      zOrder(): PrimitivePaneViewZOrder {
        return 'normal';
      },
      renderer(): IPrimitivePaneRenderer {
        return fgRenderer;
      },
    };

    return [bgView, fgView];
  }
}

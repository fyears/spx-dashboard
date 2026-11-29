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

export interface RenderedLevelLine {
  price: number;
  label: string;
  color: string;
  textColor: string;
  style: 'solid' | 'dashed' | 'dotted';
  lineWidth?: number;
}

export interface DayLevelsSegment {
  date: string;
  startLogical: number;
  endLogical: number;
  isLatestDay: boolean;
  lines: RenderedLevelLine[];
}

interface PositionedLine {
  y: number;
  line: RenderedLevelLine;
}

interface PositionedSegment {
  xLeft: number;
  xRight: number;
  xDataEnd: number;
  isLatestDay: boolean;
  lines: PositionedLine[];
}

/**
 * TradingView-style ultra-clean daily horizontal key-levels primitive:
 * - Hairline solid/dashed lines scoped strictly to each trading day (including 18:00 ET overnight).
 * - For the latest trading day, compact labels sit cleanly in the right whitespace margin
 *   (vertically centered ON the line), keeping the candle body area 100% uncluttered.
 */
export class LevelsPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;
  private segments: DayLevelsSegment[] = [];
  private positioned: PositionedSegment[] = [];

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

  setSegments(segments: DayLevelsSegment[]): void {
    this.segments = segments;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  updateAllViews(): void {
    if (!this.chart || !this.series || this.segments.length === 0) {
      this.positioned = [];
      return;
    }

    const ts = this.chart.timeScale();
    const barSpacing = ts.options().barSpacing ?? 6;
    const halfBar = barSpacing * 0.5;
    const nextSegments: PositionedSegment[] = [];

    for (const seg of this.segments) {
      if (seg.lines.length === 0) continue;
      const x1 = ts.logicalToCoordinate(seg.startLogical as Logical);
      const x2 = ts.logicalToCoordinate(seg.endLogical as Logical);
      if (x1 === null && x2 === null) continue;

      const xLeft = x1 !== null ? x1 - halfBar : Number.NEGATIVE_INFINITY;
      const xDataEnd = x2 !== null ? x2 + halfBar : Number.POSITIVE_INFINITY;
      const xRight = seg.isLatestDay ? Number.POSITIVE_INFINITY : xDataEnd;

      const positionedLines: PositionedLine[] = [];
      for (const line of seg.lines) {
        const y = this.series.priceToCoordinate(line.price);
        if (y !== null && Number.isFinite(y)) {
          positionedLines.push({ y, line });
        }
      }
      if (positionedLines.length === 0) continue;
      positionedLines.sort((a, b) => a.y - b.y);
      nextSegments.push({
        xLeft,
        xRight,
        xDataEnd,
        isLatestDay: seg.isLatestDay,
        lines: positionedLines,
      });
    }

    this.positioned = nextSegments;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    const self = this;
    const renderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (self.positioned.length === 0) return;

        // 1. Crisp hairlines scoped to each trading day
        target.useBitmapCoordinateSpace(({ context, bitmapSize, horizontalPixelRatio: h, verticalPixelRatio: v }) => {
          context.save();
          for (const seg of self.positioned) {
            const leftPx = Number.isFinite(seg.xLeft)
              ? Math.max(0, Math.round(seg.xLeft * h))
              : 0;
            // For latest day, end hairline cleanly just before the right-margin label column
            const rawRight = seg.isLatestDay
              ? Number.isFinite(seg.xDataEnd)
                ? Math.min(bitmapSize.width, Math.round((seg.xDataEnd + 16) * h))
                : bitmapSize.width
              : Number.isFinite(seg.xRight)
                ? Math.min(bitmapSize.width, Math.round(seg.xRight * h))
                : bitmapSize.width;
            if (rawRight <= leftPx) continue;

            for (const item of seg.lines) {
              const yPx = Math.round(item.y * v) + 0.5;
              if (yPx < 0 || yPx > bitmapSize.height) continue;
              context.strokeStyle = item.line.color;
              context.lineWidth = Math.max(1, Math.round((item.line.lineWidth ?? 1) * v));
              if (item.line.style === 'dashed') {
                context.setLineDash([Math.round(5 * h), Math.round(4 * h)]);
              } else if (item.line.style === 'dotted') {
                context.setLineDash([Math.round(2 * h), Math.round(3 * h)]);
              } else {
                context.setLineDash([]);
              }
              context.beginPath();
              context.moveTo(leftPx, yPx);
              context.lineTo(rawRight, yPx);
              context.stroke();
            }
          }
          context.restore();
        });

        // 2. Compact labels centered vertically ON each line (TradingView right-margin placement)
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          context.save();
          context.font = "500 10px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', 'Segoe UI', sans-serif";
          context.textBaseline = 'middle';

          for (const seg of self.positioned) {
            const left = Number.isFinite(seg.xLeft) ? Math.max(0, seg.xLeft) : 0;
            const right = Number.isFinite(seg.xRight)
              ? Math.min(mediaSize.width, seg.xRight)
              : mediaSize.width;
            const visibleW = right - left;
            if (visibleW < 110) continue;

            let lastLabelY = -Infinity;

            // Latest day: place label right after dataEnd in whitespace margin (or right-aligned if tight)
            const hasMarginAfterData =
              seg.isLatestDay &&
              Number.isFinite(seg.xDataEnd) &&
              mediaSize.width - seg.xDataEnd >= 88;

            for (const item of seg.lines) {
              if (item.y < 10 || item.y > mediaSize.height - 10) continue;
              if (item.y - lastLabelY < 13) continue;
              lastLabelY = item.y;

              const text = item.line.label;
              const textW = context.measureText(text).width;

              if (hasMarginAfterData) {
                const xStart = seg.xDataEnd + 20;
                if (xStart + textW + 4 > mediaSize.width) continue;
                context.textAlign = 'left';
                context.fillStyle = 'rgba(255, 255, 255, 0.88)';
                context.fillRect(xStart - 2, item.y - 6.5, textW + 4, 13);
                context.fillStyle = item.line.textColor;
                context.fillText(text, xStart, item.y + 0.5);
              } else {
                if (textW + 12 > visibleW) continue;
                const xEnd = right - 6;
                context.textAlign = 'right';
                context.fillStyle = 'rgba(255, 255, 255, 0.88)';
                context.fillRect(xEnd - textW - 3, item.y - 6.5, textW + 6, 13);
                context.fillStyle = item.line.textColor;
                context.fillText(text, xEnd, item.y + 0.5);
              }
            }
          }
          context.restore();
        });
      },
    };

    return [
      {
        zOrder: (): PrimitivePaneViewZOrder => 'normal',
        renderer: () => renderer,
      },
    ];
  }
}

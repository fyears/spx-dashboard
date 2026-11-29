import type {
  IChartApi,
  IPrimitivePaneRenderer,
  IPrimitivePaneView,
  ISeriesPrimitive,
  Logical,
  PrimitivePaneViewZOrder,
  SeriesAttachedParameter,
  Time,
} from 'lightweight-charts';
import type { BarSource } from '../shared/types.ts';

export interface NonCashSpan {
  startLogical: number;
  endLogical: number;
  source: Exclude<BarSource, 'spx'>;
}

interface PositionedSpan {
  x1: number;
  x2: number;
  source: Exclude<BarSource, 'spx'>;
}

/**
 * Ultra-subtle non-Cash background tint (nearly invisible so TradingView white canvas stays clean).
 */
export class NonCashRegionPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private requestUpdateFn: (() => void) | null = null;
  private spans: NonCashSpan[] = [];
  private positioned: PositionedSpan[] = [];
  private visible = false;

  attached(param: SeriesAttachedParameter<Time>): void {
    this.chart = param.chart;
    this.requestUpdateFn = param.requestUpdate;
    this.updateAllViews();
    this.requestUpdateFn();
  }

  detached(): void {
    this.chart = null;
    this.requestUpdateFn = null;
  }

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  setSpans(spans: NonCashSpan[]): void {
    this.spans = spans;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  updateAllViews(): void {
    if (!this.chart || !this.visible || this.spans.length === 0) {
      this.positioned = [];
      return;
    }
    const ts = this.chart.timeScale();
    const halfBar = (ts.options().barSpacing ?? 6) * 0.5;
    const out: PositionedSpan[] = [];

    for (const s of this.spans) {
      const c1 = ts.logicalToCoordinate(s.startLogical as Logical);
      const c2 = ts.logicalToCoordinate(s.endLogical as Logical);
      if (c1 === null && c2 === null) continue;
      const x1 = c1 !== null ? c1 - halfBar : -100;
      const x2 = c2 !== null ? c2 + halfBar : 10_000;
      if (x2 > x1) {
        out.push({ x1, x2, source: s.source });
      }
    }
    this.positioned = out;
  }

  paneViews(): readonly IPrimitivePaneView[] {
    const self = this;
    const renderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (!self.visible || self.positioned.length === 0) return;
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          context.save();
          for (const span of self.positioned) {
            const left = Math.max(0, span.x1);
            const right = Math.min(mediaSize.width, span.x2);
            if (right <= left) continue;
            context.fillStyle =
              span.source === 'spy-synth'
                ? 'rgba(245, 158, 11, 0.025)'
                : 'rgba(148, 163, 184, 0.032)';
            context.fillRect(left, 0, right - left, mediaSize.height);
          }
          context.restore();
        });
      },
    };
    return [
      {
        zOrder: (): PrimitivePaneViewZOrder => 'bottom',
        renderer: () => renderer,
      },
    ];
  }
}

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
import { FLOW_PULSE_CALIBRATION, type FlowPulseEvent } from '../../shared/flowPulse/index.ts';
import type { CandleBar } from '../../shared/types.ts';
import { DEFAULT_FLOW_PULSE_OPTIONS, type FlowPulseUiOptions } from './types.ts';

interface DrawMarker {
  x: number;
  y: number;
  isCall: boolean;
  isReversal: boolean;
  icon: string;
  resonanceIcon: string;
  text: string;
  color: string;
  bgColor: string;
  alpha: number;
  collapsedOld: boolean;
}

function findBarIndexForTime(bars: readonly CandleBar[], timeSec: number): number {
  if (bars.length === 0) return -1;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const t = bars[mid]!.time;
    if (t === timeSec) return mid;
    if (t < timeSec) lo = mid + 1;
    else hi = mid - 1;
  }
  const candA = hi >= 0 ? hi : 0;
  const candB = lo < bars.length ? lo : bars.length - 1;
  return Math.abs(bars[candA]!.time - timeSec) <= Math.abs(bars[candB]!.time - timeSec)
    ? candA
    : candB;
}

export class FlowPulsePrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;

  private markers: FlowPulseEvent[] = [];
  private bars: readonly CandleBar[] = [];
  private options: FlowPulseUiOptions = { ...DEFAULT_FLOW_PULSE_OPTIONS };
  private drawList: DrawMarker[] = [];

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

  setData(
    markers: readonly FlowPulseEvent[],
    bars: readonly CandleBar[],
    options: FlowPulseUiOptions,
  ): void {
    this.markers = [...markers];
    this.bars = bars;
    this.options = { ...options };
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  clear(): void {
    this.markers = [];
    this.drawList = [];
    this.requestUpdateFn?.();
  }

  updateAllViews(): void {
    this.drawList = [];
    if (!this.chart || !this.series || !this.options.enabled) return;
    if (this.markers.length === 0 || this.bars.length === 0) return;

    const ts = this.chart.timeScale();
    const sorted = [...this.markers].sort((a, b) => a.tsMs - b.tsMs);
    const latestTsMs = sorted[sorted.length - 1]!.tsMs;

    // 15 分钟同向折叠：如果同方向在后续 15 分钟内仍有更新的脉冲，旧点自动淡出
    const collapsedOldSet = new Set<string>();
    if (this.options.collapseSameDirection) {
      for (let i = 0; i < sorted.length; i++) {
        const cur = sorted[i]!;
        for (let j = i + 1; j < sorted.length; j++) {
          const nxt = sorted[j]!;
          if (nxt.tsMs - cur.tsMs > FLOW_PULSE_CALIBRATION.SAME_DIR_COLLAPSE_WINDOW_MS) break;
          if (nxt.direction === cur.direction) {
            collapsedOldSet.add(cur.id);
            break;
          }
        }
      }
    }

    for (let i = 0; i < sorted.length; i++) {
      const ev = sorted[i]!;
      const barIdx = findBarIndexForTime(this.bars, ev.timeSec);
      if (barIdx < 0) continue;
      const bar = this.bars[barIdx]!;
      const x = ts.logicalToCoordinate(barIdx as Logical);
      if (x === null || !Number.isFinite(x)) continue;

      const isCall = ev.direction === 'C';
      const isReversal = ev.state === 'REVERSAL_CONFIRMED';
      const isNative = this.options.anchorStyle === 'native_anchor';

      const anchorPrice = isNative ? ev.spot : isCall ? bar.low : bar.high;
      const baseY = this.series.priceToCoordinate(anchorPrice);
      if (baseY === null || !Number.isFinite(baseY)) continue;

      const yOffset = isNative ? 0 : isCall ? 16 : -16;
      const y = baseY + yOffset;
      const collapsedOld = collapsedOldSet.has(ev.id);

      let alpha = 1.0;
      if (collapsedOld) {
        alpha = 0.28;
      } else if (!isNative && sorted.length > 1) {
        const ageMs = Math.max(0, latestTsMs - ev.tsMs);
        const ageRatio = Math.min(1, ageMs / (4 * 3600_000));
        alpha = Math.max(0.45, 1.0 - ageRatio * 0.45);
      }

      const icon = isReversal ? '↺' : '⚡';
      const resonanceIcon =
        ev.resonanceTier === 'REV_MICRO_CONFIRMED'
          ? '★'
          : ev.resonanceTier === 'CAUTION_CONFLICT'
            ? '⚠'
            : '';
      const dirLabel = isCall ? 'C' : 'P';
      const text = `${icon}${resonanceIcon} ${dirLabel}${ev.leadScore}`;

      const color = isCall ? '#059669' : '#dc2626';
      const bgColor = isCall ? 'rgba(236, 253, 245, 0.94)' : 'rgba(254, 242, 242, 0.94)';

      this.drawList.push({
        x,
        y,
        isCall,
        isReversal,
        icon,
        resonanceIcon,
        text,
        color,
        bgColor,
        alpha,
        collapsedOld,
      });
    }
  }

  paneViews(): readonly IPrimitivePaneView[] {
    const self = this;
    const renderer: IPrimitivePaneRenderer = {
      draw(target) {
        if (self.drawList.length === 0) return;
        target.useMediaCoordinateSpace(({ context, mediaSize }) => {
          context.save();
          context.font =
            "600 11px -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif";
          context.textAlign = 'center';
          context.textBaseline = 'middle';

          for (const m of self.drawList) {
            if (m.x < -80 || m.x > mediaSize.width + 80 || m.y < -30 || m.y > mediaSize.height + 30) {
              continue;
            }
            context.globalAlpha = m.alpha;
            const showLabel = self.options.showText && !m.collapsedOld;
            const labelText = showLabel ? m.text : `${m.icon}${m.resonanceIcon}`;
            const padX = showLabel ? 7 : 5;
            const textW = context.measureText(labelText).width;
            const pillW = Math.max(20, textW + padX * 2);
            const pillH = 19;
            const rx = m.x - pillW * 0.5;
            const ry = m.y - pillH * 0.5;
            const r = 5;

            context.beginPath();
            context.roundRect(rx, ry, pillW, pillH, r);
            context.fillStyle = m.bgColor;
            context.fill();
            context.lineWidth = m.collapsedOld ? 1 : 1.5;
            context.strokeStyle = m.color;
            context.stroke();

            context.fillStyle = m.color;
            context.fillText(labelText, m.x, m.y + 0.5);
          }

          context.restore();
        });
      },
    };

    return [
      {
        zOrder: (): PrimitivePaneViewZOrder => 'top',
        renderer: () => renderer,
      },
    ];
  }
}

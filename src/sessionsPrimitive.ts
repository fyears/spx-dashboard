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
import type { CandleBar } from '../shared/types.ts';
import { getTradingDayKey } from '../shared/resample.ts';

export type SessionKind = 'asian' | 'london' | 'ny';

export interface SessionBoxData {
  day: string;
  kind: SessionKind;
  startLogical: number;
  endLogical: number;
  dayEndLogical: number;
  high: number;
  low: number;
  overlapStartLogical: number | null;
  overlapEndLogical: number | null;
}

interface PositionedSession {
  data: SessionBoxData;
  x1: number;
  x2: number;
  xDayEnd: number;
  yHigh: number;
  yLow: number;
  xOverlap1: number | null;
  xOverlap2: number | null;
}

const tokyoTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Tokyo',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const londonTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Europe/London',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const etTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function getLocalSessionTime(
  fmt: Intl.DateTimeFormat,
  timeSec: number,
): { minutes: number; isWeekend: boolean } {
  const parts = fmt.formatToParts(new Date(timeSec * 1000));
  let h = 0;
  let m = 0;
  let isWeekend = false;
  for (const p of parts) {
    if (p.type === 'weekday') isWeekend = p.value === 'Sat' || p.value === 'Sun';
    if (p.type === 'hour') h = Number(p.value) % 24;
    if (p.type === 'minute') m = Number(p.value);
  }
  return { minutes: h * 60 + m, isWeekend };
}

/**
 * Local-timezone DST-aware session windows (Mon–Fri in each market's local time):
 * - Asia:     09:00 - 16:00 Asia/Tokyo
 * - London:   08:00 - 16:30 Europe/London
 * - New York: 08:00 - 17:00 America/New_York (gentle transparent overlap with London)
 */
export function computeSessionBoxes(bars: readonly CandleBar[]): SessionBoxData[] {
  if (bars.length === 0) return [];

  const dayEndMap = new Map<string, number>();
  type Acc = {
    day: string;
    kind: SessionKind;
    startLogical: number;
    endLogical: number;
    high: number;
    low: number;
    hasTrueAsiaHours: boolean;
  };
  const map = new Map<string, Acc>();

  const touch = (
    day: string,
    kind: SessionKind,
    idx: number,
    bar: CandleBar,
    isTrueAsiaHour = false,
  ) => {
    const key = `${day}|${kind}`;
    const existing = map.get(key);
    if (!existing) {
      map.set(key, {
        day,
        kind,
        startLogical: idx,
        endLogical: idx,
        high: bar.high,
        low: bar.low,
        hasTrueAsiaHours: isTrueAsiaHour,
      });
    } else {
      existing.endLogical = idx;
      if (bar.high > existing.high) existing.high = bar.high;
      if (bar.low < existing.low) existing.low = bar.low;
      if (isTrueAsiaHour) existing.hasTrueAsiaHours = true;
    }
  };

  let latestDayKey = '';
  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    const day = getTradingDayKey(b.time);
    if (day > latestDayKey) latestDayKey = day;
    dayEndMap.set(day, i);
    const tokyo = getLocalSessionTime(tokyoTimeFmt, b.time);
    const london = getLocalSessionTime(londonTimeFmt, b.time);
    const et = getLocalSessionTime(etTimeFmt, b.time);

    if (!tokyo.isWeekend && tokyo.minutes >= 9 * 60 && tokyo.minutes < 16 * 60) {
      // After-hours 18:00-20:00 ET on US equities (e.g. Friday evening or holiday eve)
      // should NOT fabricate a fake Saturday/holiday Asia box unless true overnight (20:01-02:59 ET)
      // or a valid subsequent London/NY session exists for that trading day.
      const isTrueAsia = et.minutes > 20 * 60 || et.minutes < 3 * 60;
      touch(day, 'asian', i, b, isTrueAsia);
    }
    if (!london.isWeekend && london.minutes >= 8 * 60 && london.minutes < 16 * 60 + 30) {
      touch(day, 'london', i, b);
    }
    if (!et.isWeekend && et.minutes >= 8 * 60 && et.minutes < 17 * 60) {
      touch(day, 'ny', i, b);
    }
  }

  const isSaturdayDate = (yyyyMmDd: string): boolean => {
    const [y, m, d] = yyyyMmDd.split('-').map(Number);
    if (!y || !m || !d) return false;
    return new Date(Date.UTC(y, m - 1, d)).getUTCDay() === 6;
  };

  const out: SessionBoxData[] = [];
  for (const acc of map.values()) {
    if (acc.kind === 'asian') {
      // Drop Friday 18:00-20:00 ET after-hours rolled onto Saturday (no Saturday Asia session exists!)
      if (isSaturdayDate(acc.day)) continue;
      // Drop orphaned 18:00-20:00 ET holiday-eve after-hours stubs (e.g. Wed Nov 25 18-20 ET rolled onto
      // Thanksgiving Thu Nov 26 when SPY/QQQ was closed all day), while still allowing an in-progress
      // live session on the latest trading day.
      const hasFollowupSession =
        map.has(`${acc.day}|london`) || map.has(`${acc.day}|ny`);
      if (!acc.hasTrueAsiaHours && !hasFollowupSession && acc.day !== latestDayKey) {
        continue;
      }
    }

    const dayEndLogical = dayEndMap.get(acc.day) ?? acc.endLogical;
    let overlapStartLogical: number | null = null;
    let overlapEndLogical: number | null = null;

    if (acc.kind === 'london' || acc.kind === 'ny') {
      const ldn = map.get(`${acc.day}|london`);
      const ny = map.get(`${acc.day}|ny`);
      if (ldn && ny) {
        const s = Math.max(ldn.startLogical, ny.startLogical);
        const e = Math.min(ldn.endLogical, ny.endLogical);
        if (e >= s) {
          overlapStartLogical = s;
          overlapEndLogical = e;
        }
      }
    }

    out.push({
      day: acc.day,
      kind: acc.kind,
      startLogical: acc.startLogical,
      endLogical: acc.endLogical,
      high: acc.high,
      low: acc.low,
      dayEndLogical,
      overlapStartLogical,
      overlapEndLogical,
    });
  }

  const order: Record<SessionKind, number> = { asian: 0, london: 1, ny: 2 };
  out.sort((a, b) => a.day.localeCompare(b.day) || order[a.kind] - order[b.kind]);
  return out;
}

/**
 * Airy TradingView-style transparent session boxes:
 * - Asia: warm amber outline + ultra-subtle tint
 * - London: clean violet outline + ultra-subtle tint
 * - New York: crisp blue outline + ultra-subtle tint
 * - Overlap (LDN/NY): pure transparent alpha blending (NO heavy diagonal hatch!) + tiny "LDN/NY" corner tag.
 */
const SESSION_STYLES: Record<
  SessionKind,
  {
    fill: string;
    border: string;
    hlLine: string;
    text: string;
    title: string;
    short: string;
  }
> = {
  asian: {
    fill: 'rgba(245, 158, 11, 0.028)',
    border: 'rgba(245, 158, 11, 0.48)',
    hlLine: 'rgba(245, 158, 11, 0.36)',
    text: '#d97706',
    title: 'Asia',
    short: 'Asia',
  },
  london: {
    fill: 'rgba(147, 51, 234, 0.026)',
    border: 'rgba(147, 51, 234, 0.48)',
    hlLine: 'rgba(147, 51, 234, 0.36)',
    text: '#9333ea',
    title: 'London',
    short: 'London',
  },
  ny: {
    fill: 'rgba(59, 130, 246, 0.028)',
    border: 'rgba(59, 130, 246, 0.50)',
    hlLine: 'rgba(59, 130, 246, 0.38)',
    text: '#2563eb',
    title: 'New York',
    short: 'NY',
  },
};

export class SessionsPrimitive implements ISeriesPrimitive<Time> {
  private chart: IChartApi | null = null;
  private series: ISeriesApi<SeriesType, Time> | null = null;
  private requestUpdateFn: (() => void) | null = null;
  private sessions: SessionBoxData[] = [];
  private positioned: PositionedSession[] = [];
  private visible = true;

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

  setVisible(visible: boolean): void {
    if (this.visible === visible) return;
    this.visible = visible;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  setSessions(sessions: SessionBoxData[]): void {
    this.sessions = sessions;
    this.updateAllViews();
    this.requestUpdateFn?.();
  }

  updateAllViews(): void {
    if (!this.chart || !this.series || !this.visible || this.sessions.length === 0) {
      this.positioned = [];
      return;
    }

    const ts = this.chart.timeScale();
    const halfBar = (ts.options().barSpacing ?? 6) * 0.5;
    const out: PositionedSession[] = [];

    for (const s of this.sessions) {
      const c1 = ts.logicalToCoordinate(s.startLogical as Logical);
      const c2 = ts.logicalToCoordinate(s.endLogical as Logical);
      const cDayEnd = ts.logicalToCoordinate(s.dayEndLogical as Logical);
      if (c1 === null && c2 === null && cDayEnd === null) continue;

      const yHigh = this.series.priceToCoordinate(s.high);
      const yLow = this.series.priceToCoordinate(s.low);
      if (yHigh === null || yLow === null || !Number.isFinite(yHigh) || !Number.isFinite(yLow)) {
        continue;
      }

      const x1 = c1 !== null ? c1 - halfBar : -200;
      const x2 = c2 !== null ? c2 + halfBar : 10_000;
      const xDayEnd = cDayEnd !== null ? cDayEnd + halfBar : x2;

      let xOverlap1: number | null = null;
      let xOverlap2: number | null = null;
      if (s.overlapStartLogical !== null && s.overlapEndLogical !== null) {
        const oc1 = ts.logicalToCoordinate(s.overlapStartLogical as Logical);
        const oc2 = ts.logicalToCoordinate(s.overlapEndLogical as Logical);
        if (oc1 !== null || oc2 !== null) {
          xOverlap1 = oc1 !== null ? oc1 - halfBar : -200;
          xOverlap2 = oc2 !== null ? oc2 + halfBar : 10_000;
        }
      }

      out.push({
        data: s,
        x1,
        x2,
        xDayEnd,
        yHigh,
        yLow,
        xOverlap1,
        xOverlap2,
      });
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
          const W = mediaSize.width;
          const H = mediaSize.height;

          const byDay = new Map<string, Partial<Record<SessionKind, PositionedSession>>>();
          for (const p of self.positioned) {
            let group = byDay.get(p.data.day);
            if (!group) {
              group = {};
              byDay.set(p.data.day, group);
            }
            group[p.data.kind] = p;
          }

          // 1. Ultra-light transparent boxes + thin 1px borders (pure alpha blend in LDN/NY overlap)
          for (const p of self.positioned) {
            const st = SESSION_STYLES[p.data.kind];
            const left = Math.max(-2, p.x1);
            const right = Math.min(W + 2, p.x2);
            const top = Math.min(p.yHigh, p.yLow);
            const bottom = Math.max(p.yHigh, p.yLow);
            const boxH = Math.max(2, bottom - top);
            const boxW = right - left;

            if (right > 0 && left < W && bottom > 0 && top < H && boxW > 1) {
              context.fillStyle = st.fill;
              context.fillRect(left, top, boxW, boxH);

              context.strokeStyle = st.border;
              context.lineWidth = 1;
              context.setLineDash([]);
              context.strokeRect(
                Math.round(left) + 0.5,
                Math.round(top) + 0.5,
                Math.max(0, Math.round(boxW) - 1),
                Math.max(0, Math.round(boxH) - 1),
              );

              // Subtle top-left inside box title ("Asia", "London", "New York")
              if (boxW >= 46 && boxH >= 20 && left >= -1 && top >= 2 && top <= H - 16) {
                context.font = "500 9.5px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
                context.fillStyle = st.text;
                context.textAlign = 'left';
                context.textBaseline = 'top';
                context.fillText(st.title, Math.max(4, left + 4), top + 3);
              }
            }
          }

          // 2. Subtle "LDN/NY" corner tag inside London/NY overlap (zero dark shading or hatch)
          for (const group of byDay.values()) {
            const ldn = group.london;
            const ny = group.ny;
            if (!ldn || !ny || ldn.xOverlap1 === null || ldn.xOverlap2 === null) continue;
            const ox1 = Math.max(0, ldn.xOverlap1);
            const ox2 = Math.min(W, ldn.xOverlap2);
            const oyBot = Math.min(H, Math.max(ldn.yLow, ny.yLow));
            const oyTop = Math.max(0, Math.min(ldn.yHigh, ny.yHigh));
            if (ox2 - ox1 >= 36 && oyBot - oyTop >= 28 && oyBot <= H - 6) {
              context.font = "500 8.5px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
              context.fillStyle = 'rgba(124, 58, 237, 0.65)';
              context.textAlign = 'left';
              context.textBaseline = 'bottom';
              context.fillText('LDN/NY', ox1 + 4, oyBot - 3);
            }
          }

          // 3. Dashed High/Low horizontal extension lines to end of trading day + merged clean H/L tags
          context.font = "500 9.5px -apple-system, BlinkMacSystemFont, 'Trebuchet MS', sans-serif";
          for (const group of byDay.values()) {
            const items = [group.asian, group.london, group.ny].filter(
              (x): x is PositionedSession => Boolean(x),
            );
            if (items.length === 0) continue;

            const dayRight = Math.min(
              W - 6,
              Math.max(...items.map((p) => p.xDayEnd)) + 16,
            );

            // Collect H/L markers to merge coincident levels (e.g. "London L / NY L")
            const markers: Array<{ y: number; fromX: number; label: string; color: string; lineColor: string }> = [];
            for (const p of items) {
              const st = SESSION_STYLES[p.data.kind];
              const xStart = Math.max(0, p.x2);
              markers.push({
                y: p.yHigh,
                fromX: xStart,
                label: `${st.short} H`,
                color: st.text,
                lineColor: st.hlLine,
              });
              markers.push({
                y: p.yLow,
                fromX: xStart,
                label: `${st.short} L`,
                color: st.text,
                lineColor: st.hlLine,
              });
            }

            // Draw dashed extension lines
            for (const m of markers) {
              if (m.y < 6 || m.y > H - 6) continue;
              if (dayRight > m.fromX + 4 && m.fromX < W) {
                context.strokeStyle = m.lineColor;
                context.lineWidth = 1;
                context.setLineDash([4, 4]);
                context.beginPath();
                context.moveTo(m.fromX, Math.round(m.y) + 0.5);
                context.lineTo(dayRight, Math.round(m.y) + 0.5);
                context.stroke();
              }
            }
            context.setLineDash([]);

            // Merge markers within 5px vertically so "London L" + "NY L" becomes "London L / NY L"
            markers.sort((a, b) => a.y - b.y);
            const merged: Array<{ y: number; labels: string[]; color: string }> = [];
            for (const m of markers) {
              if (m.y < 8 || m.y > H - 8) continue;
              const prev = merged[merged.length - 1];
              if (prev && Math.abs(prev.y - m.y) <= 5) {
                if (!prev.labels.includes(m.label)) prev.labels.push(m.label);
              } else {
                merged.push({ y: m.y, labels: [m.label], color: m.color });
              }
            }

            // Only draw H/L extension text if dayRight sits inside the viewport with breathing room
            if (dayRight > 50 && dayRight < W - 44) {
              let lastTextY = -Infinity;
              context.textAlign = 'left';
              context.textBaseline = 'middle';
              for (const mg of merged) {
                if (mg.y - lastTextY < 12) continue;
                lastTextY = mg.y;
                const txt = mg.labels.join(' / ');
                const tw = context.measureText(txt).width;
                if (dayRight + 4 + tw > W - 2) continue;
                context.fillStyle = 'rgba(255, 255, 255, 0.80)';
                context.fillRect(dayRight + 2, mg.y - 6, tw + 4, 12);
                context.fillStyle = mg.color;
                context.fillText(txt, dayRight + 4, mg.y + 0.5);
              }
            }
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

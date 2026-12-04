import type { CandleBar, ChartSymbol } from './types.ts';

const etWeekdayHmFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

/**
 * Checks whether a 1m bar timestamp (Unix seconds, bar start) falls inside US Regular Trading Hours:
 * Monday–Friday, 09:30–15:59 ET (half-open [09:30, 16:00) ET).
 */
export function isUsRegularTradingHour(timeSec: number): boolean {
  if (!Number.isFinite(timeSec) || timeSec <= 0) return false;
  const parts = etWeekdayHmFmt.formatToParts(new Date(timeSec * 1000));
  let weekday = '';
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') weekday = p.value;
    if (p.type === 'hour') hour = Number(p.value) % 24;
    if (p.type === 'minute') minute = Number(p.value);
  }
  if (weekday === 'Sat' || weekday === 'Sun') return false;
  const mins = hour * 60 + minute;
  return mins >= 9 * 60 + 30 && mins < 16 * 60;
}

export interface WsAggregatedBar {
  symbol: ChartSymbol;
  bar: CandleBar;
  complete: boolean;
  tickCount: number;
}

export interface WsTickInput {
  symbol: ChartSymbol;
  price: number;
  volumeDelta?: number;
  timeMs: number;
  nowMs?: number;
}

interface ActiveMinuteState {
  symbol: ChartSymbol;
  minuteSec: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  firstTickMs: number;
  lastTickMs: number;
  recvTsMs: number;
  tickCount: number;
  startedClean: boolean;
  dirty: boolean;
}

interface RecentlyClosedState extends ActiveMinuteState {
  complete: boolean;
  closedAtMs: number;
}

function isIndexSymbol(sym: ChartSymbol): boolean {
  return sym === 'US..SPX' || sym === 'US..NDX';
}

function toAggregatedBar(state: ActiveMinuteState, complete: boolean): WsAggregatedBar {
  return {
    symbol: state.symbol,
    bar: {
      time: state.minuteSec,
      open: state.open,
      high: state.high,
      low: state.low,
      close: state.close,
      volume: state.volume,
      source: 'spx',
      synthetic: false,
      recvTsMs: state.recvTsMs,
    },
    complete,
    tickCount: state.tickCount,
  };
}

/**
 * Aggregates live WebSocket ticks into 1-minute OHLCV bars while distinguishing
 * complete bars from partial/boundary bars (mid-minute connect, disconnect, or open-minute checkpoints).
 */
export class WsBarAggregator {
  private readonly graceMs: number;
  private readonly lateTickWindowMs: number;
  private connectedSinceMs: number | null = null;
  private readonly active = new Map<ChartSymbol, ActiveMinuteState>();
  private readonly recentlyClosed = new Map<string, RecentlyClosedState>();

  constructor(opts?: { graceMs?: number; lateTickWindowMs?: number }) {
    this.graceMs = Math.max(0, opts?.graceMs ?? 3000);
    this.lateTickWindowMs = Math.max(0, opts?.lateTickWindowMs ?? 10_000);
  }

  markConnected(nowMs = Date.now()): void {
    this.connectedSinceMs = nowMs;
    for (const st of this.active.values()) {
      st.startedClean = false;
    }
  }

  /**
   * Seeds or merges an official REST open-minute bar into the active aggregator state
   * so that WS ticks completing that minute can emit a complete bar without losing the early ticks.
   */
  seedOpenBar(
    symbol: ChartSymbol,
    bar: CandleBar,
    fromOfficialRest = false,
    nowMs = Date.now(),
  ): void {
    const currentMinuteSec = Math.floor(nowMs / 60_000) * 60;
    if (bar.time !== currentMinuteSec) return;
    if (!Number.isFinite(bar.open) || !Number.isFinite(bar.close) || bar.open <= 0 || bar.close <= 0) {
      return;
    }

    const vol = Number.isFinite(bar.volume) && bar.volume > 0 ? bar.volume : 0;
    const existing = this.active.get(symbol);
    if (existing && existing.minuteSec === bar.time) {
      existing.open = bar.open;
      existing.high = Math.max(existing.high, bar.high);
      existing.low = Math.min(existing.low, bar.low);
      existing.volume = Math.max(existing.volume, vol);
      existing.recvTsMs = Math.max(existing.recvTsMs, nowMs);
      if (fromOfficialRest) {
        existing.startedClean = true;
      }
      existing.dirty = true;
      return;
    }

    if (existing && existing.minuteSec > bar.time) {
      return;
    }

    this.active.set(symbol, {
      symbol,
      minuteSec: bar.time,
      open: bar.open,
      high: Math.max(bar.open, bar.high, bar.low, bar.close),
      low: Math.min(bar.open, bar.high, bar.low, bar.close),
      close: bar.close,
      volume: vol,
      firstTickMs: bar.time * 1000,
      lastTickMs: nowMs,
      recvTsMs: nowMs,
      tickCount: 1,
      startedClean: fromOfficialRest,
      dirty: false,
    });
  }

  ingestTick(input: WsTickInput): WsAggregatedBar[] {
    const { symbol, price, timeMs } = input;
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timeMs) || timeMs <= 0) {
      return [];
    }
    // Reject stale initial-snapshot ticks and future clock skew
    if (this.connectedSinceMs !== null && timeMs < this.connectedSinceMs - 120_000) {
      return [];
    }
    if (timeMs > nowMs + 60_000) {
      return [];
    }

    const minuteSec = Math.floor(timeMs / 60_000) * 60;
    if (isIndexSymbol(symbol) && !isUsRegularTradingHour(minuteSec)) {
      return [];
    }

    const rawDelta = input.volumeDelta ?? 0;
    const safeDelta = Number.isFinite(rawDelta) && rawDelta > 0 ? rawDelta : 0;

    // Handle late out-of-order ticks arriving shortly after a minute closed
    const closedKey = `${symbol}|${minuteSec}`;
    const closed = this.recentlyClosed.get(closedKey);
    if (closed) {
      if (nowMs - closed.closedAtMs <= this.lateTickWindowMs) {
        if (timeMs < closed.firstTickMs) {
          closed.open = price;
          closed.firstTickMs = timeMs;
        }
        if (timeMs >= closed.lastTickMs) {
          closed.close = price;
          closed.lastTickMs = timeMs;
        }
        if (price > closed.high) closed.high = price;
        if (price < closed.low) closed.low = price;
        closed.volume += safeDelta;
        closed.recvTsMs = nowMs;
        closed.tickCount += 1;
        return [toAggregatedBar(closed, closed.complete)];
      }
      return [];
    }

    const current = this.active.get(symbol);
    if (!current) {
      const startedClean =
        this.connectedSinceMs !== null && this.connectedSinceMs <= minuteSec * 1000;
      this.active.set(symbol, {
        symbol,
        minuteSec,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: safeDelta,
        firstTickMs: timeMs,
        lastTickMs: timeMs,
        recvTsMs: nowMs,
        tickCount: 1,
        startedClean,
        dirty: true,
      });
      return [];
    }

    if (minuteSec < current.minuteSec) {
      return [];
    }

    if (minuteSec === current.minuteSec) {
      if (timeMs < current.firstTickMs) {
        current.open = price;
        current.firstTickMs = timeMs;
      }
      if (timeMs >= current.lastTickMs) {
        current.close = price;
        current.lastTickMs = timeMs;
      }
      if (price > current.high) current.high = price;
      if (price < current.low) current.low = price;
      current.volume += safeDelta;
      current.recvTsMs = nowMs;
      current.tickCount += 1;
      current.dirty = true;
      return [];
    }

    // Rolled over to a newer minute: close the previous active bar
    const complete = current.startedClean && this.connectedSinceMs !== null;
    const closedBar = toAggregatedBar(current, complete);
    this.recentlyClosed.set(`${symbol}|${current.minuteSec}`, {
      ...current,
      complete,
      closedAtMs: nowMs,
    });

    const nextStartedClean =
      this.connectedSinceMs !== null && this.connectedSinceMs <= minuteSec * 1000;
    this.active.set(symbol, {
      symbol,
      minuteSec,
      open: price,
      high: price,
      low: price,
      close: price,
      volume: safeDelta,
      firstTickMs: timeMs,
      lastTickMs: timeMs,
      recvTsMs: nowMs,
      tickCount: 1,
      startedClean: nextStartedClean,
      dirty: true,
    });

    return [closedBar];
  }

  flushExpired(nowMs = Date.now()): WsAggregatedBar[] {
    const emitted: WsAggregatedBar[] = [];

    for (const [sym, st] of this.active.entries()) {
      const closeAfterMs = (st.minuteSec + 60) * 1000 + this.graceMs;
      if (nowMs >= closeAfterMs) {
        const complete = st.startedClean && this.connectedSinceMs !== null;
        emitted.push(toAggregatedBar(st, complete));
        this.recentlyClosed.set(`${sym}|${st.minuteSec}`, {
          ...st,
          complete,
          closedAtMs: nowMs,
        });
        this.active.delete(sym);
      }
    }

    for (const [key, entry] of this.recentlyClosed.entries()) {
      if (nowMs - entry.closedAtMs > this.lateTickWindowMs) {
        this.recentlyClosed.delete(key);
      }
    }

    return emitted;
  }

  checkpointDirtyOpenBars(_nowMs = Date.now()): WsAggregatedBar[] {
    const emitted: WsAggregatedBar[] = [];
    for (const st of this.active.values()) {
      if (!st.dirty) continue;
      st.dirty = false;
      emitted.push(toAggregatedBar(st, false));
    }
    return emitted;
  }

  flushAllOnDisconnect(nowMs = Date.now()): WsAggregatedBar[] {
    const emitted: WsAggregatedBar[] = [];
    for (const st of this.active.values()) {
      const complete =
        st.startedClean &&
        this.connectedSinceMs !== null &&
        nowMs >= (st.minuteSec + 60) * 1000 + this.graceMs;
      emitted.push(toAggregatedBar(st, complete));
    }
    this.active.clear();
    this.recentlyClosed.clear();
    this.connectedSinceMs = null;
    return emitted;
  }
}

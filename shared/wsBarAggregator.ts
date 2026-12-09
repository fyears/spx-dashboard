import type { CandleBar, ChartSymbol } from './types.ts';

const etWeekdayHmFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

const etDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function getEtWeekdayAndMinutes(timeSec: number): { weekday: string; mins: number } | null {
  if (!Number.isFinite(timeSec) || timeSec <= 0) return null;
  const parts = etWeekdayHmFmt.formatToParts(new Date(timeSec * 1000));
  let weekday = '';
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') weekday = p.value;
    if (p.type === 'hour') hour = Number(p.value) % 24;
    if (p.type === 'minute') minute = Number(p.value);
  }
  return { weekday, mins: hour * 60 + minute };
}

/**
 * Checks whether a 1m bar timestamp (Unix seconds, bar start) falls inside US Regular Trading Hours:
 * Monday–Friday, 09:30–15:59 ET (half-open [09:30, 16:00) ET).
 */
export function isUsRegularTradingHour(timeSec: number): boolean {
  const info = getEtWeekdayAndMinutes(timeSec);
  if (!info || info.weekday === 'Sat' || info.weekday === 'Sun') return false;
  return info.mins >= 9 * 60 + 30 && info.mins < 16 * 60;
}

/**
 * Checks whether a 1m bar timestamp (Unix seconds, bar start) falls inside US Extended Session 1
 * (Futu `extended_time=1` coverage): Monday–Friday, 04:00–19:59 ET (pre-market + regular + after-hours).
 */
export function isUsExtended1Session(timeSec: number): boolean {
  const info = getEtWeekdayAndMinutes(timeSec);
  if (!info || info.weekday === 'Sat' || info.weekday === 'Sun') return false;
  return info.mins >= 4 * 60 && info.mins < 20 * 60;
}

export interface Extended1BarGap {
  key: string;
  prevTimeSec: number;
  nextTimeSec: number;
  gapSec: number;
  etDate: string;
}

/**
 * Finds the most recent large same-day interior gap inside US Extended Session 1
 * (`04:00–19:59 ET`) within `lookbackSec` of `nowMs` (assuming `bars` is ascending by `time`).
 */
export function findRecentExtended1Gap(
  bars: readonly CandleBar[],
  nowMs = Date.now(),
  opts?: { minGapSec?: number; lookbackSec?: number },
): Extended1BarGap | null {
  const minGapSec = opts?.minGapSec ?? 15 * 60;
  const lookbackSec = opts?.lookbackSec ?? 18 * 3600;
  const cutoffSec = Math.floor(nowMs / 1000) - lookbackSec;

  for (let i = bars.length - 1; i >= 1; i--) {
    const curr = bars[i]!;
    if (curr.time < cutoffSec) break;
    const prev = bars[i - 1]!;
    const gapSec = curr.time - prev.time;
    if (gapSec < minGapSec) continue;
    if (!isUsExtended1Session(prev.time) || !isUsExtended1Session(curr.time)) continue;
    const prevEtDate = etDateFmt.format(new Date(prev.time * 1000));
    const currEtDate = etDateFmt.format(new Date(curr.time * 1000));
    if (prevEtDate === currEtDate) {
      return {
        key: `${prev.time}-${curr.time}`,
        prevTimeSec: prev.time,
        nextTimeSec: curr.time,
        gapSec,
        etDate: currEtDate,
      };
    }
  }
  return null;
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

export interface WsOutlierGuardOptions {
  enabled?: boolean;
  maxSingleTickPct?: number;
  confirmBandPct?: number;
  confirmMinTicks?: number;
  confirmMinSpanMs?: number;
  confirmBurstTicks?: number;
  confirmWindowMs?: number;
}

interface ResolvedOutlierGuardOptions {
  enabled: boolean;
  maxSingleTickPct: number;
  confirmBandPct: number;
  confirmMinTicks: number;
  confirmMinSpanMs: number;
  confirmBurstTicks: number;
  confirmWindowMs: number;
}

interface PendingOutlierTick {
  price: number;
  volumeDelta: number;
  timeMs: number;
  nowMs: number;
}

interface SymbolAnchorState {
  anchorPrice: number;
  lastAcceptedTimeMs: number;
  pending: PendingOutlierTick[];
}

export interface WsIngestStatusResult {
  closed: WsAggregatedBar[];
  accepted: boolean;
}

/**
 * Aggregates live WebSocket ticks into 1-minute OHLCV bars while distinguishing
 * complete bars from partial/boundary bars (mid-minute connect, disconnect, or open-minute checkpoints)
 * and gating isolated bad-print spikes through a strictly causal confirmation buffer.
 */
export class WsBarAggregator {
  private readonly graceMs: number;
  private readonly lateTickWindowMs: number;
  private readonly outlierGuard: ResolvedOutlierGuardOptions;
  private connectedSinceMs: number | null = null;
  private readonly active = new Map<ChartSymbol, ActiveMinuteState>();
  private readonly recentlyClosed = new Map<string, RecentlyClosedState>();
  private readonly anchors = new Map<ChartSymbol, SymbolAnchorState>();

  constructor(opts?: {
    graceMs?: number;
    lateTickWindowMs?: number;
    outlierGuard?: WsOutlierGuardOptions;
  }) {
    this.graceMs = Math.max(0, opts?.graceMs ?? 3000);
    this.lateTickWindowMs = Math.max(0, opts?.lateTickWindowMs ?? 10_000);
    const og = opts?.outlierGuard;
    this.outlierGuard = {
      enabled: og?.enabled ?? true,
      maxSingleTickPct: Math.max(0.001, og?.maxSingleTickPct ?? 0.012),
      confirmBandPct: Math.max(0.001, og?.confirmBandPct ?? 0.01),
      confirmMinTicks: Math.max(1, og?.confirmMinTicks ?? 2),
      confirmMinSpanMs: Math.max(0, og?.confirmMinSpanMs ?? 1500),
      confirmBurstTicks: Math.max(2, og?.confirmBurstTicks ?? 5),
      confirmWindowMs: Math.max(1000, og?.confirmWindowMs ?? 30_000),
    };
  }

  markConnected(nowMs = Date.now()): void {
    this.connectedSinceMs = nowMs;
    for (const st of this.active.values()) {
      st.startedClean = false;
    }
  }

  /**
   * Seeds the causal outlier-guard anchor price for a symbol from an authoritative reference
   * without touching pending confirmation entries unless they are cleared on seed.
   */
  seedReferencePrice(symbol: ChartSymbol, price: number, timeMs = Date.now()): void {
    if (!Number.isFinite(price) || price <= 0) return;
    const safeTimeMs = Number.isFinite(timeMs) && timeMs > 0 ? timeMs : Date.now();
    const existing = this.anchors.get(symbol);
    if (existing) {
      existing.anchorPrice = price;
      existing.lastAcceptedTimeMs = Math.max(existing.lastAcceptedTimeMs, safeTimeMs);
      existing.pending = [];
    } else {
      this.anchors.set(symbol, {
        anchorPrice: price,
        lastAcceptedTimeMs: safeTimeMs,
        pending: [],
      });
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

    this.seedReferencePrice(symbol, bar.close, Math.max(bar.time * 1000, nowMs));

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
    return this.ingestTickWithStatus(input).closed;
  }

  /**
   * Ingests a live tick through the strictly causal pending-outlier confirmation gate.
   * Returns `accepted: false` when a print is invalid, dropped, or held awaiting confirmation.
   */
  ingestTickWithStatus(input: WsTickInput): WsIngestStatusResult {
    const { symbol, price, timeMs } = input;
    const nowMs = input.nowMs ?? Date.now();
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(timeMs) || timeMs <= 0) {
      return { closed: [], accepted: false };
    }
    // Reject stale initial-snapshot ticks and future clock skew
    if (this.connectedSinceMs !== null && timeMs < this.connectedSinceMs - 120_000) {
      return { closed: [], accepted: false };
    }
    if (timeMs > nowMs + 60_000) {
      return { closed: [], accepted: false };
    }

    const minuteSec = Math.floor(timeMs / 60_000) * 60;
    if (isIndexSymbol(symbol) && !isUsRegularTradingHour(minuteSec)) {
      return { closed: [], accepted: false };
    }

    const rawDelta = input.volumeDelta ?? 0;
    const safeDelta = Number.isFinite(rawDelta) && rawDelta > 0 ? rawDelta : 0;

    const anchorState = this.anchors.get(symbol);
    if (!this.outlierGuard.enabled || !anchorState) {
      this.anchors.set(symbol, {
        anchorPrice: price,
        lastAcceptedTimeMs: timeMs,
        pending: [],
      });
      return {
        closed: this.applyAcceptedTick(symbol, price, safeDelta, timeMs, nowMs, minuteSec),
        accepted: true,
      };
    }

    const relDev = Math.abs(price - anchorState.anchorPrice) / anchorState.anchorPrice;
    if (relDev <= this.outlierGuard.maxSingleTickPct) {
      anchorState.pending = [];
      anchorState.anchorPrice = price;
      anchorState.lastAcceptedTimeMs = timeMs;
      return {
        closed: this.applyAcceptedTick(symbol, price, safeDelta, timeMs, nowMs, minuteSec),
        accepted: true,
      };
    }

    // Suspected outlier tick: require strictly causal confirmation within the pending window
    anchorState.pending = anchorState.pending.filter(
      (p) => timeMs - p.timeMs >= 0 && timeMs - p.timeMs <= this.outlierGuard.confirmWindowMs,
    );

    if (
      anchorState.pending.length === 0 ||
      Math.abs(price - anchorState.pending[0]!.price) / anchorState.pending[0]!.price >
        this.outlierGuard.confirmBandPct
    ) {
      anchorState.pending = [{ price, volumeDelta: safeDelta, timeMs, nowMs }];
      return { closed: [], accepted: false };
    }

    anchorState.pending.push({ price, volumeDelta: safeDelta, timeMs, nowMs });

    const spanMs = timeMs - anchorState.pending[0]!.timeMs;
    const distinctPrices = new Set(anchorState.pending.map((p) => p.price)).size;
    const reopenedAfterSilence = timeMs - anchorState.lastAcceptedTimeMs > 30 * 60_000;
    const confirmed =
      (anchorState.pending.length >= this.outlierGuard.confirmMinTicks &&
        (reopenedAfterSilence ? spanMs >= 0 : spanMs >= this.outlierGuard.confirmMinSpanMs)) ||
      (anchorState.pending.length >= this.outlierGuard.confirmBurstTicks && distinctPrices >= 3);

    if (!confirmed) {
      return { closed: [], accepted: false };
    }

    const batch = anchorState.pending.splice(0);
    const closed: WsAggregatedBar[] = [];
    for (const item of batch) {
      const itemMinuteSec = Math.floor(item.timeMs / 60_000) * 60;
      const emitted = this.applyAcceptedTick(
        symbol,
        item.price,
        item.volumeDelta,
        item.timeMs,
        item.nowMs,
        itemMinuteSec,
      );
      if (emitted.length > 0) closed.push(...emitted);
    }
    const last = batch[batch.length - 1]!;
    anchorState.anchorPrice = last.price;
    anchorState.lastAcceptedTimeMs = last.timeMs;
    return { closed, accepted: true };
  }

  private applyAcceptedTick(
    symbol: ChartSymbol,
    price: number,
    safeDelta: number,
    timeMs: number,
    nowMs: number,
    minuteSec: number,
  ): WsAggregatedBar[] {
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
    for (const st of this.anchors.values()) {
      st.pending = [];
    }
    this.connectedSinceMs = null;
    return emitted;
  }
}

import type { WsIngestBar, WsIngestRequest } from '../shared/types.ts';
import { WsBarAggregator } from '../shared/wsBarAggregator.ts';
import type { WsAggregatedBar } from '../shared/wsBarAggregator.ts';
import type { YehangsheTick } from './yehangsheWs.ts';

const STORAGE_KEY_PENDING = 'spx-dashboard.yhsWsPendingBars.v1';
const MAX_PENDING_BARS = 500;
const FLUSH_INTERVAL_MS = 3_000;
const CHECKPOINT_EVERY_TICKS = 3; // every 9s
const DEBOUNCE_FLUSH_MS = 300;
const MAX_BACKOFF_MS = 30_000;

interface PendingEntry {
  item: WsIngestBar;
  rev: number;
}

/**
 * Buffers live Yehangshe browser WebSocket ticks into 1m bars and persists them
 * asynchronously to `/api/ws/bars` without blocking the WS message handler.
 * Mirrors unsent bars in `localStorage` and flushes on disconnect/visibilitychange/pagehide.
 */
export class YehangsheWsPersister {
  private readonly aggregator = new WsBarAggregator({ graceMs: 3000 });
  private readonly pending = new Map<string, PendingEntry>();
  private nextRev = 1;
  private flushTimer: number | null = null;
  private debounceTimer: number | null = null;
  private retryTimer: number | null = null;
  private flushTickCount = 0;
  private inFlight = false;
  private retryAttempt = 0;
  private initialized = false;

  init(): void {
    if (this.initialized) return;
    this.initialized = true;
    this.loadPendingFromStorage();
    this.bindPageLifecycleEvents();
    if (this.pending.size > 0) {
      void this.drainPending(false);
    }
  }

  onConnected(): void {
    this.aggregator.markConnected(Date.now());
    this.startFlushTimer();
    if (this.pending.size > 0) {
      void this.drainPending(false);
    }
  }

  onDisconnected(): void {
    this.stopFlushTimer();
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    const flushed = this.aggregator.flushAllOnDisconnect(Date.now());
    if (flushed.length > 0) {
      this.enqueueAggregated(flushed);
    }
    if (this.pending.size > 0) {
      void this.drainPending(true);
    }
  }

  ingestTick(tick: YehangsheTick): void {
    // Zero disk/network I/O inside synchronous WS message path
    const emitted = this.aggregator.ingestTick({
      symbol: tick.symbol,
      price: tick.price,
      volumeDelta: tick.channel === 'stock-trades' ? tick.size : 0,
      timeMs: tick.timeMs,
    });
    if (emitted.length > 0) {
      this.enqueueAggregated(emitted);
      this.scheduleDebouncedFlush();
    }
  }

  private bindPageLifecycleEvents(): void {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        const nowMs = Date.now();
        const expired = this.aggregator.flushExpired(nowMs);
        const checkpoints = this.aggregator.checkpointDirtyOpenBars(nowMs);
        this.enqueueAggregated([...expired, ...checkpoints]);
        if (this.pending.size > 0) {
          void this.drainPending(true);
        }
      }
    });

    const flushBeforeUnload = () => {
      const flushed = this.aggregator.flushAllOnDisconnect(Date.now());
      if (flushed.length > 0) {
        this.enqueueAggregated(flushed);
      }
      if (this.pending.size === 0) return;
      this.savePendingToStorage();
      const payload: WsIngestRequest = {
        provider: 'yehangshe',
        bars: Array.from(this.pending.values()).map((e) => e.item),
      };
      try {
        if (typeof navigator.sendBeacon === 'function') {
          const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
          navigator.sendBeacon('/api/ws/bars', blob);
        }
      } catch {
        // localStorage fallback already persisted above
      }
    };

    window.addEventListener('pagehide', flushBeforeUnload);
    window.addEventListener('beforeunload', flushBeforeUnload);
  }

  private startFlushTimer(): void {
    this.stopFlushTimer();
    this.flushTickCount = 0;
    this.flushTimer = window.setInterval(() => {
      this.flushTickCount += 1;
      const nowMs = Date.now();
      const expired = this.aggregator.flushExpired(nowMs);
      const checkpoints =
        this.flushTickCount % CHECKPOINT_EVERY_TICKS === 0
          ? this.aggregator.checkpointDirtyOpenBars(nowMs)
          : [];
      const combined = [...expired, ...checkpoints];
      if (combined.length > 0) {
        this.enqueueAggregated(combined);
      }
      if (this.pending.size > 0) {
        void this.drainPending(false);
      }
    }, FLUSH_INTERVAL_MS);
  }

  private stopFlushTimer(): void {
    if (this.flushTimer !== null) {
      window.clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private scheduleDebouncedFlush(): void {
    if (this.debounceTimer !== null) return;
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = null;
      if (this.pending.size > 0) {
        void this.drainPending(false);
      }
    }, DEBOUNCE_FLUSH_MS);
  }

  private scheduleRetry(): void {
    if (this.retryTimer !== null || this.pending.size === 0) return;
    this.retryAttempt += 1;
    const delayMs = Math.min(MAX_BACKOFF_MS, 1000 * Math.pow(2, Math.min(this.retryAttempt - 1, 5)));
    this.retryTimer = window.setTimeout(() => {
      this.retryTimer = null;
      if (this.pending.size > 0) {
        void this.drainPending(false);
      }
    }, delayMs);
  }

  private enqueueAggregated(bars: readonly WsAggregatedBar[]): void {
    if (bars.length === 0) return;
    for (const agg of bars) {
      const incoming: WsIngestBar = {
        symbol: agg.symbol,
        time: agg.bar.time,
        open: agg.bar.open,
        high: agg.bar.high,
        low: agg.bar.low,
        close: agg.bar.close,
        volume: agg.bar.volume,
        complete: agg.complete,
      };
      this.upsertPending(incoming);
    }
    this.enforcePendingCap();
    this.savePendingToStorage();
  }

  private upsertPending(incoming: WsIngestBar): void {
    const key = `${incoming.symbol}|${incoming.time}`;
    const existing = this.pending.get(key);
    const rev = this.nextRev++;
    if (!existing) {
      this.pending.set(key, { item: incoming, rev });
      return;
    }

    const prev = existing.item;
    if (prev.complete && !incoming.complete) {
      return;
    }
    if (!prev.complete && incoming.complete) {
      this.pending.set(key, {
        item: {
          ...incoming,
          volume: incoming.volume > 0 ? incoming.volume : prev.volume,
        },
        rev,
      });
      return;
    }
    if (prev.complete && incoming.complete) {
      this.pending.set(key, {
        item: {
          ...incoming,
          volume: incoming.volume > 0 ? incoming.volume : prev.volume,
        },
        rev,
      });
      return;
    }

    // Merge partial into partial idempotently
    this.pending.set(key, {
      item: {
        symbol: incoming.symbol,
        time: incoming.time,
        open: prev.open,
        high: Math.max(prev.high, incoming.high),
        low: Math.min(prev.low, incoming.low),
        close: incoming.close,
        volume: Math.max(prev.volume, incoming.volume),
        complete: false,
      },
      rev,
    });
  }

  private enforcePendingCap(): void {
    while (this.pending.size > MAX_PENDING_BARS) {
      const oldestKey = this.pending.keys().next().value;
      if (oldestKey === undefined) break;
      this.pending.delete(oldestKey);
    }
  }

  private loadPendingFromStorage(): void {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_PENDING);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return;
      for (const item of parsed) {
        if (!item || typeof item !== 'object') continue;
        const b = item as Partial<WsIngestBar>;
        if (
          typeof b.symbol === 'string' &&
          typeof b.time === 'number' &&
          typeof b.open === 'number' &&
          typeof b.high === 'number' &&
          typeof b.low === 'number' &&
          typeof b.close === 'number'
        ) {
          this.upsertPending({
            symbol: b.symbol as WsIngestBar['symbol'],
            time: b.time,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            volume: typeof b.volume === 'number' ? b.volume : 0,
            complete: Boolean(b.complete),
          });
        }
      }
      this.enforcePendingCap();
    } catch {
      // ignore corrupted localStorage payload
    }
  }

  private savePendingToStorage(): void {
    try {
      if (this.pending.size === 0) {
        localStorage.removeItem(STORAGE_KEY_PENDING);
        return;
      }
      const items = Array.from(this.pending.values()).map((e) => e.item);
      localStorage.setItem(STORAGE_KEY_PENDING, JSON.stringify(items));
    } catch {
      // ignore quota / storage errors
    }
  }

  private async drainPending(keepalive: boolean): Promise<void> {
    if (this.inFlight || this.pending.size === 0) return;
    this.inFlight = true;
    if (this.retryTimer !== null) {
      window.clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const batch: Array<{ key: string; entry: PendingEntry }> = [];
    for (const [key, entry] of this.pending.entries()) {
      batch.push({ key, entry: { ...entry, item: { ...entry.item } } });
      if (batch.length >= 250) break;
    }

    const payload: WsIngestRequest = {
      provider: 'yehangshe',
      bars: batch.map((b) => b.entry.item),
    };

    try {
      const res = await fetch('/api/ws/bars', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        keepalive,
      });
      if (!res.ok) {
        if (res.status >= 500 || res.status === 429) {
          this.scheduleRetry();
        }
        return;
      }
      this.retryAttempt = 0;
      for (const { key, entry } of batch) {
        const current = this.pending.get(key);
        if (current && current.rev === entry.rev) {
          this.pending.delete(key);
        }
      }
      this.savePendingToStorage();
    } catch {
      this.scheduleRetry();
    } finally {
      this.inFlight = false;
      if (this.pending.size > 0 && this.retryTimer === null && this.retryAttempt === 0) {
        void this.drainPending(false);
      }
    }
  }
}

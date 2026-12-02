import type {
  CandleBar,
  DailyHistoryResponse,
  DashboardSnapshot,
  HistoryPageResponse,
  LiveFeedSummary,
  MarketPhase,
  PollingConfig,
  QuoteData,
  StockSymbol,
  TransportStatus,
} from '../shared/types.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import { determineMarketPhase, extractLiveSpyPrice, getTradingDayKey } from './synth.ts';

/**
 * Generic (family-less) single-stock market feed.
 *
 * Unlike the SPX/NDX families it does NOT synthesize across index/future/ETF legs and it does
 * not persist anything: every call pulls official bars + quote straight from Futu Cloud REST, so
 * it works unchanged on both the Node server and the stateless Cloudflare Worker runtime.
 * Heatmap and ATM straddle data are intentionally NOT part of this feed (opt-in, loaded on demand).
 */

const QUOTE_TTL_MS = 3_000;
const BARS_TTL_MS = 5_000;
const DAILY_TTL_MS = 10 * 60_000;
const MAX_CACHED_TICKERS = 24;
/** Futu `extended_time`: 1 = pre + regular + after-hours, 2 = overnight + regular. Union is the full 24h session. */
const EXT_MODES = [1, 2] as const;

interface StockCache {
  quote?: { at: number; quote: QuoteData; state: string };
  bars?: { at: number; bars: CandleBar[] };
  daily?: { at: number; bars: CandleBar[] };
  touchedAt: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function markReal(bars: readonly CandleBar[]): CandleBar[] {
  return bars.map((b) => ({ ...b, source: 'spx' as const, synthetic: false }));
}

export class StockFeed {
  private readonly cache = new Map<string, StockCache>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  private readonly rest: FutuCloudRestClient;
  private readonly getTransport: () => TransportStatus;
  private readonly getPolling: () => PollingConfig;

  constructor(
    rest: FutuCloudRestClient,
    getTransport: () => TransportStatus,
    getPolling: () => PollingConfig,
  ) {
    this.rest = rest;
    this.getTransport = getTransport;
    this.getPolling = getPolling;
  }

  private slot(code: string): StockCache {
    let c = this.cache.get(code);
    if (!c) {
      c = { touchedAt: Date.now() };
      this.cache.set(code, c);
      if (this.cache.size > MAX_CACHED_TICKERS) {
        let oldestKey: string | null = null;
        let oldest = Infinity;
        for (const [k, v] of this.cache) {
          if (k !== code && v.touchedAt < oldest) {
            oldest = v.touchedAt;
            oldestKey = k;
          }
        }
        if (oldestKey) this.cache.delete(oldestKey);
      }
    }
    c.touchedAt = Date.now();
    return c;
  }

  private dedupe<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const existing = this.inflight.get(key);
    if (existing) return existing as Promise<T>;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }

  private async loadQuote(code: string, force: boolean): Promise<{ quote: QuoteData; state: string }> {
    const c = this.slot(code);
    if (!force && c.quote && Date.now() - c.quote.at < QUOTE_TTL_MS) return c.quote;
    return this.dedupe(`quote:${code}`, async () => {
      const [{ quote }, states] = await Promise.all([
        this.rest.fetchQuote(code),
        this.rest.fetchMarketStates([code]).catch(() => ({}) as Record<string, { state: string; active: boolean }>),
      ]);
      const state = states[code]?.state ?? 'UNKNOWN';
      const entry = { at: Date.now(), quote, state };
      c.quote = entry;
      return entry;
    });
  }

  private async loadRecentBars(code: string, force: boolean): Promise<CandleBar[]> {
    const c = this.slot(code);
    if (!force && c.bars && Date.now() - c.bars.at < BARS_TTL_MS) return c.bars.bars;
    return this.dedupe(`bars:${code}`, async () => {
      const merged = new Map<number, CandleBar>();
      for (const b of c.bars?.bars ?? []) merged.set(b.time, b);
      const fresh = c.bars === undefined;
      let anyOk = false;
      let lastErr: unknown = null;
      for (const ext of EXT_MODES) {
        try {
          let bars: CandleBar[] = [];
          try {
            bars = await this.rest.fetchIntradayKlines(code, fresh ? 1000 : 120, ext);
          } catch (err) {
            if (!fresh) throw err;
            bars = await this.rest.fetchIntradayKlines(code, 360, ext);
          }
          anyOk = true;
          for (const b of bars) merged.set(b.time, b);
        } catch (err) {
          lastErr = err;
        }
      }
      if (!anyOk && merged.size === 0) {
        throw lastErr instanceof Error ? lastErr : new Error(`No intraday bars for ${code}`);
      }
      const sorted = Array.from(merged.values()).sort((a, b) => a.time - b.time);
      const capped = sorted.length > 7500 ? sorted.slice(sorted.length - 7500) : sorted;
      c.bars = { at: Date.now(), bars: capped };
      return capped;
    });
  }

  private buildLive(code: StockSymbol, quote: QuoteData, state: string, bars: CandleBar[]): LiveFeedSummary {
    const phase: MarketPhase = determineMarketPhase({ 'US.SPY': state }, 'spx');
    const etfLive = extractLiveSpyPrice(quote, phase);
    const last = bars[bars.length - 1] ?? null;
    const nowSec = Math.floor(Date.now() / 1000);
    const price = etfLive.price ?? quote.lastPrice ?? last?.close ?? null;
    return {
      activeSymbol: code,
      family: 'spx',
      indexSymbol: 'US..SPX',
      futureSymbol: 'US.ESmain',
      etfSymbol: 'US.SPY',

      spxPrice: null,
      spxPrevClose: null,
      spxChangeVal: null,
      spxChangeRate: null,
      spxOpen: quote.openPrice ?? null,
      spxHigh: quote.highPrice ?? null,
      spxLow: quote.lowPrice ?? null,
      spxVolume: quote.volume ?? null,
      spxDataTimeMs: quote.dataTimeMs || Date.now(),
      spxSource: phase === 'CLOSED' ? 'closed' : 'spx-rest',
      spxLatencyMs: null,

      esPrice: null,
      esObservedPrice: null,
      esImpliedPrice: null,
      esHalted: false,
      esPrevClose: null,
      esChangeVal: null,
      esChangeRate: null,
      esLatencyMs: null,

      // For a single stock the "ETF" slot carries the stock's own live price.
      spyPrice: price,
      spyPrevClose: quote.prevClosePrice > 0 ? quote.prevClosePrice : null,
      spyChangeVal: etfLive.changeVal,
      spyChangeRate: etfLive.changeRate,
      spySessionChangeVal: etfLive.sessionChangeVal,
      spySessionChangeRate: etfLive.sessionChangeRate,
      spySessionLabel: etfLive.label,
      spyLatencyMs: null,

      liveBasis: null,
      liveRatio: null,
      marketPhase: phase,
      marketStates: { 'US.SPY': state } as LiveFeedSummary['marketStates'],
      liveTradingDate: getTradingDayKey(last ? last.time : nowSec),
    };
  }

  async getSnapshot(code: StockSymbol, force = false): Promise<DashboardSnapshot> {
    const [{ quote, state }, bars] = await Promise.all([
      this.loadQuote(code, force),
      this.loadRecentBars(code, force),
    ]);
    const marked = markReal(bars);
    const live = this.buildLive(code, quote, state, bars);
    if (live.marketPhase !== 'CLOSED' && live.spyPrice !== null && live.spyPrice > 0) {
      const liveMinSec = Math.floor((live.spxDataTimeMs || Date.now()) / 60_000) * 60;
      if (marked.length > 0) {
        const last = marked[marked.length - 1]!;
        if (liveMinSec === last.time) {
          last.close = live.spyPrice;
          last.high = Math.max(last.high, live.spyPrice);
          last.low = Math.min(last.low, live.spyPrice);
        } else if (liveMinSec > last.time && liveMinSec - last.time <= 12 * 3600) {
          marked.push({
            time: liveMinSec,
            open: live.spyPrice,
            high: live.spyPrice,
            low: live.spyPrice,
            close: live.spyPrice,
            volume: 0,
            source: 'spx',
            synthetic: false,
          });
        }
      }
    }
    return {
      activeSymbol: code,
      provider: 'futu',
      serverTimeMs: Date.now(),
      polling: { ...this.getPolling() },
      transport: this.getTransport(),
      live,
      dailyMappings: {},
      bars: marked,
      lastBar: marked[marked.length - 1] ?? null,
    };
  }

  async getHistoryBefore(code: StockSymbol, beforeSec: number, num: number): Promise<HistoryPageResponse> {
    const started = performance.now();
    const target = Math.max(360, Math.min(2880, num));
    const merged = new Map<number, CandleBar>();
    let hasMore = false;
    for (const ext of EXT_MODES) {
      let cursorMs = Math.floor(beforeSec * 1000);
      for (let p = 0; p < Math.ceil(target / 360); p++) {
        try {
          const res = await this.rest.fetchHistoryKlines(code, 1, 360, cursorMs, ext);
          if (res.bars.length === 0) break;
          for (const b of res.bars) if (b.time < beforeSec) merged.set(b.time, b);
          if (res.hasMore) hasMore = true;
          const earliest = res.bars[0]!.time;
          const next =
            res.nextTimeMs !== null && res.nextTimeMs < cursorMs ? res.nextTimeMs : earliest * 1000;
          if (!res.hasMore || next >= cursorMs) break;
          cursorMs = next;
        } catch {
          break;
        }
      }
    }
    const bars = markReal(Array.from(merged.values()).sort((a, b) => a.time - b.time));
    return {
      symbol: code,
      dataSource: 'futu-api',
      bars,
      dailyMappings: {},
      hasMore: bars.length > 0 && hasMore,
      nextBeforeSec: bars.length > 0 ? bars[0]!.time : null,
      latencyMs: Math.round(performance.now() - started),
    };
  }

  async getDaily(code: StockSymbol): Promise<DailyHistoryResponse> {
    const started = performance.now();
    const c = this.slot(code);
    if (c.daily && Date.now() - c.daily.at < DAILY_TTL_MS) {
      return {
        symbol: code,
        dataSource: 'futu-api',
        bars: c.daily.bars,
        dailyMappings: {},
        latencyMs: Math.round(performance.now() - started),
      };
    }
    const bars = await this.dedupe(`daily:${code}`, async () => {
      const byTime = new Map<number, CandleBar>();
      let cursorMs = Date.now();
      for (let p = 0; p < 10; p++) {
        const res = await this.rest.fetchHistoryKlines(code, 2, 370, cursorMs, 0).catch((err) => {
          if (p === 0) throw err;
          return null;
        });
        if (!res || res.bars.length === 0) break;
        for (const b of res.bars) byTime.set(b.time, b);
        const earliest = res.bars[0]!.time;
        if (!res.hasMore) break;
        const next =
          res.nextTimeMs !== null && res.nextTimeMs < cursorMs ? res.nextTimeMs : earliest * 1000 - 1000;
        if (next >= cursorMs) break;
        cursorMs = next;
        await sleep(160);
      }
      const out = markReal(Array.from(byTime.values()).sort((a, b) => a.time - b.time));
      c.daily = { at: Date.now(), bars: out };
      return out;
    });
    return {
      symbol: code,
      dataSource: 'futu-api',
      bars,
      dailyMappings: {},
      latencyMs: Math.round(performance.now() - started),
    };
  }
}

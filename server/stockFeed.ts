import { sanitize1mBarSpikes } from '../shared/barSanitizer.ts';
import type {
  CandleBar,
  DailyHistoryResponse,
  DashboardSnapshot,
  DataProvider,
  HistoryPageResponse,
  LiveFeedSummary,
  MarketPhase,
  PollingConfig,
  QuoteData,
  StockSymbol,
  TransportStatus,
} from '../shared/types.ts';
import { stockSymbolToTicker } from '../shared/types.ts';
import { findRecentExtended1Gap, isUsExtended1Session } from '../shared/wsBarAggregator.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import type { MarketStore } from './store/types.ts';
import {
  determineMarketPhase,
  extractLiveSpyPrice,
  getTradingDayKey,
  inferUsMarketPhaseFromClock,
} from './synth.ts';
import { YehangsheRestClient, formatEtDate } from './yehangsheRest.ts';

/**
 * Single-stock market feed supporting both Yehangshe (D1 + REST/OHLC) and Futu Cloud REST.
 * Falls back gracefully to D1/Yehangshe when Futu OAuth is not authorized so M7 / SNDK / MU
 * and arbitrary stocks always load cleanly when backed by DO collector or Yehangshe API.
 */

const QUOTE_TTL_MS = 3_000;
const BARS_TTL_MS = 5_000;
const DAILY_TTL_MS = 10 * 60_000;
const YHS_CATCHUP_COOLDOWN_MS = 30_000;
const YHS_GAP_BACKFILL_COOLDOWN_MS = 10 * 60_000;
const YHS_SAME_GAP_COOLDOWN_MS = 30 * 60_000;
const YHS_STALE_MATERIALIZE_RETRY_MS = 15_000;
const FUTU_OVERNIGHT_COOLDOWN_MS = 15_000;
const MAX_CACHED_TICKERS = 24;
/** Futu `extended_time`: 1 = pre + regular + after-hours, 2 = overnight + regular. Union is the full 24h session. */
const EXT_MODES = [1, 2] as const;

interface StockBarsCacheEntry {
  at: number;
  bars: CandleBar[];
  ext1StartSec: number | null;
  ext2StartSec: number | null;
}

interface StockCache {
  quote?: { at: number; quote: QuoteData; state: string };
  bars?: StockBarsCacheEntry;
  daily?: { at: number; bars: CandleBar[] };
  yhsCatchupAt?: number;
  yhsGapBackfillKey?: string;
  yhsGapBackfillAt?: number;
  yhsGapBackfillCooldownMs?: number;
  yhsDailyAt?: number;
  futuOvernightAt?: number;
  touchedAt: number;
}

export interface StockFeedRequestOpts {
  provider?: DataProvider;
  yehangsheApiKey?: string;
  hasFutuAuth?: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function markReal(bars: readonly CandleBar[]): CandleBar[] {
  return bars.map((b) => ({ ...b, source: 'spx' as const, synthetic: false }));
}

function mergeBarLists(a: readonly CandleBar[], b: readonly CandleBar[]): CandleBar[] {
  const map = new Map<number, CandleBar>();
  for (const bar of a) map.set(bar.time, bar);
  for (const bar of b) map.set(bar.time, bar);
  return Array.from(map.values()).sort((x, y) => x.time - y.time);
}

function addCalendarDays(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

export class StockFeed {
  private readonly cache = new Map<string, StockCache>();
  private readonly inflight = new Map<string, Promise<unknown>>();

  private readonly rest: FutuCloudRestClient;
  private readonly store: MarketStore;
  private readonly yehangshe: YehangsheRestClient;
  private readonly getTransport: () => TransportStatus;
  private readonly getPolling: () => PollingConfig;

  constructor(
    rest: FutuCloudRestClient,
    store: MarketStore,
    yehangshe: YehangsheRestClient,
    getTransport: () => TransportStatus,
    getPolling: () => PollingConfig,
  ) {
    this.rest = rest;
    this.store = store;
    this.yehangshe = yehangshe;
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

  private async ensureInstrumentRegistered(code: StockSymbol): Promise<void> {
    const ticker = stockSymbolToTicker(code);
    await this.store.registerInstrument({
      symbol: code,
      name: ticker,
      assetClass: 'stock',
      underlying: null,
      extendedTime: 1,
      tickSize: 0.01,
    });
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

  private async loadRecentBars(
    code: string,
    force: boolean,
  ): Promise<{ bars: CandleBar[]; ext1StartSec: number | null; ext2StartSec: number | null }> {
    const c = this.slot(code);
    if (!force && c.bars && Date.now() - c.bars.at < BARS_TTL_MS) {
      return {
        bars: c.bars.bars,
        ext1StartSec: c.bars.ext1StartSec,
        ext2StartSec: c.bars.ext2StartSec,
      };
    }
    return this.dedupe(`bars:${code}`, async () => {
      const merged = new Map<number, CandleBar>();
      for (const b of c.bars?.bars ?? []) merged.set(b.time, b);
      const fresh = c.bars === undefined;
      let ext1StartSec = c.bars?.ext1StartSec ?? null;
      let ext2StartSec = c.bars?.ext2StartSec ?? null;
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
          if (bars.length > 0) {
            let earliest = bars[0]!.time;
            for (const b of bars) {
              if (b.time < earliest) earliest = b.time;
              merged.set(b.time, b);
            }
            if (ext === 1) {
              ext1StartSec = ext1StartSec === null ? earliest : Math.min(ext1StartSec, earliest);
            } else if (ext === 2) {
              ext2StartSec = ext2StartSec === null ? earliest : Math.min(ext2StartSec, earliest);
            }
          }
        } catch (err) {
          lastErr = err;
        }
      }
      if (!anyOk && merged.size === 0) {
        throw lastErr instanceof Error ? lastErr : new Error(`No intraday bars for ${code}`);
      }
      const sorted = Array.from(merged.values()).sort((a, b) => a.time - b.time);
      const capped = sorted.length > 7500 ? sorted.slice(sorted.length - 7500) : sorted;
      c.bars = { at: Date.now(), bars: capped, ext1StartSec, ext2StartSec };
      return { bars: capped, ext1StartSec, ext2StartSec };
    });
  }

  private async loadYehangsheAndStoredBars(
    code: StockSymbol,
    yehangsheApiKey?: string,
    force = false,
    hasFutuAuth = false,
  ): Promise<{ bars1m: CandleBar[]; dailyBars: CandleBar[] }> {
    const c = this.slot(code);
    const [stored1m, stored1d] = await Promise.all([
      this.store.getLatestBars(code, 1, 3000).catch(() => [] as CandleBar[]),
      this.store.getLatestBars(code, 2, 1000).catch(() => [] as CandleBar[]),
    ]);

    let bars1m = stored1m;
    let dailyBars = stored1d;
    const nowMs = Date.now();
    const phase = inferUsMarketPhaseFromClock(nowMs);
    const todayEt = formatEtDate(nowMs);
    const latestSec = bars1m.length > 0 ? bars1m[bars1m.length - 1]!.time : 0;
    const staleSec = nowMs / 1000 - latestSec;
    const skipRedundantOvernightYhs = phase === 'OVERNIGHT' && !force && bars1m.length >= 30 && staleSec < 12 * 3600;
    const recentGap = !skipRedundantOvernightYhs ? findRecentExtended1Gap(bars1m, nowMs) : null;
    const gapCooldownMs =
      c.yhsGapBackfillKey === recentGap?.key
        ? (c.yhsGapBackfillCooldownMs ?? YHS_SAME_GAP_COOLDOWN_MS)
        : YHS_GAP_BACKFILL_COOLDOWN_MS;
    const shouldGapBackfill =
      Boolean(yehangsheApiKey) &&
      recentGap !== null &&
      (!c.yhsGapBackfillAt || nowMs - c.yhsGapBackfillAt >= gapCooldownMs);
    const shouldCatchup =
      Boolean(yehangsheApiKey) &&
      !skipRedundantOvernightYhs &&
      (force ||
        bars1m.length < 30 ||
        shouldGapBackfill ||
        (staleSec > 120 && (!c.yhsCatchupAt || nowMs - c.yhsCatchupAt >= YHS_CATCHUP_COOLDOWN_MS)));

    if (shouldCatchup && yehangsheApiKey) {
      c.yhsCatchupAt = nowMs;
      try {
        await this.ensureInstrumentRegistered(code);
        const retryBudget = force || shouldGapBackfill || bars1m.length === 0 ? 2 : 0;
        const ohlc = await this.yehangshe.fetchLatestOhlc1m(yehangsheApiKey, code, retryBudget);
        if (recentGap) {
          c.yhsGapBackfillKey = recentGap.key;
          c.yhsGapBackfillAt = nowMs;
          const ohlcMaxSec = ohlc.length > 0 ? ohlc[ohlc.length - 1]!.time : 0;
          c.yhsGapBackfillCooldownMs =
            ohlcMaxSec < recentGap.nextTimeSec
              ? YHS_STALE_MATERIALIZE_RETRY_MS
              : YHS_SAME_GAP_COOLDOWN_MS;
        }
        if (ohlc.length > 0) {
          await this.store.upsertBars(code, 1, ohlc, 'yehangshe-1m');
          bars1m = mergeBarLists(bars1m, ohlc);
        } else if (bars1m.length < 10) {
          const fromDate = addCalendarDays(todayEt, -2);
          const rangeRes = await this.yehangshe.fetchBarsRange(
            yehangsheApiKey,
            code,
            '1m',
            fromDate,
            todayEt,
            2,
            0,
          );
          if (rangeRes.bars.length > 0) {
            await this.store.upsertBars(code, 1, rangeRes.bars, 'yehangshe-1m');
            bars1m = mergeBarLists(bars1m, rangeRes.bars);
          }
        }
      } catch (err) {
        if (recentGap) {
          c.yhsGapBackfillKey = recentGap.key;
          c.yhsGapBackfillAt = nowMs;
          c.yhsGapBackfillCooldownMs = YHS_STALE_MATERIALIZE_RETRY_MS;
        }
        if (bars1m.length === 0) {
          console.warn(`[stockFeed:1m:${code}]`, err instanceof Error ? err.message : err);
        }
      }
    }

    if (
      hasFutuAuth &&
      (phase === 'OVERNIGHT' || force) &&
      (force || !c.futuOvernightAt || nowMs - c.futuOvernightAt >= FUTU_OVERNIGHT_COOLDOWN_MS)
    ) {
      c.futuOvernightAt = nowMs;
      try {
        const ext2Bars = await this.rest.fetchIntradayKlines(code, 360, 2);
        const overnightBars = ext2Bars.filter((b) => !isUsExtended1Session(b.time));
        if (overnightBars.length > 0) {
          await this.ensureInstrumentRegistered(code);
          await this.store.upsertBars(code, 1, overnightBars, 'futu-cur-1m');
          bars1m = mergeBarLists(bars1m, overnightBars);
        }
      } catch {
        // Non-fatal if Futu overnight REST is temporarily unavailable
      }
    }

    const latestDailySec = dailyBars.length > 0 ? dailyBars[dailyBars.length - 1]!.time : 0;
    const shouldDaily =
      Boolean(yehangsheApiKey) &&
      (dailyBars.length === 0 || (nowMs / 1000 - latestDailySec > 7 * 86400 && (!c.yhsDailyAt || nowMs - c.yhsDailyAt >= DAILY_TTL_MS)));

    if (shouldDaily && yehangsheApiKey) {
      c.yhsDailyAt = nowMs;
      try {
        await this.ensureInstrumentRegistered(code);
        const from1d = addCalendarDays(todayEt, -360);
        const res1d = await this.yehangshe.fetchBarsRange(
          yehangsheApiKey,
          code,
          '1d',
          from1d,
          todayEt,
          1,
          0,
        );
        if (res1d.bars.length > 0) {
          await this.store.upsertBars(code, 2, res1d.bars, 'yehangshe-1d');
          dailyBars = mergeBarLists(dailyBars, res1d.bars);
        }
      } catch {
        // Non-fatal if daily REST unavailable
      }
    }

    return { bars1m, dailyBars };
  }

  private buildLiveFromBars(
    code: StockSymbol,
    bars1m: readonly CandleBar[],
    dailyBars: readonly CandleBar[],
  ): LiveFeedSummary {
    const nowSec = Math.floor(Date.now() / 1000);
    const last = bars1m[bars1m.length - 1] ?? null;
    const phase = inferUsMarketPhaseFromClock(Date.now());
    const lastDay = last ? formatEtDate(last.time * 1000) : '';
    const prevDaily = [...dailyBars].reverse().find((b) => formatEtDate(b.time * 1000) < lastDay);
    const prevClose = prevDaily?.close ?? null;
    const price = last?.close ?? null;
    const changeVal = price !== null && prevClose !== null ? +(price - prevClose).toFixed(4) : null;
    const changeRate =
      changeVal !== null && prevClose !== null && prevClose > 0
        ? +((changeVal / prevClose) * 100).toFixed(4)
        : null;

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
      spxOpen: null,
      spxHigh: null,
      spxLow: null,
      spxVolume: null,
      spxDataTimeMs: last ? last.time * 1000 : Date.now(),
      spxSource: phase === 'CLOSED' ? 'closed' : 'spx-ws',
      spxLatencyMs: null,

      esPrice: null,
      esObservedPrice: null,
      esImpliedPrice: null,
      esHalted: false,
      esPrevClose: null,
      esChangeVal: null,
      esChangeRate: null,
      esLatencyMs: null,

      spyPrice: price,
      spyPrevClose: prevClose,
      spyChangeVal: changeVal,
      spyChangeRate: changeRate,
      spySessionChangeVal: null,
      spySessionChangeRate: null,
      spySessionLabel: phase === 'PRE_MARKET' ? '盘前' : phase === 'AFTER_HOURS' ? '盘后' : phase === 'OVERNIGHT' ? '夜盘' : '常规',
      spyLatencyMs: null,

      liveBasis: null,
      liveRatio: null,
      marketPhase: phase,
      marketStates: {} as LiveFeedSummary['marketStates'],
      liveTradingDate: getTradingDayKey(last ? last.time : nowSec),
    };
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

  async getSnapshot(
    code: StockSymbol,
    force = false,
    opts?: StockFeedRequestOpts,
  ): Promise<DashboardSnapshot> {
    const preferYehangshe = opts?.provider === 'yehangshe' || !opts?.hasFutuAuth;
    if (preferYehangshe) {
      const { bars1m, dailyBars } = await this.loadYehangsheAndStoredBars(
        code,
        opts?.yehangsheApiKey,
        force,
        Boolean(opts?.hasFutuAuth),
      );
      const sanitized1m = sanitize1mBarSpikes(bars1m).bars;
      const marked = markReal(sanitized1m);
      const live = this.buildLiveFromBars(code, marked, dailyBars);
      return {
        activeSymbol: code,
        provider: 'yehangshe',
        serverTimeMs: Date.now(),
        polling: { ...this.getPolling() },
        transport: this.getTransport(),
        live,
        dailyMappings: {},
        bars: marked,
        lastBar: marked[marked.length - 1] ?? null,
      };
    }

    const [{ quote, state }, { bars: futuBars, ext1StartSec, ext2StartSec }, stored1m] =
      await Promise.all([
        this.loadQuote(code, force),
        this.loadRecentBars(code, force),
        this.store.getLatestBars(code, 1, 2000).catch(() => [] as CandleBar[]),
      ]);
    const filteredStored =
      stored1m.length > 0
        ? stored1m.filter((b) => {
            if (ext1StartSec !== null && b.time >= ext1StartSec && isUsExtended1Session(b.time)) {
              return false;
            }
            if (ext2StartSec !== null && b.time >= ext2StartSec && !isUsExtended1Session(b.time)) {
              return false;
            }
            return true;
          })
        : [];
    const mergedBars = filteredStored.length > 0 ? mergeBarLists(filteredStored, futuBars) : futuBars;
    const sanitizedBars = sanitize1mBarSpikes(mergedBars).bars;
    const marked = markReal(sanitizedBars);
    const live = this.buildLive(code, quote, state, sanitizedBars);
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

  async getHistoryBefore(
    code: StockSymbol,
    beforeSec: number,
    num: number,
    opts?: StockFeedRequestOpts,
  ): Promise<HistoryPageResponse> {
    const started = performance.now();
    const target = Math.max(360, Math.min(2880, num));
    const preferYehangshe = opts?.provider === 'yehangshe' || !opts?.hasFutuAuth;
    if (preferYehangshe) {
      let bars = await this.store.getBarsBefore(code, 1, beforeSec, target).catch(() => [] as CandleBar[]);
      if (bars.length < 120 && opts?.yehangsheApiKey) {
        const endDate = formatEtDate(beforeSec * 1000);
        const startDate = addCalendarDays(endDate, -10);
        try {
          await this.ensureInstrumentRegistered(code);
          const res = await this.yehangshe.fetchBarsRange(opts.yehangsheApiKey, code, '1m', startDate, endDate, 6);
          if (res.bars.length > 0) {
            await this.store.upsertBars(code, 1, res.bars, 'yehangshe-1m');
            bars = mergeBarLists(bars, res.bars.filter((b) => b.time < beforeSec));
          }
        } catch {
          // Return stored bars if any
        }
      }
      const marked = markReal(sanitize1mBarSpikes(bars).bars);
      return {
        symbol: code,
        dataSource: bars.length > 0 && !opts?.yehangsheApiKey ? 'sqlite' : 'yehangshe-api',
        bars: marked,
        dailyMappings: {},
        hasMore: marked.length > 0 && Boolean(opts?.yehangsheApiKey),
        nextBeforeSec: marked.length > 0 ? marked[0]!.time : null,
        latencyMs: Math.round(performance.now() - started),
      };
    }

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
    const bars = markReal(
      sanitize1mBarSpikes(Array.from(merged.values()).sort((a, b) => a.time - b.time)).bars,
    );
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

  async getDaily(code: StockSymbol, opts?: StockFeedRequestOpts): Promise<DailyHistoryResponse> {
    const started = performance.now();
    const preferYehangshe = opts?.provider === 'yehangshe' || !opts?.hasFutuAuth;
    if (preferYehangshe) {
      let bars = await this.store.getLatestBars(code, 2, 1000).catch(() => [] as CandleBar[]);
      if (bars.length < 30 && opts?.yehangsheApiKey) {
        const todayEt = formatEtDate(Date.now());
        const from1d = addCalendarDays(todayEt, -365);
        try {
          await this.ensureInstrumentRegistered(code);
          const res = await this.yehangshe.fetchBarsRange(opts.yehangsheApiKey, code, '1d', from1d, todayEt, 6);
          if (res.bars.length > 0) {
            await this.store.upsertBars(code, 2, res.bars, 'yehangshe-1d');
            bars = mergeBarLists(bars, res.bars);
          }
        } catch {
          // ignore
        }
      }
      return {
        symbol: code,
        dataSource: bars.length > 0 && !opts?.yehangsheApiKey ? 'sqlite' : 'yehangshe-api',
        bars: markReal(bars),
        dailyMappings: {},
        latencyMs: Math.round(performance.now() - started),
      };
    }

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

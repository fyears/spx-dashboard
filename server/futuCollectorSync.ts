import type { CandleBar, DailyMapping, TrackedSymbol } from '../shared/types.ts';
import { isUsExtended1Session } from '../shared/wsBarAggregator.ts';
import { FutuApiError, type FutuCloudRestClient } from './futuRest.ts';
import type { EtClockSnapshot } from './marketSchedule.ts';
import type { MarketStore } from './store/types.ts';
import { computeAlignedMappingsFromSamples, computeDailyMappings, getCashDateKey } from './synth.ts';
import { formatEtDate } from './yehangsheRest.ts';

export const FUTU_INTRADAY_FUTURES: readonly TrackedSymbol[] = ['US.ESmain', 'US.NQmain'];
export const FUTU_INTRADAY_INDICES: readonly TrackedSymbol[] = ['US..SPX', 'US..NDX'];
export const FUTU_EOD_DAILY_SYMBOLS: readonly TrackedSymbol[] = [
  'US..SPX',
  'US.ESmain',
  'US.SPY',
  'US..NDX',
  'US.NQmain',
  'US.QQQ',
];

const MAPPING_FAMILIES: ReadonlyArray<{
  indexSymbol: 'US..SPX' | 'US..NDX';
  futureSymbol: 'US.ESmain' | 'US.NQmain';
  etfSymbol: 'US.SPY' | 'US.QQQ';
}> = [
  { indexSymbol: 'US..SPX', futureSymbol: 'US.ESmain', etfSymbol: 'US.SPY' },
  { indexSymbol: 'US..NDX', futureSymbol: 'US.NQmain', etfSymbol: 'US.QQQ' },
];

export interface FutuCollectorSyncCursorState {
  lastSyncedBarSec: Map<string, number>;
  eodSyncedDate: string | null;
}

export function createFutuCollectorSyncCursor(): FutuCollectorSyncCursorState {
  return {
    lastSyncedBarSec: new Map<string, number>(),
    eodSyncedDate: null,
  };
}

export interface FutuIntradaySyncResult {
  barsWritten: number;
  d1RowsWritten: number;
  syncedSymbols: string[];
  rateLimited: boolean;
  authError: string | null;
  errors: string[];
}

export interface FutuEodSyncResult {
  barsWritten: number;
  mappingsWritten: number;
  d1RowsWritten: number;
  eodComplete: boolean;
  rateLimited: boolean;
  authError: string | null;
  errors: string[];
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function computeFutureFetchCount(lastSec: number | undefined, nowMs: number): number {
  if (lastSec === undefined) return 180;
  const elapsedMins = Math.ceil((nowMs / 1000 - lastSec) / 60);
  return Math.min(360, Math.max(30, elapsedMins + 20));
}

function computeIndexFetchCount(
  lastSec: number | undefined,
  nowMs: number,
  clock: EtClockSnapshot,
): number {
  if (lastSec !== undefined && formatEtDate(lastSec * 1000) === clock.dateStr) {
    const elapsedMins = Math.ceil((nowMs / 1000 - lastSec) / 60);
    return Math.min(370, Math.max(20, elapsedMins + 10));
  }
  const minsSinceOpen = Math.max(0, clock.mins - (9 * 60 + 30));
  return Math.min(370, Math.max(20, minsSinceOpen + 10));
}

/**
 * Incrementally pulls closed 1m Futu bars for CME futures (US.ESmain, US.NQmain) and/or
 * official cash index constituent-volume bars (US..SPX, US..NDX) into D1/SQLite.
 */
export async function syncFutuIntradayBars(opts: {
  store: MarketStore;
  rest: FutuCloudRestClient;
  cursor: FutuCollectorSyncCursorState;
  nowMs: number;
  clock: EtClockSnapshot;
  includeFutures: boolean;
  includeIndices: boolean;
  paceMs?: number;
}): Promise<FutuIntradaySyncResult> {
  const { store, rest, cursor, nowMs, clock, includeFutures, includeIndices } = opts;
  const paceMs = opts.paceMs ?? 120;
  const currentMinuteSec = Math.floor(nowMs / 60_000) * 60;

  const targets: Array<{ symbol: TrackedSymbol; kind: 'future' | 'index' }> = [];
  if (includeFutures) {
    for (const symbol of FUTU_INTRADAY_FUTURES) targets.push({ symbol, kind: 'future' });
  }
  if (includeIndices) {
    for (const symbol of FUTU_INTRADAY_INDICES) targets.push({ symbol, kind: 'index' });
  }

  let barsWritten = 0;
  let d1RowsWritten = 0;
  const syncedSymbols: string[] = [];
  let rateLimited = false;
  let authError: string | null = null;
  const errors: string[] = [];

  for (let i = 0; i < targets.length; i++) {
    const target = targets[i]!;
    if (i > 0 && paceMs > 0) {
      await sleep(paceMs);
    }

    if (!cursor.lastSyncedBarSec.has(target.symbol)) {
      const meta = await store.getLatestBarMeta(target.symbol, 1).catch(() => null);
      if (meta && !meta.isPartial) {
        if (target.kind === 'future' && meta.source.startsWith('futu-')) {
          cursor.lastSyncedBarSec.set(target.symbol, meta.time);
        } else if (
          target.kind === 'index' &&
          (meta.source === 'futu-cur-1m' || meta.source === 'futu-hist-1m')
        ) {
          cursor.lastSyncedBarSec.set(target.symbol, meta.time);
        }
      }
    }

    const lastSec = cursor.lastSyncedBarSec.get(target.symbol);
    try {
      let bars: CandleBar[];
      let source: string;

      if (target.kind === 'future') {
        const num = computeFutureFetchCount(lastSec, nowMs);
        const res = await rest.fetchHistoryKlines(target.symbol, 1, num, nowMs, 0);
        bars = res.bars;
        source = 'futu-hist-1m';
      } else {
        const num = computeIndexFetchCount(lastSec, nowMs, clock);
        let curBars: CandleBar[] = [];
        try {
          curBars = await rest.fetchIntradayKlines(target.symbol, num, 0);
        } catch (err) {
          if (err instanceof FutuApiError && (err.rateLimited || err.unauthorized)) {
            throw err;
          }
          curBars = [];
        }
        if (curBars.length > 0) {
          bars = curBars;
          source = 'futu-cur-1m';
        } else {
          const histRes = await rest.fetchHistoryKlines(target.symbol, 1, num, nowMs, 0);
          bars = histRes.bars;
          source = 'futu-hist-1m';
        }
      }

      const closed = bars.filter((b) => b.time < currentMinuteSec);
      const toWrite = lastSec !== undefined ? closed.filter((b) => b.time >= lastSec - 120) : closed;
      if (toWrite.length > 0) {
        const written = await store.upsertBars(target.symbol, 1, toWrite, source);
        barsWritten += written;
        d1RowsWritten += Math.max(written, toWrite.length);
      }
      if (closed.length > 0) {
        const maxClosedTime = closed[closed.length - 1]!.time;
        cursor.lastSyncedBarSec.set(target.symbol, Math.max(lastSec ?? 0, maxClosedTime));
        syncedSymbols.push(target.symbol);
      }
    } catch (err) {
      if (err instanceof FutuApiError) {
        if (err.rateLimited) {
          rateLimited = true;
          errors.push(`${target.symbol}: ${err.message}`);
          break;
        }
        if (err.unauthorized) {
          authError = err.message;
          errors.push(`${target.symbol}: ${err.message}`);
          break;
        }
      }
      errors.push(`${target.symbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    barsWritten,
    d1RowsWritten,
    syncedSymbols,
    rateLimited,
    authError,
    errors,
  };
}

/**
 * End-of-day pass:
 * 1) Repairs any recent zero-volume US..SPX / US..NDX 1m trading dates via Futu history-kline.
 * 2) Syncs ktype=2 daily bars for all 6 core symbols (SPX/ES/SPY/NDX/NQ/QQQ).
 * 3) Recomputes and persists dirty daily_mappings (basis & ratio) for SPX and NDX families.
 */
export async function syncFutuEodDailyAndMappings(opts: {
  store: MarketStore;
  rest: FutuCloudRestClient;
  cursor: FutuCollectorSyncCursorState;
  nowMs: number;
  etDate: string;
  clockMins: number;
  paceMs?: number;
}): Promise<FutuEodSyncResult> {
  const { store, rest, cursor, nowMs, etDate, clockMins } = opts;
  const paceMs = opts.paceMs ?? 120;

  let barsWritten = 0;
  let mappingsWritten = 0;
  let d1RowsWritten = 0;
  let rateLimited = false;
  let authError: string | null = null;
  const errors: string[] = [];
  let paceNeeded = false;

  const maybePace = async () => {
    if (paceNeeded && paceMs > 0) {
      await sleep(paceMs);
    }
    paceNeeded = true;
  };

  // Phase 1: Repair zero-volume cash index 1m dates (most recent 3 dates)
  for (const sym of FUTU_INTRADAY_INDICES) {
    if (rateLimited || authError) break;
    const zeroDates = await store.findZeroVolumeDates(sym, 1, 3).catch(() => [] as string[]);
    for (const tradeDate of zeroDates) {
      if (rateLimited || authError) break;
      try {
        await maybePace();
        const endMs = Date.parse(`${tradeDate}T22:00:00Z`);
        const res = await rest.fetchHistoryKlines(sym, 1, 370, endMs, 0);
        const withVol = res.bars.filter((b) => (b.volume ?? 0) > 0);
        if (withVol.length > 0) {
          const written = await store.upsertBars(sym, 1, withVol, 'futu-hist-1m');
          barsWritten += written;
          d1RowsWritten += Math.max(written, withVol.length);
        }
        if (res.bars.length >= 370 && res.bars[0]) {
          await maybePace();
          const morning = await rest.fetchHistoryKlines(sym, 1, 120, res.bars[0].time * 1000, 0);
          const mWithVol = morning.bars.filter((b) => (b.volume ?? 0) > 0);
          if (mWithVol.length > 0) {
            const written = await store.upsertBars(sym, 1, mWithVol, 'futu-hist-1m');
            barsWritten += written;
            d1RowsWritten += Math.max(written, mWithVol.length);
          }
        }
      } catch (err) {
        if (err instanceof FutuApiError) {
          if (err.rateLimited) {
            rateLimited = true;
            errors.push(`repair:${sym}:${tradeDate}: ${err.message}`);
            break;
          }
          if (err.unauthorized) {
            authError = err.message;
            errors.push(`repair:${sym}:${tradeDate}: ${err.message}`);
            break;
          }
        }
        errors.push(`repair:${sym}:${tradeDate}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // Phase 2: Sync daily bars (ktype=2) for all 6 tracked symbols
  const dailyBySym = new Map<TrackedSymbol, CandleBar[]>();
  for (const sym of FUTU_EOD_DAILY_SYMBOLS) {
    if (rateLimited || authError) break;
    try {
      await maybePace();
      const res = await rest.fetchHistoryKlines(sym, 2, 10, nowMs, 0);
      if (res.bars.length > 0) {
        dailyBySym.set(sym, res.bars);
        const written = await store.upsertBars(sym, 2, res.bars, 'futu-1d');
        barsWritten += written;
        d1RowsWritten += Math.max(written, res.bars.length);
      }
    } catch (err) {
      if (err instanceof FutuApiError) {
        if (err.rateLimited) {
          rateLimited = true;
          errors.push(`daily:${sym}: ${err.message}`);
          break;
        }
        if (err.unauthorized) {
          authError = err.message;
          errors.push(`daily:${sym}: ${err.message}`);
          break;
        }
      }
      errors.push(`daily:${sym}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Phase 3: Recompute & persist dirty daily_mappings for SPX and NDX families
  for (const fam of MAPPING_FAMILIES) {
    try {
      const existing = await store.getAllDailyMappings(fam.indexSymbol);
      const unalignedDates = await store.findUnaligned1mDates(
        fam.indexSymbol,
        fam.futureSymbol,
        fam.etfSymbol,
      );
      const targetDates = Array.from(new Set([...unalignedDates, etDate]));
      const samples = await store.getAligned1mDailySamples(
        fam.indexSymbol,
        fam.futureSymbol,
        fam.etfSymbol,
        targetDates,
      );
      const precomputedAligned = computeAlignedMappingsFromSamples(samples);

      const loadDaily = async (sym: TrackedSymbol): Promise<CandleBar[]> =>
        dailyBySym.get(sym) ?? (await store.getLatestBars(sym, 2, 10).catch(() => []));

      const [spxDaily, esDaily, spyDaily] = await Promise.all([
        loadDaily(fam.indexSymbol),
        loadDaily(fam.futureSymbol),
        loadDaily(fam.etfSymbol),
      ]);

      const computed = computeDailyMappings({
        spx1m: [],
        es1m: [],
        spy1m: [],
        spxDaily,
        esDaily,
        spyDaily,
        existing,
        precomputedAligned,
      });

      const dirty: DailyMapping[] = [];
      for (const m of Object.values(computed.mappings)) {
        if (m.basis === null && m.ratio === null) continue;
        const prev = existing[m.date];
        if (
          !prev ||
          prev.basis !== m.basis ||
          prev.ratio !== m.ratio ||
          prev.basisSource !== m.basisSource ||
          prev.ratioSource !== m.ratioSource
        ) {
          dirty.push(m);
        }
      }

      if (dirty.length > 0) {
        await store.upsertDailyMappings(
          fam.indexSymbol,
          dirty,
          fam.futureSymbol,
          fam.etfSymbol,
        );
        mappingsWritten += dirty.length;
        d1RowsWritten += dirty.length;
      }
    } catch (err) {
      errors.push(`mapping:${fam.indexSymbol}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  const spxHasTodayDaily = (dailyBySym.get('US..SPX') ?? []).some(
    (b) => getCashDateKey(b.time) === etDate,
  );
  const eodComplete = !rateLimited && !authError && (spxHasTodayDaily || clockMins >= 16 * 60 + 25);
  if (eodComplete) {
    cursor.eodSyncedDate = etDate;
  }

  return {
    barsWritten,
    mappingsWritten,
    d1RowsWritten,
    eodComplete,
    rateLimited,
    authError,
    errors,
  };
}

/**
 * Incrementally pulls closed Blue Ocean overnight 1m bars (`extended_time=2` `/cur-kline`,
 * 0 `history-kline` unique-symbol quota) for overnight stocks & ETFs (`US.SPY`, `US.QQQ`,
 * watchlist equities). On cold start (`cursor` missing), fetches `num=360` (max supported by
 * Futu `/cur-kline`, covering 6 hours) rather than seeding from `getLatestBarMeta` so any earlier
 * overnight DO outage gap is healed even when later WS bars already exist.
 */
export async function syncFutuOvernightStocks(opts: {
  store: MarketStore;
  rest: FutuCloudRestClient;
  cursor: FutuCollectorSyncCursorState;
  symbols: readonly string[];
  nowMs: number;
  paceMs?: number;
  ensureRegistered?: (symbol: string) => Promise<void>;
}): Promise<FutuIntradaySyncResult> {
  const { store, rest, cursor, symbols, nowMs, ensureRegistered } = opts;
  const paceMs = opts.paceMs ?? 250;
  const currentMinuteSec = Math.floor(nowMs / 60_000) * 60;

  const uniqueSymbols: string[] = [];
  const seen = new Set<string>();
  for (const raw of symbols) {
    const clean = raw.trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    uniqueSymbols.push(clean);
  }

  let barsWritten = 0;
  let d1RowsWritten = 0;
  const syncedSymbols: string[] = [];
  let rateLimited = false;
  let authError: string | null = null;
  const errors: string[] = [];

  for (let i = 0; i < uniqueSymbols.length; i++) {
    const sym = uniqueSymbols[i]!;
    if (i > 0 && paceMs > 0) {
      await sleep(paceMs);
    }

    const cursorKey = `overnight:${sym}`;
    const lastSec = cursor.lastSyncedBarSec.get(cursorKey);
    const num =
      lastSec === undefined
        ? 360
        : Math.min(360, Math.max(30, Math.ceil((nowMs / 1000 - lastSec) / 60) + 20));

    try {
      const bars = await rest.fetchIntradayKlines(sym, num, 2);
      const closed = bars.filter((b) => !isUsExtended1Session(b.time) && b.time < currentMinuteSec);
      const toWrite = lastSec !== undefined ? closed.filter((b) => b.time >= lastSec - 180) : closed;
      if (toWrite.length > 0) {
        if (ensureRegistered) {
          await ensureRegistered(sym);
        }
        const written = await store.upsertBars(sym, 1, toWrite, 'futu-cur-1m');
        barsWritten += written;
        d1RowsWritten += Math.max(written, toWrite.length);
      }
      if (closed.length > 0) {
        const maxClosedTime = closed[closed.length - 1]!.time;
        cursor.lastSyncedBarSec.set(cursorKey, Math.max(lastSec ?? 0, maxClosedTime));
        syncedSymbols.push(sym);
      }
    } catch (err) {
      if (err instanceof FutuApiError) {
        if (err.rateLimited) {
          rateLimited = true;
          errors.push(`${sym}: ${err.message}`);
          break;
        }
        if (err.unauthorized) {
          authError = err.message;
          errors.push(`${sym}: ${err.message}`);
          break;
        }
      }
      errors.push(`${sym}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    barsWritten,
    d1RowsWritten,
    syncedSymbols,
    rateLimited,
    authError,
    errors,
  };
}

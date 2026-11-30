import { getTradingDayKey } from '../shared/resample.ts';
import { isUsRegularTradingHour } from '../shared/wsBarAggregator.ts';
import type {
  CandleBar,
  DailyMapping,
  MarketPhase,
  QuoteData,
} from '../shared/types.ts';
import type { Aligned1mSample } from './store/types.ts';

export { getTradingDayKey };

const ES_TICK = 0.25;

const etDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const etHmFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function roundEsTick(price: number): number {
  return Math.round(price / ES_TICK) * ES_TICK;
}

export function round2(price: number): number {
  return Math.round(price * 100) / 100;
}

/** US Eastern calendar date YYYY-MM-DD for cash session alignment. */
export function getCashDateKey(timeSec: number): string {
  return etDateFmt.format(new Date(timeSec * 1000));
}

function getEtMinutesOfDay(timeSec: number): number {
  const parts = etHmFmt.formatToParts(new Date(timeSec * 1000));
  let h = 0;
  let m = 0;
  for (const p of parts) {
    if (p.type === 'hour') h = Number(p.value) % 24;
    if (p.type === 'minute') m = Number(p.value);
  }
  return h * 60 + m;
}

/** Interior US regular cash-session minute [09:31, 15:59] ET (excludes 09:30 open & 16:00 close auction skew). */
function isInteriorCashMinute(timeSec: number): boolean {
  const mins = getEtMinutesOfDay(timeSec);
  return mins >= 9 * 60 + 31 && mins <= 15 * 60 + 59;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function isActiveSessionState(state: string, token: string): boolean {
  return state.includes(token) && !state.includes('END') && !state.includes('CLOSE');
}

const etClockFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

export function inferUsMarketPhaseFromClock(nowMs = Date.now()): MarketPhase {
  const parts = etClockFmt.formatToParts(new Date(nowMs));
  let weekday = '';
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') weekday = p.value;
    if (p.type === 'hour') hour = Number(p.value) % 24;
    if (p.type === 'minute') minute = Number(p.value);
  }
  const mins = hour * 60 + minute;
  if (weekday === 'Sat') return 'CLOSED';
  if (weekday === 'Sun') return mins >= 20 * 60 ? 'OVERNIGHT' : 'CLOSED';
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) return 'CASH';
  if (mins >= 4 * 60 && mins < 9 * 60 + 30) return 'PRE_MARKET';
  if (mins >= 16 * 60 && mins < 20 * 60) return 'AFTER_HOURS';
  if (mins < 4 * 60) return 'OVERNIGHT';
  return weekday === 'Fri' ? 'CLOSED' : 'OVERNIGHT';
}

export function determineMarketPhase(states: Record<string, string>, family: 'spx' | 'ndx' = 'spx'): MarketPhase {
  const idxKey = family === 'ndx' ? 'US..NDX' : 'US..SPX';
  const etfKey = family === 'ndx' ? 'US.QQQ' : 'US.SPY';
  const futKey = family === 'ndx' ? 'US.NQmain' : 'US.ESmain';
  const spx = (states[idxKey] || '').toUpperCase();
  const spy = (states[etfKey] || '').toUpperCase();
  const es = (states[futKey] || '').toUpperCase();

  if (spx === 'MORNING' || spx === 'AFTERNOON' || spy === 'MORNING' || spy === 'AFTERNOON') {
    return 'CASH';
  }
  if (isActiveSessionState(spy, 'PRE') || isActiveSessionState(spx, 'PRE')) {
    return 'PRE_MARKET';
  }
  if (
    isActiveSessionState(spy, 'AFTER_HOURS') ||
    spy === 'US_AFTER' ||
    isActiveSessionState(spx, 'AFTER_HOURS')
  ) {
    return 'AFTER_HOURS';
  }
  if (
    isActiveSessionState(spy, 'OVERNIGHT') ||
    isActiveSessionState(spy, 'NIGHT') ||
    es === 'MORNING' ||
    es === 'AFTERNOON' ||
    es === 'NIGHT_OPEN' ||
    es === 'TRADING' ||
    es === 'FUTURE_DAY_OPEN' ||
    es === 'FUTURE_OPEN' ||
    isActiveSessionState(es, 'OVERNIGHT') ||
    isActiveSessionState(es, 'NIGHT')
  ) {
    return 'OVERNIGHT';
  }
  const isUnresolved = (st: string) => !st || st === 'CHECKING' || st === 'UNKNOWN';
  const clockPhase = inferUsMarketPhaseFromClock();
  if (isUnresolved(spx) && isUnresolved(spy) && isUnresolved(es)) {
    return clockPhase;
  }
  if (
    (clockPhase === 'OVERNIGHT' || clockPhase === 'PRE_MARKET' || clockPhase === 'AFTER_HOURS') &&
    !spy.includes('HOLIDAY') &&
    !es.includes('HOLIDAY')
  ) {
    return clockPhase;
  }
  return 'CLOSED';
}

export function extractLiveSpyPrice(
  quote: QuoteData | null,
  phase: MarketPhase,
  fallbackNowMs?: number,
): {
  price: number | null;
  changeVal: number | null;
  changeRate: number | null;
  sessionChangeVal: number | null;
  sessionChangeRate: number | null;
  dataTimeMs: number | null;
  label: string;
} {
  if (!quote) {
    return {
      price: null,
      changeVal: null,
      changeRate: null,
      sessionChangeVal: null,
      sessionChangeRate: null,
      dataTimeMs: null,
      label: '--',
    };
  }

  const prevClose = quote.prevClosePrice > 0 ? quote.prevClosePrice : null;
  const fullDayDelta = (price: number) => {
    if (!prevClose) return { changeVal: quote.changeVal, changeRate: quote.changeRate };
    const changeVal = +(price - prevClose).toFixed(4);
    const changeRate = +((changeVal / prevClose) * 100).toFixed(4);
    return { changeVal, changeRate };
  };
  const fallbackQuoteTimeMs = quote.dataTimeMs > 0 ? quote.dataTimeMs : null;
  const resolveExtendedTimeMs = (extTimeMs?: number): number => {
    if (extTimeMs && extTimeMs > 0) return extTimeMs;
    if (fallbackNowMs && fallbackNowMs > 0) return fallbackNowMs;
    const now = Date.now();
    if (quote.dataTimeMs > 0 && now - quote.dataTimeMs < 10 * 60_000) {
      return quote.dataTimeMs;
    }
    return now;
  };

  if (phase === 'PRE_MARKET' && quote.preMarket) {
    const { changeVal, changeRate } = fullDayDelta(quote.preMarket.price);
    return {
      price: quote.preMarket.price,
      changeVal,
      changeRate,
      sessionChangeVal: quote.preMarket.changeVal,
      sessionChangeRate: quote.preMarket.changeRate,
      dataTimeMs: resolveExtendedTimeMs(quote.preMarket.dataTimeMs),
      label: '盘前实时',
    };
  }
  if (phase === 'AFTER_HOURS' && quote.afterMarket) {
    const { changeVal, changeRate } = fullDayDelta(quote.afterMarket.price);
    return {
      price: quote.afterMarket.price,
      changeVal,
      changeRate,
      sessionChangeVal: quote.afterMarket.changeVal,
      sessionChangeRate: quote.afterMarket.changeRate,
      dataTimeMs: resolveExtendedTimeMs(quote.afterMarket.dataTimeMs),
      label: '盘后实时',
    };
  }
  if (phase === 'OVERNIGHT' && quote.overnight) {
    const { changeVal, changeRate } = fullDayDelta(quote.overnight.price);
    return {
      price: quote.overnight.price,
      changeVal,
      changeRate,
      sessionChangeVal: quote.overnight.changeVal,
      sessionChangeRate: quote.overnight.changeRate,
      dataTimeMs: resolveExtendedTimeMs(quote.overnight.dataTimeMs),
      label: '夜盘实时',
    };
  }
  return {
    price: quote.lastPrice,
    changeVal: quote.changeVal,
    changeRate: quote.changeRate,
    sessionChangeVal: null,
    sessionChangeRate: null,
    dataTimeMs: fallbackQuoteTimeMs,
    label: phase === 'CASH' ? '盘中实时' : '收盘价',
  };
}

export interface PrecomputedAlignedDay {
  date: string;
  basis: number | null;
  ratio: number | null;
}

interface TimedValue {
  timeSec: number;
  val: number;
}

function summarizeDayAlignedValues(entries: readonly TimedValue[], decimals: number): number {
  const interior = entries.filter((e) => isInteriorCashMinute(e.timeSec)).map((e) => e.val);
  const chosen = interior.length >= 10 ? interior : entries.map((e) => e.val);
  return Number(median(chosen).toFixed(decimals));
}

export function computeAlignedMappingsFromSamples(
  samples: readonly Aligned1mSample[],
): PrecomputedAlignedDay[] {
  const basisByDay = new Map<string, TimedValue[]>();
  const ratioByDay = new Map<string, TimedValue[]>();

  for (const s of samples) {
    const day = s.tradeDate || getCashDateKey(s.timeSec);
    if (s.futClose !== null) {
      let arr = basisByDay.get(day);
      if (!arr) {
        arr = [];
        basisByDay.set(day, arr);
      }
      arr.push({ timeSec: s.timeSec, val: s.futClose - s.idxClose });
    }
    if (s.etfClose !== null && s.etfClose > 0) {
      let arr = ratioByDay.get(day);
      if (!arr) {
        arr = [];
        ratioByDay.set(day, arr);
      }
      arr.push({ timeSec: s.timeSec, val: s.idxClose / s.etfClose });
    }
  }

  const allDays = new Set<string>([...basisByDay.keys(), ...ratioByDay.keys()]);
  const out: PrecomputedAlignedDay[] = [];
  for (const day of Array.from(allDays).sort()) {
    const bArr = basisByDay.get(day);
    const rArr = ratioByDay.get(day);
    out.push({
      date: day,
      basis: bArr && bArr.length > 0 ? summarizeDayAlignedValues(bArr, 2) : null,
      ratio: rArr && rArr.length > 0 ? summarizeDayAlignedValues(rArr, 6) : null,
    });
  }
  return out;
}

export interface DailyMappingsInput {
  spx1m: readonly CandleBar[];
  es1m: readonly CandleBar[];
  spy1m: readonly CandleBar[];
  spxDaily: readonly CandleBar[];
  esDaily: readonly CandleBar[];
  spyDaily: readonly CandleBar[];
  existing: Record<string, DailyMapping>;
  precomputedAligned?: readonly PrecomputedAlignedDay[];
}

/**
 * Computes per-trading-day ES-SPX additive basis and SPX/SPY multiplicative ratio.
 * Priority per day:
 *   1. Median of interior cash-session aligned 1m bars (09:31-15:59 ET when >=10 bars exist)
 *   2. Daily close bars (ES_close - SPX_close, SPX_close / SPY_close)
 *   3. Chronologically forward-carried from nearest prior trading day (for holidays / overnight before cash opens)
 */
export function computeDailyMappings(input: DailyMappingsInput): {
  mappings: Record<string, DailyMapping>;
  liveBasis: number | null;
  liveRatio: number | null;
} {
  // Step 0: Clone existing mappings and clear stale 'carried' fields so they are always recomputed chronologically
  const out: Record<string, DailyMapping> = {};
  for (const [date, m] of Object.entries(input.existing)) {
    out[date] = {
      date: m.date || date,
      basis: m.basisSource === 'carried' ? null : m.basis,
      ratio: m.ratioSource === 'carried' ? null : m.ratio,
      basisSource: m.basisSource,
      ratioSource: m.ratioSource,
    };
  }

  // Step 1: Seed from daily close bars (never overwrite existing 'live-aligned' mappings!)
  const spxDailyByDate = new Map<string, number>();
  const esDailyByDate = new Map<string, number>();
  const spyDailyByDate = new Map<string, number>();

  for (const b of input.spxDaily) spxDailyByDate.set(getCashDateKey(b.time), b.close);
  for (const b of input.esDaily) esDailyByDate.set(getCashDateKey(b.time), b.close);
  for (const b of input.spyDaily) spyDailyByDate.set(getCashDateKey(b.time), b.close);

  const nonCashTradingDays = new Set<string>();
  for (const b of input.es1m) nonCashTradingDays.add(getTradingDayKey(b.time));
  for (const b of input.spy1m) nonCashTradingDays.add(getTradingDayKey(b.time));

  const allDates = new Set<string>([
    ...Object.keys(out),
    ...spxDailyByDate.keys(),
    ...esDailyByDate.keys(),
    ...spyDailyByDate.keys(),
    ...nonCashTradingDays,
    ...(input.precomputedAligned?.map((p) => p.date) ?? []),
  ]);

  for (const d of allDates) {
    const spxC = spxDailyByDate.get(d);
    const esC = esDailyByDate.get(d);
    const spyC = spyDailyByDate.get(d);
    const prev = out[d];

    let basis: number | null;
    let basisSource: DailyMapping['basisSource'];
    if (prev?.basisSource === 'live-aligned' && prev.basis !== null) {
      basis = prev.basis;
      basisSource = 'live-aligned';
    } else if (spxC && esC) {
      basis = +((esC - spxC).toFixed(2));
      basisSource = 'daily-close';
    } else if (prev?.basisSource === 'daily-close' && prev.basis !== null) {
      basis = prev.basis;
      basisSource = 'daily-close';
    } else {
      basis = null;
      basisSource = 'carried';
    }

    let ratio: number | null;
    let ratioSource: DailyMapping['ratioSource'];
    if (prev?.ratioSource === 'live-aligned' && prev.ratio !== null) {
      ratio = prev.ratio;
      ratioSource = 'live-aligned';
    } else if (spxC && spyC && spyC > 0) {
      ratio = +((spxC / spyC).toFixed(6));
      ratioSource = 'daily-close';
    } else if (prev?.ratioSource === 'daily-close' && prev.ratio !== null) {
      ratio = prev.ratio;
      ratioSource = 'daily-close';
    } else {
      ratio = null;
      ratioSource = 'carried';
    }

    out[d] = {
      date: d,
      basis,
      ratio,
      basisSource,
      ratioSource,
    };
  }

  // Step 2a: Apply precomputed DB 1m alignments (if supplied)
  if (input.precomputedAligned) {
    for (const p of input.precomputedAligned) {
      const cur = out[p.date] ?? {
        date: p.date,
        basis: null,
        ratio: null,
        basisSource: 'carried' as const,
        ratioSource: 'carried' as const,
      };
      if (p.basis !== null) {
        cur.basis = p.basis;
        cur.basisSource = 'live-aligned';
      }
      if (p.ratio !== null) {
        cur.ratio = p.ratio;
        cur.ratioSource = 'live-aligned';
      }
      out[p.date] = cur;
    }
  }

  // Step 2b: Refine with in-memory aligned cash-session 1m bars (higher precision)
  const esByTime = new Map<number, number>();
  const spyByTime = new Map<number, number>();
  for (const b of input.es1m) esByTime.set(b.time, b.close);
  for (const b of input.spy1m) spyByTime.set(b.time, b.close);

  const basisSamplesByDay = new Map<string, TimedValue[]>();
  const ratioSamplesByDay = new Map<string, TimedValue[]>();

  for (const spxBar of input.spx1m) {
    const day = getCashDateKey(spxBar.time);
    const esClose = esByTime.get(spxBar.time);
    if (esClose !== undefined) {
      let arr = basisSamplesByDay.get(day);
      if (!arr) {
        arr = [];
        basisSamplesByDay.set(day, arr);
      }
      arr.push({ timeSec: spxBar.time, val: esClose - spxBar.close });
    }
    const spyClose = spyByTime.get(spxBar.time);
    if (spyClose !== undefined && spyClose > 0) {
      let arr = ratioSamplesByDay.get(day);
      if (!arr) {
        arr = [];
        ratioSamplesByDay.set(day, arr);
      }
      arr.push({ timeSec: spxBar.time, val: spxBar.close / spyClose });
    }
  }

  for (const [day, samples] of basisSamplesByDay) {
    const val = summarizeDayAlignedValues(samples, 2);
    const cur = out[day] ?? {
      date: day,
      basis: null,
      ratio: null,
      basisSource: 'carried' as const,
      ratioSource: 'carried' as const,
    };
    out[day] = { ...cur, basis: val, basisSource: 'live-aligned' };
  }

  for (const [day, samples] of ratioSamplesByDay) {
    const val = summarizeDayAlignedValues(samples, 6);
    const cur = out[day] ?? {
      date: day,
      basis: null,
      ratio: null,
      basisSource: 'carried' as const,
      ratioSource: 'carried' as const,
    };
    out[day] = { ...cur, ratio: val, ratioSource: 'live-aligned' };
  }

  // Step 3: Forward-carry chronologically across trading days so holidays/overnight/pre-market inherit the nearest prior trading day
  const sortedDates = Object.keys(out).sort();
  let lastBasis: number | null = null;
  let lastRatio: number | null = null;
  for (const d of sortedDates) {
    const entry = out[d]!;
    if (entry.basis !== null && entry.basisSource !== 'carried') {
      lastBasis = entry.basis;
    } else if (lastBasis !== null) {
      entry.basis = lastBasis;
      entry.basisSource = 'carried';
    }
    if (entry.ratio !== null && entry.ratioSource !== 'carried') {
      lastRatio = entry.ratio;
    } else if (lastRatio !== null) {
      entry.ratio = lastRatio;
      entry.ratioSource = 'carried';
    }
  }

  return {
    mappings: out,
    liveBasis: lastBasis,
    liveRatio: lastRatio,
  };
}

function lookupLatestOnOrBefore(
  sortedPairs: readonly (readonly [string, number])[],
  dateKey: string,
): number | null {
  let lo = 0;
  let hi = sortedPairs.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = sortedPairs[mid]![0];
    if (d <= dateKey) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? sortedPairs[best]![1] : null;
}

function createMappingResolver(
  mappings: Record<string, DailyMapping>,
  fallbackBasis: number | null,
  fallbackRatio: number | null,
): (timeSec: number) => { basis: number | null; ratio: number | null } {
  const sortedDates = Object.keys(mappings).sort();
  const basisPairs: Array<readonly [string, number]> = [];
  const ratioPairs: Array<readonly [string, number]> = [];
  for (const d of sortedDates) {
    const m = mappings[d]!;
    if (m.basis !== null) basisPairs.push([d, m.basis]);
    if (m.ratio !== null) ratioPairs.push([d, m.ratio]);
  }

  return (timeSec: number) => {
    const td = getTradingDayKey(timeSec);
    const cd = getCashDateKey(timeSec);

    const directTd = mappings[td];
    const directCd = mappings[cd];

    const basis =
      directTd?.basis ??
      lookupLatestOnOrBefore(basisPairs, td) ??
      directCd?.basis ??
      lookupLatestOnOrBefore(basisPairs, cd) ??
      fallbackBasis;

    const ratio =
      directTd?.ratio ??
      lookupLatestOnOrBefore(ratioPairs, td) ??
      directCd?.ratio ??
      lookupLatestOnOrBefore(ratioPairs, cd) ??
      fallbackRatio;

    return { basis, ratio };
  };
}

export interface SynthesizeUnifiedInput {
  spx1m: readonly CandleBar[];
  es1m: readonly CandleBar[];
  spy1m: readonly CandleBar[];
  mappings: Record<string, DailyMapping>;
  fallbackBasis: number | null;
  fallbackRatio: number | null;
  liveSpyPrice?: number | null;
  liveSpyTimeMs?: number | null;
  marketPhase?: MarketPhase;
}

/**
 * Produces a unified 24-hour 1m Index bar series (SPX or NDX) with STRICTLY UNBLENDED volume channels:
 * - `volume`: ONLY real index bar volume (0 outside cash hours; never blended with ES/SPY!)
 * - `volFuture`: ONLY real future (ESmain/NQmain) volume at this timestamp (0 if delayed/halted/absent)
 * - `volEtf`: ONLY real ETF (SPY/QQQ) volume at this timestamp (0 if absent)
 */
export function synthesizeUnifiedSpxBars(input: SynthesizeUnifiedInput): CandleBar[] {
  const { spx1m, es1m, spy1m, mappings, fallbackBasis, fallbackRatio } = input;
  const resolveMapping = createMappingResolver(mappings, fallbackBasis, fallbackRatio);
  const byTime = new Map<number, CandleBar>();

  // Pure per-source real volume lookup maps (never blended!)
  const esVolByTime = new Map<number, number>();
  const spyVolByTime = new Map<number, number>();
  for (const b of es1m) {
    if (!b.synthetic && b.volume > 0) esVolByTime.set(b.time, b.volume);
  }
  for (const b of spy1m) {
    if (!b.synthetic && b.volume > 0) spyVolByTime.set(b.time, b.volume);
  }

  // Layer 1 (lowest priority, non-RTH only): SPY extended-hours -> SPX = SPY * R_d (native SPX volume = 0)
  for (const b of spy1m) {
    if (isUsRegularTradingHour(b.time)) continue;
    const { ratio } = resolveMapping(b.time);
    if (ratio === null || ratio <= 0) continue;
    byTime.set(b.time, {
      time: b.time,
      open: round2(b.open * ratio),
      high: round2(b.high * ratio),
      low: round2(b.low * ratio),
      close: round2(b.close * ratio),
      volume: 0,
      source: 'spy-synth',
      synthetic: true,
    });
  }

  // Layer 2 (higher priority for non-cash, non-RTH only): ES -> SPX = ES - B_d (native SPX volume = 0)
  for (const b of es1m) {
    if (isUsRegularTradingHour(b.time)) continue;
    const { basis } = resolveMapping(b.time);
    if (basis === null) continue;
    byTime.set(b.time, {
      time: b.time,
      open: round2(b.open - basis),
      high: round2(b.high - basis),
      low: round2(b.low - basis),
      close: round2(b.close - basis),
      volume: 0,
      source: 'es-synth',
      synthetic: true,
    });
  }

  // Layer 3 (highest priority): Real US..SPX / US..NDX cash bars (pure native index volume ONLY)
  for (const b of spx1m) {
    byTime.set(b.time, {
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume ?? 0,
      source: 'spx',
      synthetic: false,
    });
  }

  // Layer 4: Real-time live SPY tail outside cash hours (native SPX volume = 0)
  if (
    input.marketPhase &&
    input.marketPhase !== 'CASH' &&
    input.marketPhase !== 'CLOSED' &&
    input.liveSpyPrice &&
    input.liveSpyTimeMs
  ) {
    const minuteSec = Math.floor(input.liveSpyTimeMs / 60_000) * 60;
    if (!isUsRegularTradingHour(minuteSec)) {
      const { ratio: tailRatio } = resolveMapping(minuteSec);
      if (tailRatio !== null && tailRatio > 0) {
        const synthPrice = round2(input.liveSpyPrice * tailRatio);
        const existing = byTime.get(minuteSec);
        if (!existing) {
          byTime.set(minuteSec, {
            time: minuteSec,
            open: synthPrice,
            high: synthPrice,
            low: synthPrice,
            close: synthPrice,
            volume: 0,
            source: 'spy-synth',
            synthetic: true,
          });
        } else if (existing.synthetic) {
          byTime.set(minuteSec, {
            ...existing,
            high: Math.max(existing.high, synthPrice),
            low: Math.min(existing.low, synthPrice),
            close: synthPrice,
            source: existing.source,
            synthetic: true,
          });
        }
      }
    }
  }

  // Attach pure unblended future & ETF volume channels to every bar
  const out = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  for (const b of out) {
    b.volFuture = esVolByTime.get(b.time) ?? 0;
    b.volEtf = spyVolByTime.get(b.time) ?? 0;
  }
  return out;
}

/**
 * Produces a unified 24-hour 1m ETF bar series (SPY or QQQ):
 * - NEVER synthesized from ES/SPX: uses ONLY official real ETF bars (including overnight) + live ETF tail.
 */
export function synthesizeUnifiedEtfBars(input: {
  etf1m: readonly CandleBar[];
  fut1m?: readonly CandleBar[];
  mappings?: Record<string, DailyMapping>;
  fallbackBasis?: number | null;
  fallbackRatio?: number | null;
  liveEtfPrice?: number | null;
  liveEtfTimeMs?: number | null;
  marketPhase?: MarketPhase;
}): CandleBar[] {
  const { etf1m } = input;
  const byTime = new Map<number, CandleBar>();

  // Official real ETF bars ONLY (pure native volume, never synthesized)
  for (const b of etf1m) {
    if (b.synthetic) continue;
    byTime.set(b.time, {
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume ?? 0,
      source: 'spx',
      synthetic: false,
    });
  }

  // Merge real-time live ETF price into current open minute if active
  if (
    input.marketPhase &&
    input.marketPhase !== 'CLOSED' &&
    input.liveEtfPrice &&
    input.liveEtfPrice > 0 &&
    input.liveEtfTimeMs &&
    input.liveEtfTimeMs > 0
  ) {
    const minuteSec = Math.floor(input.liveEtfTimeMs / 60_000) * 60;
    const price = input.liveEtfPrice;
    const existing = byTime.get(minuteSec);
    if (!existing) {
      byTime.set(minuteSec, {
        time: minuteSec,
        open: price,
        high: price,
        low: price,
        close: price,
        volume: 0,
        source: 'spx',
        synthetic: false,
      });
    } else {
      byTime.set(minuteSec, {
        ...existing,
        high: Math.max(existing.high, price),
        low: Math.min(existing.low, price),
        close: price,
        source: 'spx',
        synthetic: false,
      });
    }
  }

  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

/**
 * Produces a unified 24-hour 1m Futures bar series (ESmain or NQmain):
 * - Layer 3 (highest): Real CME Globex futures bars (pure native futures volume)
 * - Layer 2 (RTH delayed tail): Real-time Index -> FUT = IDX + B_d (`spx-synth`, volume = 0)
 * - Layer 1 (non-RTH delayed tail): ETF -> FUT = ETF * R_d + B_d (`spy-synth`, volume = 0)
 * - Layer 4: Live quote tail for the active minute when futures are delayed
 */
export function synthesizeUnifiedFutureBars(input: {
  fut1m: readonly CandleBar[];
  idx1m?: readonly CandleBar[];
  etf1m: readonly CandleBar[];
  mappings: Record<string, DailyMapping>;
  fallbackBasis: number | null;
  fallbackRatio: number | null;
  liveIdxPrice?: number | null;
  liveIdxTimeMs?: number | null;
  liveSpyPrice?: number | null;
  liveSpyTimeMs?: number | null;
  marketPhase?: MarketPhase;
}): CandleBar[] {
  const { fut1m, idx1m = [], etf1m, mappings, fallbackBasis, fallbackRatio } = input;
  const resolveMapping = createMappingResolver(mappings, fallbackBasis, fallbackRatio);
  const byTime = new Map<number, CandleBar>();

  // Layer 1 (non-RTH delayed tail): ETF converted to Futures coordinates (volume = 0!)
  for (const b of etf1m) {
    if (isUsRegularTradingHour(b.time)) continue;
    const { basis, ratio } = resolveMapping(b.time);
    if (basis === null || ratio === null || ratio <= 0) continue;
    byTime.set(b.time, {
      time: b.time,
      open: roundEsTick(b.open * ratio + basis),
      high: roundEsTick(b.high * ratio + basis),
      low: roundEsTick(b.low * ratio + basis),
      close: roundEsTick(b.close * ratio + basis),
      volume: 0,
      source: 'spy-synth',
      synthetic: true,
    });
  }

  // Layer 2 (RTH delayed tail): Real-time Index -> Futures (volume = 0!)
  for (const b of idx1m) {
    if (!isUsRegularTradingHour(b.time)) continue;
    const { basis } = resolveMapping(b.time);
    if (basis === null) continue;
    byTime.set(b.time, {
      time: b.time,
      open: roundEsTick(b.open + basis),
      high: roundEsTick(b.high + basis),
      low: roundEsTick(b.low + basis),
      close: roundEsTick(b.close + basis),
      volume: 0,
      source: 'spx-synth',
      synthetic: true,
    });
  }

  // Layer 3 (highest priority): Official real CME Futures bars (pure native volume)
  for (const b of fut1m) {
    byTime.set(b.time, {
      time: b.time,
      open: b.open,
      high: b.high,
      low: b.low,
      close: b.close,
      volume: b.volume ?? 0,
      source: 'spx',
      synthetic: false,
    });
  }

  // Layer 4: Live quote tail when futures bars are delayed
  if (input.marketPhase === 'CASH' && input.liveIdxPrice && input.liveIdxTimeMs) {
    const minuteSec = Math.floor(input.liveIdxTimeMs / 60_000) * 60;
    if (isUsRegularTradingHour(minuteSec)) {
      const { basis } = resolveMapping(minuteSec);
      if (basis !== null) {
        const synthPrice = roundEsTick(input.liveIdxPrice + basis);
        const existing = byTime.get(minuteSec);
        if (!existing) {
          byTime.set(minuteSec, {
            time: minuteSec,
            open: synthPrice,
            high: synthPrice,
            low: synthPrice,
            close: synthPrice,
            volume: 0,
            source: 'spx-synth',
            synthetic: true,
          });
        } else if (existing.synthetic && existing.source === 'spx-synth') {
          byTime.set(minuteSec, {
            ...existing,
            high: Math.max(existing.high, synthPrice),
            low: Math.min(existing.low, synthPrice),
            close: synthPrice,
            source: 'spx-synth',
            synthetic: true,
          });
        }
      }
    }
  } else if (
    input.marketPhase &&
    input.marketPhase !== 'CASH' &&
    input.marketPhase !== 'CLOSED' &&
    input.liveSpyPrice &&
    input.liveSpyTimeMs
  ) {
    const minuteSec = Math.floor(input.liveSpyTimeMs / 60_000) * 60;
    if (!isUsRegularTradingHour(minuteSec)) {
      const { basis, ratio } = resolveMapping(minuteSec);
      if (basis !== null && ratio !== null && ratio > 0) {
        const synthPrice = roundEsTick(input.liveSpyPrice * ratio + basis);
        const existing = byTime.get(minuteSec);
        if (!existing) {
          byTime.set(minuteSec, {
            time: minuteSec,
            open: synthPrice,
            high: synthPrice,
            low: synthPrice,
            close: synthPrice,
            volume: 0,
            source: 'spy-synth',
            synthetic: true,
          });
        } else if (existing.synthetic) {
          byTime.set(minuteSec, {
            ...existing,
            high: Math.max(existing.high, synthPrice),
            low: Math.min(existing.low, synthPrice),
            close: synthPrice,
            source: existing.source,
            synthetic: true,
          });
        }
      }
    }
  }

  return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
}

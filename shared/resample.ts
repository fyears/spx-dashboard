import type { BarSource, CandleBar, HigherTimeframeKey, SynthSource, TimeframeKey } from './types.ts';

export const TIMEFRAME_KEYS: readonly TimeframeKey[] = [
  '1m',
  '2m',
  '5m',
  '10m',
  '15m',
  '1h',
  '1D',
  '1W',
  '1M',
  '1Y',
] as const;

export const TIMEFRAME_SECONDS: Record<TimeframeKey, number> = {
  '1m': 60,
  '2m': 120,
  '5m': 300,
  '10m': 600,
  '15m': 900,
  '1h': 3600,
  '1D': 86_400,
  '1W': 7 * 86_400,
  '1M': 30 * 86_400,
  '1Y': 365 * 86_400,
};

export function isHigherTimeframe(tf: TimeframeKey): tf is HigherTimeframeKey {
  return tf === '1D' || tf === '1W' || tf === '1M' || tf === '1Y';
}

const etDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const tradingDayKeyCache = new Map<number, string>();

/**
 * Trading day key YYYY-MM-DD using CME 18:00 ET rollover (+6h aligns 18:00 ET to 00:00 next day).
 * Friday 18:00-20:00 ET after-hours equities/ETF bars roll onto Saturday chronologically, so we clamp
 * Saturday back to Friday (no Saturday trading session exists; Sunday 18:00 ET -> Monday is preserved).
 */
export function getTradingDayKey(timeSec: number): string {
  const hourBucket = Math.floor(timeSec / 3600);
  const cached = tradingDayKeyCache.get(hourBucket);
  if (cached !== undefined) return cached;

  const shiftedDate = etDateFmt.format(new Date((timeSec + 6 * 3600) * 1000));
  let result = shiftedDate;
  const [y, m, d] = shiftedDate.split('-').map(Number);
  if (y && m && d) {
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCDay() === 6) {
      dt.setUTCDate(dt.getUTCDate() - 1);
      result = dt.toISOString().slice(0, 10);
    }
  }
  if (tradingDayKeyCache.size >= 4096) {
    tradingDayKeyCache.clear();
  }
  tradingDayKeyCache.set(hourBucket, result);
  return result;
}

/** Calendar date YYYY-MM-DD in US Eastern (for daily/weekly/monthly/yearly bar grouping). */
export function getEtCalendarDateKey(timeSec: number): string {
  return etDateFmt.format(new Date(timeSec * 1000));
}

function getDailyBucketKey(timeSec: number, timeframe: HigherTimeframeKey): string {
  const dateStr = getEtCalendarDateKey(timeSec); // YYYY-MM-DD
  if (timeframe === '1D') return dateStr;
  if (timeframe === '1M') return dateStr.slice(0, 7); // YYYY-MM
  if (timeframe === '1Y') return dateStr.slice(0, 4); // YYYY
  // 1W: Monday-anchored calendar week key (YYYY-MM-DD of that week's Monday)
  const [y, m, d] = dateStr.split('-').map(Number);
  const utcDate = new Date(Date.UTC(y!, m! - 1, d!));
  const dow = (utcDate.getUTCDay() + 6) % 7; // Mon=0 .. Sun=6
  utcDate.setUTCDate(utcDate.getUTCDate() - dow);
  return utcDate.toISOString().slice(0, 10);
}

/**
 * Aggregates official 1D bars into 1D / 1W / 1M / 1Y candles in US Eastern calendar boundaries.
 * Each aggregated bar keeps the timestamp of the first trading session in that week/month/year.
 */
export function resampleDailyBars(
  dailyBars: readonly CandleBar[],
  timeframe: HigherTimeframeKey,
): CandleBar[] {
  if (dailyBars.length === 0) return [];
  const sorted = [...dailyBars].sort((a, b) => a.time - b.time);
  const out: CandleBar[] = [];

  let curKey = '';
  let curTime = 0;
  let open = 0;
  let high = 0;
  let low = 0;
  let close = 0;
  let volume = 0;
  let volFuture = 0;
  let volEtf = 0;
  let hasVolFuture = false;
  let hasVolEtf = false;

  const flush = () => {
    if (!curKey) return;
    out.push({
      time: curTime,
      open,
      high,
      low,
      close,
      volume,
      ...(hasVolFuture ? { volFuture } : {}),
      ...(hasVolEtf ? { volEtf } : {}),
      source: 'spx',
      synthetic: false,
    });
  };

  for (const b of sorted) {
    const key = getDailyBucketKey(b.time, timeframe);
    if (key !== curKey) {
      flush();
      curKey = key;
      curTime = b.time;
      open = b.open;
      high = b.high;
      low = b.low;
      close = b.close;
      volume = b.volume ?? 0;
      volFuture = b.volFuture ?? 0;
      volEtf = b.volEtf ?? 0;
      hasVolFuture = b.volFuture !== undefined;
      hasVolEtf = b.volEtf !== undefined;
    } else {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      close = b.close;
      volume += b.volume ?? 0;
      if (b.volFuture !== undefined) {
        volFuture += b.volFuture;
        hasVolFuture = true;
      }
      if (b.volEtf !== undefined) {
        volEtf += b.volEtf;
        hasVolEtf = true;
      }
    }
  }
  flush();
  return out;
}

/**
 * Resample 1m unified SPX bars into 1m / 2m / 5m / 10m / 15m / 1h bars.
 * - Sub-hourly timeframes align to integer multiples of bucketSec.
 * - 1h aligns cleanly to US Eastern integer hour boundaries (UTC offset of ET is whole hours).
 * - A resampled bar is marked `synthetic: false` (source='spx') if it contains any real SPX cash bar;
 *   otherwise `synthetic: true` with 'es-synth' preferred over 'spy-synth'.
 */
export function resampleBars(bars1m: readonly CandleBar[], timeframe: TimeframeKey): CandleBar[] {
  if (bars1m.length === 0) return [];
  if (timeframe === '1m') {
    return bars1m.map((b) => ({ ...b }));
  }

  const bucketSec = TIMEFRAME_SECONDS[timeframe];
  const out: CandleBar[] = [];

  let curBucketTime = -1;
  let open = 0;
  let high = 0;
  let low = 0;
  let close = 0;
  let volume = 0;
  let volFuture = 0;
  let volEtf = 0;
  let hasVolFuture = false;
  let hasVolEtf = false;
  let hasReal = false;
  let hasSpxSynth = false;
  let hasEsSynth = false;
  let hasSpySynth = false;
  let allSynthetic = true;

  const pickSynthSource = (): SynthSource | undefined => {
    if (hasSpxSynth) return 'spx-synth';
    if (hasEsSynth) return 'es-synth';
    if (hasSpySynth) return 'spy-synth';
    return undefined;
  };

  const flush = () => {
    if (curBucketTime < 0) return;
    const synthSrc = pickSynthSource();
    const source: BarSource = hasReal ? 'spx' : synthSrc ?? 'spy-synth';
    out.push({
      time: curBucketTime,
      open,
      high,
      low,
      close,
      volume,
      ...(hasVolFuture ? { volFuture } : {}),
      ...(hasVolEtf ? { volEtf } : {}),
      source,
      synthetic: allSynthetic,
      ...(!allSynthetic && synthSrc ? { mixedSynthSource: synthSrc } : {}),
    });
  };

  for (const b of bars1m) {
    const bt = Math.floor(b.time / bucketSec) * bucketSec;
    const isReal = !b.synthetic && (b.source === 'spx' || b.source === undefined);
    const isSpxSynth = b.source === 'spx-synth' || b.mixedSynthSource === 'spx-synth';
    const isEsSynth = b.source === 'es-synth' || b.mixedSynthSource === 'es-synth';
    const isSpySynth = b.source === 'spy-synth' || b.mixedSynthSource === 'spy-synth';
    if (bt !== curBucketTime) {
      flush();
      curBucketTime = bt;
      open = b.open;
      high = b.high;
      low = b.low;
      close = b.close;
      volume = b.volume ?? 0;
      volFuture = b.volFuture ?? 0;
      volEtf = b.volEtf ?? 0;
      hasVolFuture = b.volFuture !== undefined;
      hasVolEtf = b.volEtf !== undefined;
      hasReal = isReal;
      hasSpxSynth = isSpxSynth;
      hasEsSynth = isEsSynth;
      hasSpySynth = isSpySynth;
      allSynthetic = Boolean(b.synthetic);
    } else {
      if (b.high > high) high = b.high;
      if (b.low < low) low = b.low;
      close = b.close;
      volume += b.volume ?? 0;
      if (b.volFuture !== undefined) {
        volFuture += b.volFuture;
        hasVolFuture = true;
      }
      if (b.volEtf !== undefined) {
        volEtf += b.volEtf;
        hasVolEtf = true;
      }
      if (isReal) hasReal = true;
      if (isSpxSynth) hasSpxSynth = true;
      if (isEsSynth) hasEsSynth = true;
      if (isSpySynth) hasSpySynth = true;
      if (!b.synthetic) allSynthetic = false;
    }
  }
  flush();

  return out;
}

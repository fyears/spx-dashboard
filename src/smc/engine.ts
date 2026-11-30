import type { CandleBar, TimeframeKey } from '../../shared/types.ts';
import { getEtCalendarDateKey, resampleBars, resampleDailyBars } from '../../shared/resample.ts';
import type {
  SmcEqualHL,
  SmcFvg,
  SmcFvgTimeframe,
  SmcLineStyle,
  SmcMtfLevel,
  SmcOptions,
  SmcOrderBlock,
  SmcPremiumDiscount,
  SmcResult,
  SmcStrongWeakLine,
  SmcStructureLine,
  SmcSwingPoint,
} from './types.ts';

const MONO_BULL = '#b2b5be';
const MONO_BEAR = '#5d606b';

/**
 * Compute ATR(period) using Wilder's RMA with cumulative-mean warm-up so early bars are never NaN,
 * and Cumulative Mean Range: cum(high - low) / (index + 1).
 */
function computeVolatilityMetrics(
  bars: readonly CandleBar[],
  atrPeriod = 200,
): { atr: Float64Array; cmeanRange: Float64Array } {
  const n = bars.length;
  const atr = new Float64Array(n);
  const cmeanRange = new Float64Array(n);
  let rma = 0;
  let rangeSum = 0;

  for (let i = 0; i < n; i++) {
    const b = bars[i]!;
    const range = Math.max(0, b.high - b.low);
    rangeSum += range;
    cmeanRange[i] = rangeSum / (i + 1);

    let tr = range;
    if (i > 0) {
      const prevClose = bars[i - 1]!.close;
      tr = Math.max(range, Math.abs(b.high - prevClose), Math.abs(b.low - prevClose));
    }

    if (i === 0) {
      rma = tr;
    } else if (i < atrPeriod) {
      // Smooth progressive warm-up before full period
      rma = (rma * i + tr) / (i + 1);
    } else {
      rma = (rma * (atrPeriod - 1) + tr) / atrPeriod;
    }
    atr[i] = rma;
  }

  return { atr, cmeanRange };
}

/**
 * Exact LuxAlgo swings(len) detector:
 * At bar i (>= len):
 *   upper = max(high[i - len + 1 .. i])
 *   lower = min(low[i - len + 1 .. i])
 *   os = high[i - len] > upper ? 0 : low[i - len] < lower ? 1 : prevOs
 *   top = (os === 0 && prevOs !== 0) ? high[i - len] : 0
 *   btm = (os === 1 && prevOs !== 1) ? low[i - len] : 0
 */
function computeSwings(
  bars: readonly CandleBar[],
  len: number,
): { tops: Float64Array; btms: Float64Array } {
  const n = bars.length;
  const tops = new Float64Array(n);
  const btms = new Float64Array(n);
  if (n <= len || len < 1) {
    return { tops, btms };
  }

  let os = 0;
  for (let i = len; i < n; i++) {
    let upper = -Infinity;
    let lower = Infinity;
    for (let j = i - len + 1; j <= i; j++) {
      const b = bars[j]!;
      if (b.high > upper) upper = b.high;
      if (b.low < lower) lower = b.low;
    }

    const pivotBar = bars[i - len]!;
    const prevOs = os;
    if (pivotBar.high > upper) {
      os = 0;
    } else if (pivotBar.low < lower) {
      os = 1;
    }

    if (os === 0 && prevOs !== 0) {
      tops[i] = pivotBar.high;
    }
    if (os === 1 && prevOs !== 1) {
      btms[i] = pivotBar.low;
    }
  }

  return { tops, btms };
}

interface InternalObRecord {
  top: number;
  bottom: number;
  startIndex: number;
  bias: 1 | -1; // 1 bullish, -1 bearish
  mitigated: boolean;
  mitigatedIndex: number | null;
}

const MAX_STORED_OBS = 100;

function createOrderBlock(
  bars: readonly CandleBar[],
  locIndex: number,
  curIndex: number,
  useMax: boolean,
  thresholdArr: Float64Array,
  target: InternalObRecord[],
): void {
  const start = Math.max(0, locIndex + 1);
  const end = curIndex - 1;
  if (end < start) return;

  let bestIdx = -1;
  let maxVal = -Infinity;
  let minVal = Infinity;

  // First pass: filter out high-volatility bars (> 2 * threshold) matching LuxAlgo
  for (let idx = start; idx <= end; idx++) {
    const b = bars[idx]!;
    const range = b.high - b.low;
    if (range < thresholdArr[idx]! * 2) {
      if (useMax) {
        if (b.high > maxVal) {
          maxVal = b.high;
          minVal = b.low;
          bestIdx = idx;
        }
      } else {
        if (b.low < minVal) {
          minVal = b.low;
          maxVal = b.high;
          bestIdx = idx;
        }
      }
    }
  }

  // Fallback if every bar in the leg exceeded 2 * threshold
  if (bestIdx < 0) {
    for (let idx = start; idx <= end; idx++) {
      const b = bars[idx]!;
      if (useMax) {
        if (b.high > maxVal) {
          maxVal = b.high;
          minVal = b.low;
          bestIdx = idx;
        }
      } else {
        if (b.low < minVal) {
          minVal = b.low;
          maxVal = b.high;
          bestIdx = idx;
        }
      }
    }
  }

  if (bestIdx < 0) return;

  target.unshift({
    top: maxVal,
    bottom: minVal,
    startIndex: bestIdx,
    bias: useMax ? -1 : 1,
    mitigated: false,
    mitigatedIndex: null,
  });
  if (target.length > MAX_STORED_OBS) {
    target.length = MAX_STORED_OBS;
  }
}

function updateOrderBlocks(
  obs: InternalObRecord[],
  bar: CandleBar,
  prevBar: CandleBar,
  barIdx: number,
  opts: SmcOptions,
): void {
  const useClose = opts.obMitigation === 'Close';
  for (let i = obs.length - 1; i >= 0; i--) {
    const ob = obs[i]!;

    if (opts.obHighlightMitigated && !ob.mitigated) {
      if (ob.bias === 1 && prevBar.low > ob.top && bar.low <= ob.top) {
        ob.mitigated = true;
        ob.mitigatedIndex = barIdx;
      } else if (ob.bias === -1 && prevBar.high < ob.bottom && bar.high >= ob.bottom) {
        ob.mitigated = true;
        ob.mitigatedIndex = barIdx;
      }
    }

    const broken =
      ob.bias === 1
        ? (useClose ? bar.close < ob.bottom : bar.low < ob.bottom)
        : (useClose ? bar.close > ob.top : bar.high > ob.top);

    if (broken) {
      obs.splice(i, 1);
    }
  }
}

function isPivotHigh(bars: readonly CandleBar[], center: number, len: number): boolean {
  if (center - len < 0 || center + len >= bars.length) return false;
  const val = bars[center]!.high;
  for (let j = center - len; j <= center + len; j++) {
    if (j === center) continue;
    if (bars[j]!.high >= val) return false;
  }
  return true;
}

function isPivotLow(bars: readonly CandleBar[], center: number, len: number): boolean {
  if (center - len < 0 || center + len >= bars.length) return false;
  const val = bars[center]!.low;
  for (let j = center - len; j <= center + len; j++) {
    if (j === center) continue;
    if (bars[j]!.low <= val) return false;
  }
  return true;
}

function findChartIndexAtOrAfter(bars: readonly CandleBar[], targetTime: number): number {
  let lo = 0;
  let hi = bars.length - 1;
  let ans = bars.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.time >= targetTime) {
      ans = mid;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

function resolveFvgSourceBars(
  bars: readonly CandleBar[],
  chartTimeframe: TimeframeKey,
  fvgTimeframe: SmcFvgTimeframe,
  dailyBars?: readonly CandleBar[],
): { tfBars: readonly CandleBar[]; sameTimeframe: boolean } {
  if (!fvgTimeframe || fvgTimeframe === chartTimeframe) {
    return { tfBars: bars, sameTimeframe: true };
  }
  if (fvgTimeframe === '1D' || fvgTimeframe === '1W' || fvgTimeframe === '1M') {
    const sourceDaily = dailyBars && dailyBars.length > 0 ? dailyBars : resampleBarsToPseudoDaily(bars);
    return { tfBars: resampleDailyBars(sourceDaily, fvgTimeframe), sameTimeframe: false };
  }
  // Intraday timeframe resampling: only valid if chart bars are finer than or equal to target
  const resampled = resampleBars(bars, fvgTimeframe);
  return { tfBars: resampled.length >= 3 ? resampled : bars, sameTimeframe: resampled.length === bars.length };
}

function resampleBarsToPseudoDaily(bars: readonly CandleBar[]): CandleBar[] {
  const byDay = new Map<string, CandleBar>();
  for (const b of bars) {
    const key = getEtCalendarDateKey(b.time);
    const existing = byDay.get(key);
    if (!existing) {
      byDay.set(key, { ...b });
    } else {
      if (b.high > existing.high) existing.high = b.high;
      if (b.low < existing.low) existing.low = b.low;
      existing.close = b.close;
      existing.volume = (existing.volume ?? 0) + (b.volume ?? 0);
    }
  }
  return Array.from(byDay.values()).sort((a, b) => a.time - b.time);
}

function computeFvgs(
  bars: readonly CandleBar[],
  opts: SmcOptions,
  chartTimeframe: TimeframeKey,
  dailyBars?: readonly CandleBar[],
): SmcFvg[] {
  if (!opts.showFvg || bars.length < 3) return [];

  const { tfBars, sameTimeframe } = resolveFvgSourceBars(bars, chartTimeframe, opts.fvgTimeframe, dailyBars);
  if (tfBars.length < 3) return [];

  const lastIdx = bars.length - 1;
  const fvgExtend = Math.max(0, Math.round(opts.fvgExtend));
  const bullColor = opts.style === 'Monochrome' ? MONO_BULL : opts.bullFvgColor;
  const bearColor = opts.style === 'Monochrome' ? MONO_BEAR : opts.bearFvgColor;

  interface ActiveFvg {
    startIndex: number;
    endIndex: number;
    top: number;
    bottom: number;
    mid: number;
    bias: 1 | -1;
    color: string;
  }

  const active: ActiveFvg[] = [];
  let deltaCum = 0;

  // Map each tfBar index to chart bar index
  const tfToChartIdx = new Int32Array(tfBars.length);
  for (let k = 0; k < tfBars.length; k++) {
    tfToChartIdx[k] = sameTimeframe ? k : findChartIndexAtOrAfter(bars, tfBars[k]!.time);
  }

  let tfCursor = 2;
  for (let chartIdx = 0; chartIdx < bars.length; chartIdx++) {
    const bar = bars[chartIdx]!;

    while (tfCursor < tfBars.length && tfToChartIdx[tfCursor]! <= chartIdx) {
      const k = tfCursor;
      const bPrev1 = tfBars[k - 1]!;
      const bPrev2 = tfBars[k - 2]!;
      const bCur = tfBars[k]!;

      const deltaPer = bPrev1.open !== 0 ? ((bPrev1.close - bPrev1.open) / bPrev1.open) * 100 : 0;
      deltaCum += Math.abs(deltaPer);
      const threshold = opts.fvgAutoThreshold ? (deltaCum / (k + 1)) * 2 : 0;

      const bullishCnd = bCur.low > bPrev2.high && bPrev1.close > bPrev2.high && deltaPer > threshold;
      const bearishCnd = bCur.high < bPrev2.low && bPrev1.close < bPrev2.low && -deltaPer > threshold;

      const startChartIdx = sameTimeframe ? Math.max(0, k - 1) : tfToChartIdx[k - 1]!;

      if (bullishCnd) {
        const top = bCur.low;
        const bottom = bPrev2.high;
        active.push({
          startIndex: startChartIdx,
          endIndex: Math.max(startChartIdx + 1, chartIdx + fvgExtend),
          top,
          bottom,
          mid: (top + bottom) * 0.5,
          bias: 1,
          color: bullColor,
        });
      }

      if (bearishCnd) {
        const top = bPrev2.low;
        const bottom = bCur.high;
        active.push({
          startIndex: startChartIdx,
          endIndex: Math.max(startChartIdx + 1, chartIdx + fvgExtend),
          top,
          bottom,
          mid: (top + bottom) * 0.5,
          bias: -1,
          color: bearColor,
        });
      }

      tfCursor++;
    }

    // Remove mitigated FVGs on current chart bar (matches LuxAlgo: low < bottom / high > top)
    for (let f = active.length - 1; f >= 0; f--) {
      const item = active[f]!;
      if (chartIdx <= item.startIndex) continue;
      if ((item.bias === 1 && bar.low < item.bottom) || (item.bias === -1 && bar.high > item.top)) {
        active.splice(f, 1);
      }
    }
  }

  return active.map((f) => ({
    ...f,
    endIndex: Math.max(f.startIndex + 1, Math.min(lastIdx + fvgExtend + 10, f.endIndex)),
  }));
}

function getWeekKeyEt(timeSec: number): string {
  const dateStr = getEtCalendarDateKey(timeSec);
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  const dow = (dt.getUTCDay() + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - dow);
  return dt.toISOString().slice(0, 10);
}

function computeMtfLevels(
  bars: readonly CandleBar[],
  opts: SmcOptions,
  dailyBars?: readonly CandleBar[],
): SmcMtfLevel[] {
  if (bars.length === 0) return [];
  if (!opts.showDailyHL && !opts.showWeeklyHL && !opts.showMonthlyHL) return [];

  const out: SmcMtfLevel[] = [];
  const lastIdx = bars.length - 1;
  const endIdx = lastIdx + 20;

  const extractPrevPeriod = (
    sourceBars: readonly CandleBar[],
    keyFn: (timeSec: number) => string,
    tfTag: string,
    color: string,
    style: SmcLineStyle,
  ) => {
    if (sourceBars.length === 0) return;
    interface PeriodAgg {
      key: string;
      high: number;
      low: number;
      highTime: number;
      lowTime: number;
    }
    const periods: PeriodAgg[] = [];
    for (const b of sourceBars) {
      const key = keyFn(b.time);
      const last = periods[periods.length - 1];
      if (!last || last.key !== key) {
        periods.push({ key, high: b.high, low: b.low, highTime: b.time, lowTime: b.time });
      } else {
        if (b.high > last.high) {
          last.high = b.high;
          last.highTime = b.time;
        }
        if (b.low < last.low) {
          last.low = b.low;
          last.lowTime = b.time;
        }
      }
    }
    if (periods.length < 2) return;
    const prev = periods[periods.length - 2]!;
    const hx = findChartIndexAtOrAfter(bars, prev.highTime);
    const lx = findChartIndexAtOrAfter(bars, prev.lowTime);

    out.push({
      startIndex: hx,
      endIndex: endIdx,
      price: prev.high,
      label: `P${tfTag}H`,
      color,
      style,
    });
    out.push({
      startIndex: lx,
      endIndex: endIdx,
      price: prev.low,
      label: `P${tfTag}L`,
      color,
      style,
    });
  };

  const dailySource = dailyBars && dailyBars.length >= 2 ? dailyBars : bars;

  if (opts.showDailyHL) {
    extractPrevPeriod(bars, getEtCalendarDateKey, 'D', opts.dailyHLColor, opts.dailyHLStyle);
  }
  if (opts.showWeeklyHL) {
    extractPrevPeriod(dailySource, getWeekKeyEt, 'W', opts.weeklyHLColor, opts.weeklyHLStyle);
  }
  if (opts.showMonthlyHL) {
    extractPrevPeriod(
      dailySource,
      (t) => getEtCalendarDateKey(t).slice(0, 7),
      'M',
      opts.monthlyHLColor,
      opts.monthlyHLStyle,
    );
  }

  return out;
}

/**
 * Compute full LuxAlgo Smart Money Concepts (SMC) overlay geometry for the given chart bars.
 */
export function computeSmc(
  bars: readonly CandleBar[],
  opts: SmcOptions,
  chartTimeframe: TimeframeKey,
  dailyBars?: readonly CandleBar[],
): SmcResult {
  const empty: SmcResult = {
    structures: [],
    swingPoints: [],
    strongWeakLines: [],
    orderBlocks: [],
    equalHLs: [],
    fvgs: [],
    mtfLevels: [],
    premiumDiscount: null,
    candleColors: [],
  };

  if (!opts.enabled || bars.length === 0) return empty;

  const n = bars.length;
  const lastIdx = n - 1;
  const swingsLen = Math.max(10, Math.round(opts.swingsLength));
  const { atr, cmeanRange } = computeVolatilityMetrics(bars, 200);
  const obThresholdArr = opts.obFilter === 'Cumulative Mean Range' ? cmeanRange : atr;

  const { tops, btms } = computeSwings(bars, swingsLen);
  const { tops: itops, btms: ibtms } = computeSwings(bars, 5);

  const bullCss = opts.style === 'Monochrome' ? MONO_BULL : opts.swingBullColor;
  const bearCss = opts.style === 'Monochrome' ? MONO_BEAR : opts.swingBearColor;
  const ibullCss = opts.style === 'Monochrome' ? MONO_BULL : opts.internalBullColor;
  const ibearCss = opts.style === 'Monochrome' ? MONO_BEAR : opts.internalBearColor;

  let trend = 0;
  let itrend = 0;

  let topY = 0;
  let topX = 0;
  let btmY = 0;
  let btmX = 0;

  let itopY = 0;
  let itopX = 0;
  let ibtmY = 0;
  let ibtmX = 0;

  let trailUp = bars[0]!.high;
  let trailUpX = 0;
  let trailDn = bars[0]!.low;
  let trailDnX = 0;

  let topCross = false;
  let btmCross = false;
  let itopCross = false;
  let ibtmCross = false;

  const structures: SmcStructureLine[] = [];
  const swingPoints: SmcSwingPoint[] = [];
  let presentInternalStruct: SmcStructureLine | null = null;
  let presentSwingStruct: SmcStructureLine | null = null;
  let presentTopSwingPoint: SmcSwingPoint | null = null;
  let presentBtmSwingPoint: SmcSwingPoint | null = null;

  const internalObs: InternalObRecord[] = [];
  const swingObs: InternalObRecord[] = [];

  // EQH / EQL state
  const eqLen = Math.max(1, Math.round(opts.equalBarsConfirmation));
  let eqPrevTop = 0;
  let eqTopX = 0;
  let hasEqPrevTop = false;
  let eqPrevBtm = 0;
  let eqBtmX = 0;
  let hasEqPrevBtm = false;
  const equalHLs: SmcEqualHL[] = [];
  let presentEqh: SmcEqualHL | null = null;
  let presentEql: SmcEqualHL | null = null;

  const candleColors: Array<string | null> = new Array(n).fill(null);

  for (let i = 0; i < n; i++) {
    const bar = bars[i]!;
    const prevBar = i > 0 ? bars[i - 1]! : bar;

    const top = tops[i]!;
    const btm = btms[i]!;
    const itop = itops[i]!;
    const ibtm = ibtms[i]!;

    // Pivot High
    if (top > 0) {
      topCross = true;
      const txtTop: 'HH' | 'LH' = top > topY ? 'HH' : 'LH';
      if (opts.showSwings) {
        const sp: SmcSwingPoint = {
          index: i - swingsLen,
          price: top,
          label: txtTop,
          color: bearCss,
          direction: 'high',
        };
        if (opts.mode === 'Present') {
          presentTopSwingPoint = sp;
        } else {
          swingPoints.push(sp);
        }
      }
      topY = top;
      topX = i - swingsLen;
      trailUp = top;
      trailUpX = i - swingsLen;
    }

    if (itop > 0) {
      itopCross = true;
      itopY = itop;
      itopX = i - 5;
    }

    if (bar.high >= trailUp) {
      trailUp = bar.high;
      trailUpX = i;
    }

    // Pivot Low
    if (btm > 0) {
      btmCross = true;
      const txtBtm: 'LL' | 'HL' = btm < btmY || btmY === 0 ? 'LL' : 'HL';
      if (opts.showSwings) {
        const sp: SmcSwingPoint = {
          index: i - swingsLen,
          price: btm,
          label: txtBtm,
          color: bullCss,
          direction: 'low',
        };
        if (opts.mode === 'Present') {
          presentBtmSwingPoint = sp;
        } else {
          swingPoints.push(sp);
        }
      }
      btmY = btm;
      btmX = i - swingsLen;
      trailDn = btm;
      trailDnX = i - swingsLen;
    }

    if (ibtm > 0) {
      ibtmCross = true;
      ibtmY = ibtm;
      ibtmX = i - 5;
    }

    if (bar.low <= trailDn) {
      trailDn = bar.low;
      trailDnX = i;
    }

    // Confluence filter (exact LuxAlgo formula)
    let bullConcordant = true;
    let bearConcordant = true;
    if (opts.internalConfluenceFilter) {
      const upperWick = bar.high - Math.max(bar.close, bar.open);
      const lowerWick = Math.min(bar.close, bar.open - bar.low);
      bullConcordant = upperWick > lowerWick;
      bearConcordant = upperWick < lowerWick;
    }

    // Detect internal bullish structure (crossover(close, itopY))
    if (i > 0 && itopCross && prevBar.close <= itopY && bar.close > itopY && topY !== itopY && bullConcordant) {
      const choch = itrend < 0;
      const label: 'BOS' | 'CHoCH' = choch ? 'CHoCH' : 'BOS';

      if (
        opts.showInternals &&
        (opts.showInternalBull === 'All' ||
          (opts.showInternalBull === 'BOS' && !choch) ||
          (opts.showInternalBull === 'CHoCH' && choch))
      ) {
        const item: SmcStructureLine = {
          startIndex: itopX,
          endIndex: i,
          price: itopY,
          label,
          color: ibullCss,
          dashed: true,
          direction: 'bull',
          size: opts.internalStructureSize,
          internal: true,
        };
        if (opts.mode === 'Present') {
          presentInternalStruct = item;
        } else {
          structures.push(item);
        }
      }

      itopCross = false;
      itrend = 1;

      if (opts.showInternalOb) {
        createOrderBlock(bars, itopX, i, false, obThresholdArr, internalObs);
      }
    }

    // Detect swing bullish structure (crossover(close, topY))
    if (i > 0 && topCross && prevBar.close <= topY && bar.close > topY) {
      const choch = trend < 0;
      const label: 'BOS' | 'CHoCH' = choch ? 'CHoCH' : 'BOS';

      if (
        opts.showStructure &&
        (opts.showSwingBull === 'All' ||
          (opts.showSwingBull === 'BOS' && !choch) ||
          (opts.showSwingBull === 'CHoCH' && choch))
      ) {
        const item: SmcStructureLine = {
          startIndex: topX,
          endIndex: i,
          price: topY,
          label,
          color: bullCss,
          dashed: false,
          direction: 'bull',
          size: opts.swingStructureSize,
          internal: false,
        };
        if (opts.mode === 'Present') {
          presentSwingStruct = item;
        } else {
          structures.push(item);
        }
      }

      if (opts.showSwingOb) {
        createOrderBlock(bars, topX, i, false, obThresholdArr, swingObs);
      }

      topCross = false;
      trend = 1;
    }

    // Detect internal bearish structure (crossunder(close, ibtmY))
    if (i > 0 && ibtmCross && prevBar.close >= ibtmY && bar.close < ibtmY && btmY !== ibtmY && bearConcordant) {
      const choch = itrend > 0;
      const label: 'BOS' | 'CHoCH' = choch ? 'CHoCH' : 'BOS';

      if (
        opts.showInternals &&
        (opts.showInternalBear === 'All' ||
          (opts.showInternalBear === 'BOS' && !choch) ||
          (opts.showInternalBear === 'CHoCH' && choch))
      ) {
        const item: SmcStructureLine = {
          startIndex: ibtmX,
          endIndex: i,
          price: ibtmY,
          label,
          color: ibearCss,
          dashed: true,
          direction: 'bear',
          size: opts.internalStructureSize,
          internal: true,
        };
        if (opts.mode === 'Present') {
          presentInternalStruct = item;
        } else {
          structures.push(item);
        }
      }

      ibtmCross = false;
      itrend = -1;

      if (opts.showInternalOb) {
        createOrderBlock(bars, ibtmX, i, true, obThresholdArr, internalObs);
      }
    }

    // Detect swing bearish structure (crossunder(close, btmY))
    if (i > 0 && btmCross && prevBar.close >= btmY && bar.close < btmY) {
      const choch = trend > 0;
      const label: 'BOS' | 'CHoCH' = choch ? 'CHoCH' : 'BOS';

      if (
        opts.showStructure &&
        (opts.showSwingBear === 'All' ||
          (opts.showSwingBear === 'BOS' && !choch) ||
          (opts.showSwingBear === 'CHoCH' && choch))
      ) {
        const item: SmcStructureLine = {
          startIndex: btmX,
          endIndex: i,
          price: btmY,
          label,
          color: bearCss,
          dashed: false,
          direction: 'bear',
          size: opts.swingStructureSize,
          internal: false,
        };
        if (opts.mode === 'Present') {
          presentSwingStruct = item;
        } else {
          structures.push(item);
        }
      }

      if (opts.showSwingOb) {
        createOrderBlock(bars, btmX, i, true, obThresholdArr, swingObs);
      }

      btmCross = false;
      trend = -1;
    }

    // Update & mitigate Order Blocks
    if (i > 0) {
      if (opts.showInternalOb && internalObs.length > 0) {
        updateOrderBlocks(internalObs, bar, prevBar, i, opts);
      }
      if (opts.showSwingOb && swingObs.length > 0) {
        updateOrderBlocks(swingObs, bar, prevBar, i, opts);
      }
    }

    // EQH / EQL (pivot confirmed at i - eqLen)
    if (opts.showEqualHL && i >= eqLen * 2) {
      const center = i - eqLen;
      if (isPivotHigh(bars, center, eqLen)) {
        const eqTop = bars[center]!.high;
        if (hasEqPrevTop) {
          const mx = Math.max(eqTop, eqPrevTop);
          const mn = Math.min(eqTop, eqPrevTop);
          if (mx < mn + atr[i]! * opts.equalThreshold) {
            const eqItem: SmcEqualHL = {
              startIndex: eqTopX,
              startPrice: eqPrevTop,
              endIndex: center,
              endPrice: eqTop,
              label: 'EQH',
              color: bearCss,
              size: opts.equalLabelSize,
            };
            if (opts.mode === 'Present') {
              presentEqh = eqItem;
            } else {
              equalHLs.push(eqItem);
            }
          }
        }
        eqPrevTop = eqTop;
        eqTopX = center;
        hasEqPrevTop = true;
      }

      if (isPivotLow(bars, center, eqLen)) {
        const eqBtm = bars[center]!.low;
        if (hasEqPrevBtm) {
          const mx = Math.max(eqBtm, eqPrevBtm);
          const mn = Math.min(eqBtm, eqPrevBtm);
          if (mn > mx - atr[i]! * opts.equalThreshold) {
            const eqItem: SmcEqualHL = {
              startIndex: eqBtmX,
              startPrice: eqPrevBtm,
              endIndex: center,
              endPrice: eqBtm,
              label: 'EQL',
              color: bullCss,
              size: opts.equalLabelSize,
            };
            if (opts.mode === 'Present') {
              presentEql = eqItem;
            } else {
              equalHLs.push(eqItem);
            }
          }
        }
        eqPrevBtm = eqBtm;
        eqBtmX = center;
        hasEqPrevBtm = true;
      }
    }

    // Color Candles based on internal trend
    if (opts.colorCandles && itrend !== 0) {
      if (opts.style === 'Monochrome') {
        candleColors[i] = itrend === 1 ? MONO_BULL : MONO_BEAR;
      } else {
        candleColors[i] = itrend === 1 ? opts.swingBullColor : opts.swingBearColor;
      }
    }
  }

  if (opts.mode === 'Present') {
    if (presentInternalStruct) structures.push(presentInternalStruct);
    if (presentSwingStruct) structures.push(presentSwingStruct);
    if (presentTopSwingPoint) swingPoints.push(presentTopSwingPoint);
    if (presentBtmSwingPoint) swingPoints.push(presentBtmSwingPoint);
    if (presentEqh) equalHLs.push(presentEqh);
    if (presentEql) equalHLs.push(presentEql);
  }

  // Strong / Weak High & Low
  const strongWeakLines: SmcStrongWeakLine[] = [];
  if (opts.showStrongWeakHL && (topX > 0 || btmX > 0 || n > swingsLen)) {
    const extEnd = lastIdx + 20;
    strongWeakLines.push({
      startIndex: trailUpX,
      endIndex: extEnd,
      price: trailUp,
      label: trend < 0 ? 'Strong High' : 'Weak High',
      color: bearCss,
      direction: 'high',
    });
    strongWeakLines.push({
      startIndex: trailDnX,
      endIndex: extEnd,
      price: trailDn,
      label: trend > 0 ? 'Strong Low' : 'Weak Low',
      color: bullCss,
      direction: 'low',
    });
  }

  // Format Order Blocks (slice up to showlast)
  const orderBlocks: SmcOrderBlock[] = [];
  const pushObSlice = (list: InternalObRecord[], count: number, swing: boolean) => {
    const limit = Math.min(Math.max(1, Math.round(count)), list.length);
    for (let k = 0; k < limit; k++) {
      const ob = list[k]!;
      let fillColor: string;
      let borderColor: string;

      if (opts.style === 'Monochrome') {
        fillColor = ob.bias === 1 ? MONO_BULL : MONO_BEAR;
        borderColor = fillColor;
      } else if (ob.mitigated && opts.obHighlightMitigated) {
        fillColor = opts.mitigatedObColor;
        borderColor = opts.mitigatedObColor;
      } else if (swing) {
        fillColor = ob.bias === 1 ? opts.swingBullObColor : opts.swingBearObColor;
        borderColor = fillColor;
      } else {
        fillColor = ob.bias === 1 ? opts.internalBullObColor : opts.internalBearObColor;
        borderColor = fillColor;
      }

      orderBlocks.push({
        startIndex: ob.startIndex,
        endIndex: ob.mitigated && ob.mitigatedIndex !== null ? ob.mitigatedIndex : lastIdx + 12,
        top: ob.top,
        bottom: ob.bottom,
        bias: ob.bias,
        swing,
        mitigated: ob.mitigated,
        mitigatedIndex: ob.mitigatedIndex,
        fillColor,
        borderColor,
      });
    }
  };

  if (opts.showInternalOb) pushObSlice(internalObs, opts.internalObCount, false);
  if (opts.showSwingOb) pushObSlice(swingObs, opts.swingObCount, true);

  // Fair Value Gaps
  const fvgs = computeFvgs(bars, opts, chartTimeframe, dailyBars);

  // Highs & Lows MTF
  const mtfLevels = computeMtfLevels(bars, opts, dailyBars);

  // Premium / Discount / Equilibrium Zones
  let premiumDiscount: SmcPremiumDiscount | null = null;
  if (opts.showPremiumDiscount && trailUp > trailDn) {
    const leftIdx = Math.max(0, Math.max(topX, btmX));
    premiumDiscount = {
      startIndex: leftIdx,
      endIndex: lastIdx,
      trailUp,
      trailDn,
      premiumTop: trailUp,
      premiumBottom: 0.95 * trailUp + 0.05 * trailDn,
      eqTop: 0.525 * trailUp + 0.475 * trailDn,
      eqBottom: 0.525 * trailDn + 0.475 * trailUp,
      eqMid: (trailUp + trailDn) * 0.5,
      discountTop: 0.95 * trailDn + 0.05 * trailUp,
      discountBottom: trailDn,
      premiumColor: opts.style === 'Monochrome' ? MONO_BEAR : opts.premiumColor,
      eqColor: opts.style === 'Monochrome' ? MONO_BULL : opts.equilibriumColor,
      discountColor: opts.style === 'Monochrome' ? MONO_BULL : opts.discountColor,
    };
  }

  return {
    structures,
    swingPoints,
    strongWeakLines,
    orderBlocks,
    equalHLs,
    fvgs,
    mtfLevels,
    premiumDiscount,
    candleColors,
  };
}

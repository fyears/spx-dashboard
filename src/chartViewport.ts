import type { CandleBar, TimeframeKey } from '../shared/types.ts';
import { TIMEFRAME_SECONDS } from '../shared/resample.ts';

export interface SavedTimeViewport {
  fromTime: number;
  toTime: number;
  centerTime: number;
  fromOffset: number;
  toOffset: number;
  spanBars: number;
  rightWhitespace: number;
  wasAtRightEdge: boolean;
  lastBarTime: number;
  timeframe: TimeframeKey;
}

export interface ResolvedLogicalRange {
  from: number;
  to: number;
  isAtRightEdge: boolean;
}

/**
 * Binary search returning the index of the bar closest in time to `targetTimeSec`.
 */
export function findClosestBarIndex(bars: readonly CandleBar[], targetTimeSec: number): number {
  if (bars.length <= 1) return 0;
  let lo = 0;
  let hi = bars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (bars[mid]!.time < targetTimeSec) lo = mid + 1;
    else hi = mid;
  }
  if (
    lo > 0 &&
    Math.abs(bars[lo - 1]!.time - targetTimeSec) < Math.abs(bars[lo]!.time - targetTimeSec)
  ) {
    return lo - 1;
  }
  return lo;
}

/**
 * Captures the chart's visible time/date window and sub-bar offsets relative to `bars`
 * so it can be restored onto another symbol with potentially different trading-hour density.
 */
export function captureTimeViewport(
  bars: readonly CandleBar[],
  range: { from: number; to: number } | null | undefined,
  isAtRightEdge: boolean,
  timeframe: TimeframeKey,
): SavedTimeViewport | null {
  if (
    !range ||
    bars.length === 0 ||
    !Number.isFinite(range.from) ||
    !Number.isFinite(range.to) ||
    range.to <= range.from
  ) {
    return null;
  }

  const lastIdx = bars.length - 1;
  const clamp = (idx: number): number => Math.max(0, Math.min(lastIdx, idx));
  const fromIdx = clamp(Math.floor(range.from));
  const toIdx = clamp(Math.floor(range.to));
  const midIdx = clamp(Math.round((range.from + range.to) / 2));

  return {
    fromTime: bars[fromIdx]!.time,
    toTime: bars[toIdx]!.time,
    centerTime: bars[midIdx]!.time,
    fromOffset: range.from - fromIdx,
    toOffset: range.to - toIdx,
    spanBars: Math.max(1, range.to - range.from),
    rightWhitespace: Math.max(0, range.to - lastIdx),
    wasAtRightEdge: isAtRightEdge,
    lastBarTime: bars[lastIdx]!.time,
    timeframe,
  };
}

/**
 * Resolves a previously captured `SavedTimeViewport` onto a target symbol's `bars`.
 */
export function resolveTimeViewportRange(
  bars: readonly CandleBar[],
  saved: SavedTimeViewport,
  timeframe: TimeframeKey,
  defaultRightPad: number,
): ResolvedLogicalRange | null {
  if (bars.length === 0) return null;

  const total = bars.length;
  const lastIdx = total - 1;
  const firstTime = bars[0]!.time;
  const lastTime = bars[lastIdx]!.time;
  const bucketSec = TIMEFRAME_SECONDS[timeframe];

  // Case 1: Both source and target symbols are live at the right edge
  if (saved.wasAtRightEdge && Math.abs(lastTime - saved.lastBarTime) <= Math.max(bucketSec * 2, 120)) {
    const targetTo = lastIdx + saved.rightWhitespace;
    const fromIdx = findClosestBarIndex(bars, saved.fromTime);
    const fromFrac =
      saved.fromOffset < 0
        ? fromIdx === 0
          ? saved.fromOffset
          : 0
        : bars[fromIdx]!.time === saved.fromTime
          ? Math.max(0, Math.min(0.99, saved.fromOffset))
          : 0;
    const mappedFrom = fromIdx + fromFrac;
    const mappedSpan = targetTo - mappedFrom;

    let targetFrom: number;
    if (Math.abs(mappedSpan - saved.spanBars) <= 2.5) {
      targetFrom = targetTo - saved.spanBars;
    } else if (mappedSpan >= Math.min(saved.spanBars, 6)) {
      targetFrom = mappedFrom;
    } else {
      targetFrom = targetTo - Math.min(total + defaultRightPad, saved.spanBars);
    }
    return { from: targetFrom, to: targetTo, isAtRightEdge: true };
  }

  // Case 2: Entire saved window is older than target's earliest available bar
  if (saved.toTime <= firstTime) {
    const span = Math.min(total + defaultRightPad, saved.spanBars);
    const targetFrom = saved.fromOffset < 0 ? Math.max(-span * 0.5, saved.fromOffset) : 0;
    const targetTo = targetFrom + span;
    return {
      from: targetFrom,
      to: targetTo,
      isAtRightEdge: targetTo >= lastIdx - 2,
    };
  }

  // Case 3: Entire saved window is newer than target's latest available bar
  if (saved.fromTime >= lastTime) {
    const pad = saved.rightWhitespace > 0 ? saved.rightWhitespace : defaultRightPad;
    const span = Math.min(total + pad, saved.spanBars);
    const targetTo = lastIdx + pad;
    const targetFrom = targetTo - span;
    return { from: targetFrom, to: targetTo, isAtRightEdge: true };
  }

  // Case 4: Overlapping time range
  const newFromIdx = findClosestBarIndex(bars, saved.fromTime);
  const newToIdx = findClosestBarIndex(bars, saved.toTime);

  const fromFrac =
    saved.fromOffset < 0
      ? newFromIdx === 0
        ? saved.fromOffset
        : 0
      : bars[newFromIdx]!.time === saved.fromTime
        ? Math.max(0, Math.min(0.99, saved.fromOffset))
        : 0;

  // Never add rightWhitespace when newToIdx < lastIdx, otherwise future bars would be pulled into view
  const toFrac =
    newToIdx === lastIdx && saved.rightWhitespace > 0
      ? saved.rightWhitespace
      : bars[newToIdx]!.time === saved.toTime
        ? Math.max(0, Math.min(0.99, saved.toOffset))
        : 0;

  let targetFrom = newFromIdx + fromFrac;
  let targetTo = newToIdx + toFrac;

  const minSpan = Math.min(saved.spanBars, Math.max(6, Math.min(20, total)));
  if (targetTo - targetFrom < minSpan) {
    const centerIdx = findClosestBarIndex(bars, saved.centerTime);
    const span = Math.min(total + defaultRightPad, saved.spanBars);
    targetFrom = centerIdx - span / 2;
    targetTo = centerIdx + span / 2;
    const maxTo = lastIdx + defaultRightPad;
    if (targetTo > maxTo) {
      targetTo = maxTo;
      targetFrom = targetTo - span;
    }
    if (targetFrom < 0 && total >= span) {
      targetFrom = 0;
      targetTo = span;
    }
  }

  return {
    from: targetFrom,
    to: targetTo,
    isAtRightEdge: targetTo >= lastIdx - 2,
  };
}

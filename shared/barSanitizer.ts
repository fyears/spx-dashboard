import type { CandleBar } from './types.ts';
import { isUsRegularTradingHour } from './wsBarAggregator.ts';

export interface BarSanitizerOptions {
  /** Allowed percentage deviation from neighbor reference in pre/after-hours/overnight (default 1.2%). */
  extendedDevPct?: number;
  /** Allowed percentage deviation from neighbor reference in regular trading hours (default 1.5%). */
  rthDevPct?: number;
  /** Max time gap in seconds between neighbor bars to treat them as contiguous context (default 900s = 15m). */
  maxNeighborGapSec?: number;
  /** Max drift between left close and right open for neighbors to be considered a flat/stable corridor (default 0.8%). */
  maxNeighborDriftPct?: number;
}

export interface BarSanitizerResult {
  bars: CandleBar[];
  repairedCount: number;
  repairedTimes: number[];
}

function isPositiveFiniteBar(b: CandleBar): boolean {
  return (
    Number.isFinite(b.time) &&
    b.time > 0 &&
    Number.isFinite(b.open) &&
    b.open > 0 &&
    Number.isFinite(b.high) &&
    b.high > 0 &&
    Number.isFinite(b.low) &&
    b.low > 0 &&
    Number.isFinite(b.close) &&
    b.close > 0
  );
}

/**
 * Pure, Worker-safe 1-minute bar spike sanitizer.
 * Repairs isolated bad prints (off-exchange/late-reported/benchmark prints) bounded by flat
 * neighboring bars while preserving genuine RTH volatility and sustained earnings/news step moves.
 */
export function sanitize1mBarSpikes(
  bars: readonly CandleBar[],
  opts?: BarSanitizerOptions,
): BarSanitizerResult {
  const extendedDevPct = opts?.extendedDevPct ?? 0.012;
  const rthDevPct = opts?.rthDevPct ?? 0.015;
  const maxNeighborGapSec = opts?.maxNeighborGapSec ?? 900;
  const maxNeighborDriftPct = opts?.maxNeighborDriftPct ?? 0.008;

  const out: CandleBar[] = [];
  const repairedTimes: number[] = [];

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i]!;
    if (!isPositiveFiniteBar(b)) {
      out.push({ ...b });
      continue;
    }

    const devPct = isUsRegularTradingHour(b.time) ? rthDevPct : extendedDevPct;

    let leftRef: number | null = null;
    if (i > 0) {
      const prev = out[i - 1]!;
      if (isPositiveFiniteBar(prev) && b.time - prev.time >= 0 && b.time - prev.time <= maxNeighborGapSec) {
        leftRef = prev.close;
      }
    }

    let rightRef: number | null = null;
    if (i + 1 < bars.length) {
      const next = bars[i + 1]!;
      if (
        isPositiveFiniteBar(next) &&
        next.time - b.time >= 0 &&
        next.time - b.time <= maxNeighborGapSec
      ) {
        let cand = next.open;
        if (leftRef !== null && Math.abs(cand - leftRef) / leftRef > devPct) {
          if (Math.abs(next.close - leftRef) / leftRef <= maxNeighborDriftPct) {
            cand = next.close;
          } else if (i + 2 < bars.length) {
            const next2 = bars[i + 2]!;
            if (
              isPositiveFiniteBar(next2) &&
              next2.time - b.time >= 0 &&
              next2.time - b.time <= maxNeighborGapSec &&
              Math.abs(next2.open - leftRef) / leftRef <= maxNeighborDriftPct
            ) {
              cand = next2.open;
            }
          }
        }
        rightRef = cand;
      }
    }

    let open = b.open;
    let high = b.high;
    let low = b.low;
    let close = b.close;

    if (
      leftRef !== null &&
      rightRef !== null &&
      Math.abs(rightRef - leftRef) / leftRef <= maxNeighborDriftPct
    ) {
      const refLow = Math.min(leftRef, rightRef);
      const refHigh = Math.max(leftRef, rightRef);
      const upperLimit = refHigh * (1 + devPct);
      const lowerLimit = refLow * (1 - devPct);

      if (open > upperLimit || open < lowerLimit) {
        open = leftRef;
      }
      if (close > upperLimit || close < lowerLimit) {
        close = rightRef;
      }

      const bodyHigh = Math.max(open, close);
      const bodyLow = Math.min(open, close);
      if (high > upperLimit) {
        high = Math.max(bodyHigh, refHigh);
      }
      if (low < lowerLimit) {
        low = Math.min(bodyLow, refLow);
      }

      high = Math.max(high, open, close);
      low = Math.min(low, open, close);
    } else if (
      leftRef !== null &&
      rightRef === null &&
      Math.abs(open - leftRef) / leftRef <= maxNeighborDriftPct &&
      Math.abs(close - leftRef) / leftRef <= maxNeighborDriftPct
    ) {
      // Never alter close on the trailing/pre-gap bar; only clamp unmistakable intra-bar wick spikes.
      const anchorHigh = Math.max(leftRef, open, close);
      const anchorLow = Math.min(leftRef, open, close);
      if (high > anchorHigh * (1 + devPct)) {
        high = anchorHigh;
      }
      if (low < anchorLow * (1 - devPct)) {
        low = anchorLow;
      }
    }

    if (open !== b.open || high !== b.high || low !== b.low || close !== b.close) {
      out.push({ ...b, open, high, low, close });
      repairedTimes.push(b.time);
    } else {
      out.push({ ...b });
    }
  }

  return {
    bars: out,
    repairedCount: repairedTimes.length,
    repairedTimes,
  };
}

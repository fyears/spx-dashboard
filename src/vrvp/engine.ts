import type { CandleBar, VolumeSourceMode } from '../../shared/types.ts';
import type { VrvpOptions, VrvpResult, VrvpRow } from './types.ts';

function selectBarVolume(bar: CandleBar, volMode: VolumeSourceMode): number {
  if (volMode === 'none') return 0;
  if (volMode === 'future') return bar.volFuture ?? 0;
  if (volMode === 'etf') return bar.volEtf ?? 0;
  return bar.volume ?? 0;
}

/**
 * Compute Visible Range Volume Profile (VRVP) over bars[startIndex..endIndex].
 */
export function computeVrvp(
  bars: readonly CandleBar[],
  startIndex: number,
  endIndex: number,
  volMode: VolumeSourceMode,
  options: VrvpOptions,
): VrvpResult | null {
  if (volMode === 'none' || bars.length === 0) return null;

  const fromIdx = Math.max(0, Math.min(bars.length - 1, Math.floor(startIndex)));
  const toIdx = Math.max(0, Math.min(bars.length - 1, Math.ceil(endIndex)));
  if (toIdx < fromIdx) return null;

  let minPrice = Infinity;
  let maxPrice = -Infinity;
  let totalVolume = 0;

  for (let i = fromIdx; i <= toIdx; i++) {
    const bar = bars[i]!;
    const vol = selectBarVolume(bar, volMode);
    if (vol <= 0 || !Number.isFinite(bar.low) || !Number.isFinite(bar.high)) continue;
    if (bar.low < minPrice) minPrice = bar.low;
    if (bar.high > maxPrice) maxPrice = bar.high;
    totalVolume += vol;
  }

  if (totalVolume <= 0 || !Number.isFinite(minPrice) || !Number.isFinite(maxPrice)) {
    return null;
  }

  if (maxPrice <= minPrice) {
    minPrice -= 0.01;
    maxPrice += 0.01;
  }

  const rowCount = Math.max(10, Math.min(200, Math.round(options.rowCount)));
  const priceSpan = maxPrice - minPrice;
  const step = priceSpan / rowCount;

  const upVols = new Float64Array(rowCount);
  const downVols = new Float64Array(rowCount);

  for (let i = fromIdx; i <= toIdx; i++) {
    const bar = bars[i]!;
    const vol = selectBarVolume(bar, volMode);
    if (vol <= 0 || !Number.isFinite(bar.low) || !Number.isFinite(bar.high)) continue;

    const isUp = bar.close >= bar.open;
    const barLow = Math.min(bar.low, bar.high);
    const barHigh = Math.max(bar.low, bar.high);
    const barSpan = barHigh - barLow;

    if (barSpan <= 1e-12) {
      const bin = Math.max(0, Math.min(rowCount - 1, Math.floor((barLow - minPrice) / step)));
      if (isUp) upVols[bin]! += vol;
      else downVols[bin]! += vol;
      continue;
    }

    const firstBin = Math.max(0, Math.min(rowCount - 1, Math.floor((barLow - minPrice) / step)));
    const lastBin = Math.max(
      firstBin,
      Math.min(rowCount - 1, Math.floor((barHigh - minPrice) / step)),
    );

    let distributed = 0;
    for (let b = firstBin; b <= lastBin; b++) {
      const binLow = minPrice + b * step;
      const binHigh = b === rowCount - 1 ? maxPrice : binLow + step;
      const overlap = Math.max(0, Math.min(barHigh, binHigh) - Math.max(barLow, binLow));
      const weight = overlap / barSpan;
      if (weight > 0) {
        const share = vol * weight;
        distributed += share;
        if (isUp) upVols[b]! += share;
        else downVols[b]! += share;
      }
    }

    // Fallback for tiny numerical edge if overlap summed to 0
    if (distributed === 0) {
      if (isUp) upVols[firstBin]! += vol;
      else downVols[firstBin]! += vol;
    }
  }

  const rows: VrvpRow[] = new Array(rowCount);
  let pocIdx = 0;
  let maxRowVol = 0;

  for (let b = 0; b < rowCount; b++) {
    const low = minPrice + b * step;
    const high = b === rowCount - 1 ? maxPrice : low + step;
    const upVol = upVols[b]!;
    const downVol = downVols[b]!;
    const totalVol = upVol + downVol;
    if (totalVol > maxRowVol) {
      maxRowVol = totalVol;
      pocIdx = b;
    }
    rows[b] = {
      low,
      high,
      mid: (low + high) * 0.5,
      upVol,
      downVol,
      totalVol,
      inValueArea: false,
      isPoc: false,
    };
  }

  if (maxRowVol <= 0) return null;

  rows[pocIdx]!.isPoc = true;
  rows[pocIdx]!.inValueArea = true;

  const targetVaVol = totalVolume * (Math.max(10, Math.min(100, options.valueAreaPercent)) / 100);
  let vaLowIdx = pocIdx;
  let vaHighIdx = pocIdx;
  let accVol = rows[pocIdx]!.totalVol;

  while (accVol < targetVaVol && (vaLowIdx > 0 || vaHighIdx < rowCount - 1)) {
    const downCandidate = vaLowIdx > 0 ? rows[vaLowIdx - 1]!.totalVol : -1;
    const upCandidate = vaHighIdx < rowCount - 1 ? rows[vaHighIdx + 1]!.totalVol : -1;

    if (upCandidate >= downCandidate && vaHighIdx < rowCount - 1) {
      vaHighIdx += 1;
      rows[vaHighIdx]!.inValueArea = true;
      accVol += rows[vaHighIdx]!.totalVol;
    } else if (vaLowIdx > 0) {
      vaLowIdx -= 1;
      rows[vaLowIdx]!.inValueArea = true;
      accVol += rows[vaLowIdx]!.totalVol;
    } else {
      break;
    }
  }

  return {
    rows,
    maxRowVol,
    totalVolume,
    pocPrice: rows[pocIdx]!.mid,
    vahPrice: rows[vaHighIdx]!.high,
    valPrice: rows[vaLowIdx]!.low,
    minPrice,
    maxPrice,
  };
}

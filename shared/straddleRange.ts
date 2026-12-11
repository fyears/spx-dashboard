/**
 * Pure helper functions for bounding the client-side ATM Straddle range cache.
 */

/**
 * Computes the effective `toSec` watermark for `straddleRangeLoaded` after a
 * `/api/straddle/range` response.
 *
 * Historical viewports (`fetchTo < currentMinuteSec - 60`) retain their full
 * requested ceiling so viewing past dates never triggers repeated tail polls.
 * Live viewports that pad `fetchTo` into the future are clamped to at most
 * `max(currentMinuteSec - 60, maxReturnedSec)` so newly completed live minutes
 * remain eligible for incremental tail fetches if WebSocket push is absent.
 */
export function computeEffectiveStraddleLoadedToSec(
  fetchTo: number,
  currentMinuteSec: number,
  maxReturnedSec: number | null,
): number {
  const safeUpperBound = Math.max(
    currentMinuteSec - 60,
    maxReturnedSec !== null && Number.isFinite(maxReturnedSec) ? maxReturnedSec : -Infinity,
  );
  return Math.min(fetchTo, safeUpperBound);
}

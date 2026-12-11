import type { HeatmapBucketRecord, HeatmapDteFilter } from './types.ts';
import { isUsTradingDayStr } from './usHolidays.ts';

export interface EtClockParts {
  dateStr: string;
  weekday: string;
  hour: number;
  minute: number;
  second: number;
  mins: number;
  isTradingDay: boolean;
}

export interface LiveHeatmapClockState {
  dateStr: string;
  isTradingDay: boolean;
  mins: number;
  inLiveWindow: boolean;
  rthOpenSec: number;
  rthCloseSlotSec: number;
  liveSlotSec: number | null;
  lastClosedWindowEndMs: number;
}

export interface HeatmapCacheFreshnessInput {
  cachedFromSec: number;
  cachedToSec: number;
  cachedSyncedSlotSec: number;
  cachedFetchedAtMs: number;
  minT: number;
  latestBarSec: number;
  nowMs: number;
  forceTail?: boolean;
}

export type HeatmapCacheAction = 'fresh' | 'fetch-full' | 'fetch-tail';

export interface MergeHeatmapBucketsResult {
  buckets: HeatmapBucketRecord[];
  changed: boolean;
  maxTimeSec: number | null;
}

const etPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function addCalendarDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

export function getEtClockParts(nowMs: number): EtClockParts {
  const parts = etPartsFmt.formatToParts(new Date(nowMs));
  let year = '';
  let month = '';
  let day = '';
  let weekday = '';
  let hourRaw = 0;
  let minute = 0;
  let second = 0;
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    else if (p.type === 'month') month = p.value;
    else if (p.type === 'day') day = p.value;
    else if (p.type === 'weekday') weekday = p.value;
    else if (p.type === 'hour') hourRaw = Number(p.value) % 24;
    else if (p.type === 'minute') minute = Number(p.value);
    else if (p.type === 'second') second = Number(p.value);
  }
  const dateStr = `${year}-${month}-${day}`;
  const mins = hourRaw * 60 + minute;
  return {
    dateStr,
    weekday,
    hour: hourRaw,
    minute,
    second,
    mins,
    isTradingDay: isUsTradingDayStr(dateStr),
  };
}

export function etWallClockToEpochSec(dateStr: string, hour: number, minute: number): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return Math.floor(Date.now() / 1000);
  for (const utcOffsetH of [4, 5]) {
    const candidateMs = Date.UTC(y, m - 1, d, hour + utcOffsetH, minute, 0, 0);
    const snap = getEtClockParts(candidateMs);
    if (snap.dateStr === dateStr && snap.hour === hour && snap.minute === minute) {
      return Math.floor(candidateMs / 1000);
    }
  }
  return Math.floor(Date.UTC(y, m - 1, d, hour + 5, minute, 0, 0) / 1000);
}

export function getLiveHeatmapClockState(nowMs: number): LiveHeatmapClockState {
  const clk = getEtClockParts(nowMs);
  const { dateStr, isTradingDay, mins } = clk;
  const inLiveWindow = isTradingDay && mins >= 9 * 60 + 35 && mins <= 16 * 60 + 15;
  const rthOpenSec = etWallClockToEpochSec(dateStr, 9, 30);
  const rthCloseSlotSec = etWallClockToEpochSec(dateStr, 16, 0);
  const liveSlotSec = inLiveWindow
    ? Math.max(
        rthOpenSec,
        Math.min(rthCloseSlotSec, Math.floor((Math.floor(nowMs / 1000) - 15) / 300) * 300),
      )
    : null;

  let lastClosedWindowEndMs = etWallClockToEpochSec(dateStr, 16, 15) * 1000;
  if (!(isTradingDay && mins > 16 * 60 + 15)) {
    let found = false;
    for (let offset = 1; offset <= 10; offset++) {
      const prevDate = addCalendarDays(dateStr, -offset);
      if (isUsTradingDayStr(prevDate)) {
        lastClosedWindowEndMs = etWallClockToEpochSec(prevDate, 16, 15) * 1000;
        found = true;
        break;
      }
    }
    if (!found) {
      lastClosedWindowEndMs = nowMs - 86_400_000;
    }
  }

  return {
    dateStr,
    isTradingDay,
    mins,
    inLiveWindow,
    rthOpenSec,
    rthCloseSlotSec,
    liveSlotSec,
    lastClosedWindowEndMs,
  };
}

/**
 * Computes the effective `toSec` watermark for `heatmapCache` after a
 * `/api/heatmap/range` response so future-padded live queries stay eligible
 * for incremental tail refreshes while historical viewports remain cached.
 */
export function computeEffectiveHeatmapLoadedToSec(
  fetchToSec: number,
  nowMs: number,
  maxReturnedBucketSec: number | null,
  bucketDurSec = 300,
): number {
  const nowSec = Math.floor(nowMs / 1000);
  const currentBucketSec = Math.floor(nowSec / bucketDurSec) * bucketDurSec;
  if (fetchToSec < currentBucketSec - bucketDurSec) {
    return fetchToSec;
  }
  const safeUpperBound = Math.max(
    currentBucketSec - bucketDurSec * 2,
    maxReturnedBucketSec !== null && Number.isFinite(maxReturnedBucketSec)
      ? maxReturnedBucketSec
      : -Infinity,
  );
  return Math.min(fetchToSec, safeUpperBound);
}

export function evaluateHeatmapCacheFreshness(
  input: HeatmapCacheFreshnessInput,
): HeatmapCacheAction {
  const {
    cachedFromSec,
    cachedToSec,
    cachedSyncedSlotSec,
    cachedFetchedAtMs,
    minT,
    latestBarSec,
    nowMs,
    forceTail = false,
  } = input;

  if (cachedFromSec > minT) {
    return 'fetch-full';
  }

  const clk = getLiveHeatmapClockState(nowMs);
  if (clk.inLiveWindow && clk.liveSlotSec !== null) {
    if (latestBarSec < clk.rthOpenSec - 3600) {
      return 'fresh';
    }
    if (cachedToSec >= clk.liveSlotSec || cachedSyncedSlotSec >= clk.liveSlotSec) {
      return 'fresh';
    }
    if (forceTail) {
      return 'fetch-tail';
    }
    const cooldownMs = cachedToSec < clk.liveSlotSec - 300 ? 20_000 : 45_000;
    return nowMs - cachedFetchedAtMs >= cooldownMs ? 'fetch-tail' : 'fresh';
  }

  if (
    cachedFetchedAtMs < clk.lastClosedWindowEndMs &&
    latestBarSec >= clk.lastClosedWindowEndMs / 1000 - 86_400
  ) {
    return forceTail || nowMs - cachedFetchedAtMs >= 20_000 ? 'fetch-tail' : 'fresh';
  }

  return 'fresh';
}

export function matchesHeatmapDteFilter(dteTd: number, dteFilter: HeatmapDteFilter): boolean {
  if (dteFilter === '0') return dteTd === 0;
  if (dteFilter === '1') return dteTd === 1;
  if (dteFilter === '2') return dteTd === 2;
  if (dteFilter === '012') return dteTd >= 0 && dteTd <= 2;
  return true;
}

function heatmapCellsEqual(
  a: HeatmapBucketRecord['cells'],
  b: HeatmapBucketRecord['cells'],
): boolean {
  if (a.length !== b.length) return false;
  let sameOrder = true;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.strike !== b[i]!.strike || a[i]!.gex !== b[i]!.gex) {
      sameOrder = false;
      break;
    }
  }
  if (sameOrder) return true;
  const mapA = new Map<number, number>();
  for (const c of a) mapA.set(c.strike, c.gex);
  if (mapA.size !== b.length) return false;
  for (const c of b) {
    if (mapA.get(c.strike) !== c.gex) return false;
  }
  return true;
}

function heatmapBucketEqual(a: HeatmapBucketRecord, b: HeatmapBucketRecord): boolean {
  if (a === b) return true;
  return (
    a.spotUsd === b.spotUsd &&
    (a.publishedTsMs ?? null) === (b.publishedTsMs ?? null) &&
    (a.recvTsMs ?? null) === (b.recvTsMs ?? null) &&
    a.source === b.source &&
    a.sessionDate === b.sessionDate &&
    a.dteTd === b.dteTd &&
    heatmapCellsEqual(a.cells, b.cells)
  );
}

export function mergeHeatmapBuckets(
  existing: readonly HeatmapBucketRecord[],
  incoming: readonly HeatmapBucketRecord[],
  dteFilter: HeatmapDteFilter,
): MergeHeatmapBucketsResult {
  if (
    existing.length > 0 &&
    existing[0]!.intervalSec === 60 &&
    incoming.length > 0 &&
    incoming[0]!.intervalSec === 300
  ) {
    let maxExistingSec = existing[0]!.timeSec;
    for (let i = 1; i < existing.length; i++) {
      if (existing[i]!.timeSec > maxExistingSec) {
        maxExistingSec = existing[i]!.timeSec;
      }
    }
    return {
      buckets: [...existing],
      changed: false,
      maxTimeSec: maxExistingSec,
    };
  }

  const byUnique = new Map<string, HeatmapBucketRecord>();
  for (const b of existing) {
    byUnique.set(`${b.intervalSec}|${b.timeSec}|${b.expiration}`, b);
  }

  let changed = false;
  for (const b of incoming) {
    if (!matchesHeatmapDteFilter(b.dteTd, dteFilter)) continue;
    const key = `${b.intervalSec}|${b.timeSec}|${b.expiration}`;
    const prev = byUnique.get(key);
    if (!prev) {
      changed = true;
      byUnique.set(key, b);
    } else if (!heatmapBucketEqual(prev, b)) {
      changed = true;
      byUnique.set(key, b);
    }
  }

  const buckets = Array.from(byUnique.values()).sort((a, b) =>
    a.timeSec !== b.timeSec
      ? a.timeSec - b.timeSec
      : a.expiration < b.expiration
        ? -1
        : a.expiration > b.expiration
          ? 1
          : 0,
  );
  const maxTimeSec = buckets.length > 0 ? buckets[buckets.length - 1]!.timeSec : null;
  return { buckets, changed, maxTimeSec };
}

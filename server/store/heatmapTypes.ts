import type {
  HeatmapBucketRecord,
  HeatmapDteFilter,
  HeatmapIntervalSec,
  HeatmapStatsResponse,
  HeatmapTicker,
  OpeningDealerGexRecord,
} from '../../shared/types.ts';

export const US_MARKET_HOLIDAYS = new Set<string>([
  // 2026
  '2026-01-01',
  '2026-01-19',
  '2026-02-16',
  '2026-04-03',
  '2026-05-25',
  '2026-06-19',
  '2026-07-03',
  '2026-09-07',
  '2026-11-26',
  '2026-12-25',
  // 2027
  '2027-01-01',
  '2027-01-18',
  '2027-02-15',
  '2027-03-26',
  '2027-05-31',
  '2027-06-18',
  '2027-07-05',
  '2027-09-06',
  '2027-11-25',
  '2027-12-24',
]);

export function isUsTradingDayStr(dateStr: string): boolean {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !US_MARKET_HOLIDAYS.has(dateStr);
}

/**
 * Counts US trading days elapsed between `sessionDate` and `expiration` (`0` = 0DTE, `1` = 1DTE, etc.).
 */
export function computeTradingDaysDte(sessionDate: string, expiration: string): number {
  if (expiration === sessionDate) return 0;
  const forward = expiration >= sessionDate;
  const start = forward ? sessionDate : expiration;
  const end = forward ? expiration : sessionDate;
  const [sy, sm, sd] = start.split('-').map(Number);
  const [ey, em, ed] = end.split('-').map(Number);
  if (!sy || !sm || !sd || !ey || !em || !ed) return 0;

  const cur = new Date(Date.UTC(sy, sm - 1, sd));
  const target = new Date(Date.UTC(ey, em - 1, ed));
  let count = 0;
  // Cap iteration safely against malformed far-future/past dates
  let guard = 0;
  while (cur < target && guard < 1500) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const iso = cur.toISOString().slice(0, 10);
    if (isUsTradingDayStr(iso)) count += 1;
    guard += 1;
  }
  return forward ? count : -count;
}

export interface HeatmapRangeQuery {
  ticker: HeatmapTicker;
  intervalSec: HeatmapIntervalSec;
  fromSec: number;
  toSec: number;
  dteFilter?: HeatmapDteFilter;
  expiration?: string;
}

export interface HeatmapStore {
  readonly backendName: string;
  readonly locationLabel: string;

  init(): Promise<void>;
  upsertBuckets(buckets: readonly HeatmapBucketRecord[]): Promise<number>;
  getBucketsRange(query: HeatmapRangeQuery): Promise<HeatmapBucketRecord[]>;
  getLatestBucketTimeSec(ticker: HeatmapTicker, intervalSec: HeatmapIntervalSec): Promise<number | null>;
  getExistingDates(
    ticker: HeatmapTicker,
    intervalSec: HeatmapIntervalSec,
    startDate: string,
    endDate: string,
    minBucketsPerDay?: number,
  ): Promise<Set<string>>;
  getStats(backfillRunning: boolean, backfillProgress: string | null): Promise<HeatmapStatsResponse>;
  upsertOpeningDealerGex(records: readonly OpeningDealerGexRecord[]): Promise<number>;
  getOpeningDealerGex(ticker: HeatmapTicker, sessionDate: string): Promise<OpeningDealerGexRecord | null>;
  getOpeningDealerGexRange(
    ticker: HeatmapTicker,
    startDate?: string,
    endDate?: string,
  ): Promise<OpeningDealerGexRecord[]>;
}

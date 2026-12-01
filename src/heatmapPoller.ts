import type {
  HeatmapBucketRecord,
  HeatmapPollSnapshotResponse,
  HeatmapTicker,
  OpeningDealerGexFetchResponse,
  OpeningDealerGexRecord,
  TrackedSymbol,
  YehangsheQuotaInfo,
} from '../shared/types.ts';

export interface HeatmapPollSelection {
  followCurrent: boolean;
  spx: boolean;
  spy: boolean;
  qqq: boolean;
}

export interface HeatmapPollerStatus {
  active: boolean;
  selectedTickers: HeatmapTicker[];
  estimatedDailyCredits: number;
  stateLabel: string;
  sessionCreditsSpent: number;
  perTickerInfo: Record<HeatmapTicker, string>;
}

const US_HOLIDAYS = new Set([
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

export function isUsTradingDayStr(dateStr: string): boolean {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = dt.getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !US_HOLIDAYS.has(dateStr);
}

export function addUsTradingDays(dateStr: string, offset: number): string {
  if (offset <= 0) return dateStr;
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return dateStr;
  const cur = new Date(Date.UTC(y, m - 1, d));
  let rem = offset;
  let guard = 0;
  while (rem > 0 && guard < 100) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    const iso = cur.toISOString().slice(0, 10);
    if (isUsTradingDayStr(iso)) rem -= 1;
    guard += 1;
  }
  return cur.toISOString().slice(0, 10);
}

export function getEtBucketInfo(epochSec: number): {
  dateStr: string;
  isTradingDay: boolean;
  mins: number;
  isRth: boolean;
} {
  const parts = etPartsFmt.formatToParts(new Date(epochSec * 1000));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
  const weekday = get('weekday');
  const h = Number(get('hour')) % 24;
  const m = Number(get('minute'));
  const mins = h * 60 + m;
  const isTradingDay = weekday !== 'Sat' && weekday !== 'Sun' && !US_HOLIDAYS.has(dateStr);
  const isRth = isTradingDay && mins >= 9 * 60 + 30 && mins < 16 * 60;
  return { dateStr, isTradingDay, mins, isRth };
}

function getEtClockInfo(nowMs: number): {
  dateStr: string;
  isTradingDay: boolean;
  mins: number;
  secInMin: number;
  inSnapshotWindow: boolean;
  inOpeningGexWindow: boolean;
  inClosingGexWindow: boolean;
  expectedLatestBucketSec: number;
} {
  const parts = etPartsFmt.formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
  const weekday = get('weekday');
  const h = Number(get('hour')) % 24;
  const m = Number(get('minute'));
  const s = Number(get('second'));
  const mins = h * 60 + m;
  const isTradingDay = weekday !== 'Sat' && weekday !== 'Sun' && !US_HOLIDAYS.has(dateStr);

  // Snapshot 5m segments run from 09:30 (finishes 09:35:00) through 15:55 (finishes 16:00:00).
  const inSnapshotWindow = isTradingDay && mins >= 9 * 60 + 35 && mins <= 16 * 60 + 15;
  // Opening 1m Dealer GEX is ready starting ~09:31:10 ET on trading days (fetched once per day).
  const inOpeningGexWindow =
    isTradingDay && (mins > 9 * 60 + 31 || (mins === 9 * 60 + 31 && s >= 10));
  // Closing 1m Dealer GEX is captured ONLY in the final minute before close (15:59:10..16:02:59 ET).
  const inClosingGexWindow =
    isTradingDay && ((mins === 15 * 60 + 59 && s >= 10) || (mins >= 16 * 60 && mins <= 16 * 60 + 2));
  const nowSec = Math.floor(nowMs / 1000);
  const currentBoundary = Math.floor(nowSec / 300) * 300;
  // At 10:05:xx ET, newest closed 5m bucket starts at 10:00 (= currentBoundary - 300).
  // Clamp at 15:55 ET bucket if we are in 16:00..16:15 ET catch-up window.
  const minsPastClose = mins > 16 * 60 ? mins - 16 * 60 : 0;
  const closeOffsetBuckets = Math.floor(minsPastClose / 5);
  const expectedLatestBucketSec =
    currentBoundary - 300 - (mins >= 16 * 60 + 5 ? closeOffsetBuckets * 300 : 0);

  return {
    dateStr,
    isTradingDay,
    mins,
    secInMin: s,
    inSnapshotWindow,
    inOpeningGexWindow,
    inClosingGexWindow,
    expectedLatestBucketSec,
  };
}

export function symbolToHeatmapTicker(sym: TrackedSymbol): HeatmapTicker | null {
  if (sym === 'US..SPX' || sym === 'US.ESmain') return 'SPX';
  if (sym === 'US.SPY') return 'SPY';
  if (sym === 'US.QQQ') return 'QQQ';
  return null;
}

export function resolveSelectedHeatmapTickers(
  sel: HeatmapPollSelection,
  activeSymbol: TrackedSymbol,
): HeatmapTicker[] {
  const set = new Set<HeatmapTicker>();
  if (sel.spx) set.add('SPX');
  if (sel.spy) set.add('SPY');
  if (sel.qqq) set.add('QQQ');
  if (sel.followCurrent) {
    const cur = symbolToHeatmapTicker(activeSymbol);
    if (cur) set.add(cur);
  }
  return Array.from(set);
}

/**
 * Smart boundary-aligned REST poller for Yehangshe `/v1/derived/heatmap/{ticker}/snapshot`.
 * Minimizes credit consumption via:
 *   1. Skipping non-trading hours completely (0 requests outside 09:35–16:15 ET).
 *   2. Probing only starting +2s after each 5m bucket closes (e.g., 10:05:02 ET for 10:00–10:04:59).
 *   3. Pre-checking backend DB so already-recorded buckets spend 0 credits.
 *   4. Carrying `ETag` (`If-None-Match`) so unchanged/materializing retries spend 0 credits (`304`/`503`).
 *   5. Stopping immediately for a bucket once captured until the next 5m close.
 */
export class HeatmapLivePoller {
  private selection: HeatmapPollSelection = {
    followCurrent: false,
    spx: false,
    spy: false,
    qqq: false,
  };
  private activeSymbol: TrackedSymbol = 'US..SPX';
  private apiKey = '';
  private timer: number | null = null;
  private stoppedWithAuthErr: string | null = null;

  private readonly lastBucketByTicker = new Map<HeatmapTicker, number>();
  private readonly etagByTicker = new Map<HeatmapTicker, string>();
  private readonly retryCountForTarget = new Map<string, number>();
  private readonly gexSlotDoneKey = new Set<string>();
  private readonly gexSlotRetryCount = new Map<string, number>();
  private readonly infoByTicker: Record<HeatmapTicker, string> = {
    SPX: '未启用',
    SPY: '未启用',
    QQQ: '未启用',
  };
  private sessionCreditsSpent = 0;

  private readonly callbacks: {
    onBucketsReceived: (ticker: HeatmapTicker, buckets: HeatmapBucketRecord[]) => void;
    onOpeningGexReceived?: (record: OpeningDealerGexRecord) => void;
    onQuotaUpdate: (quota: YehangsheQuotaInfo) => void;
    onStatusChange: (status: HeatmapPollerStatus) => void;
  };

  constructor(callbacks: {
    onBucketsReceived: (ticker: HeatmapTicker, buckets: HeatmapBucketRecord[]) => void;
    onOpeningGexReceived?: (record: OpeningDealerGexRecord) => void;
    onQuotaUpdate: (quota: YehangsheQuotaInfo) => void;
    onStatusChange: (status: HeatmapPollerStatus) => void;
  }) {
    this.callbacks = callbacks;
  }

  configure(opts: {
    selection?: HeatmapPollSelection;
    activeSymbol?: TrackedSymbol;
    apiKey?: string;
  }): void {
    if (opts.selection) this.selection = { ...opts.selection };
    if (opts.activeSymbol) this.activeSymbol = opts.activeSymbol;
    if (opts.apiKey !== undefined) {
      const trimmed = opts.apiKey.trim();
      if (trimmed !== this.apiKey) {
        this.apiKey = trimmed;
        this.stoppedWithAuthErr = null;
      }
    }
    this.restartSchedule();
  }

  triggerImmediatePoll(): void {
    this.stoppedWithAuthErr = null;
    this.restartSchedule(true);
  }

  getStatus(): HeatmapPollerStatus {
    const selected = resolveSelectedHeatmapTickers(this.selection, this.activeSymbol);
    const anyToggleOn =
      this.selection.followCurrent || this.selection.spx || this.selection.spy || this.selection.qqq;
    const active = anyToggleOn && selected.length > 0 && this.apiKey.length > 0 && !this.stoppedWithAuthErr;

    let stateLabel = '已关闭（0 消耗）';
    if (this.stoppedWithAuthErr) {
      stateLabel = `已暂停: ${this.stoppedWithAuthErr}`;
    } else if (anyToggleOn && !this.apiKey) {
      stateLabel = '已勾选，待填写 Heatmap Key';
    } else if (anyToggleOn && selected.length === 0) {
      stateLabel = '当前标的无 Heatmap（请切换 SPX/ES/SPY/QQQ 或直接勾选）';
    } else if (active) {
      const clk = getEtClockInfo(Date.now());
      stateLabel = clk.inSnapshotWindow
        ? `盘中监听 (${selected.join('/')} · 已耗 ${this.sessionCreditsSpent}u)`
        : `待开盘（RTH 09:35-16:15 ET，休市 0 请求）`;
    }

    return {
      active,
      selectedTickers: selected,
      estimatedDailyCredits: selected.length * 80,
      stateLabel,
      sessionCreditsSpent: this.sessionCreditsSpent,
      perTickerInfo: { ...this.infoByTicker },
    };
  }

  private emitStatus(): void {
    this.callbacks.onStatusChange(this.getStatus());
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      window.clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private restartSchedule(immediate = false): void {
    this.clearTimer();
    const status = this.getStatus();
    for (const t of ['SPX', 'SPY', 'QQQ'] as const) {
      if (!status.selectedTickers.includes(t)) {
        this.infoByTicker[t] = '未启用';
      } else if (!this.apiKey) {
        this.infoByTicker[t] = '待配置 Key';
      } else if (this.infoByTicker[t] === '未启用' || this.infoByTicker[t] === '待配置 Key') {
        this.infoByTicker[t] = '等待探测';
      }
    }
    this.emitStatus();

    if (!status.active) return;

    const nowMs = Date.now();
    const clk = getEtClockInfo(nowMs);
    if (immediate && (clk.inSnapshotWindow || clk.inOpeningGexWindow || clk.inClosingGexWindow)) {
      void this.runCycle();
      return;
    }

    if (!clk.inSnapshotWindow) {
      // Check if we need to fire at 09:31:15 ET for opening 1m Dealer GEX
      if (clk.isTradingDay && clk.mins >= 9 * 60 + 25 && clk.mins < 9 * 60 + 35) {
        const openPending = status.selectedTickers.some(
          (t) => !this.gexSlotDoneKey.has(`${t}|${clk.dateStr}|open`),
        );
        if (clk.inOpeningGexWindow && openPending) {
          this.timer = window.setTimeout(() => void this.runCycle(), 400);
          return;
        }
        const curSecInHour = clk.mins * 60 + clk.secInMin;
        const targetOpenSec = (9 * 60 + 31) * 60 + 15;
        if (curSecInHour < targetOpenSec) {
          this.timer = window.setTimeout(
            () => void this.runCycle(),
            Math.max(500, (targetOpenSec - curSecInHour) * 1000),
          );
          return;
        }
      }
      // Outside US regular session: zero network requests, re-check locally every 60s
      this.timer = window.setTimeout(() => this.restartSchedule(false), 60_000);
      return;
    }

    const pending5m = status.selectedTickers.some(
      (t) => (this.lastBucketByTicker.get(t) ?? 0) < clk.expectedLatestBucketSec,
    );
    const openPending =
      clk.inOpeningGexWindow &&
      status.selectedTickers.some((t) => !this.gexSlotDoneKey.has(`${t}|${clk.dateStr}|open`));
    const closePending =
      clk.inClosingGexWindow &&
      status.selectedTickers.some((t) => !this.gexSlotDoneKey.has(`${t}|${clk.dateStr}|close`));

    let delay: number;
    if (pending5m || openPending || closePending) {
      const minReadyMs = (clk.expectedLatestBucketSec + 302) * 1000;
      delay = openPending || closePending ? 400 : Math.max(300, minReadyMs - nowMs);
    } else {
      const nextBoundaryReadyMs = (clk.expectedLatestBucketSec + 602) * 1000;
      delay = Math.max(2_000, nextBoundaryReadyMs - nowMs);
      // Also wake up right at 15:59:12 ET so closing 1m Dealer GEX is fetched in time
      if (clk.mins >= 15 * 60 + 54 && clk.mins < 16 * 60) {
        const curSecInDay = clk.mins * 60 + clk.secInMin;
        const closeTriggerSec = (15 * 60 + 59) * 60 + 12;
        if (curSecInDay < closeTriggerSec) {
          delay = Math.min(delay, Math.max(500, (closeTriggerSec - curSecInDay) * 1000));
        }
      }
    }
    this.timer = window.setTimeout(() => void this.runCycle(), delay);
  }

  private async fetchOneDealerGexSlot(
    ticker: HeatmapTicker,
    sessionDate: string,
    slot: 'open' | 'close',
  ): Promise<number> {
    const key = `${ticker}|${sessionDate}|${slot}`;
    if (this.gexSlotDoneKey.has(key)) return 0;
    const attempts = this.gexSlotRetryCount.get(key) ?? 0;
    if (attempts >= 5) {
      this.gexSlotDoneKey.add(key);
      return 0;
    }

    try {
      const res = await fetch('/api/heatmap/opening-gex/fetch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Yehangshe-Api-Key': this.apiKey,
        },
        body: JSON.stringify({ ticker, sessionDate, slot }),
      });
      const data = (await res.json().catch(() => ({}))) as Partial<OpeningDealerGexFetchResponse> & {
        error?: string;
      };
      if (!res.ok) {
        if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) {
          this.stoppedWithAuthErr = data.error ?? `HTTP ${res.status}`;
          return 0;
        }
        this.gexSlotRetryCount.set(key, attempts + 1);
        return 12;
      }

      if (typeof data.creditsUsed === 'number' && data.creditsUsed > 0) {
        this.sessionCreditsSpent += data.creditsUsed;
      }
      if (data.record) {
        this.callbacks.onOpeningGexReceived?.(data.record);
      }

      if (data.status === 'fetched' || data.status === 'already-have' || data.status === 'not-found') {
        this.gexSlotDoneKey.add(key);
        this.gexSlotRetryCount.delete(key);
        return 0;
      }

      this.gexSlotRetryCount.set(key, attempts + 1);
      return data.retryAfterSec ? Math.max(5, Math.min(20, data.retryAfterSec)) : 12;
    } catch {
      this.gexSlotRetryCount.set(key, attempts + 1);
      return 12;
    }
  }

  private async runCycle(): Promise<void> {
    this.clearTimer();
    const status = this.getStatus();
    if (!status.active) return;

    const clk = getEtClockInfo(Date.now());
    if (!clk.inSnapshotWindow && !clk.inOpeningGexWindow && !clk.inClosingGexWindow) {
      this.restartSchedule(false);
      return;
    }

    const targetSec = clk.expectedLatestBucketSec;
    let maxBackoffSec = 0;

    // 1. Opening (09:31 ET) & Closing (15:59 ET) 1-minute Dealer GEX — at most 2 points/day/ticker
    for (const ticker of status.selectedTickers) {
      if (this.stoppedWithAuthErr) break;
      if (clk.inOpeningGexWindow && !this.gexSlotDoneKey.has(`${ticker}|${clk.dateStr}|open`)) {
        const b = await this.fetchOneDealerGexSlot(ticker, clk.dateStr, 'open');
        if (b > 0) maxBackoffSec = Math.max(maxBackoffSec, b);
      }
      if (
        !this.stoppedWithAuthErr &&
        clk.inClosingGexWindow &&
        !this.gexSlotDoneKey.has(`${ticker}|${clk.dateStr}|close`)
      ) {
        const b = await this.fetchOneDealerGexSlot(ticker, clk.dateStr, 'close');
        if (b > 0) maxBackoffSec = Math.max(maxBackoffSec, b);
      }
    }

    if (this.stoppedWithAuthErr) {
      this.emitStatus();
      return;
    }

    if (!clk.inSnapshotWindow) {
      this.emitStatus();
      if (maxBackoffSec > 0) {
        this.timer = window.setTimeout(() => void this.runCycle(), maxBackoffSec * 1000);
      } else {
        this.restartSchedule(false);
      }
      return;
    }

    for (const ticker of status.selectedTickers) {
      const captured = this.lastBucketByTicker.get(ticker) ?? 0;
      if (captured >= targetSec) continue;

      const retryKey = `${ticker}:${targetSec}`;
      const attempt = this.retryCountForTarget.get(retryKey) ?? 0;
      if (attempt >= 7) {
        this.infoByTicker[ticker] = '本段暂缺(等待下5m)';
        this.lastBucketByTicker.set(ticker, targetSec);
        continue;
      }

      try {
        const res = await fetch('/api/heatmap/poll-snapshot', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Yehangshe-Api-Key': this.apiKey,
          },
          body: JSON.stringify({
            ticker,
            targetBucketSec: targetSec,
            etag: this.etagByTicker.get(ticker) ?? null,
          }),
        });
        const data = (await res.json()) as HeatmapPollSnapshotResponse & { error?: string };

        if (!res.ok) {
          if (res.status === 401 || res.status === 402 || res.status === 403 || res.status === 429) {
            this.stoppedWithAuthErr = data.error ?? `HTTP ${res.status}`;
            this.infoByTicker[ticker] = this.stoppedWithAuthErr;
            this.emitStatus();
            return;
          }
          this.retryCountForTarget.set(retryKey, attempt + 1);
          maxBackoffSec = Math.max(maxBackoffSec, Math.min(20, 4 + attempt * 3));
          this.infoByTicker[ticker] = `错误退避 (${res.status})`;
          continue;
        }

        if (data.etag) this.etagByTicker.set(ticker, data.etag);
        if (data.creditsUsed > 0) this.sessionCreditsSpent += data.creditsUsed;
        if (data.quota) this.callbacks.onQuotaUpdate(data.quota);
        if (data.buckets && data.buckets.length > 0) {
          this.callbacks.onBucketsReceived(ticker, data.buckets);
        }

        const timeTxt = (sec: number) =>
          new Intl.DateTimeFormat('en-GB', {
            timeZone: 'America/New_York',
            hour: '2-digit',
            minute: '2-digit',
            hour12: false,
          }).format(new Date(sec * 1000));

        if (data.status === 'fetched' || data.status === 'already-have') {
          this.lastBucketByTicker.set(ticker, Math.max(targetSec, data.bucketSec ?? targetSec));
          this.retryCountForTarget.delete(retryKey);
          this.infoByTicker[ticker] =
            data.status === 'already-have'
              ? `已缓存 ${timeTxt(data.bucketSec ?? targetSec)} ET`
              : `已抓 ${timeTxt(data.bucketSec ?? targetSec)} ET (1u)`;
        } else {
          // 304 not-modified / 503 unavailable / stale-bucket -> fast retry until archived
          this.retryCountForTarget.set(retryKey, attempt + 1);
          const delay =
            data.status === 'unavailable' && data.retryAfterSec
              ? Math.max(3, Math.min(18, data.retryAfterSec))
              : [4, 6, 9, 12, 16, 20, 20][Math.min(attempt, 6)]!;
          maxBackoffSec = Math.max(maxBackoffSec, delay);
          this.infoByTicker[ticker] = `等待归档 ${timeTxt(targetSec)} ET (${data.status})`;
        }
      } catch (err) {
        this.retryCountForTarget.set(retryKey, attempt + 1);
        maxBackoffSec = Math.max(maxBackoffSec, 8);
        this.infoByTicker[ticker] = err instanceof Error ? err.message : '网络异常';
      }
    }

    this.emitStatus();
    if (maxBackoffSec > 0) {
      this.timer = window.setTimeout(() => void this.runCycle(), maxBackoffSec * 1000);
    } else {
      this.restartSchedule(false);
    }
  }
}

import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  type CollectorStatusResponse,
  type HealthBarSymbolStat,
  type HealthCheckItem,
  type HealthCreditBreakdown,
  type HealthD1StreamWatermark,
  type HealthDailyStatsHistoryEntry,
  type HealthDateSummary,
  type HealthHeatmapTickerStat,
  type HealthOverviewResponse,
  type HealthR2StreamTickerStat,
  type HealthStatusLevel,
  type HealthStorageSummary,
  type YehangsheQuotaInfo,
} from '../shared/types.ts';
import { COLLECTOR_DAILY_STATS_HISTORY_KV_KEY } from './collectorDo.ts';
import { D1_ARCHIVE_STATE_KV_KEY, loadD1ArchiveState } from './d1ArchiveExporter.ts';
import {
  getEtClockSnapshot,
  getNextUsTradingDayStr,
  getUsMarketWindowState,
  resolveCollectorFutuWsMode,
  type EtClockSnapshot,
} from './marketSchedule.ts';
import {
  D1_ARCHIVE_STREAMS,
  buildD1ArchiveKey,
  isValidPartitionedArchiveKey,
  sanitizeArchiveTicker,
  type ArchiveStreamName,
  type D1ArchiveStreamName,
  type R2BucketLike,
} from './r2Archive.ts';
import {
  R2_GROUND_TRUTH_MANIFEST_KV_KEY,
  R2_RAW_COMPACTION_STATE_KV_KEY,
  loadRawCompactionState,
  type RawCompactionGlobalState,
} from './r2Compactor.ts';
import { R2_RECONCILE_STATE_KV_KEY, type ReconcileResult } from './r2Rehydrator.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { YehangsheRestClient } from './yehangsheRest.ts';

export interface HealthApiAccountSummary {
  username: string | null;
  hasYehangsheKey: boolean;
  hasYehangsheHeatmapKey: boolean;
  hasFutuOAuth: boolean;
  spotWatchlist: string[];
  heatmapWatchlist: string[];
}

export interface HealthApiDeps {
  db: D1DatabaseLike;
  heatmapDb?: D1DatabaseLike | null;
  visitsDb?: D1DatabaseLike | null;
  bucket?: R2BucketLike | null;
  collectorStatus?: CollectorStatusResponse | null;
  accountSummary?: HealthApiAccountSummary | null;
  runtimeLabel: 'worker' | 'node';
  viewerUsername?: string | null;
  yehangsheMarketKey?: string | null;
  yehangsheHeatmapKey?: string | null;
  nowMs?: number;
}

export interface HealthOverviewOptions {
  requestedDate?: string | null;
  includeR2Scan?: boolean;
  includeQuota?: boolean;
  nowMs?: number;
}

const CORE_TRACKED_SYMBOLS = [
  'US..SPX',
  'US..NDX',
  'US.ESmain',
  'US.NQmain',
  'US.SPY',
  'US.QQQ',
] as const;

const HEALTH_KV_KEYS = [
  D1_ARCHIVE_STATE_KV_KEY,
  R2_RAW_COMPACTION_STATE_KV_KEY,
  R2_RECONCILE_STATE_KV_KEY,
  R2_GROUND_TRUTH_MANIFEST_KV_KEY,
  COLLECTOR_DAILY_STATS_HISTORY_KV_KEY,
] as const;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const R2_SCAN_MAX_PAGES_PER_PREFIX = 2;
const R2_SCAN_CONCURRENCY = 8;

async function safeQueryAll<T = Record<string, unknown>>(
  db: D1DatabaseLike,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  try {
    const res = await db.prepare(sql).bind(...params).all<T>();
    return res.results ?? [];
  } catch {
    return [];
  }
}

async function measureDbSizeBytes(db: D1DatabaseLike | null | undefined): Promise<number | null> {
  if (!db) return null;
  try {
    const res = (await db.prepare('SELECT 1 AS ok').all()) as {
      meta?: { size_after?: unknown };
    };
    const sizeAfter = res?.meta?.size_after;
    if (typeof sizeAfter === 'number' && Number.isFinite(sizeAfter) && sizeAfter > 0) {
      return Math.floor(sizeAfter);
    }
  } catch {
    // ignore and try PRAGMA fallback
  }

  try {
    const [pcRow, psRow] = await Promise.all([
      db.prepare('PRAGMA page_count').first<Record<string, unknown>>(),
      db.prepare('PRAGMA page_size').first<Record<string, unknown>>(),
    ]);
    const pageCount = pcRow ? Number(Object.values(pcRow)[0]) : NaN;
    const pageSize = psRow ? Number(Object.values(psRow)[0]) : NaN;
    if (Number.isFinite(pageCount) && pageCount >= 0 && Number.isFinite(pageSize) && pageSize > 0) {
      return Math.floor(pageCount * pageSize);
    }
  } catch {
    // PRAGMA unsupported or unavailable
  }

  return null;
}

function parseSourceDigestGzBytes(sourceDigest: string): { shards: number; gzBytes: number } {
  const clean = sourceDigest.startsWith('v2:') ? sourceDigest.slice(3) : sourceDigest;
  const parts = clean.split(':');
  const shards = Number(parts[0] ?? 0);
  const gzBytes = Number(parts[1] ?? 0);
  return {
    shards: Number.isFinite(shards) && shards >= 0 ? Math.floor(shards) : 0,
    gzBytes: Number.isFinite(gzBytes) && gzBytes >= 0 ? Math.floor(gzBytes) : 0,
  };
}

function toChartSymbolList(watchlist: readonly string[], registeredSymbols: readonly string[]): string[] {
  const out = new Set<string>(CORE_TRACKED_SYMBOLS);
  for (const sym of registeredSymbols) {
    if (sym) out.add(sym);
  }
  for (const raw of watchlist) {
    const clean = raw.trim().toUpperCase();
    if (!clean) continue;
    if (clean === 'SPX') out.add('US..SPX');
    else if (clean === 'NDX') out.add('US..NDX');
    else if (clean === 'ES' || clean === 'ESMAIN') out.add('US.ESmain');
    else if (clean === 'NQ' || clean === 'NQMAIN') out.add('US.NQmain');
    else if (clean === 'SPY' || clean === 'QQQ') out.add(`US.${clean}`);
    else if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(clean)) out.add(`US.${clean}`);
  }
  return Array.from(out);
}

function toHeatmapTickerList(watchlist: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of watchlist) {
    const clean = raw.trim().toUpperCase();
    if (clean) out.add(clean);
  }
  for (const d of DEFAULT_HEATMAP_WATCHLIST) {
    out.add(d);
  }
  return Array.from(out);
}

function buildSqlPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function normalizeDateStr(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const clean = raw.trim();
  return ISO_DATE_RE.test(clean) ? clean : null;
}

function buildAutoJumpReason(
  windowKind: 'RTH' | 'EXTENDED' | 'OVERNIGHT' | 'CLOSED',
  todayEt: string,
  etHms: string,
  latestActiveDate: string,
): string {
  const windowLabel =
    windowKind === 'CLOSED'
      ? '美股休市 / 周末节假日'
      : windowKind === 'OVERNIGHT'
        ? '美股夜盘时段（常规盘已收盘）'
        : '美股盘后延伸时段（常规盘已收盘）';
  return `当前为 ${windowLabel}（美东 ${todayEt} ${etHms}），已自动跳转至最近有量交易日 ${latestActiveDate}。`;
}

function computeWorstLevel(levels: readonly HealthStatusLevel[]): HealthStatusLevel {
  if (levels.includes('error')) return 'error';
  if (levels.includes('warn')) return 'warn';
  if (levels.includes('ok')) return 'ok';
  return 'idle';
}

const DAILY_0DTE_HEATMAP_TICKERS = new Set<string>(['SPX', 'SPY', 'QQQ']);

function estimateOpeningGexCredits(source: string | null | undefined): number {
  return source === 'yehangshe-live' || source === 'yehangshe-1m-live' ? 1 : 10;
}

function isScheduledSpxOptionBreakClocks(
  prevClock: EtClockSnapshot,
  nextClock: EtClockSnapshot,
): boolean {
  // Cboe Curb (ends 17:00 ET) -> GTH Night (opens 20:15 ET), including cross-weekend/holiday transitions
  if (
    prevClock.mins >= 16 * 60 + 55 &&
    prevClock.mins <= 17 * 60 + 5 &&
    nextClock.mins >= 20 * 60 + 10 &&
    nextClock.mins <= 20 * 60 + 25 &&
    getNextUsTradingDayStr(prevClock.dateStr) === nextClock.nextDateStr
  ) {
    return true;
  }
  if (prevClock.dateStr !== nextClock.dateStr) return false;
  // Cboe GTH Morning (ends 09:15 ET) -> RTH (opens 09:30 ET) scheduled break
  if (
    prevClock.mins >= 9 * 60 + 14 &&
    prevClock.mins <= 9 * 60 + 27 &&
    nextClock.mins >= 9 * 60 + 28 &&
    nextClock.mins <= 9 * 60 + 33
  ) {
    return true;
  }
  // Cboe RTH (ends 16:00 ET) -> Curb (opens 16:15 ET) scheduled break
  if (
    prevClock.mins >= 15 * 60 + 58 &&
    prevClock.mins <= 16 * 60 + 4 &&
    nextClock.mins >= 16 * 60 + 13 &&
    nextClock.mins <= 16 * 60 + 20
  ) {
    return true;
  }
  return false;
}

function isRthEtClock(clock: EtClockSnapshot): boolean {
  return clock.isTradingDay && clock.mins >= 9 * 60 + 30 && clock.mins < 16 * 60;
}

function computeSeriesGapStats(
  timeSecs: readonly number[],
  opts?: { nonRthGapThresholdSec?: number },
): {
  maxGapSec: number | null;
  gapsOver30sCount: number;
} {
  if (timeSecs.length < 2) {
    return { maxGapSec: null, gapsOver30sCount: 0 };
  }
  let maxGapSec: number | null = null;
  let gapsOver30sCount = 0;
  let prev = Number(timeSecs[0]!);
  let prevClock = getEtClockSnapshot(prev * 1000);
  const nonRthThresholdSec = opts?.nonRthGapThresholdSec ?? 30;
  for (let i = 1; i < timeSecs.length; i++) {
    const next = Number(timeSecs[i]!);
    const nextClock = getEtClockSnapshot(next * 1000);
    const gap = next - prev;
    if (gap > 0 && !isScheduledSpxOptionBreakClocks(prevClock, nextClock)) {
      if (maxGapSec === null || gap > maxGapSec) maxGapSec = gap;
      const thresholdSec =
        isRthEtClock(prevClock) || isRthEtClock(nextClock) ? 30 : nonRthThresholdSec;
      if (gap > thresholdSec) gapsOver30sCount += 1;
    }
    prev = next;
    prevClock = nextClock;
  }
  return { maxGapSec, gapsOver30sCount };
}

function isOnlyLiveSessionDrift(
  reconcile: ReconcileResult,
  todayEt: string,
  isLiveSession: boolean,
): boolean {
  if (!isLiveSession || reconcile.etDate !== todayEt) return false;
  if (
    reconcile.missingInR2 > 0 ||
    reconcile.missingSha256 > 0 ||
    reconcile.unfinalizedHistorical > 0 ||
    reconcile.mismatchedPartitions <= 0
  ) {
    return false;
  }
  if (!Array.isArray(reconcile.samples) || reconcile.samples.length !== reconcile.mismatchedPartitions) {
    return false;
  }
  return reconcile.samples.every(
    (s) =>
      s.reason === 'mismatch' &&
      s.key.includes(`/${todayEt}/`) &&
      s.r2Count !== null &&
      s.d1Count >= s.r2Count,
  );
}

interface RawPrefixScanStats {
  shards: number;
  gzBytes: number;
  hours: Set<string>;
  hourShardCounts: Map<string, number>;
}

async function scanSelectedDateRawR2(
  bucket: R2BucketLike,
  selectedDate: string,
  targets: Array<{ stream: ArchiveStreamName; ticker: string }>,
): Promise<Map<string, RawPrefixScanStats>> {
  const results = new Map<string, RawPrefixScanStats>();
  const uniqueTargets = new Map<string, { stream: ArchiveStreamName; ticker: string }>();
  for (const t of targets) {
    const cleanTicker = sanitizeArchiveTicker(t.ticker);
    uniqueTargets.set(`${t.stream}|${cleanTicker}`, { stream: t.stream, ticker: cleanTicker });
  }
  const items = Array.from(uniqueTargets.values());

  for (let i = 0; i < items.length; i += R2_SCAN_CONCURRENCY) {
    const chunk = items.slice(i, i + R2_SCAN_CONCURRENCY);
    await Promise.all(
      chunk.map(async ({ stream, ticker }) => {
        const prefix = `${stream}/${ticker}/${selectedDate}/`;
        let cursor: string | undefined;
        let pages = 0;
        const stats: RawPrefixScanStats = {
          shards: 0,
          gzBytes: 0,
          hours: new Set<string>(),
          hourShardCounts: new Map<string, number>(),
        };

        try {
          while (pages < R2_SCAN_MAX_PAGES_PER_PREFIX) {
            const page = await bucket.list({ prefix, limit: 1000, cursor });
            pages += 1;
            for (const obj of page.objects) {
              if (!isValidPartitionedArchiveKey(obj.key)) continue;
              const parts = obj.key.split('/');
              const hourStr = parts[3] ?? '00';
              stats.shards += 1;
              stats.gzBytes += Number(obj.size ?? 0) || 0;
              stats.hours.add(hourStr);
              stats.hourShardCounts.set(hourStr, (stats.hourShardCounts.get(hourStr) ?? 0) + 1);
            }
            if (!page.truncated || !page.cursor) break;
            cursor = page.cursor;
          }
        } catch {
          return;
        }

        if (stats.shards > 0) {
          results.set(`${stream}|${ticker}`, stats);
        }
      }),
    );
  }

  return results;
}

const SPX_DAILY_HEAD_STREAMS: readonly D1ArchiveStreamName[] = [
  'bars_1m',
  'atm_straddle_1m',
  'heatmap_buckets',
  'skewbot_points',
  'hiro_points',
];

async function headSpxDailyD1R2Objects(
  bucket: R2BucketLike,
  selectedDate: string,
): Promise<
  Map<
    D1ArchiveStreamName,
    { gzBytes: number; count: number | null; finalized: boolean | null; sha256: string | null }
  >
> {
  const out = new Map<
    D1ArchiveStreamName,
    { gzBytes: number; count: number | null; finalized: boolean | null; sha256: string | null }
  >();
  if (typeof bucket.head !== 'function') return out;

  await Promise.all(
    SPX_DAILY_HEAD_STREAMS.map(async (stream) => {
      try {
        const key = buildD1ArchiveKey(stream, 'SPX', selectedDate);
        const head = await bucket.head!(key);
        if (!head) return;
        const countNum = Number(head.customMetadata?.count ?? NaN);
        out.set(stream, {
          gzBytes: Number(head.size ?? 0) || 0,
          count: Number.isFinite(countNum) ? countNum : null,
          finalized:
            head.customMetadata?.finalized === 'true'
              ? true
              : head.customMetadata?.finalized === 'false'
                ? false
                : null,
          sha256: head.customMetadata?.sha256 ?? null,
        });
      } catch {
        // ignore missing or unsupported head
      }
    }),
  );
  return out;
}

/**
 * Computes a runtime-agnostic health, storage, watermark, and credit snapshot across
 * Worker DO / D1 / R2 or Node SQLite / S3 R2.
 */
export async function buildHealthOverview(
  deps: HealthApiDeps,
  opts?: HealthOverviewOptions,
): Promise<HealthOverviewResponse> {
  const rawNowMs = opts?.nowMs ?? deps.nowMs;
  const nowMs = typeof rawNowMs === 'number' && Number.isFinite(rawNowMs) ? rawNowMs : Date.now();
  const db = deps.db;
  const hmDb = deps.heatmapDb ?? deps.db;
  const distinctHmDb = Boolean(deps.heatmapDb && deps.heatmapDb !== deps.db);
  const bucket = deps.bucket ?? null;
  const collector = deps.collectorStatus ?? null;

  const hasFutu = Boolean(deps.accountSummary?.hasFutuOAuth || collector?.hasFutuOAuth);
  const marketWin = getUsMarketWindowState(nowMs, hasFutu, collector?.forceWakeUntilMs ?? 0);
  const todayEt = marketWin.clock.dateStr;

  const [
    kvRows,
    d1ArchiveState,
    rawCompactionState,
    dbSizeBytes,
    hmDbSizeBytes,
    visitsDbSizeBytes,
    barDatesRows,
    skewbotDatesRows,
    hmSpxDatesRows,
    instrumentRows,
  ] = await Promise.all([
    safeQueryAll<{ key: string; value: string; updated_at: number }>(
      db,
      `SELECT key, value, updated_at FROM kv_store WHERE key IN (${buildSqlPlaceholders(HEALTH_KV_KEYS.length)})`,
      [...HEALTH_KV_KEYS],
    ),
    loadD1ArchiveState(db).catch(() => null),
    loadRawCompactionState(db).catch(
      (): RawCompactionGlobalState => ({
        version: 2,
        lastRunAtMs: null,
        lastHourlyCronSlot: null,
        lastEodFinalizedDate: null,
        pendingBacklog: false,
        partitions: {},
      }),
    ),
    measureDbSizeBytes(db),
    distinctHmDb ? measureDbSizeBytes(hmDb) : Promise.resolve(null),
    measureDbSizeBytes(deps.visitsDb),
    safeQueryAll<{ d: string; cnt: number }>(
      db,
      `SELECT trade_date AS d, count(*) AS cnt
       FROM bars
       WHERE symbol IN ('US..SPX', 'US.SPY', 'US.ESmain') AND ktype = 1
       GROUP BY trade_date
       ORDER BY trade_date DESC
       LIMIT 60`,
    ),
    safeQueryAll<{ d: string; cnt: number }>(
      db,
      `SELECT session_date AS d, count(*) AS cnt
       FROM skewbot_points
       GROUP BY session_date
       ORDER BY session_date DESC
       LIMIT 60`,
    ),
    safeQueryAll<{ d: string; cnt: number }>(
      hmDb,
      `SELECT session_date AS d, count(*) AS cnt
       FROM heatmap_buckets
       WHERE ticker = 'SPX' AND interval_sec = 300
       GROUP BY session_date
       ORDER BY session_date DESC
       LIMIT 60`,
    ),
    safeQueryAll<{ symbol: string }>(db, 'SELECT symbol FROM instruments ORDER BY symbol ASC'),
  ]);

  const kvMap = new Map<string, { value: string; updatedAt: number }>();
  for (const r of kvRows) {
    kvMap.set(r.key, { value: r.value, updatedAt: Number(r.updated_at ?? 0) });
  }

  let reconcile: ReconcileResult | null = null;
  const rawRec = kvMap.get(R2_RECONCILE_STATE_KV_KEY)?.value;
  if (rawRec) {
    try {
      reconcile = JSON.parse(rawRec) as ReconcileResult;
    } catch {
      reconcile = null;
    }
  }

  let manifestGeneratedAtMs: number | null = null;
  const rawMan = kvMap.get(R2_GROUND_TRUTH_MANIFEST_KV_KEY)?.value;
  if (rawMan) {
    try {
      const m = JSON.parse(rawMan) as { generatedAtMs?: unknown };
      if (typeof m.generatedAtMs === 'number' && Number.isFinite(m.generatedAtMs)) {
        manifestGeneratedAtMs = m.generatedAtMs;
      }
    } catch {
      manifestGeneratedAtMs = null;
    }
  }

  let dailyStatsHistory: Record<string, HealthDailyStatsHistoryEntry> = {};
  const rawHist = kvMap.get(COLLECTOR_DAILY_STATS_HISTORY_KV_KEY)?.value;
  if (rawHist) {
    try {
      const parsed = JSON.parse(rawHist) as Record<string, Partial<HealthDailyStatsHistoryEntry>>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [d, entry] of Object.entries(parsed)) {
          if (!ISO_DATE_RE.test(d) || !entry || typeof entry !== 'object') continue;
          dailyStatsHistory[d] = {
            date: d,
            activeSec: Number(entry.activeSec ?? 0) || 0,
            estEgressBytes: Number(entry.estEgressBytes ?? 0) || 0,
            flowEgressBytes: Number(entry.flowEgressBytes ?? 0) || 0,
            d1RowsWritten: Number(entry.d1RowsWritten ?? 0) || 0,
            r2Puts: Number(entry.r2Puts ?? 0) || 0,
            r2BytesWritten: Number(entry.r2BytesWritten ?? 0) || 0,
            nbboRowsArchived: Number(entry.nbboRowsArchived ?? 0) || 0,
            flowRowsArchived: Number(entry.flowRowsArchived ?? 0) || 0,
            tickRowsArchived: Number(entry.tickRowsArchived ?? 0) || 0,
            futuBarsWritten: Number(entry.futuBarsWritten ?? 0) || 0,
            heatmapCreditsUsed: Number(entry.heatmapCreditsUsed ?? 0) || 0,
            r2DroppedEntries: Number(entry.r2DroppedEntries ?? 0) || 0,
            capTrippedReason: typeof entry.capTrippedReason === 'string' ? entry.capTrippedReason : null,
            updatedAtMs: Number(entry.updatedAtMs ?? 0) || 0,
          };
        }
      }
    } catch {
      dailyStatsHistory = {};
    }
  }

  // Merge live DO dailyStats snapshot if present
  if (collector?.dailyStats?.date && ISO_DATE_RE.test(collector.dailyStats.date)) {
    const ds = collector.dailyStats;
    const prev = dailyStatsHistory[ds.date];
    dailyStatsHistory[ds.date] = {
      date: ds.date,
      activeSec: ds.activeSec,
      estEgressBytes: ds.estEgressBytes,
      flowEgressBytes: ds.flowEgressBytes ?? prev?.flowEgressBytes ?? 0,
      d1RowsWritten: ds.d1RowsWritten,
      r2Puts: ds.r2Puts,
      r2BytesWritten: ds.r2BytesWritten,
      nbboRowsArchived: ds.nbboRowsArchived,
      flowRowsArchived: ds.flowRowsArchived,
      tickRowsArchived: ds.tickRowsArchived,
      futuBarsWritten: ds.futuBarsWritten,
      heatmapCreditsUsed: ds.heatmapCreditsUsed,
      r2DroppedEntries: ds.r2DroppedEntries ?? 0,
      capTrippedReason: ds.capTrippedReason,
      updatedAtMs: nowMs,
    };
  }

  // Aggregate date summaries across D1 tables, R2 curated compaction, and DO dailyStats history
  const dateAccMap = new Map<
    string,
    {
      barCount: number;
      skewbotCount: number;
      heatmapCount: number;
      curatedPartitions: number;
      curatedRows: number;
      hasCollectorHistory: boolean;
      doRecordedCredits: number | null;
    }
  >();
  const ensureDateAcc = (d: string) => {
    let entry = dateAccMap.get(d);
    if (!entry) {
      entry = {
        barCount: 0,
        skewbotCount: 0,
        heatmapCount: 0,
        curatedPartitions: 0,
        curatedRows: 0,
        hasCollectorHistory: false,
        doRecordedCredits: null,
      };
      dateAccMap.set(d, entry);
    }
    return entry;
  };

  for (const r of barDatesRows) {
    if (ISO_DATE_RE.test(r.d)) ensureDateAcc(r.d).barCount = Number(r.cnt ?? 0) || 0;
  }
  for (const r of skewbotDatesRows) {
    if (ISO_DATE_RE.test(r.d)) ensureDateAcc(r.d).skewbotCount = Number(r.cnt ?? 0) || 0;
  }
  for (const r of hmSpxDatesRows) {
    if (ISO_DATE_RE.test(r.d)) ensureDateAcc(r.d).heatmapCount = Number(r.cnt ?? 0) || 0;
  }

  let cumulativeCuratedPartitions = rawCompactionState.archivedSummary?.partitions ?? 0;
  let cumulativeCuratedFinalizedPartitions = rawCompactionState.archivedSummary?.finalized ?? 0;
  let cumulativeCuratedRows = rawCompactionState.archivedSummary?.rows ?? 0;
  let cumulativeCuratedRawGzBytes = rawCompactionState.archivedSummary?.rawGzBytes ?? 0;

  for (const [partId, p] of Object.entries(rawCompactionState.partitions)) {
    const parts = partId.split('|');
    const dateStr = parts[2] ?? '';
    const digestStats = parseSourceDigestGzBytes(p.sourceDigest);
    cumulativeCuratedPartitions += 1;
    if (p.finalized) cumulativeCuratedFinalizedPartitions += 1;
    cumulativeCuratedRows += Number(p.rows ?? 0) || 0;
    cumulativeCuratedRawGzBytes += digestStats.gzBytes;
    if (ISO_DATE_RE.test(dateStr)) {
      const entry = ensureDateAcc(dateStr);
      entry.curatedPartitions += 1;
      entry.curatedRows += Number(p.rows ?? 0) || 0;
    }
  }

  for (const [d, hist] of Object.entries(dailyStatsHistory)) {
    const entry = ensureDateAcc(d);
    entry.hasCollectorHistory = true;
    entry.doRecordedCredits = hist.heatmapCreditsUsed;
  }

  const allDatesSortedDesc = Array.from(dateAccMap.keys()).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
  const trendDates = allDatesSortedDesc.slice(0, 14);
  const spotWatchlist =
    collector?.spotWatchlist ?? deps.accountSummary?.spotWatchlist ?? [...DEFAULT_SPOT_WATCHLIST];
  const heatmapWatchlist =
    collector?.heatmapWatchlist ?? deps.accountSummary?.heatmapWatchlist ?? [...DEFAULT_HEATMAP_WATCHLIST];
  const trackedSymbols = toChartSymbolList(
    spotWatchlist,
    instrumentRows.map((r) => r.symbol),
  );
  const trackedHeatmapTickers = toHeatmapTickerList(heatmapWatchlist);

  // Fast indexed credit estimation over recent 14 dates (used for trend chart)
  const trendCreditsByDate = new Map<string, number>();
  if (trendDates.length > 0 && trackedHeatmapTickers.length > 0) {
    const datePh = buildSqlPlaceholders(trendDates.length);
    const hmPh = buildSqlPlaceholders(trackedHeatmapTickers.length);
    const [hmTrendRows, gexTrendRows] = await Promise.all([
      safeQueryAll<{ session_date: string; ticker: string; yhs_buckets: number }>(
        hmDb,
        `SELECT session_date, ticker,
                count(DISTINCT CASE WHEN source LIKE 'yehangshe%' THEN time_sec END) AS yhs_buckets
         FROM heatmap_buckets
         WHERE ticker IN (${hmPh}) AND interval_sec = 300 AND session_date IN (${datePh})
         GROUP BY ticker, session_date`,
        [...trackedHeatmapTickers, ...trendDates],
      ),
      safeQueryAll<{
        session_date: string;
        source: string;
        total_gex_usd: number | null;
        close_total_gex_usd: number | null;
      }>(
        hmDb,
        `SELECT session_date, source, total_gex_usd, close_total_gex_usd
         FROM opening_dealer_gex
         WHERE session_date IN (${datePh})`,
        [...trendDates],
      ),
    ]);
    for (const r of hmTrendRows) {
      trendCreditsByDate.set(
        r.session_date,
        (trendCreditsByDate.get(r.session_date) ?? 0) + (Number(r.yhs_buckets ?? 0) || 0),
      );
    }
    for (const r of gexTrendRows) {
      let c = 0;
      if (r.total_gex_usd !== null && r.total_gex_usd !== undefined) {
        c += estimateOpeningGexCredits(r.source);
      }
      if (r.close_total_gex_usd !== null && r.close_total_gex_usd !== undefined) {
        c += 1;
      }
      trendCreditsByDate.set(r.session_date, (trendCreditsByDate.get(r.session_date) ?? 0) + c);
    }
  }

  const availableDates: HealthDateSummary[] = allDatesSortedDesc.map((d) => {
    const acc = dateAccMap.get(d)!;
    return {
      date: d,
      barCount: acc.barCount,
      skewbotCount: acc.skewbotCount,
      heatmapCount: acc.heatmapCount,
      curatedPartitions: acc.curatedPartitions,
      curatedRows: acc.curatedRows,
      hasCollectorHistory: acc.hasCollectorHistory,
      estimatedCredits: trendCreditsByDate.get(d) ?? 0,
      doRecordedCredits: acc.doRecordedCredits,
    };
  });

  const hasDateVolume = (d: HealthDateSummary) =>
    d.barCount > 0 || d.skewbotCount > 0 || d.heatmapCount > 0 || d.curatedPartitions > 0;

  const latestActiveEntry = availableDates.find(hasDateVolume) ?? null;
  const latestActiveDate = latestActiveEntry?.date ?? todayEt;

  const todayEntry = availableDates.find((d) => d.date === todayEt);
  const todayHasActivity =
    Boolean(todayEntry && hasDateVolume(todayEntry)) ||
    Boolean(
      collector &&
        collector.mode !== 'sleeping' &&
        collector.etDate === todayEt &&
        (collector.dailyStats.activeSec > 0 ||
          collector.streamWsState === 'connected' ||
          collector.flowWsState === 'connected' ||
          collector.futuWsState === 'connected'),
    );

  // RTH (09:28-16:02 ET) is always live; pre-market (04:00-09:27 ET) and early-morning GTH/Futu overnight (00:00-04:02 ET)
  // are live once today has activity; after RTH close (>16:02 ET) or CLOSED weekends it jumps to after-hours latest active day.
  const isLiveSession =
    marketWin.isRth ||
    (marketWin.clock.mins <= 16 * 60 + 2 &&
      ((marketWin.isYehangsheHours && marketWin.clock.mins < 9 * 60 + 28 && todayHasActivity) ||
        ((marketWin.isFutuOvernight || marketWin.isSpxGthMorning) &&
          marketWin.clock.mins < 4 * 60 + 2 &&
          todayHasActivity)));

  const requestedDate = normalizeDateStr(opts?.requestedDate);
  let selectedDate: string;
  let viewMode: HealthOverviewResponse['viewMode'];
  let autoJumped = false;
  let autoJumpReason: string | null = null;

  if (requestedDate) {
    selectedDate = requestedDate;
    viewMode = requestedDate === todayEt && isLiveSession ? 'live' : 'historical';
  } else if (isLiveSession) {
    selectedDate = todayEt;
    viewMode = 'live';
  } else {
    selectedDate = latestActiveDate;
    viewMode = 'after-hours-latest';
    autoJumped = true;
    autoJumpReason = buildAutoJumpReason(
      marketWin.window,
      todayEt,
      marketWin.clock.hms,
      latestActiveDate,
    );
  }

  // Selected-date indexed D1 & Heatmap queries
  const symPh = buildSqlPlaceholders(trackedSymbols.length);
  const hmTickerPh = buildSqlPlaceholders(trackedHeatmapTickers.length);

  const [
    barsRawRows,
    skewbotAggRows,
    skewbotTimeRows,
    hiroRows,
    straddleRows,
    mappingRows,
    keyLevelRows,
    hmSelectedRows,
    openingGexRows,
  ] = await Promise.all([
    trackedSymbols.length > 0
      ? safeQueryAll<{
          symbol: string;
          source: string;
          cnt: number;
          pos_vol: number;
          min_t: number | null;
          max_t: number | null;
          max_u: number | null;
        }>(
          db,
          `SELECT symbol, source, count(*) AS cnt,
                  sum(CASE WHEN volume > 0 THEN 1 ELSE 0 END) AS pos_vol,
                  min(time_sec) AS min_t,
                  max(time_sec) AS max_t,
                  max(updated_at) AS max_u
           FROM bars
           WHERE symbol IN (${symPh}) AND ktype = 1 AND trade_date = ?
           GROUP BY symbol, source`,
          [...trackedSymbols, selectedDate],
        )
      : Promise.resolve([]),
    safeQueryAll<{
      total_points: number;
      paper_points: number;
      flow_points: number;
      liq_points: number;
      curve_points: number;
      gex_points: number;
      min_t: number | null;
      max_t: number | null;
      max_u: number | null;
    }>(
      db,
      `SELECT count(*) AS total_points,
              sum(CASE WHEN json_extract(payload_json, '$.tilt.callPaper') IS NOT NULL OR json_extract(payload_json, '$.tilt.putPaper') IS NOT NULL THEN 1 ELSE 0 END) AS paper_points,
              sum(CASE WHEN coalesce(json_extract(payload_json, '$.flow.tradeCount'), 0) > 0 THEN 1 ELSE 0 END) AS flow_points,
              sum(CASE WHEN json_extract(payload_json, '$.liquidity') IS NOT NULL THEN 1 ELSE 0 END) AS liq_points,
              sum(CASE WHEN json_extract(payload_json, '$.curveSnapshot') IS NOT NULL THEN 1 ELSE 0 END) AS curve_points,
              sum(CASE WHEN coalesce(json_extract(payload_json, '$.netGexUsd'), 0) != 0 THEN 1 ELSE 0 END) AS gex_points,
              min(time_sec) AS min_t,
              max(time_sec) AS max_t,
              max(updated_at) AS max_u
       FROM skewbot_points
       WHERE session_date = ?`,
      [selectedDate],
    ),
    safeQueryAll<{ time_sec: number }>(
      db,
      'SELECT time_sec FROM skewbot_points WHERE session_date = ? ORDER BY time_sec ASC',
      [selectedDate],
    ),
    safeQueryAll<{
      time_sec: number;
      source: string;
      hiro_all: number;
      hiro_0dte: number;
      updated_at: number;
    }>(
      db,
      `SELECT time_sec, source, hiro_all, hiro_0dte, updated_at
       FROM hiro_points
       WHERE ticker = 'SPX' AND session_date = ?
       ORDER BY time_sec ASC`,
      [selectedDate],
    ),
    safeQueryAll<{
      ticker: string;
      source: string;
      cnt: number;
      min_t: number | null;
      max_t: number | null;
      max_u: number | null;
    }>(
      db,
      `SELECT ticker, source, count(*) AS cnt,
              min(time_sec) AS min_t, max(time_sec) AS max_t, max(updated_at) AS max_u
       FROM atm_straddle_1m
       WHERE session_date = ?
       GROUP BY ticker, source
       ORDER BY ticker ASC, source ASC`,
      [selectedDate],
    ),
    safeQueryAll<{
      index_symbol: string;
      basis: number | null;
      ratio: number | null;
      basis_source: string;
      ratio_source: string;
      updated_at: number | null;
    }>(
      db,
      `SELECT index_symbol, basis, ratio, basis_source, ratio_source, updated_at
       FROM daily_mappings
       WHERE trade_date = ?
       ORDER BY index_symbol ASC`,
      [selectedDate],
    ),
    safeQueryAll<{ symbol: string; cnt: number; max_u: number | null }>(
      db,
      `SELECT symbol, count(*) AS cnt, max(updated_at) AS max_u
       FROM key_levels
       WHERE trade_date = ?
       GROUP BY symbol
       ORDER BY symbol ASC`,
      [selectedDate],
    ),
    trackedHeatmapTickers.length > 0
      ? safeQueryAll<{
          ticker: string;
          row_cnt: number;
          bucket_cnt: number;
          yhs_bucket_cnt: number;
          min_t: number | null;
          max_t: number | null;
          max_u: number | null;
        }>(
          hmDb,
          `SELECT ticker, count(*) AS row_cnt,
                  count(DISTINCT time_sec) AS bucket_cnt,
                  count(DISTINCT CASE WHEN source LIKE 'yehangshe%' THEN time_sec END) AS yhs_bucket_cnt,
                  min(time_sec) AS min_t,
                  max(time_sec) AS max_t,
                  max(updated_at) AS max_u
           FROM heatmap_buckets
           WHERE ticker IN (${hmTickerPh}) AND interval_sec = 300 AND session_date = ?
           GROUP BY ticker
           ORDER BY ticker ASC`,
          [...trackedHeatmapTickers, selectedDate],
        )
      : Promise.resolve([]),
    safeQueryAll<{
      ticker: string;
      snapshot_time_et: string | null;
      total_gex_usd: number | null;
      regime: string | null;
      source: string | null;
      close_snapshot_time_et: string | null;
      close_total_gex_usd: number | null;
      close_source: string | null;
    }>(
      hmDb,
      `SELECT ticker, snapshot_time_et, total_gex_usd, regime, source,
              close_snapshot_time_et, close_total_gex_usd, close_source
       FROM opening_dealer_gex
       WHERE session_date = ?
       ORDER BY ticker ASC`,
      [selectedDate],
    ),
  ]);

  // Aggregate bars by symbol
  const barsMap = new Map<string, HealthBarSymbolStat>();
  for (const r of barsRawRows) {
    let stat = barsMap.get(r.symbol);
    if (!stat) {
      stat = {
        symbol: r.symbol,
        barCount: 0,
        posVolCount: 0,
        partialCount: 0,
        firstTimeSec: null,
        lastTimeSec: null,
        lastUpdatedAtMs: null,
        sources: {},
      };
      barsMap.set(r.symbol, stat);
    }
    const cnt = Number(r.cnt ?? 0) || 0;
    const posVol = Number(r.pos_vol ?? 0) || 0;
    stat.barCount += cnt;
    stat.posVolCount += posVol;
    if (String(r.source).includes('partial')) {
      stat.partialCount += cnt;
    }
    stat.sources[r.source] = (stat.sources[r.source] ?? 0) + cnt;
    if (r.min_t !== null && (stat.firstTimeSec === null || r.min_t < stat.firstTimeSec)) {
      stat.firstTimeSec = r.min_t;
    }
    if (r.max_t !== null && (stat.lastTimeSec === null || r.max_t > stat.lastTimeSec)) {
      stat.lastTimeSec = r.max_t;
    }
    if (r.max_u !== null && (stat.lastUpdatedAtMs === null || r.max_u > stat.lastUpdatedAtMs)) {
      stat.lastUpdatedAtMs = r.max_u;
    }
  }
  const barsBySymbol = Array.from(barsMap.values()).sort((a, b) => {
    const aIdx = trackedSymbols.indexOf(a.symbol);
    const bIdx = trackedSymbols.indexOf(b.symbol);
    if (aIdx !== -1 && bIdx !== -1 && aIdx < 6 !== bIdx < 6) return aIdx < 6 ? -1 : 1;
    if (b.barCount !== a.barCount) return b.barCount - a.barCount;
    return a.symbol < b.symbol ? -1 : 1;
  });

  // Compute Skewbot stats & gaps (excluding planned Cboe GTH->RTH & RTH->Curb transitions)
  const skAgg = skewbotAggRows[0];
  const { maxGapSec, gapsOver30sCount } = computeSeriesGapStats(
    skewbotTimeRows.map((r) => Number(r.time_sec)),
    { nonRthGapThresholdSec: 120 },
  );
  const skewbotStats: HealthOverviewResponse['skewbot'] = {
    totalPoints: Number(skAgg?.total_points ?? 0) || 0,
    paperPoints: Number(skAgg?.paper_points ?? 0) || 0,
    flowPoints: Number(skAgg?.flow_points ?? 0) || 0,
    liquidityPoints: Number(skAgg?.liq_points ?? 0) || 0,
    curvePoints: Number(skAgg?.curve_points ?? 0) || 0,
    gexPoints: Number(skAgg?.gex_points ?? 0) || 0,
    firstTimeSec: skAgg?.min_t ?? null,
    lastTimeSec: skAgg?.max_t ?? null,
    lastUpdatedAtMs: skAgg?.max_u ?? null,
    maxGapSec,
    gapsOver30sCount,
  };

  // Compute HIRO stats & gaps
  const hiroGap = computeSeriesGapStats(hiroRows.map((r) => Number(r.time_sec)));
  const hiroSources: Record<string, number> = {};
  let hiroLastUpdatedAtMs: number | null = null;
  for (const r of hiroRows) {
    const src = r.source || 'do-flow';
    hiroSources[src] = (hiroSources[src] ?? 0) + 1;
    const u = Number(r.updated_at ?? 0);
    if (Number.isFinite(u) && u > 0 && (hiroLastUpdatedAtMs === null || u > hiroLastUpdatedAtMs)) {
      hiroLastUpdatedAtMs = u;
    }
  }
  const latestHiroRow = hiroRows.length > 0 ? hiroRows[hiroRows.length - 1]! : null;
  const hiroStats: HealthOverviewResponse['hiro'] = {
    totalPoints: hiroRows.length,
    firstTimeSec: hiroRows.length > 0 ? Number(hiroRows[0]!.time_sec) : null,
    lastTimeSec: latestHiroRow ? Number(latestHiroRow.time_sec) : null,
    lastUpdatedAtMs: hiroLastUpdatedAtMs,
    maxGapSec: hiroGap.maxGapSec,
    gapsOver30sCount: hiroGap.gapsOver30sCount,
    latestHiroAll: latestHiroRow ? Number(latestHiroRow.hiro_all) : null,
    latestHiro0dte: latestHiroRow ? Number(latestHiroRow.hiro_0dte) : null,
    sources: hiroSources,
  };

  const straddle = straddleRows.map((r) => ({
    ticker: r.ticker,
    source: r.source,
    count: Number(r.cnt ?? 0) || 0,
    firstTimeSec: r.min_t,
    lastTimeSec: r.max_t,
    lastUpdatedAtMs: r.max_u,
  }));

  const dailyMappings = mappingRows.map((r) => ({
    indexSymbol: r.index_symbol,
    basis: r.basis !== null ? Number(r.basis) : null,
    ratio: r.ratio !== null ? Number(r.ratio) : null,
    basisSource: r.basis_source,
    ratioSource: r.ratio_source,
    updatedAtMs: r.updated_at,
  }));

  const keyLevels = keyLevelRows.map((r) => ({
    symbol: r.symbol,
    count: Number(r.cnt ?? 0) || 0,
    lastUpdatedAtMs: r.max_u,
  }));

  // Heatmap + Opening/Closing Dealer GEX
  const gexByTicker = new Map(openingGexRows.map((r) => [r.ticker.toUpperCase(), r]));
  const hmByTicker = new Map(hmSelectedRows.map((r) => [r.ticker.toUpperCase(), r]));
  const hmTickerUnion = new Set<string>([
    ...trackedHeatmapTickers,
    ...hmByTicker.keys(),
    ...gexByTicker.keys(),
  ]);

  let estimatedHeatmapCredits = 0;
  let estimatedOpeningGexCredits = 0;
  let estimatedClosingGexCredits = 0;

  const heatmapByTicker: HealthHeatmapTickerStat[] = Array.from(hmTickerUnion)
    .sort()
    .map((ticker) => {
      const hm = hmByTicker.get(ticker);
      const gex = gexByTicker.get(ticker);
      estimatedHeatmapCredits += Number(hm?.yhs_bucket_cnt ?? 0) || 0;
      if (gex && gex.total_gex_usd !== null && gex.total_gex_usd !== undefined) {
        estimatedOpeningGexCredits += estimateOpeningGexCredits(gex.source);
      }
      if (gex && gex.close_total_gex_usd !== null && gex.close_total_gex_usd !== undefined) {
        estimatedClosingGexCredits += 1;
      }
      return {
        ticker,
        bucketCount: Number(hm?.bucket_cnt ?? 0) || 0,
        rowCount: Number(hm?.row_cnt ?? 0) || 0,
        firstTimeSec: hm?.min_t ?? null,
        lastTimeSec: hm?.max_t ?? null,
        lastUpdatedAtMs: hm?.max_u ?? null,
        openingGexUsd:
          gex?.total_gex_usd !== null && gex?.total_gex_usd !== undefined
            ? Number(gex.total_gex_usd)
            : null,
        openingGexTimeEt: gex?.snapshot_time_et ?? null,
        openingGexSource: gex?.source ?? null,
        closingGexUsd:
          gex?.close_total_gex_usd !== null && gex?.close_total_gex_usd !== undefined
            ? Number(gex.close_total_gex_usd)
            : null,
        closingGexTimeEt: gex?.close_snapshot_time_et ?? null,
        closingGexSource: gex?.close_source ?? null,
        regime: gex?.regime ?? null,
      };
    });

  // Optional 0-credit Yehangshe quota check
  let marketQuota: YehangsheQuotaInfo | null = null;
  let heatmapQuota: YehangsheQuotaInfo | null = null;
  let quotaError: string | null = null;
  const separateHeatmapKey = Boolean(
    deps.yehangsheHeatmapKey &&
      deps.yehangsheMarketKey &&
      deps.yehangsheHeatmapKey !== deps.yehangsheMarketKey,
  );
  if (opts?.includeQuota) {
    const client = new YehangsheRestClient();
    const errors: string[] = [];
    if (deps.yehangsheMarketKey) {
      try {
        marketQuota = await client.fetchDiscoverQuota(deps.yehangsheMarketKey);
      } catch (err) {
        errors.push(`行情 Key: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (separateHeatmapKey && deps.yehangsheHeatmapKey) {
      try {
        heatmapQuota = await client.fetchDiscoverQuota(deps.yehangsheHeatmapKey);
      } catch (err) {
        errors.push(`Heatmap Key: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (marketQuota && deps.yehangsheHeatmapKey) {
      heatmapQuota = marketQuota;
    }
    if (errors.length > 0) quotaError = errors.join(' | ');
  }

  // Selected-date R2 compaction stats + optional live Bronze R2 prefix scan
  const curatedByStreamTicker = new Map<
    string,
    {
      stream: 'nbbo' | 'flow' | 'ticks';
      ticker: string;
      curatedHours: number;
      finalizedHours: number;
      curatedRows: number;
      curatedRawShards: number;
      curatedRawGzBytes: number;
      lastCompactedAtMs: number | null;
    }
  >();

  let selectedDateCuratedRows = 0;
  let selectedDateCuratedPartitions = 0;

  for (const [partId, p] of Object.entries(rawCompactionState.partitions)) {
    const parts = partId.split('|');
    const stream = parts[0] as 'nbbo' | 'flow' | 'ticks';
    const ticker = parts[1] ?? '';
    const dateStr = parts[2] ?? '';
    if (dateStr !== selectedDate) continue;
    if (stream !== 'nbbo' && stream !== 'flow' && stream !== 'ticks') continue;

    selectedDateCuratedPartitions += 1;
    selectedDateCuratedRows += Number(p.rows ?? 0) || 0;
    const digest = parseSourceDigestGzBytes(p.sourceDigest);
    const key = `${stream}|${ticker}`;
    let cur = curatedByStreamTicker.get(key);
    if (!cur) {
      cur = {
        stream,
        ticker,
        curatedHours: 0,
        finalizedHours: 0,
        curatedRows: 0,
        curatedRawShards: 0,
        curatedRawGzBytes: 0,
        lastCompactedAtMs: null,
      };
      curatedByStreamTicker.set(key, cur);
    }
    cur.curatedHours += 1;
    if (p.finalized) cur.finalizedHours += 1;
    cur.curatedRows += Number(p.rows ?? 0) || 0;
    cur.curatedRawShards += digest.shards;
    cur.curatedRawGzBytes += digest.gzBytes;
    if (
      typeof p.compactedAtMs === 'number' &&
      (cur.lastCompactedAtMs === null || p.compactedAtMs > cur.lastCompactedAtMs)
    ) {
      cur.lastCompactedAtMs = p.compactedAtMs;
    }
  }

  const r2ScanIncluded = Boolean(opts?.includeR2Scan && bucket);
  let rawScanMap = new Map<string, RawPrefixScanStats>();
  let spxDailyHeadMap = new Map<
    D1ArchiveStreamName,
    { gzBytes: number; count: number | null; finalized: boolean | null; sha256: string | null }
  >();

  if (r2ScanIncluded && bucket) {
    const scanTargets: Array<{ stream: ArchiveStreamName; ticker: string }> = [
      { stream: 'nbbo', ticker: 'SPX' },
      { stream: 'skewbot', ticker: 'SPX' },
    ];
    for (const coreFlow of ['SPX', 'SPXO', 'VIX', 'SPY', 'QQQ']) {
      scanTargets.push({ stream: 'flow', ticker: coreFlow });
    }
    for (const tk of spotWatchlist) {
      scanTargets.push({ stream: 'flow', ticker: tk });
      scanTargets.push({ stream: 'ticks', ticker: tk });
    }
    for (const coreTick of ['SPX', 'SPY', 'QQQ', 'ESMAIN', 'NQMAIN']) {
      scanTargets.push({ stream: 'ticks', ticker: coreTick });
    }
    for (const tk of heatmapWatchlist) {
      scanTargets.push({ stream: 'heatmap', ticker: tk });
    }
    for (const cur of curatedByStreamTicker.values()) {
      scanTargets.push({ stream: cur.stream, ticker: cur.ticker });
    }

    [rawScanMap, spxDailyHeadMap] = await Promise.all([
      scanSelectedDateRawR2(bucket, selectedDate, scanTargets),
      headSpxDailyD1R2Objects(bucket, selectedDate),
    ]);
  }

  let selectedDateRawShards: number | null = r2ScanIncluded ? 0 : null;
  let selectedDateRawGzBytes: number | null = r2ScanIncluded ? 0 : null;
  if (r2ScanIncluded) {
    for (const s of rawScanMap.values()) {
      selectedDateRawShards! += s.shards;
      selectedDateRawGzBytes! += s.gzBytes;
    }
  }

  const r2PairKeys = new Set<string>([
    ...curatedByStreamTicker.keys(),
    ...rawScanMap.keys(),
    'nbbo|SPX',
    'flow|SPX',
    'flow|SPY',
    'flow|QQQ',
    'ticks|SPX',
  ]);
  const r2Streams: HealthR2StreamTickerStat[] = Array.from(r2PairKeys)
    .map((k) => {
      const [streamRaw, ticker = 'ALL'] = k.split('|');
      const stream = streamRaw as ArchiveStreamName;
      const cur = curatedByStreamTicker.get(k);
      const raw = rawScanMap.get(k);
      let maxShardsHour: number | null = r2ScanIncluded ? 0 : null;
      if (raw && raw.hourShardCounts.size > 0) {
        maxShardsHour = Math.max(...raw.hourShardCounts.values());
      }
      return {
        stream,
        ticker,
        rawShards: r2ScanIncluded ? (raw?.shards ?? 0) : null,
        rawGzBytes: r2ScanIncluded ? (raw?.gzBytes ?? 0) : null,
        rawHours: r2ScanIncluded ? (raw?.hours.size ?? 0) : null,
        maxShardsInSingleHour: maxShardsHour,
        curatedHours: cur?.curatedHours ?? 0,
        finalizedHours: cur?.finalizedHours ?? 0,
        curatedRows: cur?.curatedRows ?? 0,
        curatedRawShards: cur?.curatedRawShards ?? 0,
        curatedRawGzBytes: cur?.curatedRawGzBytes ?? 0,
        lastCompactedAtMs: cur?.lastCompactedAtMs ?? null,
      };
    })
    .sort((a, b) => {
      const order = { nbbo: 0, flow: 1, ticks: 2, heatmap: 3, skewbot: 4 };
      if (order[a.stream] !== order[b.stream]) return order[a.stream] - order[b.stream];
      const bWeight = (b.curatedRows || 0) + (b.rawShards || 0);
      const aWeight = (a.curatedRows || 0) + (a.rawShards || 0);
      if (bWeight !== aWeight) return bWeight - aWeight;
      return a.ticker < b.ticker ? -1 : 1;
    });

  // Assemble 10-stream D1 -> R2 Watermarks
  const d1Watermarks: HealthD1StreamWatermark[] = D1_ARCHIVE_STREAMS.map((stream) => {
    const st = d1ArchiveState?.streams?.[stream];
    const rec = reconcile?.byStream?.[stream];
    const head = spxDailyHeadMap.get(stream);
    return {
      stream,
      watermarkMs: st?.watermarkMs ?? null,
      lastExportAtMs: st?.lastExportAtMs ?? null,
      lastPartitionsWritten: st?.lastPartitionsWritten ?? 0,
      lastRowsWritten: st?.lastRowsWritten ?? 0,
      deferredCount: st?.deferredPartitions?.length ?? 0,
      hasResumeCursor: st?.resumeCursor !== null && st?.resumeCursor !== undefined,
      d1Partitions: rec?.d1Partitions ?? null,
      r2Objects: rec?.r2Objects ?? null,
      matchedPartitions: rec?.matchedPartitions ?? null,
      mismatchedPartitions: rec?.mismatchedPartitions ?? null,
      missingInR2: rec?.missingInR2 ?? null,
      missingSha256: rec?.missingSha256 ?? null,
      unfinalizedHistorical: rec?.unfinalizedHistorical ?? null,
      selectedDateGzBytes: head?.gzBytes ?? null,
      selectedDateRows: head?.count ?? null,
      selectedDateFinalized: head?.finalized ?? null,
      selectedDateSha256: head?.sha256 ?? null,
    };
  });

  const totalD1SizeBytes =
    (dbSizeBytes ?? 0) + (hmDbSizeBytes ?? 0) + (visitsDbSizeBytes ?? 0);
  const totalBarsRowsSelected = barsBySymbol.reduce((sum, b) => sum + b.barCount, 0);
  const totalHmRowsSelected = heatmapByTicker.reduce((sum, h) => sum + h.rowCount, 0);
  const totalStraddleSelected = straddle.reduce((sum, s) => sum + s.count, 0);
  const totalKeyLevelsSelected = keyLevels.reduce((sum, k) => sum + k.count, 0);
  const totalD1RowsOnSelectedDate =
    totalBarsRowsSelected +
    skewbotStats.totalPoints +
    hiroStats.totalPoints +
    totalStraddleSelected +
    dailyMappings.length +
    totalKeyLevelsSelected +
    totalHmRowsSelected +
    openingGexRows.length;

  const storage: HealthStorageSummary = {
    dbSizeBytes,
    heatmapDbSizeBytes: hmDbSizeBytes,
    visitsDbSizeBytes,
    totalD1SizeBytes,
    r2Configured: Boolean(bucket),
    selectedDateRawShards,
    selectedDateRawGzBytes,
    selectedDateCuratedRows,
    selectedDateCuratedPartitions,
    cumulativeCuratedPartitions,
    cumulativeCuratedFinalizedPartitions,
    cumulativeCuratedRows,
    cumulativeCuratedRawGzBytes,
    totalD1RowsOnSelectedDate,
    reconcileOk: reconcile ? Boolean(reconcile.ok) : null,
    reconcileCheckedAtMs: reconcile?.checkedAtMs ?? null,
    reconcileTotalD1Partitions: reconcile?.totalD1Partitions ?? null,
    reconcileMatchedPartitions: reconcile?.matchedPartitions ?? null,
    reconcileMismatchedPartitions: reconcile?.mismatchedPartitions ?? null,
    reconcileMissingInR2: reconcile?.missingInR2 ?? null,
    manifestGeneratedAtMs,
    compactionLastRunAtMs: rawCompactionState.lastRunAtMs,
    compactionPendingBacklog: Boolean(rawCompactionState.pendingBacklog),
  };

  const dailyHistoryEntry = dailyStatsHistory[selectedDate] ?? null;
  const estimatedTotalCredits =
    estimatedHeatmapCredits + estimatedOpeningGexCredits + estimatedClosingGexCredits;
  const credits: HealthCreditBreakdown = {
    selectedDate,
    estimatedHeatmapCredits,
    estimatedOpeningGexCredits,
    estimatedClosingGexCredits,
    estimatedTotalCredits,
    doRecordedCredits: dailyHistoryEntry ? dailyHistoryEntry.heatmapCreditsUsed : null,
    marketQuota,
    heatmapQuota,
    separateHeatmapKey,
    quotaError,
  };

  // Compute 8 deterministic pipeline health checks
  const checks: HealthCheckItem[] = [];

  // 1. DO Safety Caps
  if (!collector || collector.runtime !== 'worker-do') {
    checks.push({
      id: 'do_caps',
      label: 'DO 安全配额熔断与丢包',
      status: 'idle',
      summary: collector?.runtime === 'node-local' ? 'Node 本地模式（无 DO）' : 'DO 状态未加载',
      detail: 'Node 进程内直连模式下不由 Durable Object 承载采集。',
    });
  } else {
    const ds = collector.dailyStats;
    const egressPct =
      ds.estEgressLimitBytes > 0 ? Math.round((ds.estEgressBytes / ds.estEgressLimitBytes) * 100) : 0;
    const d1Pct = Math.round((ds.d1RowsWritten / Math.max(1, ds.d1RowsLimit)) * 100);
    const r2Pct = Math.round((ds.r2Puts / Math.max(1, ds.r2PutsLimit)) * 100);
    const maxPct = Math.max(egressPct, d1Pct, r2Pct);
    const dropped = ds.r2DroppedEntries ?? 0;
    const isStreamOnlyCap =
      typeof ds.capTrippedReason === 'string' &&
      (ds.capTrippedReason.startsWith('estEgressBytes') ||
        ds.capTrippedReason.startsWith('Upstream Yehangshe 4009'));
    const capStatus: HealthStatusLevel = ds.capTrippedReason
      ? isStreamOnlyCap
        ? 'warn'
        : 'error'
      : dropped > 0 || maxPct >= 80
        ? 'warn'
        : 'ok';
    checks.push({
      id: 'do_caps',
      label: 'DO 安全配额熔断与丢包',
      status: capStatus,
      summary: ds.capTrippedReason
        ? isStreamOnlyCap
          ? `仅 /v1/stream 熔断: ${ds.capTrippedReason}`
          : `触发熔断: ${ds.capTrippedReason}`
        : ds.estEgressLimitBytes > 0
          ? `Egress ${egressPct}% · D1 ${d1Pct}% · R2 PUT ${r2Pct}%`
          : `Stream 上游4009 · D1 ${d1Pct}% · R2 PUT ${r2Pct}%`,
      detail: ds.capTrippedReason
        ? isStreamOnlyCap
          ? '仅暂停 /v1/stream 至次日；Heatmap、/v1/flow/stream 与 Futu 同步仍继续运行。'
          : `触发全实例保护熔断（丢包 ${dropped} 条），今日 R2 PUT ${ds.r2Puts}/${ds.r2PutsLimit}，D1 写 ${ds.d1RowsWritten}/${ds.d1RowsLimit}。`
        : dropped > 0
          ? `今日 R2 重试队列溢出丢弃 ${dropped} 条`
          : `今日 R2 PUT ${ds.r2Puts}/${ds.r2PutsLimit}，D1 写 ${ds.d1RowsWritten}/${ds.d1RowsLimit}，无熔断`,
    });
  }

  // 2. Outbound WebSocket Streams
  if (!collector || collector.runtime !== 'worker-do') {
    checks.push({
      id: 'ws_streams',
      label: '上游 WebSocket 长连',
      status: isLiveSession ? 'warn' : 'idle',
      summary: '非 DO 运行时',
      detail: '实时行情由本地进程内 Futu WS / 轮询提供。',
    });
  } else if (viewMode !== 'live') {
    checks.push({
      id: 'ws_streams',
      label: '上游 WebSocket 长连',
      status: 'idle',
      summary: `${collector.marketWindow}（${collector.streamWsState}/${collector.flowWsState}/${collector.futuWsState}）`,
      detail: '当前展示非实时盘中窗口，DO 按交易时段自动唤醒/休眠。',
    });
  } else {
    const wantYhs = marketWin.isYehangsheHours || marketWin.isSpxOptionQuoteWindow;
    const wantFlow = marketWin.isYehangsheFlowWindow;
    const wantFutu = resolveCollectorFutuWsMode(marketWin, collector.hasFutuOAuth) !== null;
    const problems: string[] = [];
    if (wantYhs && collector.streamWsState !== 'connected') {
      problems.push(`/v1/stream=${collector.streamWsState}`);
    }
    if (wantFlow && collector.flowWsState !== 'connected') {
      problems.push(`/v1/flow=${collector.flowWsState}`);
    }
    if (wantFutu && collector.futuWsState !== 'connected') {
      problems.push(`FutuWS=${collector.futuWsState}`);
    }
    const status: HealthStatusLevel = problems.length === 0 ? 'ok' : 'error';
    checks.push({
      id: 'ws_streams',
      label: '上游 WebSocket 长连',
      status,
      summary:
        problems.length === 0
          ? `活跃连接全部在线（${collector.subscribedContractsCount} SPXW 合约 · lag ${collector.lastBiTemporalLagMs ?? 0}ms）`
          : `断连或异常: ${problems.join(', ')}`,
      detail: `Stream: ${collector.streamWsDetail} | Flow: ${collector.flowWsDetail} | Futu: ${collector.futuWsDetail}`,
    });
  }

  // 3. 1m Bars Completeness & Partial Residue
  const core1mMissing = ['US..SPX', 'US.ESmain', 'US.SPY', 'US..NDX', 'US.NQmain', 'US.QQQ'].filter(
    (sym) => (barsMap.get(sym)?.barCount ?? 0) === 0,
  );
  const totalPartials = barsBySymbol.reduce((sum, b) => sum + b.partialCount, 0);
  const barsStatus: HealthStatusLevel =
    totalBarsRowsSelected === 0
      ? 'error'
      : core1mMissing.length > 0 || (selectedDate !== todayEt && totalPartials > 10)
        ? 'warn'
        : 'ok';
  checks.push({
    id: 'bars_1m',
    label: '1m K线多源融合',
    status: barsStatus,
    summary:
      totalBarsRowsSelected === 0
        ? `${selectedDate} 无 1m K线记录`
        : `${barsBySymbol.length} 标的合计 ${totalBarsRowsSelected.toLocaleString()} 根（partial ${totalPartials}）`,
    detail:
      core1mMissing.length > 0
        ? `核心标的缺数: ${core1mMissing.join(', ')}`
        : '标普 / 纳指三联及 Watchlist 个股 1m K线已覆盖，多源优先级去重正常',
  });

  // 4. Skewbot Continuity & Paper Flow Feed
  const skewbotStatus: HealthStatusLevel =
    skewbotStats.totalPoints === 0
      ? marketWin.isSpxOptionQuoteWindow || selectedDate !== todayEt
        ? 'warn'
        : 'idle'
      : skewbotStats.gapsOver30sCount > 3 || (maxGapSec !== null && maxGapSec > 180)
        ? 'warn'
        : 'ok';
  checks.push({
    id: 'skewbot',
    label: 'Skewbot 5s 计算与连续性',
    status: skewbotStatus,
    summary:
      skewbotStats.totalPoints === 0
        ? `${selectedDate} 暂无 Skewbot 序列点`
        : `${skewbotStats.totalPoints} 点（Paper ${skewbotStats.paperPoints} · Curve ${skewbotStats.curvePoints}）`,
    detail:
      skewbotStats.totalPoints === 0
        ? 'Cboe GTH / RTH / Curb 期间由 DO 5s 实时写入或前端历史回放保存'
        : `最大点间隔 ${maxGapSec ?? 0}s（异常断档 ${skewbotStats.gapsOver30sCount} 次，RTH >30s / 非RTH >120s），ATM Straddle ${totalStraddleSelected} 分钟点`,
  });

  // 5. Heatmap & Opening/Closing GEX (require Opening GEX only for daily 0DTE core tickers)
  const emptyHmCount = heatmapByTicker.filter((h) => h.bucketCount === 0).length;
  const gexCount = openingGexRows.length;
  const expectOpeningGex = selectedDate !== todayEt || marketWin.clock.mins >= 9 * 60 + 35;
  const coreDaily0dteTickers = trackedHeatmapTickers.filter((t) =>
    DAILY_0DTE_HEATMAP_TICKERS.has(t),
  );
  const missingCoreOpeningGex = expectOpeningGex
    ? coreDaily0dteTickers.filter((t) => gexByTicker.get(t)?.total_gex_usd == null)
    : [];
  const hmStatus: HealthStatusLevel =
    totalHmRowsSelected === 0
      ? marketWin.isHeatmapWindow || selectedDate !== todayEt
        ? 'warn'
        : 'idle'
      : emptyHmCount > 0 || missingCoreOpeningGex.length > 0
        ? 'warn'
        : 'ok';
  checks.push({
    id: 'heatmap',
    label: 'Heatmap 5m & 开收盘 GEX',
    status: hmStatus,
    summary: `${heatmapByTicker.length - emptyHmCount}/${heatmapByTicker.length} 标的已采集 · Opening GEX ${gexCount} 条`,
    detail:
      missingCoreOpeningGex.length > 0
        ? `核心 0DTE 缺开盘 GEX: ${missingCoreOpeningGex.join(', ')} · 当日分桶 ${totalHmRowsSelected.toLocaleString()} 条（约 ${estimatedTotalCredits} credits）`
        : `当日写入 ${totalHmRowsSelected.toLocaleString()} 条分桶（估算 ${estimatedTotalCredits} credits）`,
  });

  // 6. D1 <-> R2 Ground Truth Reconcile
  if (!bucket) {
    checks.push({
      id: 'd1_r2_reconcile',
      label: 'D1 ↔ R2 Ground Truth 对账',
      status: 'idle',
      summary: 'ARCHIVE_R2 未配置',
      detail: '未挂载 R2 Bucket/S3 凭证，仅使用 D1/SQLite 热库。',
    });
  } else if (!reconcile) {
    checks.push({
      id: 'd1_r2_reconcile',
      label: 'D1 ↔ R2 Ground Truth 对账',
      status: 'warn',
      summary: '尚无全量对账报告',
      detail: '等待 Cron 周期任务执行首次 D1↔R2 全量核对。',
    });
  } else {
    const hasFatal =
      reconcile.missingInR2 > 0 ||
      reconcile.missingSha256 > 0 ||
      reconcile.unfinalizedHistorical > 0;
    const onlyLiveDrift = isOnlyLiveSessionDrift(reconcile, todayEt, isLiveSession);
    const recStatus: HealthStatusLevel = reconcile.ok
      ? 'ok'
      : hasFatal
        ? 'error'
        : onlyLiveDrift
          ? 'ok'
          : 'warn';
    checks.push({
      id: 'd1_r2_reconcile',
      label: 'D1 ↔ R2 Ground Truth 对账',
      status: recStatus,
      summary: onlyLiveDrift
        ? `${reconcile.matchedPartitions}/${reconcile.totalD1Partitions} 分区一致（盘中 ${reconcile.mismatchedPartitions} 个活跃流正常增量中）`
        : `${reconcile.matchedPartitions}/${reconcile.totalD1Partitions} 分区校验一致（缺 ${reconcile.missingInR2} · 差异 ${reconcile.mismatchedPartitions}）`,
      detail: onlyLiveDrift
        ? '历史分区 100% 校验一致（缺 0 · 缺 SHA-256 0 · 未终态 0）；当日盘中实时写入将在下轮整点与 20:30 ET EOD 自动抹平。'
        : `未终态历史分区 ${reconcile.unfinalizedHistorical} · 缺 SHA-256 ${reconcile.missingSha256}`,
    });
  }

  // 7. R2 Raw Compaction & Shard Storm Detection
  const maxRawShardsHour = r2Streams.reduce(
    (m, s) => Math.max(m, s.maxShardsInSingleHour ?? 0),
    0,
  );
  const compStatus: HealthStatusLevel = !bucket
    ? 'idle'
    : maxRawShardsHour > 120
      ? 'warn'
      : rawCompactionState.pendingBacklog
        ? 'warn'
        : 'ok';
  checks.push({
    id: 'r2_compaction',
    label: 'R2 Curated 融合与分片健康',
    status: compStatus,
    summary: !bucket
      ? '未挂载 R2'
      : `当日 curated ${selectedDateCuratedPartitions} 小时分区（${selectedDateCuratedRows.toLocaleString()} 行）`,
    detail:
      maxRawShardsHour > 120
        ? `检测到单小时高分片数（最高 ${maxRawShardsHour} 片/h），请观察下轮 Cron 收敛`
        : `累计已融合 ${cumulativeCuratedPartitions} 分区（已终态 ${cumulativeCuratedFinalizedPartitions} · backlog=${rawCompactionState.pendingBacklog ? '是' : '否'}）`,
  });

  // 8. Yehangshe Quota & Daily Cost
  const minRemaining = [marketQuota?.monthlyRemaining, heatmapQuota?.monthlyRemaining].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v),
  );
  const lowQuota = minRemaining.some((v) => v < 10_000);
  const credStatus: HealthStatusLevel = quotaError
    ? 'warn'
    : lowQuota
      ? 'warn'
      : marketQuota || dailyHistoryEntry || estimatedTotalCredits > 0
        ? 'ok'
        : 'idle';
  checks.push({
    id: 'credits',
    label: '夜航社配额与单日消耗',
    status: credStatus,
    summary: marketQuota?.monthlyRemaining !== null && marketQuota?.monthlyRemaining !== undefined
      ? `剩余 ${marketQuota.monthlyRemaining.toLocaleString()}${marketQuota.monthlyLimit ? ` / ${marketQuota.monthlyLimit.toLocaleString()}` : ''} credits · 当日估算 ${estimatedTotalCredits}`
      : `当日估算消耗 ${estimatedTotalCredits} credits${dailyHistoryEntry ? `（DO 计 ${dailyHistoryEntry.heatmapCreditsUsed}）` : ''}`,
    detail: quotaError ?? 'WS 行情/NBBO/Flow 通道为 0 credits，消耗主要来自 Heatmap 5m 与开收盘 GEX。',
  });

  // 9. HIRO 5s Continuity & Hedge Flow
  const hiroStatus: HealthStatusLevel =
    hiroStats.totalPoints === 0
      ? selectedDate === todayEt && (marketWin.isRth || marketWin.isSpxCurbWindow)
        ? 'warn'
        : 'idle'
      : hiroStats.gapsOver30sCount > 3 ||
          (hiroStats.maxGapSec !== null && hiroStats.maxGapSec > 180)
        ? 'warn'
        : 'ok';
  const fmtHiroMillions = (v: number | null) =>
    v === null ? '--' : `${v >= 0 ? '+' : '-'}$${(Math.abs(v) / 1e6).toFixed(1)}M`;
  checks.push({
    id: 'hiro',
    label: 'HIRO 5s 对冲流连续性',
    status: hiroStatus,
    summary:
      hiroStats.totalPoints === 0
        ? `${selectedDate} 暂无 HIRO 序列点`
        : `${hiroStats.totalPoints.toLocaleString()} 点（All ${fmtHiroMillions(hiroStats.latestHiroAll)} · 0DTE ${fmtHiroMillions(hiroStats.latestHiro0dte)}）`,
    detail:
      hiroStats.totalPoints === 0
        ? 'RTH 与 16:00–17:00 ET Curb 期间由 DO 5s 实时写入，或通过 R2 历史补录'
        : `最大点间隔 ${hiroStats.maxGapSec ?? 0}s（>30s 断档 ${hiroStats.gapsOver30sCount} 次 · 源 ${Object.keys(hiroStats.sources).join(', ') || '--'}）`,
  });

  const healthStatus = computeWorstLevel(checks.map((c) => c.status));

  const dailyTrend = [...availableDates]
    .slice(0, 14)
    .reverse()
    .map((d) => ({
      date: d.date,
      barCount: d.barCount,
      skewbotCount: d.skewbotCount,
      heatmapCount: d.heatmapCount,
      curatedRows: d.curatedRows,
      estimatedCredits: d.estimatedCredits,
      doRecordedCredits: d.doRecordedCredits,
    }));

  return {
    ok: true,
    generatedAtMs: nowMs,
    runtime: deps.runtimeLabel,
    viewerUsername: deps.viewerUsername ?? null,
    todayEt,
    etTimeHms: marketWin.clock.hms,
    marketWindow: marketWin.window,
    isLiveSession,
    selectedDate,
    latestActiveDate,
    viewMode,
    autoJumped,
    autoJumpReason,
    availableDates,
    healthStatus,
    checks,
    collector,
    accountSummary: deps.accountSummary ?? {
      username: deps.viewerUsername ?? null,
      hasYehangsheKey: Boolean(deps.yehangsheMarketKey),
      hasYehangsheHeatmapKey: Boolean(deps.yehangsheHeatmapKey),
      hasFutuOAuth: hasFutu,
      spotWatchlist,
      heatmapWatchlist,
    },
    storage,
    credits,
    d1Watermarks,
    r2Streams,
    barsBySymbol,
    skewbot: skewbotStats,
    hiro: hiroStats,
    straddle,
    dailyMappings,
    keyLevels,
    heatmapByTicker,
    dailyHistoryEntry,
    dailyTrend,
    r2ScanIncluded,
  };
}

/**
 * Shared HTTP handler for `GET /api/health/overview`.
 */
export async function handleHealthOverviewRequest(
  url: URL,
  deps: HealthApiDeps,
): Promise<Response> {
  const requestedDate = url.searchParams.get('date');
  if (requestedDate && !ISO_DATE_RE.test(requestedDate.trim())) {
    return Response.json(
      { ok: false, error: 'Invalid date parameter (expected YYYY-MM-DD)' },
      { status: 400, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
  const includeR2Scan = url.searchParams.get('includeR2Scan') === '1';
  const includeQuota = url.searchParams.get('includeQuota') === '1';

  try {
    const overview = await buildHealthOverview(deps, {
      requestedDate: requestedDate?.trim() || null,
      includeR2Scan,
      includeQuota,
    });
    return Response.json(overview, {
      status: 200,
      headers: {
        'Cache-Control': 'private, no-store',
        'X-Dashboard-Runtime': deps.runtimeLabel,
      },
    });
  } catch (err) {
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : String(err) },
      { status: 500, headers: { 'Cache-Control': 'private, no-store' } },
    );
  }
}

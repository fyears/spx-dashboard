import { decodeHeatmapPayload } from '../shared/heatmapCodec.ts';
import { getEtClockSnapshot, type EtClockSnapshot } from './marketSchedule.ts';
import {
  D1_ARCHIVE_STREAMS,
  buildD1ArchiveKey,
  isDailyD1ArchiveStream,
  isSnapshotD1ArchiveStream,
  sanitizeArchiveTicker,
  writeDeterministicArchiveBatch,
  type BiTemporalArchiveEntry,
  type D1ArchiveStreamName,
  type R2BucketLike,
} from './r2Archive.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { etDateToMidnightEpochSec } from './yehangsheRest.ts';

export const D1_ARCHIVE_STATE_KV_KEY = 'r2_d1_archive_state_v1';

const DEFAULT_MAX_PARTITIONS = 80;
const BACKLOG_MAX_PARTITIONS = 80;
const MIN_MAX_PARTITIONS = 1;
const MAX_ALLOWED_PARTITIONS = 150;
const CLOCK_SKEW_SAFETY_MS = 10_000;
const EXPORT_CONCURRENCY = 4;
const HEATMAP_EXPORT_CONCURRENCY = 2;
const EOD_FINALIZE_MINS = 20 * 60 + 30;

export interface D1ArchiveResumeCursor {
  maxU: number;
  rawSym: string;
  part: string;
}

export interface D1ArchivePartitionRef {
  rawSym: string;
  part: string;
}

export interface D1ArchiveStreamState {
  watermarkMs: number;
  resumeCursor: D1ArchiveResumeCursor | null;
  lastExportAtMs: number | null;
  lastPartitionsWritten: number;
  lastRowsWritten: number;
  deferredPartitions?: D1ArchivePartitionRef[];
  partitionDigests?: Record<string, string>;
}

export interface D1ArchiveGlobalState {
  version: 2;
  lastHourlyCronSlot: string | null;
  lastRunAtMs: number | null;
  fullRunActive: boolean;
  lastEodFinalizedDate: string | null;
  eodSweepQueuedDate?: string | null;
  streams: Record<D1ArchiveStreamName, D1ArchiveStreamState>;
}

export interface D1ArchiveExporterDeps {
  db: D1DatabaseLike;
  heatmapDb?: D1DatabaseLike | null;
  bucket: R2BucketLike;
}

export interface D1ArchiveExportOptions {
  mode?: 'incremental' | 'full';
  streams?: readonly D1ArchiveStreamName[];
  maxPartitions?: number;
  reset?: boolean;
  source?: string;
  nowMs?: number;
}

export interface D1ArchiveStreamResult {
  stream: D1ArchiveStreamName;
  dirtyPartitions: number;
  partitionsWritten: number;
  partitionsDeleted: number;
  rowsWritten: number;
  rawBytes: number;
  gzBytes: number;
  done: boolean;
  keys: string[];
}

export interface D1ArchiveExportResult {
  ok: true;
  mode: 'incremental' | 'full';
  nowMs: number;
  cutoffMs: number;
  maxPartitions: number;
  partitionsWritten: number;
  partitionsDeleted: number;
  rowsWritten: number;
  rawBytes: number;
  gzBytes: number;
  done: boolean;
  streams: Record<D1ArchiveStreamName, D1ArchiveStreamResult>;
  state: D1ArchiveGlobalState;
}

export interface HourlyD1ArchiveCronResult {
  skipped: boolean;
  hourSlot: string;
  utcMin: number;
  eodSweepTriggered?: boolean;
  result?: D1ArchiveExportResult;
}

interface DirtyPartitionRow {
  raw_sym: string;
  part: string;
  max_u: number;
}

interface BarDbRow {
  symbol: string;
  ktype: number;
  time_sec: number;
  trade_date: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  source: string;
  updated_at: number;
  recv_ts_ms: number | null;
}

interface DailyMappingDbRow {
  index_symbol: string;
  trade_date: string;
  future_symbol: string | null;
  etf_symbol: string | null;
  basis: number | null;
  ratio: number | null;
  basis_source: string;
  ratio_source: string;
  updated_at: number;
}

interface StraddleDbRow {
  ticker: string;
  time_sec: number;
  session_date: string;
  strike: number;
  spot: number;
  call_price: number;
  put_price: number;
  straddle: number;
  call_iv: number | null;
  put_iv: number | null;
  source: string;
  updated_at: number;
  event_ts_ms: number | null;
  recv_ts_ms: number | null;
}

interface OpeningGexDbRow {
  ticker: string;
  session_date: string;
  snapshot_at: string | null;
  snapshot_time_et: string | null;
  total_gex_usd: number | null;
  spot_usd: number | null;
  gamma_flip_usd: number | null;
  king_strike_usd: number | null;
  call_wall_strike_usd: number | null;
  put_wall_strike_usd: number | null;
  regime: string;
  source: string;
  recv_ts_ms: number | null;
  close_snapshot_at: string | null;
  close_snapshot_time_et: string | null;
  close_total_gex_usd: number | null;
  close_spot_usd: number | null;
  close_regime: string | null;
  close_source: string | null;
  close_recv_ts_ms: number | null;
  updated_at: number;
}

interface HeatmapBucketDbRow {
  ticker: string;
  interval_sec: number;
  time_sec: number;
  session_date: string;
  expiration: string;
  dte_td: number;
  spot_usd: number | null;
  cell_count: number;
  codec: number;
  payload: string;
  source: string;
  published_ts_ms: number | null;
  recv_ts_ms: number | null;
  updated_at: number;
}

interface SkewbotPointDbRow {
  session_date: string;
  front_expiry: string;
  time_sec: number;
  spot: number;
  payload_json: string;
  updated_at: number;
  event_ts_ms: number | null;
  recv_ts_ms: number | null;
}

interface HiroPointDbRow {
  ticker: string;
  session_date: string;
  time_sec: number;
  spot: number;
  hiro_all: number;
  hiro_0dte: number;
  payload_json: string;
  source: string;
  updated_at: number;
  event_ts_ms: number | null;
  recv_ts_ms: number | null;
}

interface InstrumentDbRow {
  symbol: string;
  name: string;
  asset_class: string;
  underlying: string | null;
  extended_time: number;
  tick_size: number;
  created_at: number;
}

interface DigestRow {
  raw_sym: string;
  part: string;
  cnt: number;
  max_u: number;
  extra?: string | null;
}

interface KeyLevelDbRow {
  symbol: string;
  trade_date: string;
  price: number;
  role: string;
  strength: string | null;
  direction: string;
  kind: string;
  updated_at: number;
}

function createEmptyStreamState(includeDigests = false): D1ArchiveStreamState {
  return {
    watermarkMs: 0,
    resumeCursor: null,
    lastExportAtMs: null,
    lastPartitionsWritten: 0,
    lastRowsWritten: 0,
    deferredPartitions: [],
    ...(includeDigests ? { partitionDigests: {} } : {}),
  };
}

function createDefaultGlobalState(fullRunActive = false): D1ArchiveGlobalState {
  return {
    version: 2,
    lastHourlyCronSlot: null,
    lastRunAtMs: null,
    fullRunActive,
    lastEodFinalizedDate: null,
    eodSweepQueuedDate: null,
    streams: {
      bars_1m: createEmptyStreamState(),
      bars_1d: createEmptyStreamState(),
      daily_mappings: createEmptyStreamState(),
      atm_straddle_1m: createEmptyStreamState(),
      opening_dealer_gex: createEmptyStreamState(),
      key_levels: createEmptyStreamState(true),
      heatmap_buckets: createEmptyStreamState(),
      skewbot_points: createEmptyStreamState(),
      hiro_points: createEmptyStreamState(),
      instruments: createEmptyStreamState(true),
    },
  };
}

function createEmptyStreamResult(stream: D1ArchiveStreamName, done = true): D1ArchiveStreamResult {
  return {
    stream,
    dirtyPartitions: 0,
    partitionsWritten: 0,
    partitionsDeleted: 0,
    rowsWritten: 0,
    rawBytes: 0,
    gzBytes: 0,
    done,
    keys: [],
  };
}

function isDigestStream(stream: D1ArchiveStreamName): boolean {
  return stream === 'key_levels' || stream === 'instruments';
}

function normalizeResumeCursor(raw: unknown): D1ArchiveResumeCursor | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Partial<D1ArchiveResumeCursor>;
  if (
    typeof obj.maxU === 'number' &&
    Number.isFinite(obj.maxU) &&
    typeof obj.rawSym === 'string' &&
    obj.rawSym.length > 0 &&
    typeof obj.part === 'string' &&
    obj.part.length > 0
  ) {
    return { maxU: obj.maxU, rawSym: obj.rawSym, part: obj.part };
  }
  return null;
}

function normalizeDeferredPartitions(raw: unknown): D1ArchivePartitionRef[] {
  if (!Array.isArray(raw)) return [];
  const out: D1ArchivePartitionRef[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Partial<D1ArchivePartitionRef>;
    if (
      typeof obj.rawSym !== 'string' ||
      obj.rawSym.length === 0 ||
      typeof obj.part !== 'string' ||
      obj.part.length === 0
    ) {
      continue;
    }
    const k = `${obj.rawSym}|${obj.part}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ rawSym: obj.rawSym, part: obj.part });
    if (out.length >= 500) break;
  }
  return out;
}

function addDeferredPartition(
  list: D1ArchivePartitionRef[],
  rawSym: string,
  part: string,
): void {
  if (!rawSym || !part) return;
  if (list.some((p) => p.rawSym === rawSym && p.part === part)) return;
  if (list.length < 500) {
    list.push({ rawSym, part });
  }
}

function normalizeStreamState(
  raw: unknown,
  hasDigests: boolean,
): D1ArchiveStreamState {
  const base = createEmptyStreamState(hasDigests);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<D1ArchiveStreamState>;
  const digests: Record<string, string> | undefined = hasDigests ? {} : undefined;
  if (hasDigests && obj.partitionDigests && typeof obj.partitionDigests === 'object') {
    for (const [k, v] of Object.entries(obj.partitionDigests)) {
      if (typeof v === 'string') digests![k] = v;
    }
  }
  return {
    watermarkMs:
      typeof obj.watermarkMs === 'number' && Number.isFinite(obj.watermarkMs) && obj.watermarkMs >= 0
        ? obj.watermarkMs
        : 0,
    resumeCursor: normalizeResumeCursor(obj.resumeCursor),
    lastExportAtMs:
      typeof obj.lastExportAtMs === 'number' && Number.isFinite(obj.lastExportAtMs)
        ? obj.lastExportAtMs
        : null,
    lastPartitionsWritten:
      typeof obj.lastPartitionsWritten === 'number' && Number.isFinite(obj.lastPartitionsWritten)
        ? obj.lastPartitionsWritten
        : 0,
    lastRowsWritten:
      typeof obj.lastRowsWritten === 'number' && Number.isFinite(obj.lastRowsWritten)
        ? obj.lastRowsWritten
        : 0,
    deferredPartitions: normalizeDeferredPartitions(obj.deferredPartitions),
    ...(hasDigests ? { partitionDigests: digests } : {}),
  };
}

async function queryAll<T = Record<string, unknown>>(
  db: D1DatabaseLike,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const res = await db.prepare(sql).bind(...params).all<T>();
  return res.results ?? [];
}

/** Loads persisted D1-to-R2 archive watermark & cursor state from `kv_store`. */
export async function loadD1ArchiveState(db: D1DatabaseLike): Promise<D1ArchiveGlobalState> {
  const rows = await queryAll<{ value: string }>(
    db,
    'SELECT value FROM kv_store WHERE key = ? LIMIT 1',
    [D1_ARCHIVE_STATE_KV_KEY],
  );
  const rawJson = rows[0]?.value;
  if (!rawJson) return createDefaultGlobalState(false);

  try {
    const parsed = JSON.parse(rawJson) as Partial<D1ArchiveGlobalState> & { version?: number };
    // Auto-upgrade legacy v1 archive state to v2 so production cleanly emits SHA-256 + 9 streams
    if (parsed.version !== 2) {
      return createDefaultGlobalState(true);
    }
    const def = createDefaultGlobalState(false);
    const rawStreams = (parsed.streams ?? {}) as Record<string, unknown>;
    for (const stream of D1_ARCHIVE_STREAMS) {
      def.streams[stream] = normalizeStreamState(rawStreams[stream], isDigestStream(stream));
    }
    def.lastHourlyCronSlot =
      typeof parsed.lastHourlyCronSlot === 'string' && parsed.lastHourlyCronSlot.length > 0
        ? parsed.lastHourlyCronSlot
        : null;
    def.lastRunAtMs =
      typeof parsed.lastRunAtMs === 'number' && Number.isFinite(parsed.lastRunAtMs)
        ? parsed.lastRunAtMs
        : null;
    def.fullRunActive = Boolean(parsed.fullRunActive);
    def.lastEodFinalizedDate =
      typeof parsed.lastEodFinalizedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastEodFinalizedDate)
        ? parsed.lastEodFinalizedDate
        : null;
    def.eodSweepQueuedDate =
      typeof parsed.eodSweepQueuedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.eodSweepQueuedDate)
        ? parsed.eodSweepQueuedDate
        : null;
    return def;
  } catch {
    return createDefaultGlobalState(false);
  }
}

export async function saveD1ArchiveState(
  db: D1DatabaseLike,
  state: D1ArchiveGlobalState,
  nowMs: number,
): Promise<void> {
  await db
    .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(D1_ARCHIVE_STATE_KV_KEY, JSON.stringify(state), Math.floor(nowMs))
    .run();
}

function compareDirtyPartition(
  a: { maxU: number; rawSym: string; part: string },
  b: { maxU: number; rawSym: string; part: string },
): number {
  if (a.maxU !== b.maxU) return a.maxU - b.maxU;
  if (a.rawSym !== b.rawSym) return a.rawSym < b.rawSym ? -1 : 1;
  if (a.part !== b.part) return a.part < b.part ? -1 : 1;
  return 0;
}

function toNumOrNull(val: number | null | undefined): number | null {
  return val !== null && val !== undefined && Number.isFinite(Number(val)) ? Number(val) : null;
}

export function isPartitionFinalized(
  stream: D1ArchiveStreamName,
  part: string,
  etClock: EtClockSnapshot,
): boolean {
  if (isSnapshotD1ArchiveStream(stream)) {
    return true;
  }
  if (isDailyD1ArchiveStream(stream)) {
    return (
      part < etClock.dateStr ||
      (part === etClock.dateStr && etClock.mins >= EOD_FINALIZE_MINS)
    );
  }
  const partYear = Number(part);
  const curYear = Number(etClock.dateStr.slice(0, 4));
  return Number.isFinite(partYear) && Number.isFinite(curYear) && partYear < curYear;
}

function mapBarRowsToEntries(rows: readonly BarDbRow[], ktype: 1 | 2): BiTemporalArchiveEntry[] {
  return rows.map((r) => {
    const ticker = sanitizeArchiveTicker(r.symbol);
    const timeSec = Number(r.time_sec);
    const updatedAt = Number(r.updated_at);
    const eventTsMs = timeSec * 1000;
    const recvTsMs = toNumOrNull(r.recv_ts_ms) ?? updatedAt;
    const payload = {
      ticker,
      symbol: r.symbol,
      ktype,
      time_sec: timeSec,
      trade_date: r.trade_date,
      open: Number(r.open),
      high: Number(r.high),
      low: Number(r.low),
      close: Number(r.close),
      volume: Number(r.volume),
      source: r.source,
      updated_at: updatedAt,
      event_ts_ms: eventTsMs,
      recv_ts_ms: recvTsMs,
    };
    return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
  });
}

function safeParseJsonOrString(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

interface WatermarkFetchOutput {
  entries: BiTemporalArchiveEntry[];
  skippedCount: number;
}

type WatermarkStreamName = Exclude<D1ArchiveStreamName, 'key_levels' | 'instruments'>;

interface WatermarkStreamSpec {
  stream: WatermarkStreamName;
  concurrency?: number;
  getDb: (deps: D1ArchiveExporterDeps) => D1DatabaseLike;
  dirtySql: string;
  eodRecentPartitionsSql?: string;
  fetchEntries: (
    db: D1DatabaseLike,
    rawSym: string,
    part: string,
    openMinuteCutoffSec: number,
  ) => Promise<WatermarkFetchOutput>;
}

const WATERMARK_STREAM_SPECS: readonly WatermarkStreamSpec[] = [
  {
    stream: 'bars_1m',
    getDb: (deps) => deps.db,
    dirtySql: `
      SELECT symbol AS raw_sym, trade_date AS part, MAX(updated_at) AS max_u
      FROM bars
      WHERE ktype = 1 AND updated_at > ? AND updated_at <= ?
      GROUP BY symbol, trade_date
      ORDER BY max_u ASC, symbol ASC, trade_date ASC
    `,
    eodRecentPartitionsSql: `
      SELECT DISTINCT symbol AS raw_sym, trade_date AS part
      FROM bars
      WHERE ktype = 1 AND trade_date >= ? AND trade_date <= ?
      ORDER BY symbol ASC, trade_date ASC
    `,
    async fetchEntries(db, rawSym, part, openMinuteCutoffSec) {
      const [rows, skipRows] = await Promise.all([
        queryAll<BarDbRow>(
          db,
          `SELECT symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms
           FROM bars
           WHERE symbol = ? AND ktype = 1 AND trade_date = ? AND source NOT LIKE '%-partial' AND time_sec < ?
           ORDER BY time_sec ASC`,
          [rawSym, part, openMinuteCutoffSec],
        ),
        queryAll<{ cnt: number }>(
          db,
          `SELECT COUNT(*) AS cnt
           FROM bars
           WHERE symbol = ? AND ktype = 1 AND trade_date = ? AND (source LIKE '%-partial' OR time_sec >= ?)`,
          [rawSym, part, openMinuteCutoffSec],
        ),
      ]);
      const skippedCount = Number(skipRows[0]?.cnt ?? 0);
      return { entries: mapBarRowsToEntries(rows, 1), skippedCount };
    },
  },
  {
    stream: 'bars_1d',
    getDb: (deps) => deps.db,
    dirtySql: `
      SELECT symbol AS raw_sym, substr(trade_date, 1, 4) AS part, MAX(updated_at) AS max_u
      FROM bars
      WHERE ktype = 2 AND updated_at > ? AND updated_at <= ?
      GROUP BY symbol, substr(trade_date, 1, 4)
      ORDER BY max_u ASC, symbol ASC, part ASC
    `,
    async fetchEntries(db, rawSym, part) {
      const rows = await queryAll<BarDbRow>(
        db,
        `SELECT symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms
         FROM bars
         WHERE symbol = ? AND ktype = 2 AND trade_date >= ? AND trade_date <= ?
         ORDER BY time_sec ASC`,
        [rawSym, `${part}-01-01`, `${part}-12-31`],
      );
      return { entries: mapBarRowsToEntries(rows, 2), skippedCount: 0 };
    },
  },
  {
    stream: 'daily_mappings',
    getDb: (deps) => deps.db,
    dirtySql: `
      SELECT index_symbol AS raw_sym, substr(trade_date, 1, 4) AS part, MAX(updated_at) AS max_u
      FROM daily_mappings
      WHERE updated_at > ? AND updated_at <= ?
      GROUP BY index_symbol, substr(trade_date, 1, 4)
      ORDER BY max_u ASC, index_symbol ASC, part ASC
    `,
    async fetchEntries(db, rawSym, part) {
      const rows = await queryAll<DailyMappingDbRow>(
        db,
        `SELECT index_symbol, trade_date, future_symbol, etf_symbol, basis, ratio, basis_source, ratio_source, updated_at
         FROM daily_mappings
         WHERE index_symbol = ? AND trade_date >= ? AND trade_date <= ?
         ORDER BY trade_date ASC`,
        [rawSym, `${part}-01-01`, `${part}-12-31`],
      );
      const entries = rows.map((r) => {
        const ticker = sanitizeArchiveTicker(r.index_symbol);
        const updatedAt = Number(r.updated_at);
        const eventTsMs = etDateToMidnightEpochSec(r.trade_date) * 1000;
        const recvTsMs = updatedAt;
        const payload = {
          ticker,
          index_symbol: r.index_symbol,
          trade_date: r.trade_date,
          future_symbol: r.future_symbol,
          etf_symbol: r.etf_symbol,
          basis: toNumOrNull(r.basis),
          ratio: toNumOrNull(r.ratio),
          basis_source: r.basis_source,
          ratio_source: r.ratio_source,
          updated_at: updatedAt,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
        };
        return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
      });
      return { entries, skippedCount: 0 };
    },
  },
  {
    stream: 'atm_straddle_1m',
    getDb: (deps) => deps.db,
    dirtySql: `
      SELECT ticker AS raw_sym, session_date AS part, MAX(updated_at) AS max_u
      FROM atm_straddle_1m
      WHERE updated_at > ? AND updated_at <= ?
      GROUP BY ticker, session_date
      ORDER BY max_u ASC, ticker ASC, session_date ASC
    `,
    eodRecentPartitionsSql: `
      SELECT DISTINCT ticker AS raw_sym, session_date AS part
      FROM atm_straddle_1m
      WHERE session_date >= ? AND session_date <= ?
      ORDER BY ticker ASC, session_date ASC
    `,
    async fetchEntries(db, rawSym, part) {
      const rows = await queryAll<StraddleDbRow>(
        db,
        `SELECT ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, updated_at, event_ts_ms, recv_ts_ms
         FROM atm_straddle_1m
         WHERE ticker = ? AND session_date = ?
         ORDER BY time_sec ASC`,
        [rawSym, part],
      );
      const entries = rows.map((r) => {
        const ticker = sanitizeArchiveTicker(r.ticker);
        const timeSec = Number(r.time_sec);
        const updatedAt = Number(r.updated_at);
        const eventTsMs = toNumOrNull(r.event_ts_ms) ?? timeSec * 1000;
        const recvTsMs = toNumOrNull(r.recv_ts_ms) ?? updatedAt;
        const payload = {
          ticker,
          time_sec: timeSec,
          session_date: r.session_date,
          strike: Number(r.strike),
          spot: Number(r.spot),
          call_price: Number(r.call_price),
          put_price: Number(r.put_price),
          straddle: Number(r.straddle),
          call_iv: toNumOrNull(r.call_iv),
          put_iv: toNumOrNull(r.put_iv),
          source: r.source,
          updated_at: updatedAt,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
        };
        return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
      });
      return { entries, skippedCount: 0 };
    },
  },
  {
    stream: 'opening_dealer_gex',
    getDb: (deps) => deps.heatmapDb ?? deps.db,
    dirtySql: `
      SELECT ticker AS raw_sym, substr(session_date, 1, 4) AS part, MAX(updated_at) AS max_u
      FROM opening_dealer_gex
      WHERE updated_at > ? AND updated_at <= ?
      GROUP BY ticker, substr(session_date, 1, 4)
      ORDER BY max_u ASC, ticker ASC, part ASC
    `,
    async fetchEntries(db, rawSym, part) {
      const rows = await queryAll<OpeningGexDbRow>(
        db,
        `SELECT ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd, spot_usd,
                gamma_flip_usd, king_strike_usd, call_wall_strike_usd, put_wall_strike_usd,
                regime, source, recv_ts_ms, close_snapshot_at, close_snapshot_time_et,
                close_total_gex_usd, close_spot_usd, close_regime, close_source, close_recv_ts_ms, updated_at
         FROM opening_dealer_gex
         WHERE ticker = ? AND session_date >= ? AND session_date <= ?
         ORDER BY session_date ASC`,
        [rawSym, `${part}-01-01`, `${part}-12-31`],
      );
      const entries = rows.map((r) => {
        const ticker = sanitizeArchiveTicker(r.ticker);
        const updatedAt = Number(r.updated_at);
        const parsedSnap = r.snapshot_at ? Date.parse(r.snapshot_at) : NaN;
        const eventTsMs = Number.isFinite(parsedSnap)
          ? parsedSnap
          : etDateToMidnightEpochSec(r.session_date) * 1000;
        const recvTsMs =
          toNumOrNull(r.recv_ts_ms) ?? toNumOrNull(r.close_recv_ts_ms) ?? updatedAt;
        const payload = {
          ticker,
          session_date: r.session_date,
          snapshot_at: r.snapshot_at,
          snapshot_time_et: r.snapshot_time_et,
          total_gex_usd: toNumOrNull(r.total_gex_usd),
          spot_usd: toNumOrNull(r.spot_usd),
          gamma_flip_usd: toNumOrNull(r.gamma_flip_usd),
          king_strike_usd: toNumOrNull(r.king_strike_usd),
          call_wall_strike_usd: toNumOrNull(r.call_wall_strike_usd),
          put_wall_strike_usd: toNumOrNull(r.put_wall_strike_usd),
          regime: r.regime,
          source: r.source,
          close_snapshot_at: r.close_snapshot_at,
          close_snapshot_time_et: r.close_snapshot_time_et,
          close_total_gex_usd: toNumOrNull(r.close_total_gex_usd),
          close_spot_usd: toNumOrNull(r.close_spot_usd),
          close_regime: r.close_regime,
          close_source: r.close_source,
          close_recv_ts_ms: toNumOrNull(r.close_recv_ts_ms),
          updated_at: updatedAt,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
        };
        return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
      });
      return { entries, skippedCount: 0 };
    },
  },
  {
    stream: 'heatmap_buckets',
    concurrency: HEATMAP_EXPORT_CONCURRENCY,
    getDb: (deps) => deps.heatmapDb ?? deps.db,
    dirtySql: `
      SELECT ticker AS raw_sym, session_date AS part, MAX(updated_at) AS max_u
      FROM heatmap_buckets
      WHERE updated_at > ? AND updated_at <= ?
      GROUP BY ticker, session_date
      ORDER BY max_u ASC, ticker ASC, session_date ASC
    `,
    eodRecentPartitionsSql: `
      SELECT DISTINCT ticker AS raw_sym, session_date AS part
      FROM heatmap_buckets
      WHERE session_date >= ? AND session_date <= ?
      ORDER BY ticker ASC, session_date ASC
    `,
    async fetchEntries(db, rawSym, part) {
      const rows = await queryAll<HeatmapBucketDbRow>(
        db,
        `SELECT ticker, interval_sec, time_sec, session_date, expiration, dte_td,
                spot_usd, cell_count, codec, payload, source, published_ts_ms, recv_ts_ms, updated_at
         FROM heatmap_buckets
         WHERE ticker = ? AND session_date = ?
         ORDER BY interval_sec ASC, time_sec ASC, expiration ASC`,
        [rawSym, part],
      );
      const entries: BiTemporalArchiveEntry[] = [];
      for (const r of rows) {
        const ticker = sanitizeArchiveTicker(r.ticker);
        const timeSec = Number(r.time_sec);
        const updatedAt = Number(r.updated_at);
        const publishedTsMs = toNumOrNull(r.published_ts_ms);
        const eventTsMs = publishedTsMs ?? timeSec * 1000;
        const recvTsMs = toNumOrNull(r.recv_ts_ms) ?? updatedAt;
        const cells = r.payload ? await decodeHeatmapPayload(Number(r.codec), r.payload) : [];
        const payload = {
          ticker,
          interval_sec: Number(r.interval_sec),
          time_sec: timeSec,
          session_date: r.session_date,
          expiration: r.expiration,
          dte_td: Number(r.dte_td),
          spot_usd: toNumOrNull(r.spot_usd),
          cell_count: Number(r.cell_count || cells.length),
          source: r.source,
          published_ts_ms: publishedTsMs,
          updated_at: updatedAt,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
          cells,
        };
        entries.push({ line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker });
      }
      return { entries, skippedCount: 0 };
    },
  },
  {
    stream: 'skewbot_points',
    getDb: (deps) => deps.db,
    dirtySql: `
      SELECT 'SPX' AS raw_sym, session_date AS part, MAX(updated_at) AS max_u
      FROM skewbot_points
      WHERE updated_at > ? AND updated_at <= ?
      GROUP BY session_date
      ORDER BY max_u ASC, session_date ASC
    `,
    eodRecentPartitionsSql: `
      SELECT DISTINCT 'SPX' AS raw_sym, session_date AS part
      FROM skewbot_points
      WHERE session_date >= ? AND session_date <= ?
      ORDER BY session_date ASC
    `,
    async fetchEntries(db, _rawSym, part) {
      const rows = await queryAll<SkewbotPointDbRow>(
        db,
        `SELECT session_date, front_expiry, time_sec, spot, payload_json, updated_at, event_ts_ms, recv_ts_ms
         FROM skewbot_points
         WHERE session_date = ?
         ORDER BY front_expiry ASC, time_sec ASC`,
        [part],
      );
      const entries = rows.map((r) => {
        const ticker = 'SPX';
        const timeSec = Number(r.time_sec);
        const updatedAt = Number(r.updated_at);
        const eventTsMs = toNumOrNull(r.event_ts_ms) ?? timeSec * 1000;
        const recvTsMs = toNumOrNull(r.recv_ts_ms) ?? updatedAt;
        const payload = {
          ticker,
          session_date: r.session_date,
          front_expiry: r.front_expiry,
          time_sec: timeSec,
          spot: Number(r.spot),
          payload: safeParseJsonOrString(r.payload_json),
          updated_at: updatedAt,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
        };
        return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
      });
      return { entries, skippedCount: 0 };
    },
  },
  {
    stream: 'hiro_points',
    getDb: (deps) => deps.db,
    dirtySql: `
      SELECT ticker AS raw_sym, session_date AS part, MAX(updated_at) AS max_u
      FROM hiro_points
      WHERE updated_at > ? AND updated_at <= ?
      GROUP BY ticker, session_date
      ORDER BY max_u ASC, ticker ASC, session_date ASC
    `,
    eodRecentPartitionsSql: `
      SELECT DISTINCT ticker AS raw_sym, session_date AS part
      FROM hiro_points
      WHERE session_date >= ? AND session_date <= ?
      ORDER BY ticker ASC, session_date ASC
    `,
    async fetchEntries(db, rawSym, part) {
      const rows = await queryAll<HiroPointDbRow>(
        db,
        `SELECT ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, updated_at, event_ts_ms, recv_ts_ms
         FROM hiro_points
         WHERE ticker = ? AND session_date = ?
         ORDER BY time_sec ASC`,
        [rawSym, part],
      );
      const entries = rows.map((r) => {
        const ticker = sanitizeArchiveTicker(r.ticker);
        const timeSec = Number(r.time_sec);
        const updatedAt = Number(r.updated_at);
        const eventTsMs = toNumOrNull(r.event_ts_ms) ?? timeSec * 1000;
        const recvTsMs = toNumOrNull(r.recv_ts_ms) ?? updatedAt;
        const payload = {
          ticker,
          session_date: r.session_date,
          time_sec: timeSec,
          spot: Number(r.spot),
          hiro_all: Number(r.hiro_all),
          hiro_0dte: Number(r.hiro_0dte),
          payload: safeParseJsonOrString(r.payload_json),
          source: r.source,
          updated_at: updatedAt,
          event_ts_ms: eventTsMs,
          recv_ts_ms: recvTsMs,
        };
        return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
      });
      return { entries, skippedCount: 0 };
    },
  },
];

const WATERMARK_SPEC_MAP = new Map<WatermarkStreamName, WatermarkStreamSpec>(
  WATERMARK_STREAM_SPECS.map((s) => [s.stream, s]),
);

async function runWatermarkStream(
  spec: WatermarkStreamSpec,
  deps: D1ArchiveExporterDeps,
  streamState: D1ArchiveStreamState,
  opts: {
    budget: number;
    cutoffMs: number;
    openMinuteCutoffSec: number;
    nowMs: number;
    etClock: EtClockSnapshot;
    source: string;
  },
): Promise<D1ArchiveStreamResult> {
  const db = spec.getDb(deps);
  const deferredQueue = normalizeDeferredPartitions(streamState.deferredPartitions);
  const rawDirty = await queryAll<DirtyPartitionRow>(db, spec.dirtySql, [
    streamState.watermarkMs,
    opts.cutoffMs,
  ]);
  const cursor = streamState.resumeCursor;
  const normalized = rawDirty.map((r) => ({
    rawSym: r.raw_sym,
    part: r.part,
    maxU: Number(r.max_u),
  }));
  const pendingWatermark = cursor
    ? normalized.filter((d) => compareDirtyPartition(d, cursor) > 0)
    : normalized;

  const result = createEmptyStreamResult(spec.stream, true);
  const uniquePendingKeys = new Set<string>();
  for (const d of deferredQueue) uniquePendingKeys.add(`${d.rawSym}|${d.part}`);
  for (const p of pendingWatermark) uniquePendingKeys.add(`${p.rawSym}|${p.part}`);
  result.dirtyPartitions = uniquePendingKeys.size;

  if (deferredQueue.length === 0 && pendingWatermark.length === 0) {
    streamState.deferredPartitions = [];
    streamState.resumeCursor = null;
    streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
    return result;
  }

  // Phase 1: Drain deferred partitions first (keeps watermark resumeCursor independent)
  let remainingBudget = opts.budget;
  const deferredSlice = deferredQueue.slice(0, remainingBudget);
  const remainingDeferred = deferredQueue.slice(deferredSlice.length);
  const nextDeferred: D1ArchivePartitionRef[] = [...remainingDeferred];
  remainingBudget = Math.max(0, remainingBudget - deferredSlice.length);

  // Skip re-exporting watermark items we are already draining via deferredSlice in this pass
  const drainedInDeferred = new Set(deferredSlice.map((d) => `${d.rawSym}|${d.part}`));
  const pendingFiltered = pendingWatermark.filter(
    (p) => !drainedInDeferred.has(`${p.rawSym}|${p.part}`),
  );
  const watermarkSlice = remainingBudget > 0 ? pendingFiltered.slice(0, remainingBudget) : [];
  const truncatedWatermark = watermarkSlice.length < pendingFiltered.length;

  const toProcess: Array<{ rawSym: string; part: string }> = [
    ...deferredSlice,
    ...watermarkSlice,
  ];
  const concurrency = spec.concurrency ?? EXPORT_CONCURRENCY;

  for (let i = 0; i < toProcess.length; i += concurrency) {
    const chunk = toProcess.slice(i, i + concurrency);
    const chunkOut = await Promise.all(
      chunk.map(async (item) => {
        const finalized = isPartitionFinalized(spec.stream, item.part, opts.etClock);
        const fetched = await spec.fetchEntries(
          db,
          item.rawSym,
          item.part,
          opts.openMinuteCutoffSec,
        );
        if (fetched.skippedCount > 0 && !finalized) {
          addDeferredPartition(nextDeferred, item.rawSym, item.part);
        }
        if (fetched.entries.length === 0) {
          if (fetched.skippedCount === 0 && typeof deps.bucket.delete === 'function') {
            const staleKey = buildD1ArchiveKey(spec.stream, item.rawSym, item.part);
            await deps.bucket.delete(staleKey).catch(() => undefined);
            return { kind: 'deleted' as const, key: staleKey };
          }
          return null;
        }
        const w = await writeDeterministicArchiveBatch(
          deps.bucket,
          spec.stream,
          item.rawSym,
          item.part,
          fetched.entries,
          { nowMs: opts.nowMs, source: opts.source, finalized },
        );
        return { kind: 'written' as const, w };
      }),
    );

    for (const entry of chunkOut) {
      if (!entry) continue;
      if (entry.kind === 'deleted') {
        result.partitionsDeleted += 1;
        result.keys.push(entry.key);
      } else if (entry.w.count > 0) {
        result.partitionsWritten += 1;
        result.rowsWritten += entry.w.count;
        result.rawBytes += entry.w.rawBytes;
        result.gzBytes += entry.w.gzBytes;
        result.keys.push(entry.w.key);
      }
    }
  }

  streamState.deferredPartitions = nextDeferred;
  streamState.lastExportAtMs = opts.nowMs;
  streamState.lastPartitionsWritten = result.partitionsWritten;
  streamState.lastRowsWritten = result.rowsWritten;

  if (truncatedWatermark) {
    const lastWm = watermarkSlice[watermarkSlice.length - 1];
    if (lastWm) {
      streamState.resumeCursor = {
        maxU: lastWm.maxU,
        rawSym: lastWm.rawSym,
        part: lastWm.part,
      };
    }
    result.done = false;
  } else {
    streamState.resumeCursor = null;
    streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
    // If deferred items were left un-processed due to budget exhaustion, caller must continue
    result.done = remainingDeferred.length === 0;
  }

  return result;
}

async function runKeyLevelsStream(
  deps: D1ArchiveExporterDeps,
  streamState: D1ArchiveStreamState,
  opts: { budget: number; cutoffMs: number; nowMs: number; etClock: EtClockSnapshot; source: string },
): Promise<D1ArchiveStreamResult> {
  const digestRows = await queryAll<DigestRow>(
    deps.db,
    `SELECT symbol AS raw_sym, substr(trade_date, 1, 4) AS part, COUNT(*) AS cnt, MAX(updated_at) AS max_u
     FROM key_levels
     GROUP BY symbol, substr(trade_date, 1, 4)
     ORDER BY symbol ASC, part ASC`,
  );

  const curDigests: Record<string, string> = {};
  const curMeta = new Map<string, { rawSym: string; part: string; digest: string }>();
  for (const r of digestRows) {
    const k = `${r.raw_sym}|${r.part}`;
    const digest = `${Number(r.cnt)}:${Number(r.max_u)}`;
    curDigests[k] = digest;
    curMeta.set(k, { rawSym: r.raw_sym, part: r.part, digest });
  }

  const nextDigests: Record<string, string> = { ...(streamState.partitionDigests ?? {}) };

  interface KeyLevelOp {
    kind: 'export' | 'delete';
    digestKey: string;
    rawSym: string;
    part: string;
    digest?: string;
  }

  const ops: KeyLevelOp[] = [];
  for (const [k, info] of curMeta.entries()) {
    if (nextDigests[k] !== info.digest) {
      ops.push({
        kind: 'export',
        digestKey: k,
        rawSym: info.rawSym,
        part: info.part,
        digest: info.digest,
      });
    }
  }
  for (const k of Object.keys(nextDigests)) {
    if (!(k in curDigests)) {
      const sepIdx = k.lastIndexOf('|');
      if (sepIdx > 0) {
        ops.push({
          kind: 'delete',
          digestKey: k,
          rawSym: k.slice(0, sepIdx),
          part: k.slice(sepIdx + 1),
        });
      } else {
        delete nextDigests[k];
      }
    }
  }

  const result = createEmptyStreamResult('key_levels', true);
  result.dirtyPartitions = ops.length;

  if (ops.length === 0) {
    streamState.partitionDigests = nextDigests;
    streamState.resumeCursor = null;
    streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
    return result;
  }

  const slice = ops.slice(0, opts.budget);
  const truncated = slice.length < ops.length;

  for (let i = 0; i < slice.length; i += EXPORT_CONCURRENCY) {
    const chunk = slice.slice(i, i + EXPORT_CONCURRENCY);
    await Promise.all(
      chunk.map(async (op) => {
        if (op.kind === 'delete') {
          const key = buildD1ArchiveKey('key_levels', op.rawSym, op.part);
          if (typeof deps.bucket.delete === 'function') {
            await deps.bucket.delete(key);
            result.partitionsDeleted += 1;
            result.keys.push(key);
          }
          delete nextDigests[op.digestKey];
          return;
        }

        const rows = await queryAll<KeyLevelDbRow>(
          deps.db,
          `SELECT symbol, trade_date, price, role, strength, direction, kind, updated_at
           FROM key_levels
           WHERE symbol = ? AND trade_date >= ? AND trade_date <= ?
           ORDER BY trade_date ASC, price ASC`,
          [op.rawSym, `${op.part}-01-01`, `${op.part}-12-31`],
        );
        const entries: BiTemporalArchiveEntry[] = rows.map((r) => {
          const ticker = sanitizeArchiveTicker(r.symbol);
          const updatedAt = Number(r.updated_at);
          const eventTsMs = etDateToMidnightEpochSec(r.trade_date) * 1000;
          const recvTsMs = updatedAt;
          const payload = {
            ticker,
            symbol: r.symbol,
            trade_date: r.trade_date,
            price: Number(r.price),
            role: r.role,
            strength: r.strength,
            direction: r.direction,
            kind: r.kind,
            updated_at: updatedAt,
            event_ts_ms: eventTsMs,
            recv_ts_ms: recvTsMs,
          };
          return { line: JSON.stringify(payload), eventTsMs, recvTsMs, ticker };
        });

        if (entries.length > 0) {
          const w = await writeDeterministicArchiveBatch(
            deps.bucket,
            'key_levels',
            op.rawSym,
            op.part,
            entries,
            {
              nowMs: opts.nowMs,
              source: opts.source,
              finalized: isPartitionFinalized('key_levels', op.part, opts.etClock),
            },
          );
          if (w.count > 0) {
            result.partitionsWritten += 1;
            result.rowsWritten += w.count;
            result.rawBytes += w.rawBytes;
            result.gzBytes += w.gzBytes;
            result.keys.push(w.key);
          }
        }
        if (op.digest) {
          nextDigests[op.digestKey] = op.digest;
        }
      }),
    );
  }

  streamState.partitionDigests = nextDigests;
  streamState.lastExportAtMs = opts.nowMs;
  streamState.lastPartitionsWritten = result.partitionsWritten;
  streamState.lastRowsWritten = result.rowsWritten;

  if (truncated) {
    streamState.resumeCursor = { maxU: opts.cutoffMs, rawSym: '__DIFF__', part: 'PENDING' };
    result.done = false;
  } else {
    streamState.resumeCursor = null;
    streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
    result.done = true;
  }

  return result;
}

async function runInstrumentsStream(
  deps: D1ArchiveExporterDeps,
  streamState: D1ArchiveStreamState,
  opts: { budget: number; cutoffMs: number; nowMs: number; source: string },
): Promise<D1ArchiveStreamResult> {
  const rows = await queryAll<InstrumentDbRow>(
    deps.db,
    `SELECT symbol, name, asset_class, underlying, extended_time, tick_size, created_at
     FROM instruments
     ORDER BY symbol ASC`,
  );

  const result = createEmptyStreamResult('instruments', true);
  const digestKey = 'ALL|snapshot';
  const prevDigest = streamState.partitionDigests?.[digestKey] ?? null;

  if (rows.length === 0) {
    if (prevDigest && typeof deps.bucket.delete === 'function') {
      const key = buildD1ArchiveKey('instruments', 'ALL', 'snapshot');
      await deps.bucket.delete(key).catch(() => undefined);
      result.partitionsDeleted = 1;
      result.keys.push(key);
    }
    streamState.partitionDigests = {};
    streamState.resumeCursor = null;
    streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
    return result;
  }

  const digest = rows
    .map((r) => `${r.symbol}:${r.extended_time}:${r.tick_size}:${r.created_at}`)
    .join(',');

  if (prevDigest === digest) {
    streamState.resumeCursor = null;
    streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
    return result;
  }

  result.dirtyPartitions = 1;
  if (opts.budget <= 0) {
    result.done = false;
    return result;
  }

  const entries: BiTemporalArchiveEntry[] = rows.map((r) => {
    const createdAt = Number(r.created_at);
    const payload = {
      symbol: r.symbol,
      name: r.name,
      asset_class: r.asset_class,
      underlying: r.underlying,
      extended_time: Number(r.extended_time),
      tick_size: Number(r.tick_size),
      created_at: createdAt,
      event_ts_ms: createdAt,
      recv_ts_ms: createdAt,
    };
    return { line: JSON.stringify(payload), eventTsMs: createdAt, recvTsMs: createdAt, ticker: 'ALL' };
  });

  const w = await writeDeterministicArchiveBatch(
    deps.bucket,
    'instruments',
    'ALL',
    'snapshot',
    entries,
    { nowMs: opts.nowMs, source: opts.source, finalized: true },
  );
  if (w.count > 0) {
    result.partitionsWritten = 1;
    result.rowsWritten = w.count;
    result.rawBytes = w.rawBytes;
    result.gzBytes = w.gzBytes;
    result.keys.push(w.key);
  }

  streamState.partitionDigests = { [digestKey]: digest };
  streamState.lastExportAtMs = opts.nowMs;
  streamState.lastPartitionsWritten = result.partitionsWritten;
  streamState.lastRowsWritten = result.rowsWritten;
  streamState.resumeCursor = null;
  streamState.watermarkMs = Math.max(streamState.watermarkMs, opts.cutoffMs);
  return result;
}

function subtractCalendarDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

async function queueEodFinalizationPartitions(
  deps: D1ArchiveExporterDeps,
  state: D1ArchiveGlobalState,
  todayEt: string,
): Promise<void> {
  const fromDate = subtractCalendarDays(todayEt, 3);
  const dailyStreams: WatermarkStreamName[] = [
    'bars_1m',
    'atm_straddle_1m',
    'heatmap_buckets',
    'skewbot_points',
    'hiro_points',
  ];
  await Promise.all(
    dailyStreams.map(async (stream) => {
      const spec = WATERMARK_SPEC_MAP.get(stream);
      if (!spec?.eodRecentPartitionsSql) return;
      const db = spec.getDb(deps);
      const rows = await queryAll<{ raw_sym: string; part: string }>(
        db,
        spec.eodRecentPartitionsSql,
        [fromDate, todayEt],
      );
      const list = normalizeDeferredPartitions(state.streams[stream].deferredPartitions);
      for (const r of rows) {
        addDeferredPartition(list, r.raw_sym, r.part);
      }
      state.streams[stream].deferredPartitions = list;
    }),
  );
  state.eodSweepQueuedDate = todayEt;
}

/**
 * Exports changed D1 partitions (or full history when `mode='full'`) into deterministic
 * gzipped NDJSON files in R2 with SHA-256 & finalization metadata, updating `r2_d1_archive_state_v1`.
 */
export async function exportD1ArchiveToR2(
  deps: D1ArchiveExporterDeps,
  opts?: D1ArchiveExportOptions,
): Promise<D1ArchiveExportResult> {
  const mode: 'incremental' | 'full' = opts?.mode === 'full' ? 'full' : 'incremental';
  const nowMs = typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const etClock = getEtClockSnapshot(nowMs);
  const maxPartitionsRaw = opts?.maxPartitions ?? DEFAULT_MAX_PARTITIONS;
  const maxPartitions = Math.max(
    MIN_MAX_PARTITIONS,
    Math.min(MAX_ALLOWED_PARTITIONS, Math.floor(maxPartitionsRaw)),
  );
  const targetStreams: D1ArchiveStreamName[] =
    opts?.streams && opts.streams.length > 0
      ? Array.from(new Set(opts.streams))
      : [...D1_ARCHIVE_STREAMS];
  const cutoffMs = mode === 'incremental' ? nowMs - CLOCK_SKEW_SAFETY_MS : nowMs;
  const openMinuteCutoffSec = Math.floor(nowMs / 60_000) * 60;
  const source =
    opts?.source ?? (mode === 'full' ? 'd1-backfill-archive' : 'd1-hourly-archive');

  const state = await loadD1ArchiveState(deps.db);
  const anyTargetCursorActive = targetStreams.some((s) => state.streams[s].resumeCursor !== null);
  const shouldReset =
    opts?.reset === true || (mode === 'full' && !state.fullRunActive && !anyTargetCursorActive);

  if (shouldReset) {
    for (const s of targetStreams) {
      state.streams[s].watermarkMs = 0;
      state.streams[s].resumeCursor = null;
      state.streams[s].deferredPartitions = [];
      if (isDigestStream(s)) {
        state.streams[s].partitionDigests = {};
      }
    }
    if (mode === 'full') {
      state.fullRunActive = true;
    }
  } else if (mode === 'full') {
    state.fullRunActive = true;
  }

  const streamResults = {} as Record<D1ArchiveStreamName, D1ArchiveStreamResult>;
  for (const s of D1_ARCHIVE_STREAMS) {
    streamResults[s] = createEmptyStreamResult(s, true);
  }

  let remainingBudget = maxPartitions;
  let allDone = true;
  let totalWritten = 0;
  let totalDeleted = 0;
  let totalRows = 0;
  let totalRawBytes = 0;
  let totalGzBytes = 0;

  for (let idx = 0; idx < targetStreams.length; idx++) {
    const stream = targetStreams[idx]!;
    if (remainingBudget <= 0) {
      streamResults[stream] = createEmptyStreamResult(stream, false);
      allDone = false;
      continue;
    }

    const streamState = state.streams[stream];
    let res: D1ArchiveStreamResult;
    if (stream === 'key_levels') {
      res = await runKeyLevelsStream(deps, streamState, {
        budget: remainingBudget,
        cutoffMs,
        nowMs,
        etClock,
        source,
      });
    } else if (stream === 'instruments') {
      res = await runInstrumentsStream(deps, streamState, {
        budget: remainingBudget,
        cutoffMs,
        nowMs,
        source,
      });
    } else {
      res = await runWatermarkStream(
        WATERMARK_SPEC_MAP.get(stream)!,
        deps,
        streamState,
        {
          budget: remainingBudget,
          cutoffMs,
          openMinuteCutoffSec,
          nowMs,
          etClock,
          source,
        },
      );
    }

    streamResults[stream] = res;
    const opsUsed = res.partitionsWritten + res.partitionsDeleted;
    remainingBudget = Math.max(0, remainingBudget - opsUsed);
    totalWritten += res.partitionsWritten;
    totalDeleted += res.partitionsDeleted;
    totalRows += res.rowsWritten;
    totalRawBytes += res.rawBytes;
    totalGzBytes += res.gzBytes;
    if (!res.done) {
      allDone = false;
    }
  }

  const anyRemainingCursor = D1_ARCHIVE_STREAMS.some(
    (s) => state.streams[s].resumeCursor !== null,
  );
  const coveredAllStreams = D1_ARCHIVE_STREAMS.every((s) => targetStreams.includes(s));
  if (allDone && !anyRemainingCursor && (mode === 'full' || coveredAllStreams)) {
    state.fullRunActive = false;
  }

  state.lastRunAtMs = nowMs;
  await saveD1ArchiveState(deps.db, state, nowMs);

  return {
    ok: true,
    mode,
    nowMs,
    cutoffMs,
    maxPartitions,
    partitionsWritten: totalWritten,
    partitionsDeleted: totalDeleted,
    rowsWritten: totalRows,
    rawBytes: totalRawBytes,
    gzBytes: totalGzBytes,
    done: allDone,
    streams: streamResults,
    state,
  };
}

/**
 * Hourly Cron entrypoint (`:15` past every hour under the 15-minute cron trigger) plus
 * automatic daily EOD convergence sweep at/after `20:30 ET` so closed days get `finalized=true`.
 * Skips idle ticks outside scheduled windows unless a previous capped batch left a backlog.
 */
export async function runHourlyD1ArchiveIfDue(
  deps: D1ArchiveExporterDeps,
  scheduledMs = Date.now(),
): Promise<HourlyD1ArchiveCronResult> {
  const dt = new Date(scheduledMs);
  const utcMin = dt.getUTCMinutes();
  const hourSlot = dt.toISOString().slice(0, 13);
  const etClock = getEtClockSnapshot(scheduledMs);

  const state = await loadD1ArchiveState(deps.db);
  const eodDue =
    etClock.mins >= EOD_FINALIZE_MINS && state.lastEodFinalizedDate !== etClock.dateStr;
  let eodSweepTriggered = false;

  if (eodDue && state.eodSweepQueuedDate !== etClock.dateStr) {
    await queueEodFinalizationPartitions(deps, state, etClock.dateStr);
    await saveD1ArchiveState(deps.db, state, scheduledMs);
    eodSweepTriggered = true;
  }

  const hasPendingBacklog =
    state.fullRunActive ||
    eodDue ||
    Object.values(state.streams).some((s) => s.resumeCursor !== null);

  if (!hasPendingBacklog && (utcMin < 15 || state.lastHourlyCronSlot === hourSlot)) {
    return { skipped: true, hourSlot, utcMin };
  }

  const maxPartitions = hasPendingBacklog ? BACKLOG_MAX_PARTITIONS : DEFAULT_MAX_PARTITIONS;
  const result = await exportD1ArchiveToR2(deps, {
    mode: 'incremental',
    maxPartitions,
    source: eodDue ? 'd1-eod-finalizer' : 'd1-hourly-archive',
    nowMs: scheduledMs,
  });

  if (result.done && utcMin >= 15) {
    result.state.lastHourlyCronSlot = hourSlot;
  }
  if (result.done && eodDue) {
    result.state.lastEodFinalizedDate = etClock.dateStr;
    result.state.eodSweepQueuedDate = null;
    eodSweepTriggered = true;
  }
  if (result.done && (utcMin >= 15 || eodDue)) {
    await saveD1ArchiveState(deps.db, result.state, scheduledMs);
  }

  return { skipped: false, hourSlot, utcMin, eodSweepTriggered, result };
}

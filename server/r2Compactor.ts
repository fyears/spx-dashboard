import { D1_ARCHIVE_STATE_KV_KEY, loadD1ArchiveState } from './d1ArchiveExporter.ts';
import { getEtClockSnapshot, type EtClockSnapshot } from './marketSchedule.ts';
import {
  CURATED_RAW_STREAMS,
  GROUND_TRUTH_MANIFEST_KEY,
  buildCuratedRawKey,
  createStreamingGzipSha256Writer,
  forEachGunzipLine,
  isValidCuratedRawKey,
  isValidPartitionedArchiveKey,
  putCuratedRawEncoded,
  type CuratedRawStreamName,
  type R2BucketLike,
  type StreamingGzipSha256Writer,
} from './r2Archive.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { etDateToMidnightEpochSec } from './yehangsheRest.ts';

export const R2_RAW_COMPACTION_STATE_KV_KEY = 'r2_raw_compaction_state_v1';
export const R2_GROUND_TRUTH_MANIFEST_KV_KEY = 'r2_ground_truth_manifest_v1';
const R2_RECONCILE_STATE_KV_KEY_REF = 'r2_ground_truth_reconcile_v1';

const DEFAULT_MAX_PARTITIONS = 24;
const DEFAULT_MAX_SHARD_READS = 400;
const DEFAULT_MAX_RUN_GZ_BYTES = 32 * 1024 * 1024;
const DEFAULT_SINGLE_PASS_GZ_BYTES = 2 * 1024 * 1024;
const DEFAULT_SLICE_TARGET_GZ_BYTES = Math.floor(1.5 * 1024 * 1024);
const DEFAULT_MAX_PARTITION_GZ_BYTES = 48 * 1024 * 1024;
const HOUR_FINALIZE_GRACE_MINS = 10;
const FLUSH_BATCH_CHARS = 65_536;
const EOD_FINALIZE_MINS = 20 * 60 + 30;
const HOT_PARTITION_RETAIN_DAYS = 10;

export interface RawCompactedPartitionState {
  sourceDigest: string;
  compactedAtMs: number;
  rows: number;
  sha256: string;
  finalized: boolean;
  key: string;
}

export interface RawCompactionArchivedSummary {
  beforeDate: string;
  partitions: number;
  finalized: number;
  rows: number;
  rawGzBytes: number;
}

export interface RawCompactionGlobalState {
  version: 2;
  lastRunAtMs: number | null;
  lastHourlyCronSlot: string | null;
  lastEodFinalizedDate: string | null;
  pendingBacklog?: boolean;
  archivedSummary?: RawCompactionArchivedSummary | null;
  partitions: Record<string, RawCompactedPartitionState>;
}

export interface RawCompactionDeps {
  db: D1DatabaseLike;
  bucket: R2BucketLike;
}

export interface RawCompactionOptions {
  streams?: readonly CuratedRawStreamName[];
  fromDate?: string;
  toDate?: string;
  maxPartitions?: number;
  maxShardReads?: number;
  maxPartitionBytes?: number;
  maxRunGzBytes?: number;
  singlePassMaxGzBytes?: number;
  onlyFinalized?: boolean;
  force?: boolean;
  nowMs?: number;
  source?: string;
}

export interface SkippedOversizedPartition {
  stream: CuratedRawStreamName;
  ticker: string;
  dateStr: string;
  gzBytes: number;
  rawBytes: number;
  shards: number;
}

export interface RawCompactionResult {
  ok: true;
  nowMs: number;
  dirtyPartitions: number;
  partitionsCompacted: number;
  rowsCompacted: number;
  shardsRead: number;
  rawBytes: number;
  gzBytes: number;
  done: boolean;
  keys: string[];
  skippedOversized: SkippedOversizedPartition[];
  state: RawCompactionGlobalState;
}

export interface HourlyRawCompactionCronResult {
  skipped: boolean;
  hourSlot: string;
  utcMin: number;
  result?: RawCompactionResult;
}

interface RawShardMeta {
  key: string;
  size: number;
  minEventTsMs?: number;
  maxEventTsMs?: number;
}

interface RawShardGroup {
  partId: string;
  stream: CuratedRawStreamName;
  ticker: string;
  dateStr: string;
  hourStr: string;
  shards: RawShardMeta[];
  totalGzBytes: number;
  sourceDigest: string;
  finalized: boolean;
}

interface CompactRawPartitionWire {
  d: string;
  t: number;
  r: number;
  h: string;
  f: 0 | 1;
  k?: string;
}

function createDefaultCompactionState(): RawCompactionGlobalState {
  return {
    version: 2,
    lastRunAtMs: null,
    lastHourlyCronSlot: null,
    lastEodFinalizedDate: null,
    pendingBacklog: false,
    archivedSummary: null,
    partitions: {},
  };
}

function deriveCuratedKeyFromPartId(partId: string): string | null {
  const parts = partId.split('|');
  if (parts.length !== 4) return null;
  const [stream, ticker, dateStr, hourStr] = parts;
  if (stream !== 'nbbo' && stream !== 'flow' && stream !== 'ticks') return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr!) || !/^(?:[01]\d|2[0-3])$/.test(hourStr!)) {
    return null;
  }
  try {
    return buildCuratedRawKey(stream, ticker!, dateStr!, hourStr!);
  } catch {
    return null;
  }
}

function compactSourceDigest(digest: string): string {
  const prefix = digest.startsWith('v2:') ? 'v2:' : '';
  const body = prefix ? digest.slice(3) : digest;
  const firstColon = body.indexOf(':');
  const secondColon = firstColon >= 0 ? body.indexOf(':', firstColon + 1) : -1;
  if (firstColon < 0 || secondColon < 0) return digest;
  const lastKeyOrBase = body.slice(secondColon + 1);
  const slashIdx = lastKeyOrBase.lastIndexOf('/');
  const tail = slashIdx >= 0 ? lastKeyOrBase.slice(slashIdx + 1) : lastKeyOrBase;
  return `${prefix}${body.slice(0, secondColon + 1)}${tail}`;
}

function parseDigestGzBytes(digest: string): number {
  const clean = digest.startsWith('v2:') ? digest.slice(3) : digest;
  const gzBytes = Number(clean.split(':')[1] ?? 0);
  return Number.isFinite(gzBytes) && gzBytes > 0 ? Math.floor(gzBytes) : 0;
}

function subtractCalendarDays(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() - days);
  return dt.toISOString().slice(0, 10);
}

/** Loads raw-to-curated compaction cursor & partition digests from `kv_store`. */
export async function loadRawCompactionState(
  db: D1DatabaseLike,
): Promise<RawCompactionGlobalState> {
  const res = await db
    .prepare('SELECT value FROM kv_store WHERE key = ? LIMIT 1')
    .bind(R2_RAW_COMPACTION_STATE_KV_KEY)
    .all<{ value: string }>();
  const raw = res.results?.[0]?.value;
  if (!raw) return createDefaultCompactionState();
  try {
    const parsed = JSON.parse(raw) as Partial<RawCompactionGlobalState>;
    const def = createDefaultCompactionState();
    def.lastRunAtMs =
      typeof parsed.lastRunAtMs === 'number' && Number.isFinite(parsed.lastRunAtMs)
        ? parsed.lastRunAtMs
        : null;
    def.lastHourlyCronSlot =
      typeof parsed.lastHourlyCronSlot === 'string' ? parsed.lastHourlyCronSlot : null;
    def.lastEodFinalizedDate =
      typeof parsed.lastEodFinalizedDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(parsed.lastEodFinalizedDate)
        ? parsed.lastEodFinalizedDate
        : null;
    def.pendingBacklog = Boolean(parsed.pendingBacklog);
    if (parsed.archivedSummary && typeof parsed.archivedSummary === 'object') {
      const a = parsed.archivedSummary as Partial<RawCompactionArchivedSummary>;
      if (typeof a.beforeDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(a.beforeDate)) {
        def.archivedSummary = {
          beforeDate: a.beforeDate,
          partitions: Math.max(0, Math.floor(Number(a.partitions ?? 0) || 0)),
          finalized: Math.max(0, Math.floor(Number(a.finalized ?? 0) || 0)),
          rows: Math.max(0, Math.floor(Number(a.rows ?? 0) || 0)),
          rawGzBytes: Math.max(0, Math.floor(Number(a.rawGzBytes ?? 0) || 0)),
        };
      }
    }
    if (parsed.partitions && typeof parsed.partitions === 'object') {
      for (const [k, v] of Object.entries(parsed.partitions)) {
        if (!v || typeof v !== 'object') continue;
        const p = v as Partial<RawCompactedPartitionState & CompactRawPartitionWire>;
        const rawDigest =
          typeof p.sourceDigest === 'string' ? p.sourceDigest : typeof p.d === 'string' ? p.d : null;
        const resolvedKey =
          typeof p.key === 'string'
            ? p.key
            : typeof p.k === 'string'
              ? p.k
              : deriveCuratedKeyFromPartId(k);
        if (rawDigest !== null && resolvedKey) {
          def.partitions[k] = {
            sourceDigest: compactSourceDigest(rawDigest),
            compactedAtMs:
              typeof p.compactedAtMs === 'number'
                ? p.compactedAtMs
                : typeof p.t === 'number'
                  ? p.t
                  : 0,
            rows: typeof p.rows === 'number' ? p.rows : typeof p.r === 'number' ? p.r : 0,
            sha256: typeof p.sha256 === 'string' ? p.sha256 : typeof p.h === 'string' ? p.h : '',
            finalized:
              typeof p.finalized === 'boolean' ? p.finalized : p.f === 1 || Boolean(p.f),
            key: resolvedKey,
          };
        }
      }
    }
    return def;
  } catch {
    return createDefaultCompactionState();
  }
}

async function saveRawCompactionState(
  db: D1DatabaseLike,
  state: RawCompactionGlobalState,
  nowMs: number,
): Promise<void> {
  const wirePartitions: Record<string, CompactRawPartitionWire> = {};
  for (const [partId, p] of Object.entries(state.partitions)) {
    const derivedKey = deriveCuratedKeyFromPartId(partId);
    const entry: CompactRawPartitionWire = {
      d: compactSourceDigest(p.sourceDigest),
      t: p.compactedAtMs,
      r: p.rows,
      h: p.sha256,
      f: p.finalized ? 1 : 0,
    };
    if (derivedKey !== p.key) {
      entry.k = p.key;
    }
    wirePartitions[partId] = entry;
  }
  const wireState = {
    version: state.version,
    lastRunAtMs: state.lastRunAtMs,
    lastHourlyCronSlot: state.lastHourlyCronSlot,
    lastEodFinalizedDate: state.lastEodFinalizedDate,
    pendingBacklog: Boolean(state.pendingBacklog),
    ...(state.archivedSummary ? { archivedSummary: state.archivedSummary } : {}),
    partitions: wirePartitions,
  };
  await db
    .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(R2_RAW_COMPACTION_STATE_KV_KEY, JSON.stringify(wireState), Math.floor(nowMs))
    .run();
}

function isRawHourFinalized(dateStr: string, hourStr: string, etClock: EtClockSnapshot): boolean {
  if (dateStr < etClock.dateStr) return true;
  if (dateStr > etClock.dateStr) return false;
  const hourNum = Number(hourStr);
  if (!Number.isFinite(hourNum)) return false;
  return etClock.mins >= (hourNum + 1) * 60 + HOUR_FINALIZE_GRACE_MINS;
}

function buildDedupeKey(stream: CuratedRawStreamName, obj: Record<string, unknown>): string {
  if (stream === 'nbbo') {
    return `${String(obj.c ?? '')}|${String(obj.event_ts_ms ?? '')}|${String(obj.b ?? '')}|${String(obj.a ?? '')}|${String(obj.bs ?? '')}|${String(obj.as ?? '')}`;
  }
  if (stream === 'ticks') {
    return `${String(obj.symbol ?? obj.ticker ?? '')}|${String(obj.event_ts_ms ?? '')}|${String(obj.price ?? '')}|${String(obj.size ?? '')}`;
  }
  const explicitId = obj.aggregate_id ?? obj.id ?? obj.trade_id;
  if (explicitId !== undefined && explicitId !== null && String(explicitId).length > 0) {
    return `id:${String(explicitId)}`;
  }
  return `${String(obj.contract_symbol ?? obj.contract ?? obj.symbol ?? obj.option_symbol ?? '')}|${String(obj.min_strike_usd ?? obj.strike ?? '')}|${String(obj.max_strike_usd ?? '')}|${String(obj.right ?? obj.put_call ?? '')}|${String(obj.event_ts_ms ?? '')}|${String(obj.avg_fill_usd ?? obj.price ?? '')}|${String(obj.contracts ?? obj.size ?? '')}|${String(obj.side ?? '')}|${String(obj.premium_usd ?? '')}`;
}

async function listRawShards(
  bucket: R2BucketLike,
  streams: readonly CuratedRawStreamName[],
  fromDate: string | undefined,
  toDate: string | undefined,
  etClock: EtClockSnapshot,
): Promise<RawShardGroup[]> {
  const byPart = new Map<
    string,
    {
      stream: CuratedRawStreamName;
      ticker: string;
      dateStr: string;
      hourStr: string;
      shards: RawShardMeta[];
    }
  >();

  for (const stream of streams) {
    let cursor: string | undefined;
    while (true) {
      const page = await bucket.list({
        prefix: `${stream}/`,
        limit: 1000,
        cursor,
        include: ['customMetadata'],
      });
      for (const obj of page.objects) {
        if (!isValidPartitionedArchiveKey(obj.key)) continue;
        const parts = obj.key.split('/');
        const ticker = parts[1]!;
        const dateStr = parts[2]!;
        const hourStr = parts[3]!;
        if (fromDate && dateStr < fromDate) continue;
        if (toDate && dateStr > toDate) continue;
        const partId = `${stream}|${ticker}|${dateStr}|${hourStr}`;
        let grp = byPart.get(partId);
        if (!grp) {
          grp = { stream, ticker, dateStr, hourStr, shards: [] };
          byPart.set(partId, grp);
        }
        const rawMin = obj.customMetadata?.min_event_ts_ms;
        const rawMax = obj.customMetadata?.max_event_ts_ms;
        const minNum = rawMin !== undefined ? Number(rawMin) : NaN;
        const maxNum = rawMax !== undefined ? Number(rawMax) : NaN;
        grp.shards.push({
          key: obj.key,
          size: Number(obj.size ?? 0),
          minEventTsMs: Number.isFinite(minNum) ? minNum : undefined,
          maxEventTsMs: Number.isFinite(maxNum) ? maxNum : undefined,
        });
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
  }

  const out: RawShardGroup[] = [];
  for (const [partId, grp] of byPart.entries()) {
    grp.shards.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    const totalGzBytes = grp.shards.reduce((sum, s) => sum + s.size, 0);
    const lastKey = grp.shards[grp.shards.length - 1]?.key ?? '';
    const baseDigest = compactSourceDigest(`${grp.shards.length}:${totalGzBytes}:${lastKey}`);
    const sourceDigest = grp.stream === 'flow' ? `v2:${baseDigest}` : baseDigest;
    out.push({
      partId,
      stream: grp.stream,
      ticker: grp.ticker,
      dateStr: grp.dateStr,
      hourStr: grp.hourStr,
      shards: grp.shards,
      totalGzBytes,
      sourceDigest,
      finalized: isRawHourFinalized(grp.dateStr, grp.hourStr, etClock),
    });
  }

  out.sort((a, b) => {
    if (a.dateStr !== b.dateStr) return a.dateStr < b.dateStr ? -1 : 1;
    if (a.hourStr !== b.hourStr) return a.hourStr < b.hourStr ? -1 : 1;
    return a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0;
  });
  return out;
}

interface DedupedRawItem {
  e: number;
  r: number;
  l: string;
  pc?: number;
  ct?: number;
}

function shouldReplaceDedupItem(
  stream: CuratedRawStreamName,
  existing: DedupedRawItem,
  next: DedupedRawItem,
): boolean {
  if (stream !== 'flow') {
    return next.r < existing.r;
  }
  const existingPc = existing.pc ?? 0;
  const nextPc = next.pc ?? 0;
  if (nextPc !== existingPc) {
    return nextPc > existingPc;
  }
  const existingCt = existing.ct ?? 0;
  const nextCt = next.ct ?? 0;
  if (nextCt !== existingCt) {
    return nextCt > existingCt;
  }
  if (next.e !== existing.e) {
    return next.e > existing.e;
  }
  return next.r < existing.r;
}

interface TimeSliceBound {
  lo: number;
  hi: number;
}

interface CuratedBoundsTracker {
  count: number;
  minEventTs: number;
  maxEventTs: number;
  minRecvTs: number;
  maxRecvTs: number;
}

function buildTimeSlices(grp: RawShardGroup): TimeSliceBound[] {
  const k = Math.max(4, Math.min(24, Math.ceil(grp.totalGzBytes / DEFAULT_SLICE_TARGET_GZ_BYTES)));
  let allHaveMeta = grp.shards.length > 0;
  let minTs = Infinity;
  let maxTs = -Infinity;

  for (const shard of grp.shards) {
    if (shard.minEventTsMs === undefined || shard.maxEventTsMs === undefined) {
      allHaveMeta = false;
      break;
    }
    if (shard.minEventTsMs < minTs) minTs = shard.minEventTsMs;
    if (shard.maxEventTsMs > maxTs) maxTs = shard.maxEventTsMs;
  }

  if (allHaveMeta && Number.isFinite(minTs) && Number.isFinite(maxTs)) {
    if (maxTs <= minTs) {
      return [{ lo: -Infinity, hi: Infinity }];
    }
    const span = maxTs + 1 - minTs;
    const sliceCount = Math.min(k, Math.max(1, span));
    const slices: TimeSliceBound[] = [];
    for (let i = 0; i < sliceCount; i++) {
      const lo = i === 0 ? -Infinity : minTs + Math.floor((i * span) / sliceCount);
      const hi = i === sliceCount - 1 ? Infinity : minTs + Math.floor(((i + 1) * span) / sliceCount);
      slices.push({ lo, hi });
    }
    return slices;
  }

  const hourNum = Number(grp.hourStr);
  const hourStartMs = etDateToMidnightEpochSec(grp.dateStr) * 1000 + hourNum * 3_600_000;
  const hourEndMs = hourStartMs + 3_600_000;
  const slices: TimeSliceBound[] = [{ lo: -Infinity, hi: hourStartMs }];
  for (let i = 0; i < k; i++) {
    const lo = hourStartMs + Math.floor((i * 3_600_000) / k);
    const hi = hourStartMs + Math.floor(((i + 1) * 3_600_000) / k);
    slices.push({ lo, hi });
  }
  slices.push({ lo: hourEndMs, hi: Infinity });
  return slices;
}

function shardOverlapsSlice(shard: RawShardMeta, lo: number, hi: number): boolean {
  if (shard.minEventTsMs === undefined || shard.maxEventTsMs === undefined) return true;
  return shard.maxEventTsMs >= lo && shard.minEventTsMs < hi;
}

async function flushSortedSlice(
  deduped: Map<string, DedupedRawItem>,
  writer: StreamingGzipSha256Writer,
  tracker: CuratedBoundsTracker,
): Promise<void> {
  if (deduped.size === 0) return;
  const items: Array<DedupedRawItem | undefined> = Array.from(deduped.values());
  deduped.clear();

  items.sort((a, b) => {
    const x = a!;
    const y = b!;
    if (x.e !== y.e) return x.e - y.e;
    if (x.r !== y.r) return x.r - y.r;
    return x.l < y.l ? -1 : x.l > y.l ? 1 : 0;
  });

  let batchParts: string[] = [];
  let batchChars = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    items[i] = undefined;
    tracker.count += 1;
    if (item.e < tracker.minEventTs) tracker.minEventTs = item.e;
    if (item.e > tracker.maxEventTs) tracker.maxEventTs = item.e;
    if (item.r < tracker.minRecvTs) tracker.minRecvTs = item.r;
    if (item.r > tracker.maxRecvTs) tracker.maxRecvTs = item.r;

    batchParts.push(`${item.l}\n`);
    batchChars += item.l.length + 1;
    if (batchChars >= FLUSH_BATCH_CHARS) {
      await writer.writeText(batchParts.join(''));
      batchParts = [];
      batchChars = 0;
    }
  }
  if (batchParts.length > 0) {
    await writer.writeText(batchParts.join(''));
  }
}

async function collectShardRangeIntoDedupMap(
  deps: RawCompactionDeps,
  stream: CuratedRawStreamName,
  shards: readonly RawShardMeta[],
  lo: number,
  hi: number,
  nowMs: number,
  deduped: Map<string, DedupedRawItem>,
): Promise<{ shardsRead: number; decodedRawBytes: number }> {
  let shardsRead = 0;
  let decodedRawBytes = 0;

  for (const shard of shards) {
    const obj = await deps.bucket.get(shard.key);
    shardsRead += 1;
    if (!obj) continue;

    decodedRawBytes += await forEachGunzipLine(obj, (rawLine) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawLine) as Record<string, unknown>;
      } catch {
        return;
      }
      const eventTsNum = Number(parsed.event_ts_ms ?? parsed.recv_ts_ms ?? nowMs);
      const recvTsNum = Number(parsed.recv_ts_ms ?? eventTsNum);
      const eventTsMs = Number.isFinite(eventTsNum) ? Math.floor(eventTsNum) : Math.floor(nowMs);
      if (eventTsMs < lo || eventTsMs >= hi) return;
      const recvTsMs = Number.isFinite(recvTsNum) ? Math.floor(recvTsNum) : eventTsMs;
      const tieKey = buildDedupeKey(stream, parsed);
      let candidate: DedupedRawItem;
      if (stream === 'flow') {
        const rawPc = Number(parsed.print_count ?? 0);
        const rawCt = Number(parsed.contracts ?? parsed.size ?? 0);
        candidate = {
          e: eventTsMs,
          r: recvTsMs,
          l: rawLine,
          pc: Number.isFinite(rawPc) && rawPc > 0 ? Math.floor(rawPc) : 0,
          ct: Number.isFinite(rawCt) && rawCt > 0 ? rawCt : 0,
        };
      } else {
        candidate = { e: eventTsMs, r: recvTsMs, l: rawLine };
      }
      const existing = deduped.get(tieKey);
      if (!existing || shouldReplaceDedupItem(stream, existing, candidate)) {
        deduped.set(tieKey, candidate);
      }
    });
  }

  return { shardsRead, decodedRawBytes };
}

/**
 * Converges raw DO streaming shards (`nbbo`/`flow`/`ticks`) into canonical deduplicated, sorted
 * hourly files under `curated/{stream}/{TICKER}/{YYYY-MM-DD}/{HH}/`. Raw shards are never deleted.
 */
export async function compactRawStreamsToR2(
  deps: RawCompactionDeps,
  opts?: RawCompactionOptions,
): Promise<RawCompactionResult> {
  const nowMs = typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const etClock = getEtClockSnapshot(nowMs);
  const streams: readonly CuratedRawStreamName[] =
    opts?.streams && opts.streams.length > 0 ? Array.from(new Set(opts.streams)) : CURATED_RAW_STREAMS;
  const maxPartitions = Math.max(1, Math.min(100, Math.floor(opts?.maxPartitions ?? DEFAULT_MAX_PARTITIONS)));
  const maxShardReads = Math.max(1, Math.min(2000, Math.floor(opts?.maxShardReads ?? DEFAULT_MAX_SHARD_READS)));
  const maxPartitionBytes = Math.max(
    1024 * 1024,
    Math.floor(opts?.maxPartitionBytes ?? DEFAULT_MAX_PARTITION_GZ_BYTES),
  );
  const maxRunGzBytes = Math.max(
    1024 * 1024,
    Math.floor(opts?.maxRunGzBytes ?? DEFAULT_MAX_RUN_GZ_BYTES),
  );
  const singlePassMaxGzBytes = Math.max(
    1,
    Math.floor(opts?.singlePassMaxGzBytes ?? DEFAULT_SINGLE_PASS_GZ_BYTES),
  );
  const source = opts?.source ?? 'r2-raw-compactor';

  const state = await loadRawCompactionState(deps.db);

  // Clean up any legacy pre-hourly daily curated objects from earlier runs before scanning raw shards.
  const legacyKeysToDelete: string[] = [];
  for (const [partId, prev] of Object.entries(state.partitions)) {
    if (!isValidCuratedRawKey(prev.key)) {
      legacyKeysToDelete.push(prev.key);
      delete state.partitions[partId];
    }
  }
  if (legacyKeysToDelete.length > 0) {
    if (typeof deps.bucket.delete === 'function') {
      for (let i = 0; i < legacyKeysToDelete.length; i += 50) {
        await deps.bucket.delete(legacyKeysToDelete.slice(i, i + 50));
      }
    }
    await saveRawCompactionState(deps.db, state, nowMs);
  }

  const effectiveFromDate =
    opts?.fromDate ??
    (!opts?.toDate && !opts?.force && state.archivedSummary?.beforeDate
      ? state.archivedSummary.beforeDate
      : undefined);
  const groups = await listRawShards(
    deps.bucket,
    streams,
    effectiveFromDate,
    opts?.toDate,
    etClock,
  );

  const dirtyGroups = groups.filter((g) => {
    if (opts?.onlyFinalized && !g.finalized) return false;
    if (opts?.force) return true;
    const prev = state.partitions[g.partId];
    if (!prev) return true;
    if (prev.sourceDigest !== g.sourceDigest) return true;
    if (g.finalized && !prev.finalized) return true;
    return false;
  });

  // Finalize closed hours first, then oldest/uncompacted partitions first so heavy tickers cannot starve others.
  dirtyGroups.sort((a, b) => {
    if (a.finalized !== b.finalized) return a.finalized ? -1 : 1;
    if (a.dateStr !== b.dateStr) return a.dateStr < b.dateStr ? -1 : 1;
    if (a.hourStr !== b.hourStr) return a.hourStr < b.hourStr ? -1 : 1;
    const aAt = state.partitions[a.partId]?.compactedAtMs ?? 0;
    const bAt = state.partitions[b.partId]?.compactedAtMs ?? 0;
    if (aAt !== bAt) return aAt - bAt;
    return a.partId < b.partId ? -1 : a.partId > b.partId ? 1 : 0;
  });

  const keys: string[] = [];
  const skippedOversized: SkippedOversizedPartition[] = [];
  let partitionsCompacted = 0;
  let rowsCompacted = 0;
  let shardsRead = 0;
  let runGzBytes = 0;
  let totalRawBytes = 0;
  let totalGzBytes = 0;
  let processedSinceSave = 0;
  let stoppedByBudget = false;

  for (const grp of dirtyGroups) {
    if (partitionsCompacted >= maxPartitions) {
      stoppedByBudget = true;
      break;
    }
    if (shardsRead > 0 && (shardsRead >= maxShardReads || runGzBytes >= maxRunGzBytes)) {
      stoppedByBudget = true;
      break;
    }
    if (shardsRead > 0 && shardsRead + grp.shards.length > maxShardReads) {
      stoppedByBudget = true;
      continue;
    }
    if (grp.totalGzBytes > maxPartitionBytes) {
      skippedOversized.push({
        stream: grp.stream,
        ticker: grp.ticker,
        dateStr: `${grp.dateStr}/${grp.hourStr}`,
        gzBytes: grp.totalGzBytes,
        rawBytes: 0,
        shards: grp.shards.length,
      });
      continue;
    }

    const writer = createStreamingGzipSha256Writer();
    const tracker: CuratedBoundsTracker = {
      count: 0,
      minEventTs: Infinity,
      maxEventTs: -Infinity,
      minRecvTs: Infinity,
      maxRecvTs: -Infinity,
    };

    if (grp.totalGzBytes <= singlePassMaxGzBytes) {
      const deduped = new Map<string, DedupedRawItem>();
      const stats = await collectShardRangeIntoDedupMap(
        deps,
        grp.stream,
        grp.shards,
        -Infinity,
        Infinity,
        nowMs,
        deduped,
      );
      shardsRead += stats.shardsRead;
      await flushSortedSlice(deduped, writer, tracker);
    } else {
      const slices = buildTimeSlices(grp);
      for (const slice of slices) {
        const matchingShards = grp.shards.filter((s) => shardOverlapsSlice(s, slice.lo, slice.hi));
        if (matchingShards.length === 0) continue;
        const deduped = new Map<string, DedupedRawItem>();
        const stats = await collectShardRangeIntoDedupMap(
          deps,
          grp.stream,
          matchingShards,
          slice.lo,
          slice.hi,
          nowMs,
          deduped,
        );
        shardsRead += stats.shardsRead;
        await flushSortedSlice(deduped, writer, tracker);
      }
    }

    runGzBytes += grp.totalGzBytes;

    if (tracker.count > 0) {
      const encoded = await writer.finish();
      const written = await putCuratedRawEncoded(
        deps.bucket,
        grp.stream,
        grp.ticker,
        grp.dateStr,
        grp.hourStr,
        {
          gz: encoded.gz,
          count: tracker.count,
          rawBytes: encoded.rawBytes,
          sha256: encoded.sha256,
          minEventTs: Number.isFinite(tracker.minEventTs) ? Math.floor(tracker.minEventTs) : Math.floor(nowMs),
          maxEventTs: Number.isFinite(tracker.maxEventTs) ? Math.floor(tracker.maxEventTs) : Math.floor(nowMs),
          minRecvTs: Number.isFinite(tracker.minRecvTs) ? Math.floor(tracker.minRecvTs) : Math.floor(nowMs),
          maxRecvTs: Number.isFinite(tracker.maxRecvTs) ? Math.floor(tracker.maxRecvTs) : Math.floor(nowMs),
        },
        {
          nowMs,
          source,
          finalized: grp.finalized,
          sourceObjects: grp.shards.length,
        },
      );
      state.partitions[grp.partId] = {
        sourceDigest: grp.sourceDigest,
        compactedAtMs: nowMs,
        rows: written.count,
        sha256: written.sha256,
        finalized: grp.finalized,
        key: written.key,
      };
      keys.push(written.key);
      partitionsCompacted += 1;
      rowsCompacted += written.count;
      totalRawBytes += written.rawBytes;
      totalGzBytes += written.gzBytes;
      processedSinceSave += 1;

      if (processedSinceSave >= 4 || grp.totalGzBytes >= DEFAULT_SINGLE_PASS_GZ_BYTES) {
        state.lastRunAtMs = nowMs;
        state.pendingBacklog = true;
        await saveRawCompactionState(deps.db, state, nowMs);
        processedSinceSave = 0;
      }
    } else {
      await writer.finish().catch(() => undefined);
    }
  }

  const done =
    !stoppedByBudget && partitionsCompacted + skippedOversized.length >= dirtyGroups.length;

  const fullScopeRun =
    !opts?.fromDate &&
    !opts?.toDate &&
    !opts?.force &&
    streams.length === CURATED_RAW_STREAMS.length;
  if (fullScopeRun) {
    const pruneBeforeDate = subtractCalendarDays(etClock.dateStr, HOT_PARTITION_RETAIN_DAYS);
    const hasRemainingDirtyBeforePrune = dirtyGroups.some(
      (g) =>
        g.dateStr < pruneBeforeDate &&
        !(
          state.partitions[g.partId]?.sourceDigest === g.sourceDigest &&
          state.partitions[g.partId]?.finalized === g.finalized
        ),
    );
    const hasSkippedBeforePrune = skippedOversized.some(
      (s) => s.dateStr.slice(0, 10) < pruneBeforeDate,
    );
    if (!hasRemainingDirtyBeforePrune && !hasSkippedBeforePrune) {
      const prevArch = state.archivedSummary ?? null;
      const nextArch: RawCompactionArchivedSummary = {
        beforeDate:
          prevArch && prevArch.beforeDate > pruneBeforeDate
            ? prevArch.beforeDate
            : pruneBeforeDate,
        partitions: prevArch?.partitions ?? 0,
        finalized: prevArch?.finalized ?? 0,
        rows: prevArch?.rows ?? 0,
        rawGzBytes: prevArch?.rawGzBytes ?? 0,
      };
      let prunedAny = false;
      for (const [partId, p] of Object.entries(state.partitions)) {
        const dateStr = partId.split('|')[2] ?? '';
        if (!p.finalized || !/^\d{4}-\d{2}-\d{2}$/.test(dateStr) || dateStr >= pruneBeforeDate) {
          continue;
        }
        nextArch.partitions += 1;
        nextArch.finalized += 1;
        nextArch.rows += Number(p.rows ?? 0) || 0;
        nextArch.rawGzBytes += parseDigestGzBytes(p.sourceDigest);
        delete state.partitions[partId];
        prunedAny = true;
      }
      if (prunedAny || prevArch) {
        state.archivedSummary = nextArch;
      }
    }
  }

  state.lastRunAtMs = nowMs;
  state.pendingBacklog = !done;
  await saveRawCompactionState(deps.db, state, nowMs);

  return {
    ok: true,
    nowMs,
    dirtyPartitions: dirtyGroups.length,
    partitionsCompacted,
    rowsCompacted,
    shardsRead,
    rawBytes: totalRawBytes,
    gzBytes: totalGzBytes,
    done,
    keys,
    skippedOversized,
    state,
  };
}

/**
 * Hourly/EOD scheduler wrapper for raw stream compaction.
 * Runs at `:15` hourly and once per day at/after `20:30 ET` to finalize closed hours cleanly.
 */
export async function runRawCompactionIfDue(
  deps: RawCompactionDeps,
  scheduledMs = Date.now(),
): Promise<HourlyRawCompactionCronResult> {
  const dt = new Date(scheduledMs);
  const utcMin = dt.getUTCMinutes();
  const hourSlot = dt.toISOString().slice(0, 13);
  const etClock = getEtClockSnapshot(scheduledMs);
  const state = await loadRawCompactionState(deps.db);
  const eodDue =
    etClock.mins >= EOD_FINALIZE_MINS && state.lastEodFinalizedDate !== etClock.dateStr;

  const hasLegacyCurated = Object.values(state.partitions).some((p) => !isValidCuratedRawKey(p.key));
  const hasPendingBacklog = Boolean(state.pendingBacklog) || state.lastRunAtMs === null || hasLegacyCurated;

  if (!eodDue && !hasPendingBacklog && (utcMin < 15 || state.lastHourlyCronSlot === hourSlot)) {
    return { skipped: true, hourSlot, utcMin };
  }

  const result = await compactRawStreamsToR2(deps, {
    nowMs: scheduledMs,
    onlyFinalized: true,
    source: eodDue ? 'r2-raw-compactor-eod' : 'r2-raw-compactor-hourly',
  });

  if (result.done && utcMin >= 15) {
    result.state.lastHourlyCronSlot = hourSlot;
  }
  if (result.done && eodDue) {
    result.state.lastEodFinalizedDate = etClock.dateStr;
  }
  if (result.done && (utcMin >= 15 || eodDue)) {
    await saveRawCompactionState(deps.db, result.state, scheduledMs);
  }

  return { skipped: false, hourSlot, utcMin, result };
}

/**
 * Publishes `_manifests/ground-truth-latest.json` summarizing converged D1 deterministic exports,
 * curated raw compaction partitions, and the latest D1↔R2 reconciliation summary.
 */
export async function writeGroundTruthManifest(
  deps: { db: D1DatabaseLike; bucket: R2BucketLike },
  opts?: { nowMs?: number },
): Promise<{ key: string; generatedAtMs: number; etDate: string }> {
  const nowMs = typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const etClock = getEtClockSnapshot(nowMs);
  const [d1State, rawState, recRows] = await Promise.all([
    loadD1ArchiveState(deps.db),
    loadRawCompactionState(deps.db),
    deps.db
      .prepare('SELECT value FROM kv_store WHERE key = ? LIMIT 1')
      .bind(R2_RECONCILE_STATE_KV_KEY_REF)
      .all<{ value: string }>()
      .then((r) => r.results ?? [])
      .catch(() => []),
  ]);

  let latestReconcile: unknown = null;
  if (recRows[0]?.value) {
    try {
      latestReconcile = JSON.parse(recRows[0].value);
    } catch {
      latestReconcile = null;
    }
  }

  const archPartitions = rawState.archivedSummary?.partitions ?? 0;
  const archFinalized = rawState.archivedSummary?.finalized ?? 0;
  const rawPartitionCount = archPartitions + Object.keys(rawState.partitions).length;
  const rawFinalizedCount =
    archFinalized + Object.values(rawState.partitions).filter((p) => p.finalized).length;

  const manifest = {
    schemaVersion: 2,
    generatedAtMs: Math.floor(nowMs),
    etDate: etClock.dateStr,
    d1StateKvKey: D1_ARCHIVE_STATE_KV_KEY,
    d1Archive: {
      version: d1State.version,
      fullRunActive: d1State.fullRunActive,
      lastRunAtMs: d1State.lastRunAtMs,
      lastHourlyCronSlot: d1State.lastHourlyCronSlot,
      lastEodFinalizedDate: d1State.lastEodFinalizedDate,
      streams: Object.fromEntries(
        Object.entries(d1State.streams).map(([name, s]) => [
          name,
          {
            watermarkMs: s.watermarkMs,
            lastExportAtMs: s.lastExportAtMs,
            lastPartitionsWritten: s.lastPartitionsWritten,
            lastRowsWritten: s.lastRowsWritten,
            deferredCount: s.deferredPartitions?.length ?? 0,
            hasResumeCursor: s.resumeCursor !== null,
          },
        ]),
      ),
    },
    curatedRaw: {
      version: rawState.version,
      lastRunAtMs: rawState.lastRunAtMs,
      lastHourlyCronSlot: rawState.lastHourlyCronSlot,
      lastEodFinalizedDate: rawState.lastEodFinalizedDate,
      ...(rawState.archivedSummary ? { archivedSummary: rawState.archivedSummary } : {}),
      partitionCount: rawPartitionCount,
      finalizedCount: rawFinalizedCount,
      partitions: rawState.partitions,
    },
    latestReconcile,
  };

  const json = `${JSON.stringify(manifest, null, 2)}\n`;
  await deps.bucket.put(GROUND_TRUTH_MANIFEST_KEY, json, {
    httpMetadata: {
      contentType: 'application/json; charset=utf-8',
    },
    customMetadata: {
      schema_version: '2',
      generated_at_ms: String(Math.floor(nowMs)),
      et_date: etClock.dateStr,
    },
  });

  const compactSummary = {
    schemaVersion: 2,
    key: GROUND_TRUTH_MANIFEST_KEY,
    generatedAtMs: Math.floor(nowMs),
    etDate: etClock.dateStr,
    d1FullRunActive: d1State.fullRunActive,
    lastEodFinalizedDate: d1State.lastEodFinalizedDate,
    curatedRawPartitions: rawPartitionCount,
    curatedRawFinalized: rawFinalizedCount,
  };
  await deps.db
    .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(R2_GROUND_TRUTH_MANIFEST_KV_KEY, JSON.stringify(compactSummary), Math.floor(nowMs))
    .run();

  return {
    key: GROUND_TRUTH_MANIFEST_KEY,
    generatedAtMs: Math.floor(nowMs),
    etDate: etClock.dateStr,
  };
}

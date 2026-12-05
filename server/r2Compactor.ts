import { D1_ARCHIVE_STATE_KV_KEY, loadD1ArchiveState } from './d1ArchiveExporter.ts';
import { getEtClockSnapshot, type EtClockSnapshot } from './marketSchedule.ts';
import {
  CURATED_RAW_STREAMS,
  GROUND_TRUTH_MANIFEST_KEY,
  gunzipUtf8,
  isValidPartitionedArchiveKey,
  writeCuratedRawBatch,
  type BiTemporalArchiveEntry,
  type CuratedRawStreamName,
  type R2BucketLike,
} from './r2Archive.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';

export const R2_RAW_COMPACTION_STATE_KV_KEY = 'r2_raw_compaction_state_v1';
export const R2_GROUND_TRUTH_MANIFEST_KV_KEY = 'r2_ground_truth_manifest_v1';
const R2_RECONCILE_STATE_KV_KEY_REF = 'r2_ground_truth_reconcile_v1';

const DEFAULT_MAX_PARTITIONS = 12;
const DEFAULT_MAX_SHARD_READS = 250;
const DEFAULT_MAX_PARTITION_RAW_BYTES = 48 * 1024 * 1024;
const EOD_FINALIZE_MINS = 20 * 60 + 30;

export interface RawCompactedPartitionState {
  sourceDigest: string;
  compactedAtMs: number;
  rows: number;
  sha256: string;
  finalized: boolean;
  key: string;
}

export interface RawCompactionGlobalState {
  version: 2;
  lastRunAtMs: number | null;
  lastHourlyCronSlot: string | null;
  lastEodFinalizedDate: string | null;
  pendingBacklog?: boolean;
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

interface RawShardGroup {
  partId: string;
  stream: CuratedRawStreamName;
  ticker: string;
  dateStr: string;
  shards: Array<{ key: string; size: number }>;
  totalGzBytes: number;
  sourceDigest: string;
  finalized: boolean;
}

function createDefaultCompactionState(): RawCompactionGlobalState {
  return {
    version: 2,
    lastRunAtMs: null,
    lastHourlyCronSlot: null,
    lastEodFinalizedDate: null,
    pendingBacklog: false,
    partitions: {},
  };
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
    if (parsed.partitions && typeof parsed.partitions === 'object') {
      for (const [k, v] of Object.entries(parsed.partitions)) {
        if (!v || typeof v !== 'object') continue;
        const p = v as Partial<RawCompactedPartitionState>;
        if (typeof p.sourceDigest === 'string' && typeof p.key === 'string') {
          def.partitions[k] = {
            sourceDigest: p.sourceDigest,
            compactedAtMs: typeof p.compactedAtMs === 'number' ? p.compactedAtMs : 0,
            rows: typeof p.rows === 'number' ? p.rows : 0,
            sha256: typeof p.sha256 === 'string' ? p.sha256 : '',
            finalized: Boolean(p.finalized),
            key: p.key,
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
  await db
    .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
    .bind(R2_RAW_COMPACTION_STATE_KV_KEY, JSON.stringify(state), Math.floor(nowMs))
    .run();
}

function isRawDateFinalized(dateStr: string, etClock: EtClockSnapshot): boolean {
  return (
    dateStr < etClock.dateStr ||
    (dateStr === etClock.dateStr && etClock.mins >= EOD_FINALIZE_MINS)
  );
}

function buildDedupeKey(stream: CuratedRawStreamName, obj: Record<string, unknown>): string {
  if (stream === 'nbbo') {
    return `${String(obj.c ?? '')}|${String(obj.event_ts_ms ?? '')}|${String(obj.b ?? '')}|${String(obj.a ?? '')}|${String(obj.bs ?? '')}|${String(obj.as ?? '')}`;
  }
  if (stream === 'ticks') {
    return `${String(obj.symbol ?? obj.ticker ?? '')}|${String(obj.event_ts_ms ?? '')}|${String(obj.price ?? '')}|${String(obj.size ?? '')}`;
  }
  const explicitId = obj.id ?? obj.trade_id;
  if (explicitId !== undefined && explicitId !== null && String(explicitId).length > 0) {
    return `id:${String(explicitId)}`;
  }
  return `${String(obj.contract ?? obj.symbol ?? obj.option_symbol ?? '')}|${String(obj.strike ?? '')}|${String(obj.right ?? obj.put_call ?? '')}|${String(obj.event_ts_ms ?? '')}|${String(obj.price ?? '')}|${String(obj.size ?? '')}|${String(obj.side ?? '')}|${String(obj.premium_usd ?? '')}`;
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
    { stream: CuratedRawStreamName; ticker: string; dateStr: string; shards: Array<{ key: string; size: number }> }
  >();

  for (const stream of streams) {
    let cursor: string | undefined;
    while (true) {
      const page = await bucket.list({
        prefix: `${stream}/`,
        limit: 1000,
        cursor,
      });
      for (const obj of page.objects) {
        if (!isValidPartitionedArchiveKey(obj.key)) continue;
        const parts = obj.key.split('/');
        const ticker = parts[1]!;
        const dateStr = parts[2]!;
        if (fromDate && dateStr < fromDate) continue;
        if (toDate && dateStr > toDate) continue;
        const partId = `${stream}|${ticker}|${dateStr}`;
        let grp = byPart.get(partId);
        if (!grp) {
          grp = { stream, ticker, dateStr, shards: [] };
          byPart.set(partId, grp);
        }
        grp.shards.push({ key: obj.key, size: Number(obj.size ?? 0) });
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
    const sourceDigest = `${grp.shards.length}:${totalGzBytes}:${lastKey}`;
    out.push({
      partId,
      stream: grp.stream,
      ticker: grp.ticker,
      dateStr: grp.dateStr,
      shards: grp.shards,
      totalGzBytes,
      sourceDigest,
      finalized: isRawDateFinalized(grp.dateStr, etClock),
    });
  }

  out.sort((a, b) => (a.dateStr !== b.dateStr ? (a.dateStr < b.dateStr ? -1 : 1) : a.partId < b.partId ? -1 : 1));
  return out;
}

/**
 * Converges raw DO streaming shards (`nbbo`/`flow`/`ticks`) into canonical deduplicated, sorted
 * daily files under `curated/{stream}/{TICKER}/{YYYY-MM-DD}/`. Raw shards are never deleted.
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
    Math.floor(opts?.maxPartitionBytes ?? DEFAULT_MAX_PARTITION_RAW_BYTES),
  );
  const source = opts?.source ?? 'r2-raw-compactor';

  const state = await loadRawCompactionState(deps.db);
  const groups = await listRawShards(
    deps.bucket,
    streams,
    opts?.fromDate,
    opts?.toDate,
    etClock,
  );

  const dirtyGroups = groups.filter((g) => {
    if (opts?.force) return true;
    const prev = state.partitions[g.partId];
    if (!prev) return true;
    if (prev.sourceDigest !== g.sourceDigest) return true;
    if (g.finalized && !prev.finalized) return true;
    return false;
  });

  const keys: string[] = [];
  const skippedOversized: SkippedOversizedPartition[] = [];
  let partitionsCompacted = 0;
  let rowsCompacted = 0;
  let shardsRead = 0;
  let totalRawBytes = 0;
  let totalGzBytes = 0;
  let stoppedByBudget = false;

  for (const grp of dirtyGroups) {
    if (partitionsCompacted >= maxPartitions) {
      stoppedByBudget = true;
      break;
    }
    if (shardsRead > 0 && shardsRead + grp.shards.length > maxShardReads) {
      stoppedByBudget = true;
      break;
    }
    if (grp.totalGzBytes > maxPartitionBytes) {
      skippedOversized.push({
        stream: grp.stream,
        ticker: grp.ticker,
        dateStr: grp.dateStr,
        gzBytes: grp.totalGzBytes,
        rawBytes: 0,
        shards: grp.shards.length,
      });
      continue;
    }

    const deduped = new Map<
      string,
      { eventTsMs: number; recvTsMs: number; tieKey: string; rawLine: string }
    >();
    let decodedRawBytes = 0;
    let oversized = false;

    for (const shard of grp.shards) {
      const obj = await deps.bucket.get(shard.key);
      shardsRead += 1;
      if (!obj) continue;
      const ab = await obj.arrayBuffer();
      const text = await gunzipUtf8(new Uint8Array(ab));
      decodedRawBytes += text.length;
      if (decodedRawBytes > maxPartitionBytes) {
        oversized = true;
        break;
      }

      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i]!.trim();
        if (!rawLine) continue;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(rawLine) as Record<string, unknown>;
        } catch {
          continue;
        }
        const eventTsNum = Number(parsed.event_ts_ms ?? parsed.recv_ts_ms ?? nowMs);
        const recvTsNum = Number(parsed.recv_ts_ms ?? eventTsNum);
        const eventTsMs = Number.isFinite(eventTsNum) ? Math.floor(eventTsNum) : Math.floor(nowMs);
        const recvTsMs = Number.isFinite(recvTsNum) ? Math.floor(recvTsNum) : eventTsMs;
        const tieKey = buildDedupeKey(grp.stream, parsed);
        const existing = deduped.get(tieKey);
        if (!existing || recvTsMs < existing.recvTsMs) {
          deduped.set(tieKey, { eventTsMs, recvTsMs, tieKey, rawLine });
        }
      }
    }

    if (oversized) {
      skippedOversized.push({
        stream: grp.stream,
        ticker: grp.ticker,
        dateStr: grp.dateStr,
        gzBytes: grp.totalGzBytes,
        rawBytes: decodedRawBytes,
        shards: grp.shards.length,
      });
      continue;
    }

    const sorted = Array.from(deduped.values()).sort((a, b) => {
      if (a.eventTsMs !== b.eventTsMs) return a.eventTsMs - b.eventTsMs;
      if (a.recvTsMs !== b.recvTsMs) return a.recvTsMs - b.recvTsMs;
      return a.tieKey < b.tieKey ? -1 : a.tieKey > b.tieKey ? 1 : 0;
    });

    const entries: BiTemporalArchiveEntry[] = sorted.map((item) => ({
      line: item.rawLine,
      eventTsMs: item.eventTsMs,
      recvTsMs: item.recvTsMs,
      ticker: grp.ticker,
    }));

    if (entries.length > 0) {
      const written = await writeCuratedRawBatch(
        deps.bucket,
        grp.stream,
        grp.ticker,
        grp.dateStr,
        entries,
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
    }
  }

  const done =
    !stoppedByBudget && partitionsCompacted + skippedOversized.length >= dirtyGroups.length;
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
 * Runs at `:15` hourly and once per day at/after `20:30 ET` to finalize raw days cleanly.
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

  const hasPendingBacklog = Boolean(state.pendingBacklog) || state.lastRunAtMs === null;

  if (!eodDue && !hasPendingBacklog && (utcMin < 15 || state.lastHourlyCronSlot === hourSlot)) {
    return { skipped: true, hourSlot, utcMin };
  }

  const result = await compactRawStreamsToR2(deps, {
    nowMs: scheduledMs,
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

  const rawPartitionCount = Object.keys(rawState.partitions).length;
  const rawFinalizedCount = Object.values(rawState.partitions).filter((p) => p.finalized).length;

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

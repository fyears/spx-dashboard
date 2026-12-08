import { encodeHeatmapPayload } from '../shared/heatmapCodec.ts';
import type { HeatmapCellRecord } from '../shared/types.ts';
import { isPartitionFinalized } from './d1ArchiveExporter.ts';
import { getEtClockSnapshot } from './marketSchedule.ts';
import {
  D1_ARCHIVE_STREAMS,
  buildD1ArchiveKey,
  gunzipUtf8,
  isDailyD1ArchiveStream,
  isSnapshotD1ArchiveStream,
  isValidD1ArchiveKey,
  sanitizeArchiveTicker,
  sha256Hex,
  type D1ArchiveStreamName,
  type R2BucketLike,
} from './r2Archive.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from './store/d1Store.ts';

export const R2_RECONCILE_STATE_KV_KEY = 'r2_ground_truth_reconcile_v1';

const MAX_LIST_LIMIT = 1000;
const DEFAULT_REHYDRATE_MAX_PARTITIONS = 150;
const D1_BATCH_CHUNK = 50;
const textEncoder = new TextEncoder();

export interface R2RehydratorDeps {
  db: D1DatabaseLike;
  heatmapDb?: D1DatabaseLike | null;
  bucket: R2BucketLike;
}

export interface RehydrateFromR2Options {
  streams?: readonly D1ArchiveStreamName[];
  tickers?: readonly string[];
  fromDate?: string;
  toDate?: string;
  verifySha256?: boolean;
  dryRun?: boolean;
  maxPartitions?: number;
}

export interface RehydrateStreamSummary {
  stream: D1ArchiveStreamName;
  objectsProcessed: number;
  rowsRestored: number;
  verifiedSha256Count: number;
  keys: string[];
}

export interface RehydrateFromR2Result {
  ok: true;
  dryRun: boolean;
  verifySha256: boolean;
  objectsProcessed: number;
  rowsRestored: number;
  verifiedSha256Count: number;
  truncated: boolean;
  streams: Record<D1ArchiveStreamName, RehydrateStreamSummary>;
}

export interface ReconcileOptions {
  streams?: readonly D1ArchiveStreamName[];
  fromDate?: string;
  toDate?: string;
  persistState?: boolean;
  nowMs?: number;
}

export interface ReconcileDiffSample {
  stream: D1ArchiveStreamName;
  key: string;
  d1Count: number;
  r2Count: number | null;
  reason: 'mismatch' | 'missing_in_r2' | 'extra_in_r2' | 'missing_sha256' | 'unfinalized_historical';
}

export interface ReconcileStreamReport {
  stream: D1ArchiveStreamName;
  d1Partitions: number;
  r2Objects: number;
  matchedPartitions: number;
  mismatchedPartitions: number;
  missingInR2: number;
  extraInR2: number;
  unfinalizedHistorical: number;
  missingSha256: number;
}

export interface ReconcileResult {
  ok: boolean;
  checkedAtMs: number;
  etDate: string;
  totalD1Partitions: number;
  totalR2Objects: number;
  matchedPartitions: number;
  mismatchedPartitions: number;
  missingInR2: number;
  extraInR2: number;
  unfinalizedHistorical: number;
  missingSha256: number;
  byStream: Record<D1ArchiveStreamName, ReconcileStreamReport>;
  samples: ReconcileDiffSample[];
}

async function queryAll<T = Record<string, unknown>>(
  db: D1DatabaseLike,
  sql: string,
  params: unknown[] = [],
): Promise<T[]> {
  const res = await db.prepare(sql).bind(...params).all<T>();
  return res.results ?? [];
}

async function execBatchStatements(
  db: D1DatabaseLike,
  stmts: readonly { sql: string; params: unknown[] }[],
): Promise<void> {
  for (let i = 0; i < stmts.length; i += D1_BATCH_CHUNK) {
    const slice = stmts.slice(i, i + D1_BATCH_CHUNK);
    const prepared: D1PreparedStatementLike[] = slice.map((s) => db.prepare(s.sql).bind(...s.params));
    await db.batch(prepared);
  }
}

function matchesDateRange(
  stream: D1ArchiveStreamName,
  part: string,
  fromDate: string | undefined,
  toDate: string | undefined,
): boolean {
  if (isSnapshotD1ArchiveStream(stream)) return true;
  if (isDailyD1ArchiveStream(stream)) {
    if (fromDate && part < fromDate) return false;
    if (toDate && part > toDate) return false;
    return true;
  }
  const fromYear = fromDate ? fromDate.slice(0, 4) : undefined;
  const toYear = toDate ? toDate.slice(0, 4) : undefined;
  if (fromYear && part < fromYear) return false;
  if (toYear && part > toYear) return false;
  return true;
}

async function listValidD1Objects(
  bucket: R2BucketLike,
  stream: D1ArchiveStreamName,
  tickersSet: Set<string> | null,
  fromDate: string | undefined,
  toDate: string | undefined,
): Promise<Array<{ key: string; part: string; customMetadata?: Record<string, string> }>> {
  const out: Array<{ key: string; part: string; customMetadata?: Record<string, string> }> = [];
  let cursor: string | undefined;
  while (true) {
    const page = await bucket.list({
      prefix: `${stream}/`,
      limit: MAX_LIST_LIMIT,
      cursor,
      include: ['customMetadata'],
    });
    for (const obj of page.objects) {
      if (!isValidD1ArchiveKey(obj.key)) continue;
      const parts = obj.key.split('/');
      const cleanTicker = parts[1]!;
      const part = parts[2]!;
      if (tickersSet && !tickersSet.has(cleanTicker)) continue;
      if (!matchesDateRange(stream, part, fromDate, toDate)) continue;
      out.push({ key: obj.key, part, customMetadata: obj.customMetadata });
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
  out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return out;
}

function toNum(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNum(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function toNullableStr(v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const s = String(v);
  return s.length > 0 ? s : null;
}

function filterYearlyRowByDate(
  dateStr: unknown,
  fromDate: string | undefined,
  toDate: string | undefined,
): boolean {
  if (!fromDate && !toDate) return true;
  if (typeof dateStr !== 'string') return true;
  if (fromDate && dateStr < fromDate) return false;
  if (toDate && dateStr > toDate) return false;
  return true;
}

async function applyRehydratedRows(
  deps: R2RehydratorDeps,
  stream: D1ArchiveStreamName,
  rows: readonly Record<string, unknown>[],
  fromDate: string | undefined,
  toDate: string | undefined,
): Promise<number> {
  const targetDb =
    stream === 'opening_dealer_gex' || stream === 'heatmap_buckets'
      ? (deps.heatmapDb ?? deps.db)
      : deps.db;

  if (stream === 'bars_1m' || stream === 'bars_1d') {
    const filtered = rows.filter((r) => filterYearlyRowByDate(r.trade_date, fromDate, toDate));
    if (filtered.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 8; // 8 * 12 = 96 params <= 100
    for (let i = 0; i < filtered.length; i += rowsPerStmt) {
      const slice = filtered.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        const timeSec = Math.floor(toNum(r.time_sec));
        const updatedAt = Math.floor(toNum(r.updated_at, Date.now()));
        const recvTsMs = toNullableNum(r.recv_ts_ms) ?? updatedAt;
        params.push(
          String(r.symbol ?? ''),
          Math.floor(toNum(r.ktype, stream === 'bars_1m' ? 1 : 2)),
          timeSec,
          String(r.trade_date ?? ''),
          toNum(r.open),
          toNum(r.high),
          toNum(r.low),
          toNum(r.close),
          toNum(r.volume, 0),
          String(r.source ?? (stream === 'bars_1m' ? 'r2-rehydrate-1m' : 'r2-rehydrate-1d')),
          updatedAt,
          recvTsMs,
        );
      }
      stmts.push({
        sql: `INSERT INTO bars (symbol, ktype, time_sec, trade_date, open, high, low, close, volume, source, updated_at, recv_ts_ms)
              VALUES ${placeholders}
              ON CONFLICT(symbol, ktype, time_sec) DO UPDATE SET
                trade_date = excluded.trade_date,
                open = excluded.open,
                high = excluded.high,
                low = excluded.low,
                close = excluded.close,
                volume = excluded.volume,
                source = excluded.source,
                updated_at = excluded.updated_at,
                recv_ts_ms = COALESCE(excluded.recv_ts_ms, bars.recv_ts_ms)`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return filtered.length;
  }

  if (stream === 'daily_mappings') {
    const filtered = rows.filter((r) => filterYearlyRowByDate(r.trade_date, fromDate, toDate));
    if (filtered.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 10; // 10 * 9 = 90 <= 100
    for (let i = 0; i < filtered.length; i += rowsPerStmt) {
      const slice = filtered.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        params.push(
          String(r.index_symbol ?? ''),
          String(r.trade_date ?? ''),
          toNullableStr(r.future_symbol),
          toNullableStr(r.etf_symbol),
          toNullableNum(r.basis),
          toNullableNum(r.ratio),
          String(r.basis_source ?? 'carried'),
          String(r.ratio_source ?? 'carried'),
          Math.floor(toNum(r.updated_at, Date.now())),
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO daily_mappings
                (index_symbol, trade_date, future_symbol, etf_symbol, basis, ratio, basis_source, ratio_source, updated_at)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return filtered.length;
  }

  if (stream === 'atm_straddle_1m') {
    if (rows.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 6; // 6 * 14 = 84 <= 100
    for (let i = 0; i < rows.length; i += rowsPerStmt) {
      const slice = rows.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        const timeSec = Math.floor(toNum(r.time_sec));
        const updatedAt = Math.floor(toNum(r.updated_at, Date.now()));
        params.push(
          String(r.ticker ?? ''),
          timeSec,
          String(r.session_date ?? ''),
          toNum(r.strike),
          toNum(r.spot),
          toNum(r.call_price),
          toNum(r.put_price),
          toNum(r.straddle),
          toNullableNum(r.call_iv),
          toNullableNum(r.put_iv),
          String(r.source ?? 'r2-rehydrate'),
          updatedAt,
          toNullableNum(r.event_ts_ms) ?? timeSec * 1000,
          toNullableNum(r.recv_ts_ms) ?? updatedAt,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO atm_straddle_1m
                (ticker, time_sec, session_date, strike, spot, call_price, put_price, straddle, call_iv, put_iv, source, updated_at, event_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return rows.length;
  }

  if (stream === 'opening_dealer_gex') {
    const filtered = rows.filter((r) => filterYearlyRowByDate(r.session_date, fromDate, toDate));
    if (filtered.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 4; // 4 * 21 = 84 <= 100
    for (let i = 0; i < filtered.length; i += rowsPerStmt) {
      const slice = filtered.slice(i, i + rowsPerStmt);
      const placeholders = slice
        .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        const updatedAt = Math.floor(toNum(r.updated_at, Date.now()));
        params.push(
          String(r.ticker ?? ''),
          String(r.session_date ?? ''),
          toNullableStr(r.snapshot_at),
          toNullableStr(r.snapshot_time_et),
          toNullableNum(r.total_gex_usd),
          toNullableNum(r.spot_usd),
          toNullableNum(r.gamma_flip_usd),
          toNullableNum(r.king_strike_usd),
          toNullableNum(r.call_wall_strike_usd),
          toNullableNum(r.put_wall_strike_usd),
          String(r.regime ?? 'UNKNOWN'),
          String(r.source ?? 'r2-rehydrate'),
          toNullableNum(r.recv_ts_ms) ?? updatedAt,
          toNullableStr(r.close_snapshot_at),
          toNullableStr(r.close_snapshot_time_et),
          toNullableNum(r.close_total_gex_usd),
          toNullableNum(r.close_spot_usd),
          toNullableStr(r.close_regime),
          toNullableStr(r.close_source),
          toNullableNum(r.close_recv_ts_ms),
          updatedAt,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO opening_dealer_gex
                (ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd, spot_usd,
                 gamma_flip_usd, king_strike_usd, call_wall_strike_usd, put_wall_strike_usd,
                 regime, source, recv_ts_ms, close_snapshot_at, close_snapshot_time_et,
                 close_total_gex_usd, close_spot_usd, close_regime, close_source, close_recv_ts_ms, updated_at)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return filtered.length;
  }

  if (stream === 'key_levels') {
    const filtered = rows.filter((r) => filterYearlyRowByDate(r.trade_date, fromDate, toDate));
    if (filtered.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 11; // 11 * 8 = 88 <= 100
    for (let i = 0; i < filtered.length; i += rowsPerStmt) {
      const slice = filtered.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        params.push(
          String(r.symbol ?? 'US..SPX'),
          String(r.trade_date ?? ''),
          toNum(r.price),
          String(r.role ?? ''),
          toNullableStr(r.strength),
          String(r.direction ?? 'NEUTRAL'),
          String(r.kind ?? 'level'),
          Math.floor(toNum(r.updated_at, Date.now())),
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO key_levels
                (symbol, trade_date, price, role, strength, direction, kind, updated_at)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return filtered.length;
  }

  if (stream === 'heatmap_buckets') {
    if (rows.length === 0) return 0;
    const encoded = await Promise.all(
      rows.map(async (r) => {
        const rawCells = Array.isArray(r.cells) ? (r.cells as HeatmapCellRecord[]) : [];
        const packed = await encodeHeatmapPayload(rawCells);
        return { r, packed };
      }),
    );
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 7; // 7 * 14 = 98 <= 100
    for (let i = 0; i < encoded.length; i += rowsPerStmt) {
      const slice = encoded.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const { r, packed } of slice) {
        const timeSec = Math.floor(toNum(r.time_sec));
        const updatedAt = Math.floor(toNum(r.updated_at, Date.now()));
        params.push(
          String(r.ticker ?? ''),
          Math.floor(toNum(r.interval_sec, 300)),
          timeSec,
          String(r.session_date ?? ''),
          String(r.expiration ?? ''),
          Math.floor(toNum(r.dte_td, 0)),
          toNullableNum(r.spot_usd),
          packed.cellCount,
          packed.codec,
          packed.payload,
          String(r.source ?? 'r2-rehydrate'),
          updatedAt,
          toNullableNum(r.published_ts_ms) ?? toNullableNum(r.event_ts_ms),
          toNullableNum(r.recv_ts_ms) ?? updatedAt,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO heatmap_buckets
                (ticker, interval_sec, time_sec, session_date, expiration, dte_td, spot_usd,
                 cell_count, codec, payload, source, updated_at, published_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return rows.length;
  }

  if (stream === 'skewbot_points') {
    if (rows.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 12; // 12 * 8 = 96 <= 100
    for (let i = 0; i < rows.length; i += rowsPerStmt) {
      const slice = rows.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        const timeSec = Math.floor(toNum(r.time_sec));
        const updatedAt = Math.floor(toNum(r.updated_at, Date.now()));
        const payloadJson =
          typeof r.payload === 'string'
            ? r.payload
            : typeof r.payload_json === 'string'
              ? r.payload_json
              : JSON.stringify(r.payload ?? {});
        params.push(
          String(r.session_date ?? ''),
          String(r.front_expiry ?? ''),
          timeSec,
          toNum(r.spot),
          payloadJson,
          updatedAt,
          toNullableNum(r.event_ts_ms) ?? timeSec * 1000,
          toNullableNum(r.recv_ts_ms) ?? updatedAt,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO skewbot_points
                (session_date, front_expiry, time_sec, spot, payload_json, updated_at, event_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return rows.length;
  }

  if (stream === 'hiro_points') {
    if (rows.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 8; // 8 * 11 = 88 <= 100 D1 param limit
    for (let i = 0; i < rows.length; i += rowsPerStmt) {
      const slice = rows.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        const timeSec = Math.floor(toNum(r.time_sec));
        const updatedAt = Math.floor(toNum(r.updated_at, Date.now()));
        const payloadJson =
          typeof r.payload === 'string'
            ? r.payload
            : typeof r.payload_json === 'string'
              ? r.payload_json
              : JSON.stringify(r.payload ?? {});
        params.push(
          String(r.ticker ?? 'SPX').toUpperCase(),
          String(r.session_date ?? ''),
          timeSec,
          toNum(r.spot),
          toNum(r.hiro_all),
          toNum(r.hiro_0dte),
          payloadJson,
          String(r.source ?? 'do-flow'),
          updatedAt,
          toNullableNum(r.event_ts_ms) ?? timeSec * 1000,
          toNullableNum(r.recv_ts_ms) ?? updatedAt,
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO hiro_points
                (ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, updated_at, event_ts_ms, recv_ts_ms)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return rows.length;
  }

  if (stream === 'instruments') {
    if (rows.length === 0) return 0;
    const stmts: Array<{ sql: string; params: unknown[] }> = [];
    const rowsPerStmt = 12; // 12 * 7 = 84 <= 100
    for (let i = 0; i < rows.length; i += rowsPerStmt) {
      const slice = rows.slice(i, i + rowsPerStmt);
      const placeholders = slice.map(() => '(?, ?, ?, ?, ?, ?, ?)').join(', ');
      const params: unknown[] = [];
      for (const r of slice) {
        params.push(
          String(r.symbol ?? ''),
          String(r.name ?? r.symbol ?? ''),
          String(r.asset_class ?? 'stock'),
          toNullableStr(r.underlying),
          Math.floor(toNum(r.extended_time, 0)),
          toNum(r.tick_size, 0.01),
          Math.floor(toNum(r.created_at, Date.now())),
        );
      }
      stmts.push({
        sql: `INSERT OR REPLACE INTO instruments
                (symbol, name, asset_class, underlying, extended_time, tick_size, created_at)
              VALUES ${placeholders}`,
        params,
      });
    }
    await execBatchStatements(targetDb, stmts);
    return rows.length;
  }

  return 0;
}

/**
 * Losslessly restores D1 / SQLite tables from deterministic R2 archive partitions,
 * verifying SHA-256 digests when present before mutating target storage.
 */
export async function rehydrateD1FromR2(
  deps: R2RehydratorDeps,
  opts?: RehydrateFromR2Options,
): Promise<RehydrateFromR2Result> {
  const targetStreams: D1ArchiveStreamName[] =
    opts?.streams && opts.streams.length > 0 ? Array.from(new Set(opts.streams)) : [...D1_ARCHIVE_STREAMS];
  const tickersSet =
    opts?.tickers && opts.tickers.length > 0
      ? new Set(opts.tickers.map((t) => sanitizeArchiveTicker(t)))
      : null;
  const verifySha256 = opts?.verifySha256 !== false;
  const dryRun = opts?.dryRun === true;
  const maxPartitions = Math.max(
    1,
    Math.min(5000, Math.floor(opts?.maxPartitions ?? DEFAULT_REHYDRATE_MAX_PARTITIONS)),
  );

  const streamsSummary = {} as Record<D1ArchiveStreamName, RehydrateStreamSummary>;
  for (const s of D1_ARCHIVE_STREAMS) {
    streamsSummary[s] = { stream: s, objectsProcessed: 0, rowsRestored: 0, verifiedSha256Count: 0, keys: [] };
  }

  let objectsProcessed = 0;
  let rowsRestored = 0;
  let verifiedSha256Count = 0;
  let truncated = false;

  for (const stream of targetStreams) {
    if (objectsProcessed >= maxPartitions) {
      truncated = true;
      break;
    }
    const objects = await listValidD1Objects(
      deps.bucket,
      stream,
      stream === 'instruments' ? null : tickersSet,
      opts?.fromDate,
      opts?.toDate,
    );
    for (const item of objects) {
      if (objectsProcessed >= maxPartitions) {
        truncated = true;
        break;
      }
      const obj = await deps.bucket.get(item.key);
      if (!obj) continue;
      const ab = await obj.arrayBuffer();
      const plainText = await gunzipUtf8(new Uint8Array(ab));
      const expectedSha = obj.customMetadata?.sha256 || item.customMetadata?.sha256 || '';
      if (verifySha256 && expectedSha) {
        const actualSha = await sha256Hex(textEncoder.encode(plainText));
        if (actualSha !== expectedSha) {
          throw new Error(
            `R2 SHA-256 mismatch for ${item.key}: expected=${expectedSha} actual=${actualSha}`,
          );
        }
        verifiedSha256Count += 1;
        streamsSummary[stream].verifiedSha256Count += 1;
      }

      const parsedRows: Record<string, unknown>[] = [];
      const lines = plainText.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const raw = lines[i]!.trim();
        if (!raw) continue;
        parsedRows.push(JSON.parse(raw) as Record<string, unknown>);
      }

      const restoredCount = dryRun
        ? parsedRows.length
        : await applyRehydratedRows(deps, stream, parsedRows, opts?.fromDate, opts?.toDate);
      objectsProcessed += 1;
      rowsRestored += restoredCount;
      streamsSummary[stream].objectsProcessed += 1;
      streamsSummary[stream].rowsRestored += restoredCount;
      streamsSummary[stream].keys.push(item.key);
    }
  }

  return {
    ok: true,
    dryRun,
    verifySha256,
    objectsProcessed,
    rowsRestored,
    verifiedSha256Count,
    truncated,
    streams: streamsSummary,
  };
}

interface PartitionCountRow {
  raw_sym: string;
  part: string;
  cnt: number;
}

async function queryD1PartitionCounts(
  deps: R2RehydratorDeps,
  stream: D1ArchiveStreamName,
  openMinuteCutoffSec: number,
  fromDate: string | undefined,
  toDate: string | undefined,
): Promise<Map<string, { part: string; count: number }>> {
  const db =
    stream === 'opening_dealer_gex' || stream === 'heatmap_buckets'
      ? (deps.heatmapDb ?? deps.db)
      : deps.db;

  let rows: PartitionCountRow[];
  if (stream === 'bars_1m') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT symbol AS raw_sym, trade_date AS part, COUNT(*) AS cnt
       FROM bars
       WHERE ktype = 1 AND source NOT LIKE '%-partial' AND time_sec < ?
       GROUP BY symbol, trade_date`,
      [openMinuteCutoffSec],
    );
  } else if (stream === 'bars_1d') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT symbol AS raw_sym, substr(trade_date, 1, 4) AS part, COUNT(*) AS cnt
       FROM bars
       WHERE ktype = 2
       GROUP BY symbol, substr(trade_date, 1, 4)`,
    );
  } else if (stream === 'daily_mappings') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT index_symbol AS raw_sym, substr(trade_date, 1, 4) AS part, COUNT(*) AS cnt
       FROM daily_mappings
       GROUP BY index_symbol, substr(trade_date, 1, 4)`,
    );
  } else if (stream === 'atm_straddle_1m') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT ticker AS raw_sym, session_date AS part, COUNT(*) AS cnt
       FROM atm_straddle_1m
       GROUP BY ticker, session_date`,
    );
  } else if (stream === 'opening_dealer_gex') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT ticker AS raw_sym, substr(session_date, 1, 4) AS part, COUNT(*) AS cnt
       FROM opening_dealer_gex
       GROUP BY ticker, substr(session_date, 1, 4)`,
    );
  } else if (stream === 'key_levels') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT symbol AS raw_sym, substr(trade_date, 1, 4) AS part, COUNT(*) AS cnt
       FROM key_levels
       GROUP BY symbol, substr(trade_date, 1, 4)`,
    );
  } else if (stream === 'heatmap_buckets') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT ticker AS raw_sym, session_date AS part, COUNT(*) AS cnt
       FROM heatmap_buckets
       GROUP BY ticker, session_date`,
    );
  } else if (stream === 'skewbot_points') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT 'SPX' AS raw_sym, session_date AS part, COUNT(*) AS cnt
       FROM skewbot_points
       GROUP BY session_date`,
    );
  } else if (stream === 'hiro_points') {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT ticker AS raw_sym, session_date AS part, COUNT(*) AS cnt
       FROM hiro_points
       GROUP BY ticker, session_date`,
    );
  } else {
    rows = await queryAll<PartitionCountRow>(
      db,
      `SELECT 'ALL' AS raw_sym, 'snapshot' AS part, COUNT(*) AS cnt FROM instruments`,
    );
  }

  const map = new Map<string, { part: string; count: number }>();
  for (const r of rows) {
    const cnt = Number(r.cnt);
    if (cnt <= 0) continue;
    if (!matchesDateRange(stream, r.part, fromDate, toDate)) continue;
    const key = buildD1ArchiveKey(stream, r.raw_sym, r.part);
    map.set(key, { part: r.part, count: cnt });
  }
  return map;
}

/**
 * Reconciles partition counts, SHA-256 presence, and historical finalization markers between D1/SQLite
 * and R2 across all 9 ground-truth streams.
 */
export async function reconcileD1WithR2(
  deps: R2RehydratorDeps,
  opts?: ReconcileOptions,
): Promise<ReconcileResult> {
  const nowMs = typeof opts?.nowMs === 'number' && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const etClock = getEtClockSnapshot(nowMs);
  const openMinuteCutoffSec = Math.floor(nowMs / 60_000) * 60;
  const targetStreams: D1ArchiveStreamName[] =
    opts?.streams && opts.streams.length > 0 ? Array.from(new Set(opts.streams)) : [...D1_ARCHIVE_STREAMS];

  const byStream = {} as Record<D1ArchiveStreamName, ReconcileStreamReport>;
  for (const s of D1_ARCHIVE_STREAMS) {
    byStream[s] = {
      stream: s,
      d1Partitions: 0,
      r2Objects: 0,
      matchedPartitions: 0,
      mismatchedPartitions: 0,
      missingInR2: 0,
      extraInR2: 0,
      unfinalizedHistorical: 0,
      missingSha256: 0,
    };
  }

  const samples: ReconcileDiffSample[] = [];
  const pushSample = (sample: ReconcileDiffSample) => {
    if (samples.length < 30) samples.push(sample);
  };

  let totalD1Partitions = 0;
  let totalR2Objects = 0;
  let matchedPartitions = 0;
  let mismatchedPartitions = 0;
  let missingInR2 = 0;
  let extraInR2 = 0;
  let unfinalizedHistorical = 0;
  let missingSha256 = 0;

  for (const stream of targetStreams) {
    const [d1Map, r2List] = await Promise.all([
      queryD1PartitionCounts(deps, stream, openMinuteCutoffSec, opts?.fromDate, opts?.toDate),
      listValidD1Objects(deps.bucket, stream, null, opts?.fromDate, opts?.toDate),
    ]);

    // Backfill customMetadata via HEAD when list() omits metadata (e.g., S3 ListObjectsV2)
    const missingMeta = r2List.filter((item) => !item.customMetadata);
    if (missingMeta.length > 0 && typeof deps.bucket.head === 'function') {
      const headConcurrency = 8;
      for (let i = 0; i < missingMeta.length; i += headConcurrency) {
        const chunk = missingMeta.slice(i, i + headConcurrency);
        const heads = await Promise.all(
          chunk.map((item) => deps.bucket.head!(item.key).catch(() => null)),
        );
        for (let j = 0; j < chunk.length; j++) {
          if (heads[j]?.customMetadata) {
            chunk[j]!.customMetadata = heads[j]!.customMetadata;
          }
        }
      }
    }

    const r2Map = new Map<string, { part: string; customMetadata?: Record<string, string> }>();
    for (const obj of r2List) {
      r2Map.set(obj.key, { part: obj.part, customMetadata: obj.customMetadata });
    }

    const rep = byStream[stream];
    rep.d1Partitions = d1Map.size;
    rep.r2Objects = r2Map.size;
    totalD1Partitions += d1Map.size;
    totalR2Objects += r2Map.size;

    for (const [key, d1Info] of d1Map.entries()) {
      const r2Info = r2Map.get(key);
      if (!r2Info) {
        rep.missingInR2 += 1;
        missingInR2 += 1;
        pushSample({ stream, key, d1Count: d1Info.count, r2Count: null, reason: 'missing_in_r2' });
        continue;
      }

      const meta = r2Info.customMetadata ?? {};
      const r2Count = meta.count !== undefined ? Number(meta.count) : NaN;
      if (!Number.isFinite(r2Count) || r2Count !== d1Info.count) {
        rep.mismatchedPartitions += 1;
        mismatchedPartitions += 1;
        pushSample({
          stream,
          key,
          d1Count: d1Info.count,
          r2Count: Number.isFinite(r2Count) ? r2Count : null,
          reason: 'mismatch',
        });
      } else {
        rep.matchedPartitions += 1;
        matchedPartitions += 1;
      }

      if (!meta.sha256) {
        rep.missingSha256 += 1;
        missingSha256 += 1;
        pushSample({ stream, key, d1Count: d1Info.count, r2Count: Number.isFinite(r2Count) ? r2Count : null, reason: 'missing_sha256' });
      }
      if (isPartitionFinalized(stream, d1Info.part, etClock) && meta.finalized !== 'true') {
        rep.unfinalizedHistorical += 1;
        unfinalizedHistorical += 1;
        pushSample({
          stream,
          key,
          d1Count: d1Info.count,
          r2Count: Number.isFinite(r2Count) ? r2Count : null,
          reason: 'unfinalized_historical',
        });
      }
    }

    for (const [key, r2Info] of r2Map.entries()) {
      if (!d1Map.has(key)) {
        rep.extraInR2 += 1;
        extraInR2 += 1;
        const r2Count = r2Info.customMetadata?.count !== undefined ? Number(r2Info.customMetadata.count) : null;
        pushSample({
          stream,
          key,
          d1Count: 0,
          r2Count: r2Count !== null && Number.isFinite(r2Count) ? r2Count : null,
          reason: 'extra_in_r2',
        });
      }
    }
  }

  const result: ReconcileResult = {
    ok:
      mismatchedPartitions === 0 &&
      missingInR2 === 0 &&
      missingSha256 === 0 &&
      unfinalizedHistorical === 0,
    checkedAtMs: Math.floor(nowMs),
    etDate: etClock.dateStr,
    totalD1Partitions,
    totalR2Objects,
    matchedPartitions,
    mismatchedPartitions,
    missingInR2,
    extraInR2,
    unfinalizedHistorical,
    missingSha256,
    byStream,
    samples,
  };

  if (opts?.persistState !== false) {
    await deps.db
      .prepare('INSERT OR REPLACE INTO kv_store (key, value, updated_at) VALUES (?, ?, ?)')
      .bind(R2_RECONCILE_STATE_KV_KEY, JSON.stringify(result), Math.floor(nowMs))
      .run();
  }

  return result;
}

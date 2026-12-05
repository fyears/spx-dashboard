/**
 * Pure Web-Standards Bi-Temporal R2 Archive Writer & Ground-Truth Codec.
 * Compresses canonical NDJSON batches via Web Standard `CompressionStream('gzip')`, computes
 * SHA-256 integrity digests, and stores objects in `raw` streaming or `curated` deterministic
 * converged partitions with `event_ts_ms` & `recv_ts_ms` bounds for zero-lookahead backtesting.
 */

export interface R2ObjectHeadLike {
  key: string;
  size: number;
  uploaded?: Date;
  httpMetadata?: { contentType?: string; contentEncoding?: string };
  customMetadata?: Record<string, string>;
}

export interface R2ObjectBodyLike extends R2ObjectHeadLike {
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
}

export interface R2ListResultLike {
  objects: Array<{
    key: string;
    size: number;
    uploaded?: Date;
    customMetadata?: Record<string, string>;
  }>;
  truncated: boolean;
  cursor?: string;
}

export interface R2BucketLike {
  put(
    key: string,
    value: ArrayBuffer | Uint8Array | string | ReadableStream,
    options?: {
      httpMetadata?: { contentType?: string; contentEncoding?: string };
      customMetadata?: Record<string, string>;
    },
  ): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  head?(key: string): Promise<R2ObjectHeadLike | null>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
    include?: Array<'httpMetadata' | 'customMetadata'>;
  }): Promise<R2ListResultLike>;
  delete?(keys: string | string[]): Promise<void>;
}

const PARTITIONED_ARCHIVE_KEY_RE =
  /^(nbbo|flow|ticks|heatmap|skewbot)\/([A-Z0-9._-]{1,24})\/(\d{4}-\d{2}-\d{2})\/(\d{2})\/(nbbo|flow|ticks|heatmap|skewbot)-([A-Z0-9._-]{1,24})-\d{8}T\d{6}ET-\d+-[a-f0-9]{4,16}\.ndjson\.gz$/;

const LEGACY_ARCHIVE_KEY_RE =
  /^(nbbo|flow|ticks|heatmap|skewbot)\/(\d{4}-\d{2}-\d{2})\/(\d{2})\/(nbbo|flow|ticks|heatmap|skewbot)-\d{8}T\d{6}ET-\d+-[a-f0-9]{4,16}\.ndjson\.gz$/;

export function isValidPartitionedArchiveKey(key: string): boolean {
  const m = PARTITIONED_ARCHIVE_KEY_RE.exec(key);
  if (!m) return false;
  return m[1] === m[5] && m[2] === m[6];
}

export function isLegacyArchiveKey(key: string): boolean {
  const m = LEGACY_ARCHIVE_KEY_RE.exec(key);
  if (!m) return false;
  return m[1] === m[4];
}

export type ArchiveStreamName = 'nbbo' | 'flow' | 'ticks' | 'heatmap' | 'skewbot';

export type CuratedRawStreamName = 'nbbo' | 'flow' | 'ticks';

export const CURATED_RAW_STREAMS: readonly CuratedRawStreamName[] = ['nbbo', 'flow', 'ticks'];

export type D1ArchiveStreamName =
  | 'bars_1m'
  | 'bars_1d'
  | 'daily_mappings'
  | 'atm_straddle_1m'
  | 'opening_dealer_gex'
  | 'key_levels'
  | 'heatmap_buckets'
  | 'skewbot_points'
  | 'instruments';

export const D1_ARCHIVE_STREAMS: readonly D1ArchiveStreamName[] = [
  'bars_1m',
  'bars_1d',
  'daily_mappings',
  'atm_straddle_1m',
  'opening_dealer_gex',
  'key_levels',
  'heatmap_buckets',
  'skewbot_points',
  'instruments',
];

export type AnyArchiveStreamName = ArchiveStreamName | D1ArchiveStreamName;

export const GROUND_TRUTH_MANIFEST_KEY = '_manifests/ground-truth-latest.json';

const DAILY_D1_ARCHIVE_KEY_RE =
  /^(bars_1m|atm_straddle_1m|heatmap_buckets|skewbot_points)\/([A-Z0-9._-]{1,24})\/(\d{4}-\d{2}-\d{2})\/(bars_1m|atm_straddle_1m|heatmap_buckets|skewbot_points)-([A-Z0-9._-]{1,24})-(\d{8})\.ndjson\.gz$/;

const YEARLY_D1_ARCHIVE_KEY_RE =
  /^(bars_1d|daily_mappings|opening_dealer_gex|key_levels)\/([A-Z0-9._-]{1,24})\/(\d{4})\/(bars_1d|daily_mappings|opening_dealer_gex|key_levels)-([A-Z0-9._-]{1,24})-(\d{4})\.ndjson\.gz$/;

const SNAPSHOT_D1_ARCHIVE_KEY_RE =
  /^instruments\/([A-Z0-9._-]{1,24})\/snapshot\/instruments-([A-Z0-9._-]{1,24})-snapshot\.ndjson\.gz$/;

const CURATED_RAW_KEY_RE =
  /^curated\/(nbbo|flow|ticks)\/([A-Z0-9._-]{1,24})\/(\d{4}-\d{2}-\d{2})\/(nbbo|flow|ticks)-([A-Z0-9._-]{1,24})-(\d{8})\.ndjson\.gz$/;

const MANIFEST_DAILY_KEY_RE = /^_manifests\/daily\/\d{4}-\d{2}-\d{2}\.json$/;

export function isDailyD1ArchiveStream(stream: D1ArchiveStreamName): boolean {
  return (
    stream === 'bars_1m' ||
    stream === 'atm_straddle_1m' ||
    stream === 'heatmap_buckets' ||
    stream === 'skewbot_points'
  );
}

export function isSnapshotD1ArchiveStream(stream: D1ArchiveStreamName): boolean {
  return stream === 'instruments';
}

export function buildD1ArchiveKey(
  stream: D1ArchiveStreamName,
  ticker: string,
  partition: string,
): string {
  const cleanTicker = sanitizeArchiveTicker(ticker);
  if (isSnapshotD1ArchiveStream(stream)) {
    if (partition !== 'snapshot') {
      throw new Error(`Invalid snapshot D1 archive partition for ${stream}: ${partition}`);
    }
    return `instruments/${cleanTicker}/snapshot/instruments-${cleanTicker}-snapshot.ndjson.gz`;
  }
  if (isDailyD1ArchiveStream(stream)) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(partition)) {
      throw new Error(`Invalid daily D1 archive partition for ${stream}: ${partition}`);
    }
    const compactDate = partition.replaceAll('-', '');
    return `${stream}/${cleanTicker}/${partition}/${stream}-${cleanTicker}-${compactDate}.ndjson.gz`;
  }
  if (!/^\d{4}$/.test(partition)) {
    throw new Error(`Invalid yearly D1 archive partition for ${stream}: ${partition}`);
  }
  return `${stream}/${cleanTicker}/${partition}/${stream}-${cleanTicker}-${partition}.ndjson.gz`;
}

export function isValidD1ArchiveKey(key: string): boolean {
  const daily = DAILY_D1_ARCHIVE_KEY_RE.exec(key);
  if (daily) {
    return (
      daily[1] === daily[4] &&
      daily[2] === daily[5] &&
      daily[3]!.replaceAll('-', '') === daily[6]
    );
  }
  const yearly = YEARLY_D1_ARCHIVE_KEY_RE.exec(key);
  if (yearly) {
    return yearly[1] === yearly[4] && yearly[2] === yearly[5] && yearly[3] === yearly[6];
  }
  const snap = SNAPSHOT_D1_ARCHIVE_KEY_RE.exec(key);
  if (snap) {
    return snap[1] === snap[2];
  }
  return false;
}

export function buildCuratedRawKey(
  stream: CuratedRawStreamName,
  ticker: string,
  dateStr: string,
): string {
  const cleanTicker = sanitizeArchiveTicker(ticker);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid curated raw archive date for ${stream}: ${dateStr}`);
  }
  const compactDate = dateStr.replaceAll('-', '');
  return `curated/${stream}/${cleanTicker}/${dateStr}/${stream}-${cleanTicker}-${compactDate}.ndjson.gz`;
}

export function isValidCuratedRawKey(key: string): boolean {
  const m = CURATED_RAW_KEY_RE.exec(key);
  if (!m) return false;
  return (
    m[1] === m[4] &&
    m[2] === m[5] &&
    m[3]!.replaceAll('-', '') === m[6]
  );
}

export function isValidGroundTruthManifestKey(key: string): boolean {
  return key === GROUND_TRUTH_MANIFEST_KEY || MANIFEST_DAILY_KEY_RE.test(key);
}

export interface BiTemporalArchiveEntry {
  line: string;
  eventTsMs: number;
  recvTsMs: number;
  ticker?: string;
}

export function sanitizeArchiveTicker(raw: string | null | undefined): string {
  const clean = (raw ?? '')
    .trim()
    .toUpperCase()
    .replace(/^US\.\.?/, '')
    .replace(/[^A-Z0-9._-]/g, '_')
    .slice(0, 24);
  return clean || 'ALL';
}

const etPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function formatEtPartition(ms: number): { dateStr: string; hourStr: string; compactTs: string } {
  const parts = etPartsFmt.formatToParts(new Date(ms));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  const year = get('year');
  const month = get('month');
  const day = get('day');
  const hourRaw = Number(get('hour')) % 24;
  const hour = String(hourRaw).padStart(2, '0');
  const min = get('minute').padStart(2, '0');
  const sec = get('second').padStart(2, '0');
  return {
    dateStr: `${year}-${month}-${day}`,
    hourStr: hour,
    compactTs: `${year}${month}${day}T${hour}${min}${sec}ET`,
  };
}

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

async function readStreamChunks(readable: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Computes lowercase hex SHA-256 digest of a byte slice using Web Crypto API. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await crypto.subtle.digest('SHA-256', copy.buffer);
  const view = new Uint8Array(digest);
  let hex = '';
  for (let i = 0; i < view.byteLength; i++) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

export async function gzipUtf8(
  text: string,
): Promise<{ bytes: Uint8Array; rawBytes: number; rawBuf: Uint8Array }> {
  const raw = textEncoder.encode(text);
  if (typeof CompressionStream === 'undefined') {
    return { bytes: raw, rawBytes: raw.byteLength, rawBuf: raw };
  }
  const stream = new CompressionStream('gzip');
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  void writer.write(copy).then(() => writer.close());
  const out = await readStreamChunks(stream.readable);
  return { bytes: out, rawBytes: raw.byteLength, rawBuf: raw };
}

/** Decompresses gzipped (or plain UTF-8 fallback) bytes into a UTF-8 string. */
export async function gunzipUtf8(bytes: Uint8Array): Promise<string> {
  if (bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('DecompressionStream is unavailable in this runtime to read gzipped R2 objects');
    }
    const stream = new DecompressionStream('gzip');
    const writer = stream.writable.getWriter();
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    void writer.write(copy).then(() => writer.close());
    const plain = await readStreamChunks(stream.readable);
    return textDecoder.decode(plain);
  }
  return textDecoder.decode(bytes);
}

async function encodeBiTemporalEntries(
  entries: readonly BiTemporalArchiveEntry[],
  nowMs: number,
): Promise<{
  gz: Uint8Array;
  rawBytes: number;
  sha256: string;
  minEventTs: number;
  maxEventTs: number;
  minRecvTs: number;
  maxRecvTs: number;
}> {
  let minEventTs = Infinity;
  let maxEventTs = -Infinity;
  let minRecvTs = Infinity;
  let maxRecvTs = -Infinity;
  const lines: string[] = new Array(entries.length);

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    lines[i] = e.line;
    if (e.eventTsMs < minEventTs) minEventTs = e.eventTsMs;
    if (e.eventTsMs > maxEventTs) maxEventTs = e.eventTsMs;
    if (e.recvTsMs < minRecvTs) minRecvTs = e.recvTsMs;
    if (e.recvTsMs > maxRecvTs) maxRecvTs = e.recvTsMs;
  }

  const ndjson = `${lines.join('\n')}\n`;
  const [{ bytes: gz, rawBytes, rawBuf }] = await Promise.all([gzipUtf8(ndjson)]);
  const sha256 = await sha256Hex(rawBuf);
  return {
    gz,
    rawBytes,
    sha256,
    minEventTs: Number.isFinite(minEventTs) ? Math.floor(minEventTs) : Math.floor(nowMs),
    maxEventTs: Number.isFinite(maxEventTs) ? Math.floor(maxEventTs) : Math.floor(nowMs),
    minRecvTs: Number.isFinite(minRecvTs) ? Math.floor(minRecvTs) : Math.floor(nowMs),
    maxRecvTs: Number.isFinite(maxRecvTs) ? Math.floor(maxRecvTs) : Math.floor(nowMs),
  };
}

export interface DeterministicArchiveWriteResult {
  key: string;
  count: number;
  rawBytes: number;
  gzBytes: number;
  sha256: string;
  minEventTs: number;
  maxEventTs: number;
  minRecvTs: number;
  maxRecvTs: number;
}

async function writeCanonicalDeterministicObject(
  bucket: R2BucketLike,
  key: string,
  stream: string,
  ticker: string,
  partition: string,
  entries: readonly BiTemporalArchiveEntry[],
  opts: {
    nowMs: number;
    source: string;
    finalized: boolean;
    sourceObjects?: number;
    timestampMetaKey: 'exported_at_ms' | 'compacted_at_ms';
  },
): Promise<DeterministicArchiveWriteResult> {
  if (entries.length === 0) {
    return {
      key,
      count: 0,
      rawBytes: 0,
      gzBytes: 0,
      sha256: '',
      minEventTs: 0,
      maxEventTs: 0,
      minRecvTs: 0,
      maxRecvTs: 0,
    };
  }
  const cleanTicker = sanitizeArchiveTicker(ticker);
  const encoded = await encodeBiTemporalEntries(entries, opts.nowMs);
  const customMetadata: Record<string, string> = {
    schema_version: '2',
    layer: 'curated',
    stream,
    ticker: cleanTicker,
    partition,
    count: String(entries.length),
    raw_bytes: String(encoded.rawBytes),
    gz_bytes: String(encoded.gz.byteLength),
    sha256: encoded.sha256,
    finalized: opts.finalized ? 'true' : 'false',
    min_event_ts_ms: String(encoded.minEventTs),
    max_event_ts_ms: String(encoded.maxEventTs),
    min_recv_ts_ms: String(encoded.minRecvTs),
    max_recv_ts_ms: String(encoded.maxRecvTs),
    source: opts.source,
    [opts.timestampMetaKey]: String(Math.floor(opts.nowMs)),
  };
  if (typeof opts.sourceObjects === 'number' && Number.isFinite(opts.sourceObjects)) {
    customMetadata.source_objects = String(Math.max(0, Math.floor(opts.sourceObjects)));
  }

  await bucket.put(key, encoded.gz, {
    httpMetadata: {
      contentType: 'application/x-ndjson',
      contentEncoding: typeof CompressionStream !== 'undefined' ? 'gzip' : 'identity',
    },
    customMetadata,
  });

  return {
    key,
    count: entries.length,
    rawBytes: encoded.rawBytes,
    gzBytes: encoded.gz.byteLength,
    sha256: encoded.sha256,
    minEventTs: encoded.minEventTs,
    maxEventTs: encoded.maxEventTs,
    minRecvTs: encoded.minRecvTs,
    maxRecvTs: encoded.maxRecvTs,
  };
}

export async function writeArchiveBatch(
  bucket: R2BucketLike,
  stream: ArchiveStreamName,
  entries: readonly BiTemporalArchiveEntry[],
  nowMs = Date.now(),
  ticker?: string,
): Promise<{ key: string; count: number; rawBytes: number; gzBytes: number }> {
  if (entries.length === 0) {
    return { key: '', count: 0, rawBytes: 0, gzBytes: 0 };
  }

  const cleanTicker = sanitizeArchiveTicker(ticker ?? entries[0]?.ticker);
  const encoded = await encodeBiTemporalEntries(entries, nowMs);
  const { dateStr, hourStr, compactTs } = formatEtPartition(encoded.minRecvTs);
  const randBytes = new Uint8Array(3);
  crypto.getRandomValues(randBytes);
  const randHex = Array.from(randBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const key = `${stream}/${cleanTicker}/${dateStr}/${hourStr}/${stream}-${cleanTicker}-${compactTs}-${String(entries.length)}-${randHex}.ndjson.gz`;

  await bucket.put(key, encoded.gz, {
    httpMetadata: {
      contentType: 'application/x-ndjson',
      contentEncoding: typeof CompressionStream !== 'undefined' ? 'gzip' : 'identity',
    },
    customMetadata: {
      schema_version: '2',
      layer: 'raw',
      stream,
      ticker: cleanTicker,
      count: String(entries.length),
      raw_bytes: String(encoded.rawBytes),
      gz_bytes: String(encoded.gz.byteLength),
      sha256: encoded.sha256,
      min_event_ts_ms: String(encoded.minEventTs),
      max_event_ts_ms: String(encoded.maxEventTs),
      min_recv_ts_ms: String(encoded.minRecvTs),
      max_recv_ts_ms: String(encoded.maxRecvTs),
    },
  });

  return {
    key,
    count: entries.length,
    rawBytes: encoded.rawBytes,
    gzBytes: encoded.gz.byteLength,
  };
}

/** Writes a deterministic D1 table partition as a gzipped NDJSON object in R2 with SHA-256 & bi-temporal metadata. */
export async function writeDeterministicArchiveBatch(
  bucket: R2BucketLike,
  stream: D1ArchiveStreamName,
  ticker: string,
  partition: string,
  entries: readonly BiTemporalArchiveEntry[],
  opts?: { nowMs?: number; source?: string; finalized?: boolean },
): Promise<DeterministicArchiveWriteResult> {
  const key = buildD1ArchiveKey(stream, ticker, partition);
  return writeCanonicalDeterministicObject(bucket, key, stream, ticker, partition, entries, {
    nowMs: opts?.nowMs ?? Date.now(),
    source: opts?.source ?? 'd1-hourly-archive',
    finalized: opts?.finalized ?? false,
    timestampMetaKey: 'exported_at_ms',
  });
}

/** Writes a deduplicated, sorted daily converged curated object for a raw streaming stream (`nbbo`/`flow`/`ticks`). */
export async function writeCuratedRawBatch(
  bucket: R2BucketLike,
  stream: CuratedRawStreamName,
  ticker: string,
  dateStr: string,
  entries: readonly BiTemporalArchiveEntry[],
  opts?: { nowMs?: number; source?: string; finalized?: boolean; sourceObjects?: number },
): Promise<DeterministicArchiveWriteResult> {
  const key = buildCuratedRawKey(stream, ticker, dateStr);
  return writeCanonicalDeterministicObject(bucket, key, stream, ticker, dateStr, entries, {
    nowMs: opts?.nowMs ?? Date.now(),
    source: opts?.source ?? 'r2-raw-compactor',
    finalized: opts?.finalized ?? false,
    sourceObjects: opts?.sourceObjects,
    timestampMetaKey: 'compacted_at_ms',
  });
}

export async function writePartitionedArchiveBatch(
  bucket: R2BucketLike,
  stream: ArchiveStreamName,
  entries: readonly BiTemporalArchiveEntry[],
  nowMs = Date.now(),
): Promise<{ puts: number; count: number; rawBytes: number; gzBytes: number; keys: string[] }> {
  if (entries.length === 0) {
    return { puts: 0, count: 0, rawBytes: 0, gzBytes: 0, keys: [] };
  }

  const byTicker = new Map<string, BiTemporalArchiveEntry[]>();
  for (const e of entries) {
    const tk = sanitizeArchiveTicker(e.ticker);
    let bucketArr = byTicker.get(tk);
    if (!bucketArr) {
      bucketArr = [];
      byTicker.set(tk, bucketArr);
    }
    bucketArr.push(e);
  }

  const groups = Array.from(byTicker.entries());
  let puts = 0;
  let count = 0;
  let rawBytes = 0;
  let gzBytes = 0;
  const keys: string[] = [];

  const concurrency = 4;
  for (let i = 0; i < groups.length; i += concurrency) {
    const slice = groups.slice(i, i + concurrency);
    const results = await Promise.all(
      slice.map(([tk, group]) => writeArchiveBatch(bucket, stream, group, nowMs, tk)),
    );
    for (const res of results) {
      if (res.count > 0) {
        puts += 1;
        count += res.count;
        rawBytes += res.rawBytes;
        gzBytes += res.gzBytes;
        keys.push(res.key);
      }
    }
  }

  return { puts, count, rawBytes, gzBytes, keys };
}

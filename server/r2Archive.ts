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
  | 'hiro_points'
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
  'hiro_points',
  'instruments',
];

export type AnyArchiveStreamName = ArchiveStreamName | D1ArchiveStreamName;

export const GROUND_TRUTH_MANIFEST_KEY = '_manifests/ground-truth-latest.json';

const DAILY_D1_ARCHIVE_KEY_RE =
  /^(bars_1m|atm_straddle_1m|heatmap_buckets|skewbot_points|hiro_points)\/([A-Z0-9._-]{1,24})\/(\d{4}-\d{2}-\d{2})\/(bars_1m|atm_straddle_1m|heatmap_buckets|skewbot_points|hiro_points)-([A-Z0-9._-]{1,24})-(\d{8})\.ndjson\.gz$/;

const YEARLY_D1_ARCHIVE_KEY_RE =
  /^(bars_1d|daily_mappings|opening_dealer_gex|key_levels)\/([A-Z0-9._-]{1,24})\/(\d{4})\/(bars_1d|daily_mappings|opening_dealer_gex|key_levels)-([A-Z0-9._-]{1,24})-(\d{4})\.ndjson\.gz$/;

const SNAPSHOT_D1_ARCHIVE_KEY_RE =
  /^instruments\/([A-Z0-9._-]{1,24})\/snapshot\/instruments-([A-Z0-9._-]{1,24})-snapshot\.ndjson\.gz$/;

const CURATED_RAW_KEY_RE =
  /^curated\/(nbbo|flow|ticks)\/([A-Z0-9._-]{1,24})\/(\d{4}-\d{2}-\d{2})\/(\d{2})\/(nbbo|flow|ticks)-([A-Z0-9._-]{1,24})-(\d{8})T(\d{2})\.ndjson\.gz$/;

const MANIFEST_DAILY_KEY_RE = /^_manifests\/daily\/\d{4}-\d{2}-\d{2}\.json$/;

export function isDailyD1ArchiveStream(stream: D1ArchiveStreamName): boolean {
  return (
    stream === 'bars_1m' ||
    stream === 'atm_straddle_1m' ||
    stream === 'heatmap_buckets' ||
    stream === 'skewbot_points' ||
    stream === 'hiro_points'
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
  hourStr: string,
): string {
  const cleanTicker = sanitizeArchiveTicker(ticker);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateStr)) {
    throw new Error(`Invalid curated raw archive date for ${stream}: ${dateStr}`);
  }
  if (!/^(?:[01]\d|2[0-3])$/.test(hourStr)) {
    throw new Error(`Invalid curated raw archive hour for ${stream}: ${hourStr}`);
  }
  const compactDate = dateStr.replaceAll('-', '');
  return `curated/${stream}/${cleanTicker}/${dateStr}/${hourStr}/${stream}-${cleanTicker}-${compactDate}T${hourStr}.ndjson.gz`;
}

export function isValidCuratedRawKey(key: string): boolean {
  const m = CURATED_RAW_KEY_RE.exec(key);
  if (!m) return false;
  const hourNum = Number(m[4]);
  return (
    hourNum >= 0 &&
    hourNum <= 23 &&
    m[1] === m[5] &&
    m[2] === m[6] &&
    m[3]!.replaceAll('-', '') === m[7] &&
    m[4] === m[8]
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

function toArrayBufferView(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

const SHA256_INIT = new Int32Array([
  0x6a09e667 | 0,
  0xbb67ae85 | 0,
  0x3c6ef372 | 0,
  0xa54ff53a | 0,
  0x510e527f | 0,
  0x9b05688c | 0,
  0x1f83d9ab | 0,
  0x5be0cd19 | 0,
]);

const SHA256_K = new Int32Array([
  0x428a2f98 | 0, 0x71374491 | 0, 0xb5c0fbcf | 0, 0xe9b5dba5 | 0,
  0x3956c25b | 0, 0x59f111f1 | 0, 0x923f82a4 | 0, 0xab1c5ed5 | 0,
  0xd807aa98 | 0, 0x12835b01 | 0, 0x243185be | 0, 0x550c7dc3 | 0,
  0x72be5d74 | 0, 0x80deb1fe | 0, 0x9bdc06a7 | 0, 0xc19bf174 | 0,
  0xe49b69c1 | 0, 0xefbe4786 | 0, 0x0fc19dc6 | 0, 0x240ca1cc | 0,
  0x2de92c6f | 0, 0x4a7484aa | 0, 0x5cb0a9dc | 0, 0x76f988da | 0,
  0x983e5152 | 0, 0xa831c66d | 0, 0xb00327c8 | 0, 0xbf597fc7 | 0,
  0xc6e00bf3 | 0, 0xd5a79147 | 0, 0x06ca6351 | 0, 0x14292967 | 0,
  0x27b70a85 | 0, 0x2e1b2138 | 0, 0x4d2c6dfc | 0, 0x53380d13 | 0,
  0x650a7354 | 0, 0x766a0abb | 0, 0x81c2c92e | 0, 0x92722c85 | 0,
  0xa2bfe8a1 | 0, 0xa81a664b | 0, 0xc24b8b70 | 0, 0xc76c51a3 | 0,
  0xd192e819 | 0, 0xd6990624 | 0, 0xf40e3585 | 0, 0x106aa070 | 0,
  0x19a4c116 | 0, 0x1e376c08 | 0, 0x2748774c | 0, 0x34b0bcb5 | 0,
  0x391c0cb3 | 0, 0x4ed8aa4a | 0, 0x5b9cca4f | 0, 0x682e6ff3 | 0,
  0x748f82ee | 0, 0x78a5636f | 0, 0x84c87814 | 0, 0x8cc70208 | 0,
  0x90befffa | 0, 0xa4506ceb | 0, 0xbef9a3f7 | 0, 0xc67178f2 | 0,
]);

function compressSha256Block(
  state: Int32Array,
  w: Int32Array,
  buf: Uint8Array,
  offset: number,
): void {
  for (let i = 0; i < 16; i++) {
    const j = offset + i * 4;
    w[i] = (buf[j]! << 24) | (buf[j + 1]! << 16) | (buf[j + 2]! << 8) | buf[j + 3]!;
  }
  for (let i = 16; i < 64; i++) {
    const w15 = w[i - 15]!;
    const w2 = w[i - 2]!;
    const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
    const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
    w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) | 0;
  }

  let a = state[0]!;
  let b = state[1]!;
  let c = state[2]!;
  let d = state[3]!;
  let e = state[4]!;
  let f = state[5]!;
  let g = state[6]!;
  let h = state[7]!;

  for (let i = 0; i < 64; i++) {
    const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const ch = (e & f) ^ (~e & g);
    const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) | 0;
    const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const maj = (a & b) ^ (a & c) ^ (b & c);
    const temp2 = (S0 + maj) | 0;
    h = g;
    g = f;
    f = e;
    e = (d + temp1) | 0;
    d = c;
    c = b;
    b = a;
    a = (temp1 + temp2) | 0;
  }

  state[0] = (state[0]! + a) | 0;
  state[1] = (state[1]! + b) | 0;
  state[2] = (state[2]! + c) | 0;
  state[3] = (state[3]! + d) | 0;
  state[4] = (state[4]! + e) | 0;
  state[5] = (state[5]! + f) | 0;
  state[6] = (state[6]! + g) | 0;
  state[7] = (state[7]! + h) | 0;
}

/**
 * Pure Web-Standards incremental FIPS 180-4 SHA-256 hasher so streaming gzip pipelines can
 * digest arbitrarily large payloads chunk-by-chunk without buffering the full uncompressed byte array.
 */
export class StreamingSha256 {
  private readonly state = new Int32Array(SHA256_INIT);
  private readonly block = new Uint8Array(64);
  private readonly w = new Int32Array(64);
  private blockLen = 0;
  private totalBytes = 0;

  update(chunk: Uint8Array): this {
    if (chunk.byteLength === 0) return this;
    this.totalBytes += chunk.byteLength;
    let offset = 0;

    if (this.blockLen > 0) {
      const need = 64 - this.blockLen;
      if (chunk.byteLength < need) {
        this.block.set(chunk, this.blockLen);
        this.blockLen += chunk.byteLength;
        return this;
      }
      this.block.set(chunk.subarray(0, need), this.blockLen);
      compressSha256Block(this.state, this.w, this.block, 0);
      this.blockLen = 0;
      offset = need;
    }

    while (offset + 64 <= chunk.byteLength) {
      compressSha256Block(this.state, this.w, chunk, offset);
      offset += 64;
    }

    if (offset < chunk.byteLength) {
      const rem = chunk.subarray(offset);
      this.block.set(rem, 0);
      this.blockLen = rem.byteLength;
    }

    return this;
  }

  digestHex(): string {
    const stateCopy = new Int32Array(this.state);
    const wCopy = new Int32Array(64);
    const remLen = this.blockLen;
    const totalLen = remLen + 1 > 56 ? 128 : 64;
    const tail = new Uint8Array(totalLen);
    if (remLen > 0) {
      tail.set(this.block.subarray(0, remLen), 0);
    }
    tail[remLen] = 0x80;

    const bitHi = Math.floor(this.totalBytes / 0x20000000);
    const bitLo = ((this.totalBytes & 0x1fffffff) << 3) >>> 0;
    const lenOff = totalLen - 8;
    tail[lenOff] = (bitHi >>> 24) & 0xff;
    tail[lenOff + 1] = (bitHi >>> 16) & 0xff;
    tail[lenOff + 2] = (bitHi >>> 8) & 0xff;
    tail[lenOff + 3] = bitHi & 0xff;
    tail[lenOff + 4] = (bitLo >>> 24) & 0xff;
    tail[lenOff + 5] = (bitLo >>> 16) & 0xff;
    tail[lenOff + 6] = (bitLo >>> 8) & 0xff;
    tail[lenOff + 7] = bitLo & 0xff;

    for (let off = 0; off < totalLen; off += 64) {
      compressSha256Block(stateCopy, wCopy, tail, off);
    }

    let hex = '';
    for (let i = 0; i < 8; i++) {
      hex += (stateCopy[i]! >>> 0).toString(16).padStart(8, '0');
    }
    return hex;
  }
}

export interface StreamingGzipSha256Writer {
  writeText(text: string): Promise<void>;
  finish(): Promise<{ gz: Uint8Array; rawBytes: number; sha256: string }>;
}

/**
 * Streams UTF-8 text chunks simultaneously through `CompressionStream('gzip')` and
 * `StreamingSha256` without allocating the full uncompressed NDJSON buffer in memory.
 */
export function createStreamingGzipSha256Writer(): StreamingGzipSha256Writer {
  const sha = new StreamingSha256();
  let rawBytes = 0;
  let finished = false;

  if (typeof CompressionStream === 'undefined') {
    const chunks: Uint8Array[] = [];
    return {
      async writeText(text: string): Promise<void> {
        if (finished || text.length === 0) return;
        const chunk = textEncoder.encode(text);
        rawBytes += chunk.byteLength;
        sha.update(chunk);
        chunks.push(chunk);
      },
      async finish(): Promise<{ gz: Uint8Array; rawBytes: number; sha256: string }> {
        finished = true;
        const gz = new Uint8Array(rawBytes);
        let offset = 0;
        for (const c of chunks) {
          gz.set(c, offset);
          offset += c.byteLength;
        }
        return { gz, rawBytes, sha256: sha.digestHex() };
      },
    };
  }

  const cs = new CompressionStream('gzip');
  const writer = cs.writable.getWriter();
  const readPromise = readStreamChunks(cs.readable);

  return {
    async writeText(text: string): Promise<void> {
      if (finished || text.length === 0) return;
      const chunk = textEncoder.encode(text);
      rawBytes += chunk.byteLength;
      sha.update(chunk);
      await writer.write(toArrayBufferView(chunk));
    },
    async finish(): Promise<{ gz: Uint8Array; rawBytes: number; sha256: string }> {
      finished = true;
      try {
        await writer.close();
      } catch (err) {
        try {
          await writer.abort(err);
        } catch {
          // ignore secondary abort error
        }
        throw err;
      }
      const gz = await readPromise;
      return { gz, rawBytes, sha256: sha.digestHex() };
    },
  };
}

/** Computes lowercase hex SHA-256 digest of a byte slice using Web Crypto API. */
export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', toArrayBufferView(bytes));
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
  const readPromise = readStreamChunks(stream.readable);
  const writePromise = (async () => {
    try {
      await writer.write(toArrayBufferView(raw));
      await writer.close();
    } catch (err) {
      try {
        await writer.abort(err);
      } catch {
        // ignore secondary abort error
      }
      throw err;
    }
  })();
  const [out] = await Promise.all([readPromise, writePromise]);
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
    const readPromise = readStreamChunks(stream.readable);
    const writePromise = (async () => {
      try {
        await writer.write(toArrayBufferView(bytes));
        await writer.close();
      } catch (err) {
        try {
          await writer.abort(err);
        } catch {
          // ignore secondary abort error
        }
        throw err;
      }
    })();
    const [plain] = await Promise.all([readPromise, writePromise]);
    return textDecoder.decode(plain);
  }
  return textDecoder.decode(bytes);
}

const STREAM_CHUNK_BYTES = 64 * 1024;

function uint8ArrayToChunkedStream(bytes: Uint8Array): ReadableStream<Uint8Array<ArrayBuffer>> {
  let offset = 0;
  return new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(offset + STREAM_CHUNK_BYTES, bytes.byteLength);
      const slice = bytes.subarray(offset, end);
      offset = end;
      controller.enqueue(toArrayBufferView(slice));
    },
  });
}

/**
 * Streams a gzipped or plain-UTF8 R2 object line-by-line via `DecompressionStream('gzip')`
 * without buffering the full decompressed shard string or splitting the entire file in memory.
 */
export async function forEachGunzipLine(
  obj: R2ObjectBodyLike,
  onLine: (line: string) => void,
): Promise<number> {
  const sourceStream: ReadableStream<Uint8Array> = obj.body
    ? obj.body
    : uint8ArrayToChunkedStream(new Uint8Array(await obj.arrayBuffer()));

  const srcReader = sourceStream.getReader();
  const headerChunks: Uint8Array[] = [];
  let headerBytes = 0;
  const firstTwo = new Uint8Array(2);

  try {
    while (headerBytes < 2) {
      const { value, done } = await srcReader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      headerChunks.push(value);
      for (let i = 0; i < value.byteLength && headerBytes < 2; i++) {
        firstTwo[headerBytes++] = value[i]!;
      }
    }
  } catch (err) {
    try {
      await srcReader.cancel(err);
    } catch {
      // ignore cancel error
    }
    throw err;
  }

  if (headerBytes === 0) {
    srcReader.releaseLock();
    return 0;
  }

  const isGzip = headerBytes >= 2 && firstTwo[0] === 0x1f && firstTwo[1] === 0x8b;
  if (isGzip && typeof DecompressionStream === 'undefined') {
    try {
      await srcReader.cancel();
    } catch {
      // ignore cancel error
    }
    throw new Error('DecompressionStream is unavailable in this runtime to read gzipped R2 objects');
  }

  let headerIdx = 0;
  const replayStream = new ReadableStream<Uint8Array<ArrayBuffer>>({
    async pull(controller) {
      if (headerIdx < headerChunks.length) {
        const chunk = headerChunks[headerIdx++]!;
        controller.enqueue(toArrayBufferView(chunk));
        return;
      }
      const { value, done } = await srcReader.read();
      if (done) {
        controller.close();
        return;
      }
      if (value && value.byteLength > 0) {
        controller.enqueue(toArrayBufferView(value));
      }
    },
    async cancel(reason) {
      await srcReader.cancel(reason);
    },
  });

  const decodedStream = isGzip
    ? replayStream.pipeThrough(new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array<ArrayBuffer>>)
    : replayStream;

  const reader = decodedStream.getReader();
  const decoder = new TextDecoder();
  let decodedBytes = 0;
  let carry = '';

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      decodedBytes += value.byteLength;
      const text = carry + decoder.decode(value, { stream: true });
      let start = 0;
      while (true) {
        const nl = text.indexOf('\n', start);
        if (nl === -1) {
          carry = text.slice(start);
          break;
        }
        let line = text.slice(start, nl);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.trim().length > 0) {
          onLine(line);
        }
        start = nl + 1;
      }
    }
    const tail = carry + decoder.decode();
    const cleanTail = tail.endsWith('\r') ? tail.slice(0, -1) : tail;
    if (cleanTail.trim().length > 0) {
      onLine(cleanTail);
    }
  } finally {
    reader.releaseLock();
  }

  return decodedBytes;
}

const FLUSH_BATCH_CHARS = 65_536;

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
  const writer = createStreamingGzipSha256Writer();
  let batchParts: string[] = [];
  let batchChars = 0;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    if (e.eventTsMs < minEventTs) minEventTs = e.eventTsMs;
    if (e.eventTsMs > maxEventTs) maxEventTs = e.eventTsMs;
    if (e.recvTsMs < minRecvTs) minRecvTs = e.recvTsMs;
    if (e.recvTsMs > maxRecvTs) maxRecvTs = e.recvTsMs;

    batchParts.push(`${e.line}\n`);
    batchChars += e.line.length + 1;
    if (batchChars >= FLUSH_BATCH_CHARS) {
      await writer.writeText(batchParts.join(''));
      batchParts = [];
      batchChars = 0;
    }
  }

  if (batchParts.length > 0) {
    await writer.writeText(batchParts.join(''));
  }

  const { gz, rawBytes, sha256 } = await writer.finish();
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

export interface EncodedCuratedRawBatch {
  gz: Uint8Array;
  count: number;
  rawBytes: number;
  sha256: string;
  minEventTs: number;
  maxEventTs: number;
  minRecvTs: number;
  maxRecvTs: number;
}

async function putCanonicalDeterministicEncoded(
  bucket: R2BucketLike,
  key: string,
  stream: string,
  ticker: string,
  partition: string,
  encoded: EncodedCuratedRawBatch,
  opts: {
    nowMs: number;
    source: string;
    finalized: boolean;
    sourceObjects?: number;
    timestampMetaKey: 'exported_at_ms' | 'compacted_at_ms';
  },
): Promise<DeterministicArchiveWriteResult> {
  if (encoded.count === 0) {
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
  const customMetadata: Record<string, string> = {
    schema_version: '2',
    layer: 'curated',
    stream,
    ticker: cleanTicker,
    partition,
    count: String(encoded.count),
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
    count: encoded.count,
    rawBytes: encoded.rawBytes,
    gzBytes: encoded.gz.byteLength,
    sha256: encoded.sha256,
    minEventTs: encoded.minEventTs,
    maxEventTs: encoded.maxEventTs,
    minRecvTs: encoded.minRecvTs,
    maxRecvTs: encoded.maxRecvTs,
  };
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
  const encoded = await encodeBiTemporalEntries(entries, opts.nowMs);
  return putCanonicalDeterministicEncoded(
    bucket,
    key,
    stream,
    ticker,
    partition,
    {
      gz: encoded.gz,
      count: entries.length,
      rawBytes: encoded.rawBytes,
      sha256: encoded.sha256,
      minEventTs: encoded.minEventTs,
      maxEventTs: encoded.maxEventTs,
      minRecvTs: encoded.minRecvTs,
      maxRecvTs: encoded.maxRecvTs,
    },
    opts,
  );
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

/** Writes a pre-compressed & digested hourly curated object (`curated/{stream}/{TICKER}/{DATE}/{HH}/...`). */
export async function putCuratedRawEncoded(
  bucket: R2BucketLike,
  stream: CuratedRawStreamName,
  ticker: string,
  dateStr: string,
  hourStr: string,
  encoded: EncodedCuratedRawBatch,
  opts?: { nowMs?: number; source?: string; finalized?: boolean; sourceObjects?: number },
): Promise<DeterministicArchiveWriteResult> {
  const key = buildCuratedRawKey(stream, ticker, dateStr, hourStr);
  return putCanonicalDeterministicEncoded(bucket, key, stream, ticker, `${dateStr}/${hourStr}`, encoded, {
    nowMs: opts?.nowMs ?? Date.now(),
    source: opts?.source ?? 'r2-raw-compactor',
    finalized: opts?.finalized ?? false,
    sourceObjects: opts?.sourceObjects,
    timestampMetaKey: 'compacted_at_ms',
  });
}

/** Writes a deduplicated, sorted hourly converged curated object for a raw streaming stream (`nbbo`/`flow`/`ticks`). */
export async function writeCuratedRawBatch(
  bucket: R2BucketLike,
  stream: CuratedRawStreamName,
  ticker: string,
  dateStr: string,
  hourStr: string,
  entries: readonly BiTemporalArchiveEntry[],
  opts?: { nowMs?: number; source?: string; finalized?: boolean; sourceObjects?: number },
): Promise<DeterministicArchiveWriteResult> {
  const key = buildCuratedRawKey(stream, ticker, dateStr, hourStr);
  return writeCanonicalDeterministicObject(bucket, key, stream, ticker, `${dateStr}/${hourStr}`, entries, {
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

  const concurrency = 2;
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

/**
 * Pure Web-Standards Bi-Temporal R2 Archive Writer.
 * Compresses NDJSON batches via Web Standard `CompressionStream('gzip')` and stores them under
 * ET date/hour prefixes with both `event_ts_ms` and `recv_ts_ms` metadata bounds for zero-lookahead backtesting.
 */

export interface R2ObjectBodyLike {
  key: string;
  size: number;
  uploaded?: Date;
  httpMetadata?: { contentType?: string; contentEncoding?: string };
  customMetadata?: Record<string, string>;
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
  list(options?: { prefix?: string; limit?: number; cursor?: string }): Promise<R2ListResultLike>;
}

export type ArchiveStreamName = 'nbbo' | 'flow' | 'ticks' | 'heatmap' | 'skewbot';

export interface BiTemporalArchiveEntry {
  line: string;
  eventTsMs: number;
  recvTsMs: number;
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

export async function gzipUtf8(text: string): Promise<{ bytes: Uint8Array; rawBytes: number }> {
  const raw = textEncoder.encode(text);
  if (typeof CompressionStream === 'undefined') {
    return { bytes: raw, rawBytes: raw.byteLength };
  }
  const stream = new CompressionStream('gzip');
  const writer = stream.writable.getWriter();
  const copy = new Uint8Array(raw.byteLength);
  copy.set(raw);
  void writer.write(copy).then(() => writer.close());

  const reader = stream.readable.getReader();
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
  return { bytes: out, rawBytes: raw.byteLength };
}

export async function writeArchiveBatch(
  bucket: R2BucketLike,
  stream: ArchiveStreamName,
  entries: readonly BiTemporalArchiveEntry[],
  nowMs = Date.now(),
): Promise<{ key: string; count: number; rawBytes: number; gzBytes: number }> {
  if (entries.length === 0) {
    return { key: '', count: 0, rawBytes: 0, gzBytes: 0 };
  }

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
  const { bytes: gz, rawBytes } = await gzipUtf8(ndjson);
  const { dateStr, hourStr, compactTs } = formatEtPartition(
    Number.isFinite(minRecvTs) ? minRecvTs : nowMs,
  );
  const randBytes = new Uint8Array(3);
  crypto.getRandomValues(randBytes);
  const randHex = Array.from(randBytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  const key = `${stream}/${dateStr}/${hourStr}/${stream}-${compactTs}-${String(entries.length)}-${randHex}.ndjson.gz`;

  await bucket.put(key, gz, {
    httpMetadata: {
      contentType: 'application/x-ndjson',
      contentEncoding: typeof CompressionStream !== 'undefined' ? 'gzip' : 'identity',
    },
    customMetadata: {
      stream,
      count: String(entries.length),
      raw_bytes: String(rawBytes),
      gz_bytes: String(gz.byteLength),
      min_event_ts_ms: String(Number.isFinite(minEventTs) ? Math.floor(minEventTs) : nowMs),
      max_event_ts_ms: String(Number.isFinite(maxEventTs) ? Math.floor(maxEventTs) : nowMs),
      min_recv_ts_ms: String(Number.isFinite(minRecvTs) ? Math.floor(minRecvTs) : nowMs),
      max_recv_ts_ms: String(Number.isFinite(maxRecvTs) ? Math.floor(maxRecvTs) : nowMs),
    },
  });

  return {
    key,
    count: entries.length,
    rawBytes,
    gzBytes: gz.byteLength,
  };
}

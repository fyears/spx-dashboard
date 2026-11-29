import type { HeatmapCellRecord } from './types.ts';

/**
 * Compact Web-Standards binary + Base64 codec for Dealer Heatmap `(strike, net_dealer_gex_usd)` arrays.
 * Works identically in Node (`node:sqlite`), Cloudflare Workers (D1 Binding), and Cloudflare D1 HTTP API (`TEXT`).
 *
 * Format:
 *   Raw uncompressed frame (after optional deflate-raw decompression):
 *     byte[0]:      codec version (1 = raw packed, 2 = deflate-raw compressed version-1 payload)
 *     byte[1..2]:   uint16 LE cell count N
 *     repeated N times (sorted ascending by strike_cents):
 *       uLEB128 delta strike_cents from previous strike (strike_cents = Math.round(strike * 100); first uses ZigZag-encoded int32)
 *       float32 LE net_dealer_gex_usd (7 significant digits)
 */

const CODEC_RAW = 1;
const CODEC_DEFLATE = 2;
const DEFLATE_THRESHOLD_CELLS = 44;

function writeUleb128(out: number[], val: number): void {
  let v = val >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
}

function readUleb128(buf: Uint8Array, offset: number): { value: number; next: number } {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++]!;
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value: result >>> 0, next: pos };
    }
    shift += 7;
    if (shift > 35) break;
  }
  throw new Error('Corrupt uLEB128 in heatmap payload');
}

function toBase64(bytes: Uint8Array): string {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.length, i + chunk)));
  }
  return btoa(bin);
}

function fromBase64(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

async function transformStreamBytes(
  input: Uint8Array,
  stream: CompressionStream | DecompressionStream,
): Promise<Uint8Array> {
  const copy = new Uint8Array(input.byteLength);
  copy.set(input);
  const writer = stream.writable.getWriter();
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
  const merged = new Uint8Array(total);
  let pos = 0;
  for (const c of chunks) {
    merged.set(c, pos);
    pos += c.byteLength;
  }
  return merged;
}

export function packRawCellsBinary(cells: readonly HeatmapCellRecord[]): Uint8Array {
  const sorted = [...cells]
    .filter((c) => Number.isFinite(c.strike) && Number.isFinite(c.gex) && c.gex !== 0)
    .sort((a, b) => a.strike - b.strike);

  const count = Math.min(65535, sorted.length);
  const headerBytes: number[] = [CODEC_RAW, count & 0xff, (count >> 8) & 0xff];

  const varintBytes: number[] = [];
  const f32 = new ArrayBuffer(4);
  const f32View = new DataView(f32);
  let prevCents = 0;

  for (let i = 0; i < count; i++) {
    const c = sorted[i]!;
    const cents = Math.round(c.strike * 100);
    const delta = i === 0 ? cents : cents - prevCents;
    prevCents = cents;
    // First strike can theoretically be negative if malformed; zigzag keeps everything unsigned cleanly
    const zz = i === 0 ? ((delta << 1) ^ (delta >> 31)) >>> 0 : Math.max(0, delta);
    writeUleb128(varintBytes, zz);

    f32View.setFloat32(0, c.gex, true);
    varintBytes.push(f32View.getUint8(0), f32View.getUint8(1), f32View.getUint8(2), f32View.getUint8(3));
  }

  const out = new Uint8Array(headerBytes.length + varintBytes.length);
  out.set(headerBytes, 0);
  out.set(varintBytes, headerBytes.length);
  return out;
}

export function unpackRawCellsBinary(buf: Uint8Array): HeatmapCellRecord[] {
  if (buf.length < 3 || buf[0] !== CODEC_RAW) {
    throw new Error(`Unsupported raw heatmap codec header: ${buf[0]}`);
  }
  const count = buf[1]! | (buf[2]! << 8);
  const out: HeatmapCellRecord[] = new Array(count);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  let pos = 3;
  let prevCents = 0;
  for (let i = 0; i < count; i++) {
    const { value: zz, next } = readUleb128(buf, pos);
    pos = next;
    const delta = i === 0 ? (zz >>> 1) ^ -(zz & 1) : zz;
    const cents = i === 0 ? delta : prevCents + delta;
    prevCents = cents;

    const gex = view.getFloat32(pos, true);
    pos += 4;
    out[i] = {
      strike: cents / 100,
      gex,
    };
  }
  return out;
}

export async function encodeHeatmapPayload(
  cells: readonly HeatmapCellRecord[],
): Promise<{ codec: number; cellCount: number; payload: string }> {
  const raw = packRawCellsBinary(cells);
  const count = raw[1]! | (raw[2]! << 8);
  if (count >= DEFLATE_THRESHOLD_CELLS && typeof CompressionStream !== 'undefined') {
    const compressed = await transformStreamBytes(raw, new CompressionStream('deflate-raw'));
    if (compressed.byteLength + 1 < raw.byteLength) {
      const wrapped = new Uint8Array(1 + compressed.byteLength);
      wrapped[0] = CODEC_DEFLATE;
      wrapped.set(compressed, 1);
      return {
        codec: CODEC_DEFLATE,
        cellCount: count,
        payload: toBase64(wrapped),
      };
    }
  }
  return {
    codec: CODEC_RAW,
    cellCount: count,
    payload: toBase64(raw),
  };
}

export async function decodeHeatmapPayload(
  codec: number,
  payloadB64: string,
): Promise<HeatmapCellRecord[]> {
  if (!payloadB64) return [];
  const bytes = fromBase64(payloadB64);
  if (bytes.length === 0) return [];
  if (codec === CODEC_DEFLATE || bytes[0] === CODEC_DEFLATE) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('DecompressionStream not available to decode compressed heatmap payload');
    }
    const raw = await transformStreamBytes(bytes.subarray(1), new DecompressionStream('deflate-raw'));
    return unpackRawCellsBinary(raw);
  }
  return unpackRawCellsBinary(bytes);
}

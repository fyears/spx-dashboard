/**
 * Pure Web-Standards AWS SigV4 S3 Client for Cloudflare R2 (`R2BucketLike`).
 * Works identically in Node.js (23.6+/26+) and Web-Standards runtimes without external SDKs.
 */

import {
  sha256Hex,
  type R2BucketLike,
  type R2ListResultLike,
  type R2ObjectBodyLike,
  type R2ObjectHeadLike,
} from './r2Archive.ts';

export interface R2S3ClientConfig {
  accountId?: string;
  endpoint?: string;
  bucketName: string;
  accessKeyId: string;
  secretAccessKey: string;
  region?: string;
}

const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
const textEncoder = new TextEncoder();

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeObjectPath(key: string): string {
  return key
    .split('/')
    .map((seg) => encodeRfc3986(seg))
    .join('/');
}

async function hmacSha256Raw(
  keyBytes: Uint8Array | ArrayBuffer,
  msg: string,
): Promise<ArrayBuffer> {
  const keyBuf =
    keyBytes instanceof ArrayBuffer
      ? keyBytes
      : (() => {
          const c = new Uint8Array(keyBytes.byteLength);
          c.set(keyBytes);
          return c.buffer;
        })();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyBuf,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const msgBytes = textEncoder.encode(msg);
  const copy = new Uint8Array(msgBytes.byteLength);
  copy.set(msgBytes);
  return crypto.subtle.sign('HMAC', cryptoKey, copy.buffer);
}

async function toBodyBytes(
  value: ArrayBuffer | Uint8Array | string | ReadableStream,
): Promise<Uint8Array> {
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (typeof value === 'string') return textEncoder.encode(value);
  const reader = (value as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { value: chunk, done } = await reader.read();
    if (done) break;
    if (chunk) {
      chunks.push(chunk);
      total += chunk.byteLength;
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

function decodeXmlEntities(str: string): string {
  return str
    .replaceAll('&amp;', '&')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'");
}

function extractXmlTag(block: string, tag: string): string | null {
  const re = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`);
  const m = re.exec(block);
  return m ? decodeXmlEntities(m[1]!.trim()) : null;
}

function parseListBucketXml(xml: string): R2ListResultLike {
  const truncatedStr = extractXmlTag(xml, 'IsTruncated');
  const truncated = truncatedStr === 'true';
  const cursor = extractXmlTag(xml, 'NextContinuationToken') ?? undefined;
  const objects: R2ListResultLike['objects'] = [];
  const contentsRe = /<Contents>([\s\S]*?)<\/Contents>/g;
  let m: RegExpExecArray | null;
  while ((m = contentsRe.exec(xml)) !== null) {
    const block = m[1]!;
    const key = extractXmlTag(block, 'Key');
    if (!key) continue;
    const size = Number(extractXmlTag(block, 'Size') ?? '0');
    const lastModRaw = extractXmlTag(block, 'LastModified');
    const uploaded = lastModRaw ? new Date(lastModRaw) : undefined;
    objects.push({
      key,
      size: Number.isFinite(size) ? size : 0,
      ...(uploaded && !Number.isNaN(uploaded.getTime()) ? { uploaded } : {}),
    });
  }
  return { objects, truncated, ...(truncated && cursor ? { cursor } : {}) };
}

function parseHeadersToHead(key: string, headers: Headers): R2ObjectHeadLike {
  const size = Number(headers.get('content-length') ?? '0');
  const lastModRaw = headers.get('last-modified');
  const uploaded = lastModRaw ? new Date(lastModRaw) : undefined;
  const contentType = headers.get('content-type') || undefined;
  const contentEncoding = headers.get('content-encoding') || undefined;
  const customMetadata: Record<string, string> = {};
  headers.forEach((val, name) => {
    const lower = name.toLowerCase();
    if (lower.startsWith('x-amz-meta-')) {
      customMetadata[lower.slice('x-amz-meta-'.length)] = val;
    }
  });
  return {
    key,
    size: Number.isFinite(size) ? size : 0,
    ...(uploaded && !Number.isNaN(uploaded.getTime()) ? { uploaded } : {}),
    ...(contentType || contentEncoding
      ? { httpMetadata: { contentType, contentEncoding } }
      : {}),
    ...(Object.keys(customMetadata).length > 0 ? { customMetadata } : {}),
  };
}

/** Creates an `R2BucketLike` backed by Cloudflare R2 S3-compatible HTTPS API + AWS SigV4. */
export function createR2S3Client(cfg: R2S3ClientConfig): R2BucketLike {
  const endpointRaw =
    cfg.endpoint?.trim() ||
    (cfg.accountId?.trim() ? `https://${cfg.accountId.trim()}.r2.cloudflarestorage.com` : '');
  if (!endpointRaw) {
    throw new Error('R2S3Client requires either `endpoint` or `accountId`');
  }
  const baseUrl = new URL(endpointRaw.replace(/\/+$/, ''));
  const bucketName = cfg.bucketName.trim();
  const region = cfg.region?.trim() || 'auto';
  const basePathPrefix = baseUrl.pathname.replace(/\/+$/, '');

  async function signedFetch(
    method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
    pathSuffix: string,
    queryPairs: Array<[string, string]>,
    extraHeaders: Record<string, string>,
    bodyBytes?: Uint8Array,
  ): Promise<Response> {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const fullPath = `${basePathPrefix}/${encodeRfc3986(bucketName)}${pathSuffix}`;
    const payloadHash = bodyBytes && bodyBytes.byteLength > 0 ? await sha256Hex(bodyBytes) : EMPTY_SHA256;

    const sortedQuery = [...queryPairs].sort((a, b) =>
      a[0] !== b[0] ? (a[0] < b[0] ? -1 : 1) : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
    );
    const canonicalQuery = sortedQuery
      .map(([k, v]) => `${encodeRfc3986(k)}=${encodeRfc3986(v)}`)
      .join('&');

    const headersLower: Record<string, string> = {
      host: baseUrl.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };
    for (const [k, v] of Object.entries(extraHeaders)) {
      headersLower[k.toLowerCase()] = v.trim();
    }
    const headerKeys = Object.keys(headersLower).sort();
    const canonicalHeaders = headerKeys.map((k) => `${k}:${headersLower[k]}\n`).join('');
    const signedHeaders = headerKeys.join(';');

    const canonicalRequest = [
      method,
      fullPath,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const reqBytes = textEncoder.encode(canonicalRequest);
    const canonicalHash = await sha256Hex(reqBytes);
    const scope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, canonicalHash].join('\n');

    const kDate = await hmacSha256Raw(textEncoder.encode(`AWS4${cfg.secretAccessKey}`), dateStamp);
    const kRegion = await hmacSha256Raw(kDate, region);
    const kService = await hmacSha256Raw(kRegion, 's3');
    const kSigning = await hmacSha256Raw(kService, 'aws4_request');
    const sigBuf = await hmacSha256Raw(kSigning, stringToSign);
    const sigView = new Uint8Array(sigBuf);
    let signature = '';
    for (let i = 0; i < sigView.byteLength; i++) {
      signature += sigView[i]!.toString(16).padStart(2, '0');
    }

    const authorization = `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const url = `${baseUrl.origin}${fullPath}${canonicalQuery ? `?${canonicalQuery}` : ''}`;

    const fetchHeaders = new Headers();
    for (const [k, v] of Object.entries(headersLower)) {
      if (k !== 'host') fetchHeaders.set(k, v);
    }
    fetchHeaders.set('authorization', authorization);

    let fetchBody: BodyInit | undefined;
    if (bodyBytes !== undefined && (method === 'PUT')) {
      const ab = new ArrayBuffer(bodyBytes.byteLength);
      new Uint8Array(ab).set(bodyBytes);
      fetchBody = ab;
    }

    return fetch(url, {
      method,
      headers: fetchHeaders,
      body: fetchBody,
    });
  }

  return {
    async put(key, value, options) {
      const bodyBytes = await toBodyBytes(value);
      const headers: Record<string, string> = {};
      if (options?.httpMetadata?.contentType) {
        headers['content-type'] = options.httpMetadata.contentType;
      }
      if (options?.httpMetadata?.contentEncoding) {
        headers['content-encoding'] = options.httpMetadata.contentEncoding;
      }
      if (options?.customMetadata) {
        for (const [k, v] of Object.entries(options.customMetadata)) {
          headers[`x-amz-meta-${k.toLowerCase()}`] = String(v);
        }
      }
      const res = await signedFetch('PUT', `/${encodeObjectPath(key)}`, [], headers, bodyBytes);
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`R2 S3 PUT ${key} failed (${res.status}): ${msg.slice(0, 200)}`);
      }
      return { key, size: bodyBytes.byteLength };
    },

    async get(key): Promise<R2ObjectBodyLike | null> {
      const res = await signedFetch('GET', `/${encodeObjectPath(key)}`, [], {});
      if (res.status === 404) return null;
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`R2 S3 GET ${key} failed (${res.status}): ${msg.slice(0, 200)}`);
      }
      const head = parseHeadersToHead(key, res.headers);
      const ab = await res.arrayBuffer();
      return {
        ...head,
        size: head.size || ab.byteLength,
        body: res.body,
        async arrayBuffer() {
          return ab;
        },
      };
    },

    async head(key): Promise<R2ObjectHeadLike | null> {
      const res = await signedFetch('HEAD', `/${encodeObjectPath(key)}`, [], {});
      if (res.status === 404) return null;
      if (!res.ok) {
        throw new Error(`R2 S3 HEAD ${key} failed (${res.status})`);
      }
      return parseHeadersToHead(key, res.headers);
    },

    async list(options): Promise<R2ListResultLike> {
      const query: Array<[string, string]> = [['list-type', '2']];
      if (options?.prefix) query.push(['prefix', options.prefix]);
      if (typeof options?.limit === 'number' && Number.isFinite(options.limit)) {
        query.push(['max-keys', String(Math.max(1, Math.min(1000, Math.floor(options.limit))))]);
      }
      if (options?.cursor) query.push(['continuation-token', options.cursor]);
      const res = await signedFetch('GET', '', query, {});
      if (!res.ok) {
        const msg = await res.text().catch(() => '');
        throw new Error(`R2 S3 LIST failed (${res.status}): ${msg.slice(0, 200)}`);
      }
      const xml = await res.text();
      return parseListBucketXml(xml);
    },

    async delete(keys: string | string[]): Promise<void> {
      const list = Array.isArray(keys) ? keys : [keys];
      const concurrency = 8;
      for (let i = 0; i < list.length; i += concurrency) {
        const slice = list.slice(i, i + concurrency);
        await Promise.all(
          slice.map(async (key) => {
            const res = await signedFetch('DELETE', `/${encodeObjectPath(key)}`, [], {});
            if (!res.ok && res.status !== 404) {
              const msg = await res.text().catch(() => '');
              throw new Error(`R2 S3 DELETE ${key} failed (${res.status}): ${msg.slice(0, 200)}`);
            }
          }),
        );
      }
    },
  };
}

/** Builds an `R2BucketLike` from standard Node environment variables, or returns `null` when unset. */
export function createNodeR2BucketFromEnv(
  env: Record<string, string | undefined> = process.env,
): R2BucketLike | null {
  const accessKeyId = env.R2_ACCESS_KEY_ID?.trim();
  const secretAccessKey = env.R2_SECRET_ACCESS_KEY?.trim();
  if (!accessKeyId || !secretAccessKey) return null;
  const accountId = env.R2_ACCOUNT_ID?.trim() || env.CF_ACCOUNT_ID?.trim();
  const endpoint = env.R2_ENDPOINT?.trim();
  if (!accountId && !endpoint) return null;
  const bucketName = env.R2_BUCKET_NAME?.trim() || 'spx-market-archive';
  return createR2S3Client({
    accountId,
    endpoint,
    bucketName,
    accessKeyId,
    secretAccessKey,
  });
}

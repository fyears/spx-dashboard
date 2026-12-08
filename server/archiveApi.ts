import {
  exportD1ArchiveToR2,
  loadD1ArchiveState,
  runHourlyD1ArchiveIfDue,
} from './d1ArchiveExporter.ts';
import {
  CURATED_RAW_STREAMS,
  D1_ARCHIVE_STREAMS,
  isLegacyArchiveKey,
  isValidCuratedRawKey,
  isValidD1ArchiveKey,
  isValidPartitionedArchiveKey,
  type CuratedRawStreamName,
  type D1ArchiveStreamName,
  type R2BucketLike,
} from './r2Archive.ts';
import {
  compactRawStreamsToR2,
  loadRawCompactionState,
  runRawCompactionIfDue,
  writeGroundTruthManifest,
} from './r2Compactor.ts';
import {
  R2_RECONCILE_STATE_KV_KEY,
  reconcileD1WithR2,
  rehydrateD1FromR2,
} from './r2Rehydrator.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';

export interface ArchiveApiDeps {
  db: D1DatabaseLike;
  heatmapDb?: D1DatabaseLike | null;
  bucket: R2BucketLike | null;
  authUsername: string | null;
  runtimeLabel?: string;
  /** On Node local mode without R2 credentials configured, return an empty `/list` instead of 503. */
  emptyListWhenUnconfigured?: boolean;
}

function unauthorizedResponse(): Response {
  return Response.json(
    { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
    { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
  );
}

function unavailableResponse(msg = 'ARCHIVE_R2 unavailable'): Response {
  return Response.json({ ok: false, error: msg }, { status: 503 });
}

function withRuntime(res: Response, runtimeLabel?: string): Response {
  if (runtimeLabel) {
    res.headers.set('X-Dashboard-Runtime', runtimeLabel);
  }
  return res;
}

/**
 * Shared HTTP router for `/api/archive/*`, supporting both Cloudflare Workers (with R2 binding)
 * and Node.js VPS (with S3-compatible R2 client + local SQLite or remote D1 HTTP).
 */
export async function handleArchiveApiRequest(
  request: Request,
  url: URL,
  deps: ArchiveApiDeps,
): Promise<Response | null> {
  if (!url.pathname.startsWith('/api/archive/')) {
    return null;
  }

  const { db, heatmapDb, bucket, authUsername, runtimeLabel } = deps;

  if (request.method === 'GET' && url.pathname === '/api/archive/list') {
    if (!bucket) {
      if (deps.emptyListWhenUnconfigured) {
        return withRuntime(
          Response.json({ ok: true, prefix: '', truncated: false, cursor: null, objects: [] }),
          runtimeLabel,
        );
      }
      return withRuntime(
        Response.json(
          { ok: false, prefix: '', truncated: false, cursor: null, objects: [], error: 'ARCHIVE_R2 unavailable' },
          { status: 503 },
        ),
        runtimeLabel,
      );
    }
    const prefix = (url.searchParams.get('prefix') || '').replace(/^\/+/, '');
    const limitRaw = Number(url.searchParams.get('limit') || 50);
    const limit = Math.max(1, Math.min(1000, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 50));
    const cursor = url.searchParams.get('cursor') || undefined;
    const listed = await bucket.list({
      prefix: prefix || undefined,
      limit,
      cursor,
      include: ['customMetadata'],
    });
    return withRuntime(
      Response.json({
        ok: true,
        prefix,
        truncated: listed.truncated,
        cursor: listed.cursor ?? null,
        objects: listed.objects.map((o) => ({
          key: o.key,
          size: o.size,
          uploadedAt: o.uploaded instanceof Date ? o.uploaded.toISOString() : null,
          ...(o.customMetadata ? { customMetadata: o.customMetadata } : {}),
        })),
      }),
      runtimeLabel,
    );
  }

  if (request.method === 'GET' && url.pathname === '/api/archive/download') {
    if (!bucket) {
      return withRuntime(unavailableResponse(), runtimeLabel);
    }
    const key = (url.searchParams.get('key') || '').trim();
    if (!key || key.startsWith('/') || key.includes('..')) {
      return withRuntime(Response.json({ ok: false, error: 'Invalid archive key' }, { status: 400 }), runtimeLabel);
    }
    const obj = await bucket.get(key);
    if (!obj) {
      return withRuntime(Response.json({ ok: false, error: 'Archive object not found' }, { status: 404 }), runtimeLabel);
    }
    const buf = await obj.arrayBuffer();
    const filename = key.split('/').pop() || 'archive.ndjson.gz';
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': key.endsWith('.json') ? 'application/json; charset=utf-8' : 'application/gzip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
        'X-Archive-Meta': JSON.stringify(obj.customMetadata ?? {}),
        ...(runtimeLabel ? { 'X-Dashboard-Runtime': runtimeLabel } : {}),
      },
    });
  }

  if (request.method === 'PUT' && url.pathname === '/api/archive/object') {
    if (!authUsername) return unauthorizedResponse();
    if (!bucket) return withRuntime(unavailableResponse(), runtimeLabel);
    const key = (url.searchParams.get('key') || '').trim();
    if (
      !isValidPartitionedArchiveKey(key) &&
      !isValidD1ArchiveKey(key) &&
      !isValidCuratedRawKey(key)
    ) {
      return withRuntime(
        Response.json({ ok: false, error: 'Invalid partitioned archive key' }, { status: 400 }),
        runtimeLabel,
      );
    }
    const buf = new Uint8Array(await request.arrayBuffer());
    if (
      buf.byteLength < 20 ||
      buf.byteLength > 32 * 1024 * 1024 ||
      buf[0] !== 0x1f ||
      buf[1] !== 0x8b
    ) {
      return withRuntime(
        Response.json({ ok: false, error: 'Invalid gzipped NDJSON body' }, { status: 400 }),
        runtimeLabel,
      );
    }
    const segments = key.split('/');
    const isCurated = segments[0] === 'curated';
    const keyStream = isCurated ? segments[1]! : segments[0]!;
    const keyTicker = isCurated ? segments[2]! : segments[1]!;
    const hdr = (name: string): string => (request.headers.get(name) || '').trim();
    const metaStream = hdr('x-archive-stream') || keyStream;
    const metaTicker = hdr('x-archive-ticker') || keyTicker;
    if (metaStream !== keyStream || metaTicker !== keyTicker) {
      return withRuntime(
        Response.json(
          { ok: false, error: 'Archive metadata headers do not match key partition' },
          { status: 400 },
        ),
        runtimeLabel,
      );
    }
    const customMetadata: Record<string, string> = {
      schema_version: hdr('x-archive-schema-version') || '2',
      stream: metaStream,
      ticker: metaTicker,
      count: hdr('x-archive-count') || '0',
      raw_bytes: hdr('x-archive-raw-bytes') || '0',
      gz_bytes: hdr('x-archive-gz-bytes') || String(buf.byteLength),
      min_event_ts_ms: hdr('x-archive-min-event-ts-ms') || '0',
      max_event_ts_ms: hdr('x-archive-max-event-ts-ms') || '0',
      min_recv_ts_ms: hdr('x-archive-min-recv-ts-ms') || '0',
      max_recv_ts_ms: hdr('x-archive-max-recv-ts-ms') || '0',
    };
    const optionalHeaders: Array<readonly [string, string, number]> = [
      ['x-archive-partition', 'partition', 32],
      ['x-archive-source', 'source', 64],
      ['x-archive-backfilled-at-ms', 'backfilled_at_ms', 32],
      ['x-archive-exported-at-ms', 'exported_at_ms', 32],
      ['x-archive-compacted-at-ms', 'compacted_at_ms', 32],
      ['x-archive-sha256', 'sha256', 64],
      ['x-archive-finalized', 'finalized', 8],
      ['x-archive-layer', 'layer', 16],
    ];
    for (const [hdrName, metaKey, maxLen] of optionalHeaders) {
      const val = hdr(hdrName);
      if (val) customMetadata[metaKey] = val.slice(0, maxLen);
    }
    await bucket.put(key, buf, {
      httpMetadata: { contentType: 'application/x-ndjson', contentEncoding: 'gzip' },
      customMetadata,
    });
    return withRuntime(
      Response.json({ ok: true, key, gzBytes: buf.byteLength }),
      runtimeLabel,
    );
  }

  if (request.method === 'GET' && url.pathname === '/api/archive/d1-status') {
    if (!authUsername) return unauthorizedResponse();
    const [state, rawCompaction, recRows] = await Promise.all([
      loadD1ArchiveState(db),
      loadRawCompactionState(db),
      db
        .prepare('SELECT value FROM kv_store WHERE key = ? LIMIT 1')
        .bind(R2_RECONCILE_STATE_KV_KEY)
        .all<{ value: string }>()
        .then((r) => r.results ?? [])
        .catch(() => []),
    ]);
    let reconcile: unknown = null;
    if (recRows[0]?.value) {
      try {
        reconcile = JSON.parse(recRows[0].value);
      } catch {
        reconcile = null;
      }
    }
    return withRuntime(
      Response.json({ ok: true, r2Configured: Boolean(bucket), state, rawCompaction, reconcile }),
      runtimeLabel,
    );
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/export-d1') {
    if (!authUsername) return unauthorizedResponse();
    if (!bucket) return withRuntime(unavailableResponse(), runtimeLabel);
    const body = (await request.json().catch(() => ({}))) as {
      mode?: unknown;
      streams?: unknown;
      maxPartitions?: unknown;
      reset?: unknown;
    } | null;
    const mode: 'incremental' | 'full' = body?.mode === 'full' ? 'full' : 'incremental';
    let streams: D1ArchiveStreamName[] | undefined;
    if (Array.isArray(body?.streams) && body.streams.length > 0) {
      streams = body.streams.filter(
        (s): s is D1ArchiveStreamName =>
          typeof s === 'string' && (D1_ARCHIVE_STREAMS as readonly string[]).includes(s),
      );
      if (streams.length === 0) {
        return withRuntime(Response.json({ ok: false, error: 'Invalid D1 archive streams' }, { status: 400 }), runtimeLabel);
      }
    }
    const rawMax =
      typeof body?.maxPartitions === 'number' && Number.isFinite(body.maxPartitions)
        ? body.maxPartitions
        : 80;
    const maxPartitions = Math.max(1, Math.min(150, Math.floor(rawMax)));
    const reset = body?.reset === true;
    try {
      const result = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket },
        {
          mode,
          streams,
          maxPartitions,
          reset,
          source: mode === 'full' ? 'd1-backfill-archive' : 'd1-manual-archive',
        },
      );
      if (result.partitionsWritten > 0 || result.partitionsDeleted > 0) {
        await writeGroundTruthManifest({ db, bucket }, { nowMs: result.nowMs }).catch(() => undefined);
      }
      return withRuntime(Response.json(result), runtimeLabel);
    } catch (err) {
      return withRuntime(
        Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 }),
        runtimeLabel,
      );
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/compact-raw') {
    if (!authUsername) return unauthorizedResponse();
    if (!bucket) return withRuntime(unavailableResponse(), runtimeLabel);
    const body = (await request.json().catch(() => ({}))) as {
      streams?: unknown;
      fromDate?: unknown;
      toDate?: unknown;
      maxPartitions?: unknown;
      force?: unknown;
    } | null;
    let streams: CuratedRawStreamName[] | undefined;
    if (Array.isArray(body?.streams) && body.streams.length > 0) {
      streams = body.streams.filter(
        (s): s is CuratedRawStreamName =>
          typeof s === 'string' && (CURATED_RAW_STREAMS as readonly string[]).includes(s),
      );
      if (streams.length === 0) {
        return withRuntime(Response.json({ ok: false, error: 'Invalid curated raw streams' }, { status: 400 }), runtimeLabel);
      }
    }
    try {
      const result = await compactRawStreamsToR2(
        { db, bucket },
        {
          streams,
          fromDate: typeof body?.fromDate === 'string' ? body.fromDate : undefined,
          toDate: typeof body?.toDate === 'string' ? body.toDate : undefined,
          maxPartitions:
            typeof body?.maxPartitions === 'number' && Number.isFinite(body.maxPartitions)
              ? body.maxPartitions
              : undefined,
          force: body?.force === true,
        },
      );
      if (result.partitionsCompacted > 0) {
        await writeGroundTruthManifest({ db, bucket }, { nowMs: result.nowMs }).catch(() => undefined);
      }
      return withRuntime(Response.json(result), runtimeLabel);
    } catch (err) {
      return withRuntime(
        Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 }),
        runtimeLabel,
      );
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/reconcile') {
    if (!authUsername) return unauthorizedResponse();
    if (!bucket) return withRuntime(unavailableResponse(), runtimeLabel);
    const body = (await request.json().catch(() => ({}))) as {
      streams?: unknown;
      fromDate?: unknown;
      toDate?: unknown;
      persistState?: unknown;
    } | null;
    let streams: D1ArchiveStreamName[] | undefined;
    if (Array.isArray(body?.streams) && body.streams.length > 0) {
      streams = body.streams.filter(
        (s): s is D1ArchiveStreamName =>
          typeof s === 'string' && (D1_ARCHIVE_STREAMS as readonly string[]).includes(s),
      );
    }
    try {
      const result = await reconcileD1WithR2(
        { db, heatmapDb, bucket },
        {
          streams,
          fromDate: typeof body?.fromDate === 'string' ? body.fromDate : undefined,
          toDate: typeof body?.toDate === 'string' ? body.toDate : undefined,
          persistState: body?.persistState !== false,
        },
      );
      await writeGroundTruthManifest({ db, bucket }, { nowMs: result.checkedAtMs }).catch(() => undefined);
      return withRuntime(Response.json(result), runtimeLabel);
    } catch (err) {
      return withRuntime(
        Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 }),
        runtimeLabel,
      );
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/rehydrate') {
    if (!authUsername) return unauthorizedResponse();
    if (!bucket) return withRuntime(unavailableResponse(), runtimeLabel);
    const body = (await request.json().catch(() => ({}))) as {
      streams?: unknown;
      tickers?: unknown;
      fromDate?: unknown;
      toDate?: unknown;
      verifySha256?: unknown;
      dryRun?: unknown;
      maxPartitions?: unknown;
    } | null;
    let streams: D1ArchiveStreamName[] | undefined;
    if (Array.isArray(body?.streams) && body.streams.length > 0) {
      streams = body.streams.filter(
        (s): s is D1ArchiveStreamName =>
          typeof s === 'string' && (D1_ARCHIVE_STREAMS as readonly string[]).includes(s),
      );
    }
    const tickers = Array.isArray(body?.tickers)
      ? body.tickers.filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
      : undefined;
    try {
      const result = await rehydrateD1FromR2(
        { db, heatmapDb, bucket },
        {
          streams,
          tickers,
          fromDate: typeof body?.fromDate === 'string' ? body.fromDate : undefined,
          toDate: typeof body?.toDate === 'string' ? body.toDate : undefined,
          verifySha256: body?.verifySha256 !== false,
          dryRun: body?.dryRun === true,
          maxPartitions:
            typeof body?.maxPartitions === 'number' && Number.isFinite(body.maxPartitions)
              ? body.maxPartitions
              : undefined,
        },
      );
      return withRuntime(Response.json(result), runtimeLabel);
    } catch (err) {
      return withRuntime(
        Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 }),
        runtimeLabel,
      );
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/delete-legacy') {
    if (!authUsername) return unauthorizedResponse();
    if (!bucket || typeof bucket.delete !== 'function') {
      return withRuntime(unavailableResponse('ARCHIVE_R2 delete unavailable'), runtimeLabel);
    }
    const body = (await request.json().catch(() => null)) as { keys?: unknown } | null;
    if (!body || !Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > 500) {
      return withRuntime(Response.json({ ok: false, error: 'Expected 1..500 legacy keys' }, { status: 400 }), runtimeLabel);
    }
    const validKeys: string[] = [];
    for (const k of body.keys) {
      if (typeof k !== 'string' || !isLegacyArchiveKey(k)) {
        return withRuntime(
          Response.json(
            { ok: false, error: `Refusing non-legacy archive key: ${String(k).slice(0, 80)}` },
            { status: 400 },
          ),
          runtimeLabel,
        );
      }
      validKeys.push(k);
    }
    await bucket.delete(validKeys);
    return withRuntime(Response.json({ ok: true, deleted: validKeys.length }), runtimeLabel);
  }

  return null;
}

/**
 * Shared 15-minute scheduler pipeline for both Cloudflare Worker Cron and Node VPS:
 * runs D1 deterministic export, raw stream compaction, D1↔R2 reconciliation (after clean sweeps),
 * and refreshes `_manifests/ground-truth-latest.json`.
 */
export async function runGroundTruthCronCycle(
  deps: { db: D1DatabaseLike; heatmapDb?: D1DatabaseLike | null; bucket: R2BucketLike },
  scheduledMs = Date.now(),
): Promise<void> {
  const d1Res = await runHourlyD1ArchiveIfDue(
    { db: deps.db, heatmapDb: deps.heatmapDb, bucket: deps.bucket },
    scheduledMs,
  );

  let reconcileRan = false;
  if (!d1Res.skipped && d1Res.result?.done && !d1Res.result.state.fullRunActive) {
    let missingReconcile = false;
    if (
      !d1Res.eodSweepTriggered &&
      d1Res.result.partitionsWritten === 0 &&
      d1Res.result.partitionsDeleted === 0
    ) {
      const recRows = await deps.db
        .prepare('SELECT 1 FROM kv_store WHERE key = ? LIMIT 1')
        .bind(R2_RECONCILE_STATE_KV_KEY)
        .all()
        .then((r) => r.results ?? [])
        .catch(() => []);
      missingReconcile = recRows.length === 0;
    }
    if (
      d1Res.eodSweepTriggered ||
      d1Res.result.partitionsWritten > 0 ||
      d1Res.result.partitionsDeleted > 0 ||
      missingReconcile
    ) {
      await reconcileD1WithR2(
        { db: deps.db, heatmapDb: deps.heatmapDb, bucket: deps.bucket },
        { persistState: true, nowMs: scheduledMs },
      );
      reconcileRan = true;
    }
  }

  const d1Heavy =
    !d1Res.skipped &&
    (Boolean(d1Res.result?.state.fullRunActive) ||
      !d1Res.result?.done ||
      (d1Res.result?.partitionsWritten ?? 0) >= 10 ||
      reconcileRan);
  const rawRes = d1Heavy
    ? { skipped: true, hourSlot: d1Res.hourSlot, utcMin: d1Res.utcMin, result: undefined }
    : await runRawCompactionIfDue({ db: deps.db, bucket: deps.bucket }, scheduledMs);

  const d1Changed =
    !d1Res.skipped &&
    ((d1Res.result?.partitionsWritten ?? 0) > 0 ||
      (d1Res.result?.partitionsDeleted ?? 0) > 0 ||
      Boolean(d1Res.result?.done));
  const rawChanged =
    !rawRes.skipped &&
    ((rawRes.result?.partitionsCompacted ?? 0) > 0 || Boolean(rawRes.result?.done));

  if (reconcileRan || d1Changed || rawChanged) {
    await writeGroundTruthManifest({ db: deps.db, bucket: deps.bucket }, { nowMs: scheduledMs });
  }
}

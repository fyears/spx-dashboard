import { handleApiRequest, normalizeWatchlist, type AccountContext } from './apiCore.ts';
import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  isStockSymbol,
} from '../shared/types.ts';
import { decryptSecret, encryptSecret } from './accountCrypto.ts';
import { MarketCollectorDO } from './collectorDo.ts';
import { MarketEngine, getFamilySpec, parseTrackedSymbol } from './engine.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import { FutuOAuthManager } from './oauth.ts';
import type { FutuOAuthRefreshBrokerResult, OAuthTokenPersistence, StoredOAuthData } from './oauth.ts';
import {
  D1_ARCHIVE_STREAMS,
  isLegacyArchiveKey,
  isValidD1ArchiveKey,
  isValidPartitionedArchiveKey,
  type D1ArchiveStreamName,
  type R2BucketLike,
} from './r2Archive.ts';
import {
  exportD1ArchiveToR2,
  loadD1ArchiveState,
  runHourlyD1ArchiveIfDue,
} from './d1ArchiveExporter.ts';
import { createD1BindingStore } from './store/d1Store.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { createD1BindingHeatmapStore } from './store/heatmapD1Store.ts';
import type { MarketStore } from './store/types.ts';
import { createD1BindingVisitStore } from './store/visitsD1Store.ts';
import { handleSiteAuthGate } from './siteAuth.ts';
import { handleVisitsStatsRequest, recordVisitNonBlocking } from './visitsApi.ts';

export { MarketCollectorDO };

interface DurableObjectStubLike {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

interface DurableObjectNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): DurableObjectStubLike;
}

export interface WorkerEnv {
  DB: D1DatabaseLike;
  HEATMAP_DB?: D1DatabaseLike;
  VISITS_DB?: D1DatabaseLike;
  MARKET_COLLECTOR?: DurableObjectNamespaceLike;
  ARCHIVE_R2?: R2BucketLike;
  ASSETS?: { fetch(req: Request): Promise<Response> };
  SITE_PASSWORD?: string;
  ACCOUNT_SECRET?: string;
  COLLECTOR_ACCOUNT?: string;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

interface CfWebSocket {
  accept(): void;
  send(data: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'message', listener: (ev: { data: string | ArrayBuffer }) => void): void;
  addEventListener(type: 'close', listener: (ev: { code?: number; reason?: string }) => void): void;
  addEventListener(type: 'error', listener: () => void): void;
}

const FUTU_WS_UPSTREAM_HTTP = 'https://webapi-quote.futunn.com/ws';

function safeCloseCfWs(ws: CfWebSocket, code?: number, reason?: string): void {
  try {
    if (typeof code === 'number' && (code === 1000 || (code >= 3000 && code <= 4999))) {
      ws.close(code, reason);
    } else {
      ws.close();
    }
  } catch {
    // ignore close error
  }
}

async function handleFutuWsProxy(
  env: WorkerEnv,
  request: Request,
  store: MarketStore,
  masterSecret: string,
  username: string | null,
): Promise<Response> {
  if (!username || !masterSecret) {
    return Response.json(
      { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
      { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
    );
  }
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected Upgrade: websocket', { status: 426 });
  }

  const oauth = createWorkerFutuOAuth(env, store, username, masterSecret);
  const accessToken = await oauth.getValidAccessToken().catch(() => null);
  if (!accessToken) {
    return Response.json(
      { ok: false, error: '当前账号尚未授权 Futu OAuth' },
      { status: 401, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const upstreamRes = await fetch(FUTU_WS_UPSTREAM_HTTP, {
    headers: {
      Upgrade: 'websocket',
    },
  });
  const backendWs = (upstreamRes as Response & { webSocket?: CfWebSocket }).webSocket;
  if (!backendWs) {
    return new Response(`Upstream Futu WS upgrade failed (${upstreamRes.status})`, { status: 502 });
  }

  const pair = new (globalThis as unknown as {
    WebSocketPair: new () => { 0: CfWebSocket; 1: CfWebSocket };
  }).WebSocketPair();
  const client = pair[0];
  const server = pair[1];

  backendWs.accept();
  server.accept();

  server.addEventListener('message', (ev) => {
    try {
      // Browser must never send Futu credentials; server owns authentication.
      if (typeof ev.data === 'string') {
        try {
          const parsed = JSON.parse(ev.data) as { action?: unknown } | null;
          if (parsed && String(parsed.action ?? '').toLowerCase() === 'auth') {
            return;
          }
        } catch {
          // forward non-JSON payloads verbatim
        }
      }
      backendWs.send(ev.data);
    } catch {
      safeCloseCfWs(backendWs);
    }
  });
  backendWs.addEventListener('message', (ev) => {
    try {
      server.send(ev.data);
    } catch {
      safeCloseCfWs(server);
    }
  });
  server.addEventListener('close', (ev) => {
    safeCloseCfWs(backendWs, ev.code, ev.reason);
  });
  backendWs.addEventListener('close', (ev) => {
    safeCloseCfWs(server, ev.code, ev.reason);
  });
  server.addEventListener('error', () => {
    safeCloseCfWs(backendWs);
  });
  backendWs.addEventListener('error', () => {
    safeCloseCfWs(server);
  });

  // Perform OAuth2 auth handshake strictly on backend using D1-stored credentials.
  backendWs.send(
    JSON.stringify({
      action: 'auth',
      data: {
        auth_type: 'oauth2',
        authorization: `Bearer ${accessToken}`,
      },
    }),
  );

  return new Response(null, {
    status: 101,
    webSocket: client,
  } as ResponseInit);
}

/**
 * Account-backed OAuth persistence: stores/loads encrypted Futu OAuth strictly in
 * Cloudflare D1 `accounts.futu_oauth_enc` — never accepting or returning raw tokens in browser storage/headers.
 */
const COLLECTOR_SINGLETON_NAME = 'global-collector-v1';

function getCollectorStub(env: WorkerEnv): DurableObjectStubLike | null {
  if (!env.MARKET_COLLECTOR) return null;
  const id = env.MARKET_COLLECTOR.idFromName(COLLECTOR_SINGLETON_NAME);
  return env.MARKET_COLLECTOR.get(id);
}

function getMasterSecret(env: WorkerEnv): string {
  return env.ACCOUNT_SECRET?.trim() || env.SITE_PASSWORD?.trim() || '';
}

function notifyCollectorReload(env: WorkerEnv, waitUntil: (p: Promise<unknown>) => void): void {
  const stub = getCollectorStub(env);
  if (!stub) return;
  waitUntil(
    stub
      .fetch('https://collector/internal/control', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'reload' }),
      })
      .catch(() => undefined),
  );
}

class AccountBackedTokenPersistence implements OAuthTokenPersistence {
  private readonly store: MarketStore;
  private readonly username: string | null;
  private readonly masterSecret: string;

  constructor(opts: {
    store: MarketStore;
    username: string | null;
    masterSecret: string;
  }) {
    this.store = opts.store;
    this.username = opts.username;
    this.masterSecret = opts.masterSecret;
  }

  async load(): Promise<StoredOAuthData | null> {
    if (!this.username || !this.masterSecret) return null;
    const acc = await this.store.getAccount(this.username);
    if (!acc?.futuOAuthEnc) return null;
    const plain = await decryptSecret(acc.futuOAuthEnc, this.masterSecret);
    if (!plain) return null;
    try {
      const parsed = JSON.parse(plain) as Partial<StoredOAuthData>;
      if (parsed && parsed.accessToken && parsed.refreshToken) {
        return parsed as StoredOAuthData;
      }
    } catch {
      // ignore invalid stored payload
    }
    return null;
  }

  async save(data: StoredOAuthData): Promise<void> {
    if (!this.username || !this.masterSecret) return;
    const enc = await encryptSecret(JSON.stringify(data), this.masterSecret);
    await this.store.updateAccountCredentials(this.username, { futuOAuthEnc: enc });
  }

  async clear(): Promise<void> {
    if (!this.username) return;
    await this.store.updateAccountCredentials(this.username, { futuOAuthEnc: null });
  }
}

function createWorkerFutuOAuth(
  env: WorkerEnv,
  store: MarketStore,
  username: string | null,
  masterSecret: string,
): FutuOAuthManager {
  const persistence = new AccountBackedTokenPersistence({
    store,
    username,
    masterSecret,
  });
  const stub = username ? getCollectorStub(env) : null;
  if (!stub || !username) {
    return new FutuOAuthManager(persistence);
  }
  return new FutuOAuthManager(persistence, {
    refreshBroker: async (): Promise<FutuOAuthRefreshBrokerResult | null> => {
      const res = await stub.fetch('https://collector/internal/futu-token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username }),
      });
      if (!res.ok) return null;
      const body = (await res.json().catch(() => null)) as
        | {
            ok?: boolean;
            data?: StoredOAuthData;
            authFailed?: boolean;
            error?: string;
            status?: number;
          }
        | null;
      if (!body) return null;
      if (body.ok && body.data?.accessToken) {
        return { ok: true, data: body.data };
      }
      if (body.authFailed) {
        return {
          ok: false,
          authFailed: true,
          error: body.error,
          status: body.status,
        };
      }
      return null;
    },
  });
}

async function resolveAccountContext(
  store: MarketStore,
  username: string | null,
  masterSecret: string,
): Promise<AccountContext | undefined> {
  if (!username || !masterSecret) return undefined;
  const rec = await store.getAccount(username);
  if (!rec) return undefined;
  const [yhsKey, hmKey, futuPlain] = await Promise.all([
    decryptSecret(rec.yehangsheKeyEnc, masterSecret),
    decryptSecret(rec.yehangsheHeatmapKeyEnc, masterSecret),
    decryptSecret(rec.futuOAuthEnc, masterSecret),
  ]);
  let futuParsed: StoredOAuthData | null = null;
  if (futuPlain) {
    try {
      const p = JSON.parse(futuPlain) as Partial<StoredOAuthData>;
      if (p && p.accessToken && p.refreshToken) {
        futuParsed = p as StoredOAuthData;
      }
    } catch {
      futuParsed = null;
    }
  }
  let settings = {
    spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
    heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
  };
  if (rec.settingsJson) {
    try {
      const parsed = JSON.parse(rec.settingsJson) as {
        spotWatchlist?: unknown;
        heatmapWatchlist?: unknown;
      };
      settings = {
        spotWatchlist: normalizeWatchlist(parsed.spotWatchlist, DEFAULT_SPOT_WATCHLIST),
        heatmapWatchlist: normalizeWatchlist(parsed.heatmapWatchlist, DEFAULT_HEATMAP_WATCHLIST),
      };
    } catch {
      // keep defaults
    }
  }
  return {
    username: rec.username,
    yehangsheApiKey: yhsKey?.trim() || null,
    yehangsheHeatmapApiKey: hmKey?.trim() || null,
    hasFutuOAuth: Boolean(futuParsed),
    futuExpiresAtMs: futuParsed?.expiresAtMs ?? null,
    futuScope: futuParsed?.scope ?? null,
    settings,
    updatedAt: rec.updatedAt,
    masterSecret,
  };
}

async function createWorkerEngine(
  env: WorkerEnv,
  _request: Request,
  username: string | null,
  opts?: { skipMarketHydrate?: boolean; skipHeatmapInit?: boolean },
): Promise<{ engine: MarketEngine; store: MarketStore; account?: AccountContext }> {
  const store = createD1BindingStore(env.DB, 'spx-dashboard-db');
  const heatmapStore = createD1BindingHeatmapStore(
    env.HEATMAP_DB ?? env.DB,
    env.HEATMAP_DB ? 'spx-heatmap-db' : 'spx-dashboard-db',
  );
  const masterSecret = getMasterSecret(env);
  const oauth = createWorkerFutuOAuth(env, store, username, masterSecret);
  const rest = new FutuCloudRestClient(() => oauth.getValidAccessToken());
  const engine = new MarketEngine({ store, heatmapStore, oauth, rest });
  await engine.init(opts);
  const account = await resolveAccountContext(store, username, masterSecret);
  return { engine, store, account };
}

const LOCAL_DEV_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function isLocalDevHost(hostname: string): boolean {
  return LOCAL_DEV_HOSTS.has(hostname.toLowerCase());
}

function isHttpsRequest(request: Request, url: URL): boolean {
  if (url.protocol === 'https:') return true;
  const xfProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return xfProto === 'https';
}

function withHttpsSecurityHeaders(response: Response, isHttps: boolean): Response {
  if (
    !isHttps ||
    response.status === 101 ||
    (response as Response & { webSocket?: unknown }).webSocket
  ) {
    return response;
  }
  const headers = new Headers(response.headers);
  headers.set('Strict-Transport-Security', 'max-age=31536000');
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function fetchPrivateHtmlAsset(
  assets: WorkerEnv['ASSETS'],
  assetUrl: URL,
  unavailableMsg: string,
): Promise<Response> {
  if (!assets) {
    return new Response(unavailableMsg, { status: 404 });
  }
  const assetRes = await assets.fetch(new Request(assetUrl, { method: 'GET' }));
  const headers = new Headers(assetRes.headers);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('X-Robots-Tag', 'noindex, nofollow');
  headers.set('X-Dashboard-Runtime', 'worker');
  return new Response(assetRes.body, {
    status: assetRes.status,
    statusText: assetRes.statusText,
    headers,
  });
}

async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const visitStore = env.VISITS_DB ? createD1BindingVisitStore(env.VISITS_DB, 'spx-visits-db') : null;
  const authStore = createD1BindingStore(env.DB, 'spx-dashboard-db');
  await authStore.init();
  const masterSecret = getMasterSecret(env);
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);

  const authGate = await handleSiteAuthGate(request, {
    sessionSecret: masterSecret,
    accountStore: authStore,
    password: env.SITE_PASSWORD,
    failClosedIfUnset: true,
    rateLimitStore: visitStore,
    recordVisit: (req, action, username) =>
      recordVisitNonBlocking(visitStore, req, action, waitUntil, undefined, username),
  });
  if (authGate.response) {
    authGate.response.headers.set('X-Dashboard-Runtime', 'worker');
    return authGate.response;
  }
  const authUsername = authGate.username;

  // Standalone visits analytics API (strictly requires authenticated session; never touches market/heatmap DBs)
  if (request.method === 'GET' && url.pathname === '/api/visits/stats') {
    if (!authUsername) {
      return new Response(
        JSON.stringify({ ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' }),
        {
          status: 401,
          headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Site-Auth-Required': '1',
            'X-Dashboard-Runtime': 'worker',
          },
        },
      );
    }
    const res = await handleVisitsStatsRequest(url, visitStore, authUsername);
    res.headers.set('X-Dashboard-Runtime', 'worker');
    return res;
  }

  // Serve /visits subpage (login-only; clean `/visits` asset lookup avoids `.html` -> `/visits` redirect loop)
  if (
    request.method === 'GET' &&
    (url.pathname === '/visits' || url.pathname === '/visits/' || url.pathname === '/visits.html')
  ) {
    if (!authUsername) {
      return new Response('Unauthorized', { status: 401, headers: { 'Cache-Control': 'no-store' } });
    }
    recordVisitNonBlocking(visitStore, request, 'visit_visits', waitUntil, undefined, authUsername);
    return fetchPrivateHtmlAsset(env.ASSETS, new URL('/visits', url.origin), 'Visits page assets unavailable.');
  }

  if (
    request.method === 'GET' &&
    (url.pathname === '/skewbot' || url.pathname === '/skewbot/' || url.pathname === '/skewbot.html')
  ) {
    recordVisitNonBlocking(visitStore, request, 'visit_skewbot', waitUntil, undefined, authUsername);
    return fetchPrivateHtmlAsset(env.ASSETS, new URL('/skewbot', url.origin), 'Skewbot page assets unavailable.');
  }

  // Collector DO live WebSocket hub + control/status/skewbot endpoints
  if (url.pathname === '/api/ws/live') {
    const stub = getCollectorStub(env);
    if (!stub) {
      return Response.json({ ok: false, error: 'MARKET_COLLECTOR binding unavailable' }, { status: 503 });
    }
    const doUrl = new URL(`https://collector/ws${url.search}`);
    return stub.fetch(new Request(doUrl, request));
  }

  if (request.method === 'GET' && url.pathname === '/api/collector/status') {
    const stub = getCollectorStub(env);
    if (!stub) {
      return Response.json({ ok: false, error: 'MARKET_COLLECTOR binding unavailable' }, { status: 503 });
    }
    const res = await stub.fetch('https://collector/internal/status');
    const out = new Response(res.body, res);
    out.headers.set('X-Dashboard-Runtime', 'worker');
    return out;
  }

  if (request.method === 'POST' && url.pathname === '/api/collector/control') {
    const stub = getCollectorStub(env);
    if (!stub) {
      return Response.json({ ok: false, error: 'MARKET_COLLECTOR binding unavailable' }, { status: 503 });
    }
    recordVisitNonBlocking(visitStore, request, 'collector_control', waitUntil, undefined, authUsername);
    const res = await stub.fetch('https://collector/internal/control', {
      method: 'POST',
      headers: request.headers,
      body: request.body,
    });
    const out = new Response(res.body, res);
    out.headers.set('X-Dashboard-Runtime', 'worker');
    return out;
  }

  if (request.method === 'GET' && url.pathname === '/api/skewbot/spx/live') {
    const stub = getCollectorStub(env);
    if (!stub) {
      return Response.json({ ok: true, frame: null });
    }
    const res = await stub.fetch('https://collector/internal/skewbot-live');
    const out = new Response(res.body, res);
    out.headers.set('X-Dashboard-Runtime', 'worker');
    return out;
  }

  if (request.method === 'GET' && url.pathname === '/api/archive/list') {
    if (!env.ARCHIVE_R2) {
      return Response.json({ ok: false, prefix: '', truncated: false, cursor: null, objects: [], error: 'ARCHIVE_R2 unavailable' }, { status: 503 });
    }
    const prefix = (url.searchParams.get('prefix') || '').replace(/^\/+/, '');
    const limitRaw = Number(url.searchParams.get('limit') || 50);
    const limit = Math.max(1, Math.min(1000, Number.isFinite(limitRaw) ? Math.floor(limitRaw) : 50));
    const cursor = url.searchParams.get('cursor') || undefined;
    const listed = await env.ARCHIVE_R2.list({
      prefix: prefix || undefined,
      limit,
      cursor,
      include: ['customMetadata'],
    });
    return Response.json({
      ok: true,
      prefix,
      truncated: listed.truncated,
      cursor: listed.cursor ?? null,
      objects: listed.objects.map((o) => ({
        key: o.key,
        size: o.size,
        uploadedAt: o.uploaded instanceof Date ? o.uploaded.toISOString() : null,
        customMetadata: o.customMetadata,
      })),
    });
  }

  if (request.method === 'PUT' && url.pathname === '/api/archive/object') {
    if (!authUsername) {
      return Response.json(
        { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
      );
    }
    if (!env.ARCHIVE_R2) {
      return Response.json({ ok: false, error: 'ARCHIVE_R2 unavailable' }, { status: 503 });
    }
    const key = (url.searchParams.get('key') || '').trim();
    if (!isValidPartitionedArchiveKey(key) && !isValidD1ArchiveKey(key)) {
      return Response.json({ ok: false, error: 'Invalid partitioned archive key' }, { status: 400 });
    }
    const buf = new Uint8Array(await request.arrayBuffer());
    if (
      buf.byteLength < 20 ||
      buf.byteLength > 32 * 1024 * 1024 ||
      buf[0] !== 0x1f ||
      buf[1] !== 0x8b
    ) {
      return Response.json({ ok: false, error: 'Invalid gzipped NDJSON body' }, { status: 400 });
    }
    const segments = key.split('/');
    const keyStream = segments[0]!;
    const keyTicker = segments[1]!;
    const hdr = (name: string): string => (request.headers.get(name) || '').trim();
    const metaStream = hdr('x-archive-stream') || keyStream;
    const metaTicker = hdr('x-archive-ticker') || keyTicker;
    if (metaStream !== keyStream || metaTicker !== keyTicker) {
      return Response.json(
        { ok: false, error: 'Archive metadata headers do not match key partition' },
        { status: 400 },
      );
    }
    const customMetadata: Record<string, string> = {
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
    const partitionHdr = hdr('x-archive-partition');
    if (partitionHdr) {
      customMetadata.partition = partitionHdr.slice(0, 32);
    }
    const sourceHdr = hdr('x-archive-source');
    if (sourceHdr) {
      customMetadata.source = sourceHdr.slice(0, 64);
    }
    const backfilledAtHdr = hdr('x-archive-backfilled-at-ms');
    if (backfilledAtHdr) {
      customMetadata.backfilled_at_ms = backfilledAtHdr.slice(0, 32);
    }
    const exportedAtHdr = hdr('x-archive-exported-at-ms');
    if (exportedAtHdr) {
      customMetadata.exported_at_ms = exportedAtHdr.slice(0, 32);
    }
    await env.ARCHIVE_R2.put(key, buf, {
      httpMetadata: {
        contentType: 'application/x-ndjson',
        contentEncoding: 'gzip',
      },
      customMetadata,
    });
    return Response.json({
      ok: true,
      key,
      gzBytes: buf.byteLength,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/archive/d1-status') {
    if (!authUsername) {
      return Response.json(
        { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
      );
    }
    return Response.json({
      ok: true,
      state: await loadD1ArchiveState(env.DB),
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/export-d1') {
    if (!authUsername) {
      return Response.json(
        { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
      );
    }
    if (!env.ARCHIVE_R2) {
      return Response.json({ ok: false, error: 'ARCHIVE_R2 unavailable' }, { status: 503 });
    }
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
        return Response.json({ ok: false, error: 'Invalid D1 archive streams' }, { status: 400 });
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
        { db: env.DB, heatmapDb: env.HEATMAP_DB, bucket: env.ARCHIVE_R2 },
        {
          mode,
          streams,
          maxPartitions,
          reset,
          source: mode === 'full' ? 'd1-backfill-archive' : 'd1-manual-archive',
        },
      );
      return Response.json(result);
    } catch (err) {
      return Response.json(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        { status: 500 },
      );
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/archive/delete-legacy') {
    if (!authUsername) {
      return Response.json(
        { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
      );
    }
    if (!env.ARCHIVE_R2 || typeof env.ARCHIVE_R2.delete !== 'function') {
      return Response.json({ ok: false, error: 'ARCHIVE_R2 delete unavailable' }, { status: 503 });
    }
    const body = (await request.json().catch(() => null)) as { keys?: unknown } | null;
    if (!body || !Array.isArray(body.keys) || body.keys.length < 1 || body.keys.length > 500) {
      return Response.json({ ok: false, error: 'Expected 1..500 legacy keys' }, { status: 400 });
    }
    const validKeys: string[] = [];
    for (const k of body.keys) {
      if (typeof k !== 'string' || !isLegacyArchiveKey(k)) {
        return Response.json(
          { ok: false, error: `Refusing non-legacy archive key: ${String(k).slice(0, 80)}` },
          { status: 400 },
        );
      }
      validKeys.push(k);
    }
    await env.ARCHIVE_R2.delete(validKeys);
    return Response.json({ ok: true, deleted: validKeys.length });
  }

  if (request.method === 'GET' && url.pathname === '/api/yehangshe/option-quote-history') {
    if (!authUsername) {
      return Response.json(
        { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
      );
    }
    const contract = (url.searchParams.get('contract') || '').trim().toUpperCase();
    const fromDate = (url.searchParams.get('from') || '').trim();
    const toDate = (url.searchParams.get('to') || '').trim();
    const limitRaw = url.searchParams.get('limit');
    const cursor = (url.searchParams.get('cursor') || '').trim();
    if (
      !/^[A-Z]{1,6}\d{6}[CP]\d{8}$/.test(contract) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(fromDate) ||
      !/^\d{4}-\d{2}-\d{2}$/.test(toDate) ||
      cursor.length > 512
    ) {
      return Response.json({ ok: false, error: 'Invalid query parameters' }, { status: 400 });
    }
    let limitStr = '';
    if (limitRaw !== null && limitRaw !== '') {
      const limitNum = Number(limitRaw);
      if (!Number.isInteger(limitNum) || limitNum < 1 || limitNum > 1000) {
        return Response.json({ ok: false, error: 'Invalid limit parameter (1..1000)' }, { status: 400 });
      }
      limitStr = String(limitNum);
    }
    const accountRec = await authStore.getAccount(authUsername);
    const encKey = accountRec?.yehangsheKeyEnc || accountRec?.yehangsheHeatmapKeyEnc || null;
    const apiKey = masterSecret && encKey ? (await decryptSecret(encKey, masterSecret))?.trim() ?? '' : '';
    if (!apiKey) {
      return Response.json({ ok: false, error: '当前账号尚未配置夜航社 API Key' }, { status: 401 });
    }
    const upstreamUrl = new URL(
      `https://api.yehangshe.com/v1/options/contract-quote-history/${encodeURIComponent(contract)}`,
    );
    upstreamUrl.searchParams.set('from', fromDate);
    upstreamUrl.searchParams.set('to', toDate);
    if (limitStr) upstreamUrl.searchParams.set('limit', limitStr);
    if (cursor) upstreamUrl.searchParams.set('cursor', cursor);
    const upstreamRes = await fetch(upstreamUrl.toString(), {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(20_000),
    });
    const outHeaders = new Headers({
      'Content-Type': upstreamRes.headers.get('content-type') || 'application/json; charset=utf-8',
      'Cache-Control': 'private, no-store',
      'X-Dashboard-Runtime': 'worker',
    });
    const retryAfter = upstreamRes.headers.get('retry-after');
    if (retryAfter) {
      outHeaders.set('Retry-After', retryAfter);
    }
    return new Response(await upstreamRes.arrayBuffer(), {
      status: upstreamRes.status,
      headers: outHeaders,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/archive/download') {
    if (!env.ARCHIVE_R2) {
      return Response.json({ ok: false, error: 'ARCHIVE_R2 unavailable' }, { status: 503 });
    }
    const key = (url.searchParams.get('key') || '').trim();
    if (!key || key.startsWith('/') || key.includes('..')) {
      return Response.json({ ok: false, error: 'Invalid archive key' }, { status: 400 });
    }
    const obj = await env.ARCHIVE_R2.get(key);
    if (!obj) {
      return Response.json({ ok: false, error: 'Archive object not found' }, { status: 404 });
    }
    const buf = await obj.arrayBuffer();
    const filename = key.split('/').pop() || 'archive.ndjson.gz';
    return new Response(buf, {
      status: 200,
      headers: {
        'Content-Type': 'application/gzip',
        'Content-Disposition': `attachment; filename="${filename}"`,
        'Cache-Control': 'private, no-store',
        'X-Archive-Meta': JSON.stringify(obj.customMetadata ?? {}),
        'X-Dashboard-Runtime': 'worker',
      },
    });
  }

  // Lightweight SSE compatibility on CF Workers: pushes fresh snapshot from D1 + account/header token
  if (request.method === 'GET' && url.pathname === '/api/stream') {
    const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
    const family = getFamilySpec(symbol).family;
    const { engine } = await createWorkerEngine(env, request, authUsername);
    await engine.syncMarketStates();
    await engine.runBackgroundSync(false, { family, skipFreshDaily: true });
    const snap = engine.getSnapshot(symbol);
    const body = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\nretry: 5000\n\n`;
    const headers = new Headers({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Dashboard-Runtime': 'worker',
    });
    return new Response(body, { status: 200, headers });
  }

  // Same-origin WebSocket proxy for Futu cloud quote push (worker injects D1 OAuth credentials server-side)
  if (url.pathname === '/api/futu/ws') {
    return handleFutuWsProxy(env, request, authStore, masterSecret, authUsername);
  }

  if (url.pathname.startsWith('/api/')) {
    const isLease = url.pathname === '/api/yehangshe/ws-lease';
    const isStraddle = url.pathname.startsWith('/api/straddle/');
    const isSkewbot = url.pathname.startsWith('/api/skewbot/');
    // Generic single-stock chart requests are served straight from Futu REST (no D1 hydrate / family sync).
    const isStockReq =
      isStockSymbol(url.searchParams.get('symbol')) &&
      ['/api/snapshot', '/api/history', '/api/daily', '/api/refresh'].includes(url.pathname);
    const skipMarketHydrate =
      isLease ||
      isStraddle ||
      isSkewbot ||
      isStockReq ||
      url.pathname.startsWith('/api/heatmap/') ||
      url.pathname.startsWith('/api/account/');
    const { engine, account } = await createWorkerEngine(env, request, authUsername, {
      skipMarketHydrate,
      skipHeatmapInit: isLease || isStraddle || isSkewbot || isStockReq || url.pathname.startsWith('/api/account/'),
    });
    if (url.pathname === '/api/snapshot' && !isStockReq && url.searchParams.get('provider') !== 'yehangshe') {
      const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
      const family = getFamilySpec(symbol).family;
      await engine.syncMarketStates();
      await engine.runBackgroundSync(false, { family, skipFreshDaily: true });
      if (url.searchParams.get('repairVol') === '1') {
        await engine.repairZeroVolumeIndexBarsFromFutu(true);
      }
    }
    const apiRes = await handleApiRequest(request, engine, {
      account,
      onOAuthAuthorized: () => notifyCollectorReload(env, waitUntil),
      onOAuthLogout: () => notifyCollectorReload(env, waitUntil),
      onAccountCredentialsChanged: () => notifyCollectorReload(env, waitUntil),
      waitUntil,
      recordVisit: (req, action, username) =>
        recordVisitNonBlocking(visitStore, req, action, waitUntil, undefined, username ?? authUsername),
    });
    if (apiRes) {
      apiRes.headers.set('X-Dashboard-Runtime', 'worker');
      return apiRes;
    }
  }

  // Backend-only site visit tracking for main HTML entrypoints
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    recordVisitNonBlocking(visitStore, request, 'visit_site', waitUntil, undefined, authUsername);
  }

  if (env.ASSETS) {
    return env.ASSETS.fetch(request);
  }
  return new Response('SPX Dashboard Cloudflare Worker API ready.', {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
}

/**
 * Cloudflare Worker entrypoint (`wrangler deploy`).
 * Uses native D1 binding (`env.DB`) + Cloudflare Workers Static Assets (`dist/`).
 */
export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    const isHttps = isHttpsRequest(request, url);

    if (!isHttps && !isLocalDevHost(url.hostname)) {
      const method = request.method.toUpperCase();
      if (method === 'GET' || method === 'HEAD') {
        const httpsUrl = new URL(request.url);
        httpsUrl.protocol = 'https:';
        return new Response(null, {
          status: 301,
          headers: {
            Location: httpsUrl.toString(),
            'Cache-Control': 'public, max-age=3600',
            'X-Dashboard-Runtime': 'worker',
          },
        });
      }
      return new Response(JSON.stringify({ ok: false, error: 'HTTPS is required' }), {
        status: 426,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
          Upgrade: 'TLS/1.2, HTTP/1.1',
          'X-Dashboard-Runtime': 'worker',
        },
      });
    }

    const res = await handleWorkerRequest(request, env, ctx);
    return withHttpsSecurityHeaders(res, isHttps);
  },

  async scheduled(
    event: { scheduledTime?: number; cron?: string } | undefined,
    env: WorkerEnv,
    ctx: WorkerExecutionContext,
  ): Promise<void> {
    const stub = getCollectorStub(env);
    if (stub) {
      ctx.waitUntil(
        stub
          .fetch('https://collector/internal/watchdog', { method: 'POST' })
          .catch(() => undefined),
      );
    }
    if (env.ARCHIVE_R2) {
      ctx.waitUntil(
        runHourlyD1ArchiveIfDue(
          { db: env.DB, heatmapDb: env.HEATMAP_DB, bucket: env.ARCHIVE_R2 },
          event?.scheduledTime,
        ).catch((err) => {
          console.warn('[cron:d1-archive]', err instanceof Error ? err.message : err);
        }),
      );
    }
  },
};

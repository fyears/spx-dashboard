import { handleApiRequest, normalizeWatchlist, type AccountContext } from './apiCore.ts';
import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  isStockSymbol,
  type CollectorStatusResponse,
  type HiroBackfillItemResult,
  type HiroBackfillRequest,
} from '../shared/types.ts';
import { decryptSecret, encryptSecret } from './accountCrypto.ts';
import { MarketCollectorDO } from './collectorDo.ts';
import { exportD1ArchiveToR2 } from './d1ArchiveExporter.ts';
import { MarketEngine, getFamilySpec, parseTrackedSymbol } from './engine.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import { listR2FlowDatesForTicker, reconstructHiroFromR2Date } from './hiroBackfill.ts';
import { FutuOAuthManager } from './oauth.ts';
import type { FutuOAuthRefreshBrokerResult, OAuthTokenPersistence, StoredOAuthData } from './oauth.ts';
import { handleArchiveApiRequest, runGroundTruthCronCycle } from './archiveApi.ts';
import { handleHealthOverviewRequest } from './healthApi.ts';
import { type R2BucketLike } from './r2Archive.ts';
import { createD1BindingStore } from './store/d1Store.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { createD1BindingHeatmapStore } from './store/heatmapD1Store.ts';
import type { MarketStore } from './store/types.ts';
import { createD1BindingVisitStore } from './store/visitsD1Store.ts';
import { handleSiteAuthGate } from './siteAuth.ts';
import { handleVisitsStatsRequest, recordVisitNonBlocking } from './visitsApi.ts';
import { formatEtDate } from './yehangsheRest.ts';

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
  opts?: { skipMarketHydrate?: boolean; skipHeatmapInit?: boolean; existingStore?: MarketStore },
): Promise<{ engine: MarketEngine; store: MarketStore; account?: AccountContext }> {
  const store = opts?.existingStore ?? createD1BindingStore(env.DB, 'spx-dashboard-db');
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

  if (request.method === 'GET' && url.pathname === '/api/health/overview') {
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
    const includeQuota = url.searchParams.get('includeQuota') === '1';
    const stub = getCollectorStub(env);
    const [collectorStatus, accRec] = await Promise.all([
      stub
        ? stub
            .fetch('https://collector/internal/status')
            .then((r) => (r.ok ? (r.json() as Promise<CollectorStatusResponse>) : null))
            .catch(() => null)
        : Promise.resolve(null),
      authStore.getAccount(authUsername).catch(() => null),
    ]);
    let yehangsheMarketKey: string | null = null;
    let yehangsheHeatmapKey: string | null = null;
    if (includeQuota && masterSecret && accRec) {
      const [k1, k2] = await Promise.all([
        decryptSecret(accRec.yehangsheKeyEnc, masterSecret),
        decryptSecret(accRec.yehangsheHeatmapKeyEnc, masterSecret),
      ]);
      yehangsheMarketKey = k1?.trim() || null;
      yehangsheHeatmapKey = k2?.trim() || null;
    }
    let settings = {
      spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
      heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
    };
    if (accRec?.settingsJson) {
      try {
        const parsed = JSON.parse(accRec.settingsJson) as {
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
    return handleHealthOverviewRequest(url, {
      db: env.DB,
      heatmapDb: env.HEATMAP_DB,
      visitsDb: env.VISITS_DB,
      bucket: env.ARCHIVE_R2 ?? null,
      collectorStatus,
      accountSummary: {
        username: accRec?.username ?? authUsername,
        hasYehangsheKey: Boolean(accRec?.yehangsheKeyEnc),
        hasYehangsheHeatmapKey: Boolean(accRec?.yehangsheHeatmapKeyEnc),
        hasFutuOAuth: Boolean(accRec?.futuOAuthEnc),
        spotWatchlist: settings.spotWatchlist,
        heatmapWatchlist: settings.heatmapWatchlist,
      },
      runtimeLabel: 'worker',
      viewerUsername: authUsername,
      yehangsheMarketKey,
      yehangsheHeatmapKey,
    });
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

  // Serve /health subpage (login-only; clean `/health` asset lookup avoids `.html` -> `/health` redirect loop)
  if (
    request.method === 'GET' &&
    (url.pathname === '/health' || url.pathname === '/health/' || url.pathname === '/health.html')
  ) {
    if (!authUsername) {
      return new Response('Unauthorized', { status: 401, headers: { 'Cache-Control': 'no-store' } });
    }
    recordVisitNonBlocking(visitStore, request, 'visit_health', waitUntil, undefined, authUsername);
    return fetchPrivateHtmlAsset(env.ASSETS, new URL('/health', url.origin), 'Health page assets unavailable.');
  }

  if (
    request.method === 'GET' &&
    (url.pathname === '/skewbot' || url.pathname === '/skewbot/' || url.pathname === '/skewbot.html')
  ) {
    recordVisitNonBlocking(visitStore, request, 'visit_skewbot', waitUntil, undefined, authUsername);
    return fetchPrivateHtmlAsset(env.ASSETS, new URL('/skewbot', url.origin), 'Skewbot page assets unavailable.');
  }

  if (
    request.method === 'GET' &&
    (url.pathname === '/hiro' || url.pathname === '/hiro/' || url.pathname === '/hiro.html')
  ) {
    recordVisitNonBlocking(visitStore, request, 'visit_hiro', waitUntil, undefined, authUsername);
    return fetchPrivateHtmlAsset(env.ASSETS, new URL('/hiro', url.origin), 'HIRO page assets unavailable.');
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

  if (request.method === 'GET' && url.pathname === '/api/hiro/spx/live') {
    const stub = getCollectorStub(env);
    if (!stub) {
      return Response.json({
        ok: true,
        ticker: 'SPX',
        sessionDate: formatEtDate(Date.now()),
        point: null,
        latestSpot: null,
        updatedAtMs: null,
      });
    }
    const res = await stub.fetch('https://collector/internal/hiro-live');
    const out = new Response(res.body, res);
    out.headers.set('X-Dashboard-Runtime', 'worker');
    return out;
  }

  if (request.method === 'GET' && url.pathname === '/api/straddle/live') {
    const ticker = (url.searchParams.get('ticker') ?? '').trim().toUpperCase();
    if (/^[A-Z0-9._-]{1,16}$/.test(ticker)) {
      const stub = getCollectorStub(env);
      if (stub) {
        try {
          const doRes = await stub.fetch(
            `https://collector/internal/straddle-live?ticker=${encodeURIComponent(ticker)}`,
          );
          if (doRes.ok) {
            const payload = (await doRes.json()) as {
              ok?: boolean;
              point?: unknown;
            };
            if (payload?.point) {
              return Response.json(
                { ok: true, ticker, point: payload.point },
                { headers: { 'X-Dashboard-Runtime': 'worker' } },
              );
            }
          }
        } catch {
          // Fall through to Futu / D1 engine path
        }
      }
    }
  }

  if (request.method === 'POST' && url.pathname === '/api/hiro/spx/backfill') {
    if (!authUsername) {
      return Response.json(
        { ok: false, results: [], totalWritten: 0, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
      );
    }
    if (!env.ARCHIVE_R2) {
      return Response.json(
        { ok: false, results: [], totalWritten: 0, error: 'ARCHIVE_R2 binding unavailable' },
        { status: 503 },
      );
    }
    const body = (await request.json().catch(() => ({}))) as Partial<HiroBackfillRequest> | null;
    const reqDate = typeof body?.date === 'string' ? body.date.trim() : '';
    if (reqDate && !/^\d{4}-\d{2}-\d{2}$/.test(reqDate)) {
      return Response.json(
        { ok: false, results: [], totalWritten: 0, error: 'Invalid date format (expected YYYY-MM-DD)' },
        { status: 400 },
      );
    }
    const stepSec = typeof body?.stepSec === 'number' && Number.isFinite(body.stepSec) ? body.stepSec : 5;
    try {
      const heatmapStore = createD1BindingHeatmapStore(
        env.HEATMAP_DB ?? env.DB,
        env.HEATMAP_DB ? 'spx-heatmap-db' : 'spx-dashboard-db',
      );
      await heatmapStore.init();

      let targetDates: string[];
      if (body?.all) {
        const allDates = await listR2FlowDatesForTicker(env.ARCHIVE_R2, 'SPX');
        targetDates = allDates.slice(0, 10);
      } else if (reqDate) {
        targetDates = [reqDate];
      } else {
        const allDates = await listR2FlowDatesForTicker(env.ARCHIVE_R2, 'SPX');
        targetDates = [allDates[0] ?? formatEtDate(Date.now())];
      }

      const results: HiroBackfillItemResult[] = [];
      let totalWritten = 0;
      for (const sessionDate of targetDates) {
        const resItem = await reconstructHiroFromR2Date(
          {
            bucket: env.ARCHIVE_R2,
            store: authStore,
            heatmapStore,
          },
          {
            ticker: 'SPX',
            sessionDate,
            stepSec,
          },
        );
        results.push(resItem);
        totalWritten += resItem.written;
      }

      if (totalWritten > 0) {
        waitUntil(
          exportD1ArchiveToR2(
            {
              db: env.DB,
              heatmapDb: env.HEATMAP_DB,
              bucket: env.ARCHIVE_R2,
            },
            { streams: ['hiro_points'] },
          ).catch((err) => console.warn('[hiro-backfill:r2-export]', err)),
        );
      }

      return Response.json(
        { ok: true, results, totalWritten },
        { headers: { 'X-Dashboard-Runtime': 'worker', 'Cache-Control': 'no-store' } },
      );
    } catch (err) {
      return Response.json(
        {
          ok: false,
          results: [],
          totalWritten: 0,
          error: err instanceof Error ? err.message : String(err),
        },
        { status: 500, headers: { 'X-Dashboard-Runtime': 'worker' } },
      );
    }
  }

  if (url.pathname.startsWith('/api/archive/')) {
    const archiveRes = await handleArchiveApiRequest(request, url, {
      db: env.DB,
      heatmapDb: env.HEATMAP_DB,
      bucket: env.ARCHIVE_R2 ?? null,
      authUsername,
      runtimeLabel: 'worker',
    });
    if (archiveRes) return archiveRes;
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
    const { engine } = await createWorkerEngine(env, request, authUsername, {
      existingStore: authStore,
    });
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
    const isHiro = url.pathname.startsWith('/api/hiro/');
    // Generic single-stock chart requests are served straight from Futu REST (no D1 hydrate / family sync).
    const isStockReq =
      isStockSymbol(url.searchParams.get('symbol')) &&
      ['/api/snapshot', '/api/history', '/api/daily', '/api/refresh'].includes(url.pathname);
    const skipMarketHydrate =
      isLease ||
      isStraddle ||
      isSkewbot ||
      isHiro ||
      isStockReq ||
      url.pathname.startsWith('/api/heatmap/') ||
      url.pathname.startsWith('/api/account/');
    const { engine, account } = await createWorkerEngine(env, request, authUsername, {
      skipMarketHydrate,
      skipHeatmapInit: isLease || isStraddle || isSkewbot || isStockReq || url.pathname.startsWith('/api/account/'),
      existingStore: authStore,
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
      r2Bucket: env.ARCHIVE_R2 ?? null,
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
        runGroundTruthCronCycle(
          { db: env.DB, heatmapDb: env.HEATMAP_DB, bucket: env.ARCHIVE_R2 },
          event?.scheduledTime,
        ).catch((err) => {
          console.warn('[cron:ground-truth]', err instanceof Error ? err.message : err);
        }),
      );
    }
  },
};

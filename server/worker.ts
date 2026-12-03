import { handleApiRequest } from './apiCore.ts';
import { isStockSymbol } from '../shared/types.ts';
import { MarketEngine, getFamilySpec, parseTrackedSymbol } from './engine.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import { FutuOAuthManager } from './oauth.ts';
import type { OAuthTokenPersistence, StoredOAuthData } from './oauth.ts';
import { createD1BindingStore } from './store/d1Store.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { createD1BindingHeatmapStore } from './store/heatmapD1Store.ts';
import { createD1BindingVisitStore } from './store/visitsD1Store.ts';
import { handleSiteAuthGate } from './siteAuth.ts';
import { handleVisitsStatsRequest, recordVisitNonBlocking } from './visitsApi.ts';

export interface WorkerEnv {
  DB: D1DatabaseLike;
  HEATMAP_DB?: D1DatabaseLike;
  VISITS_DB?: D1DatabaseLike;
  ASSETS?: { fetch(req: Request): Promise<Response> };
  SITE_PASSWORD?: string;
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

async function handleFutuWsProxy(request: Request): Promise<Response> {
  if (request.headers.get('Upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected Upgrade: websocket', { status: 426 });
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

  return new Response(null, {
    status: 101,
    webSocket: client,
  } as ResponseInit);
}

/**
 * Request-scoped OAuth persistence: reads only from the caller's `X-Futu-OAuth` header
 * (browser localStorage). Never reads from or writes to D1 `kv_store`, ensuring
 * unauthorized visitors can never use the site owner's Futu quota or permissions.
 */
class RequestScopedTokenPersistence implements OAuthTokenPersistence {
  private data: StoredOAuthData | null;

  constructor(initial: StoredOAuthData | null) {
    this.data = initial;
  }

  async load(): Promise<StoredOAuthData | null> {
    return this.data;
  }

  async save(data: StoredOAuthData): Promise<void> {
    this.data = data;
  }

  async clear(): Promise<void> {
    this.data = null;
  }
}

async function createWorkerEngine(
  env: WorkerEnv,
  request: Request,
  opts?: { skipMarketHydrate?: boolean; skipHeatmapInit?: boolean },
): Promise<MarketEngine> {
  const store = createD1BindingStore(env.DB, 'spx-dashboard-db');
  const heatmapStore = createD1BindingHeatmapStore(
    env.HEATMAP_DB ?? env.DB,
    env.HEATMAP_DB ? 'spx-heatmap-db' : 'spx-dashboard-db',
  );
  const headerToken = FutuOAuthManager.parseHeaderToken(request.headers.get('x-futu-oauth'));
  const oauth = new FutuOAuthManager(new RequestScopedTokenPersistence(headerToken));
  const rest = new FutuCloudRestClient(() => oauth.getValidAccessToken());
  const engine = new MarketEngine({ store, heatmapStore, oauth, rest });
  await engine.init(opts);
  return engine;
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

async function handleWorkerRequest(
  request: Request,
  env: WorkerEnv,
  ctx: WorkerExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  const visitStore = env.VISITS_DB ? createD1BindingVisitStore(env.VISITS_DB, 'spx-visits-db') : null;
  const waitUntil = (p: Promise<unknown>) => ctx.waitUntil(p);

  const authRes = await handleSiteAuthGate(request, {
    password: env.SITE_PASSWORD,
    failClosedIfUnset: true,
    rateLimitStore: visitStore,
    recordVisit: (req, action) => recordVisitNonBlocking(visitStore, req, action, waitUntil),
  });
  if (authRes) {
    authRes.headers.set('X-Dashboard-Runtime', 'worker');
    return authRes;
  }

  // Standalone visits analytics API (uses dedicated VISITS_DB only; never touches market/heatmap DBs)
  if (request.method === 'GET' && url.pathname === '/api/visits/stats') {
    const res = await handleVisitsStatsRequest(url, visitStore);
    res.headers.set('X-Dashboard-Runtime', 'worker');
    return res;
  }

  // Serve /visits subpage (does not count as main site visit)
  // Pass clean `/visits` path so Cloudflare Static Assets resolves `visits.html` directly without a `.html` -> `/visits` redirect loop.
  if (request.method === 'GET' && (url.pathname === '/visits' || url.pathname === '/visits/')) {
    if (env.ASSETS) {
      const assetUrl = new URL('/visits', url.origin);
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    return new Response('Visits page assets unavailable.', { status: 404 });
  }

  if (request.method === 'GET' && (url.pathname === '/skewbot' || url.pathname === '/skewbot/')) {
    if (env.ASSETS) {
      const assetUrl = new URL('/skewbot', url.origin);
      return env.ASSETS.fetch(new Request(assetUrl, request));
    }
    return new Response('Skewbot page assets unavailable.', { status: 404 });
  }

  // Lightweight SSE compatibility on CF Workers: pushes fresh snapshot from D1 + caller's own header token
  if (request.method === 'GET' && url.pathname === '/api/stream') {
    const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
    const family = getFamilySpec(symbol).family;
    const engine = await createWorkerEngine(env, request);
    await engine.syncMarketStates();
    await engine.runBackgroundSync(false, { family, skipFreshDaily: true });
    const snap = engine.getSnapshot(symbol);
    const body = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\nretry: 5000\n\n`;
    const headers = new Headers({
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      'X-Dashboard-Runtime': 'worker',
    });
    const refreshed = engine.oauth.consumeRefreshedData();
    if (refreshed) {
      headers.set('X-Futu-OAuth-Refreshed', JSON.stringify(refreshed));
    }
    return new Response(body, { status: 200, headers });
  }

  // Same-origin WebSocket proxy for Futu cloud quote push (strips browser Origin header rejected by webapi-quote.futunn.com)
  if (url.pathname === '/api/futu/ws') {
    return handleFutuWsProxy(request);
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
      isLease || isStraddle || isSkewbot || isStockReq || url.pathname.startsWith('/api/heatmap/');
    const engine = await createWorkerEngine(env, request, {
      skipMarketHydrate,
      skipHeatmapInit: isLease || isStraddle || isSkewbot || isStockReq,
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
      waitUntil,
      recordVisit: (req, action) => recordVisitNonBlocking(visitStore, req, action, waitUntil),
    });
    if (apiRes) {
      apiRes.headers.set('X-Dashboard-Runtime', 'worker');
      return apiRes;
    }
  }

  // Backend-only site visit tracking for main HTML entrypoints
  if (request.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    recordVisitNonBlocking(visitStore, request, 'visit_site', waitUntil);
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
};

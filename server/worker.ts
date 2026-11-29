import { handleApiRequest } from './apiCore.ts';
import { MarketEngine, parseTrackedSymbol } from './engine.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import { FutuOAuthManager } from './oauth.ts';
import type { OAuthTokenPersistence, StoredOAuthData } from './oauth.ts';
import { createD1BindingStore } from './store/d1Store.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { createD1BindingHeatmapStore } from './store/heatmapD1Store.ts';

export interface WorkerEnv {
  DB: D1DatabaseLike;
  HEATMAP_DB?: D1DatabaseLike;
  ASSETS?: { fetch(req: Request): Promise<Response> };
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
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

async function createWorkerEngine(env: WorkerEnv, request: Request): Promise<MarketEngine> {
  const store = createD1BindingStore(env.DB, 'spx-dashboard-db');
  const heatmapStore = createD1BindingHeatmapStore(
    env.HEATMAP_DB ?? env.DB,
    env.HEATMAP_DB ? 'spx-heatmap-db' : 'spx-dashboard-db',
  );
  const headerToken = FutuOAuthManager.parseHeaderToken(request.headers.get('x-futu-oauth'));
  const oauth = new FutuOAuthManager(new RequestScopedTokenPersistence(headerToken));
  const rest = new FutuCloudRestClient(() => oauth.getValidAccessToken());
  const engine = new MarketEngine({ store, heatmapStore, oauth, rest });
  await engine.init();
  return engine;
}

/**
 * Cloudflare Worker entrypoint (`wrangler deploy`).
 * Uses native D1 binding (`env.DB`) + Cloudflare Workers Static Assets (`dist/`).
 */
export default {
  async fetch(request: Request, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Lightweight SSE compatibility on CF Workers: pushes fresh snapshot from D1 + caller's own header token
    if (request.method === 'GET' && url.pathname === '/api/stream') {
      const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
      const engine = await createWorkerEngine(env, request);
      await engine.syncMarketStates();
      await engine.runBackgroundSync(false);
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

    if (url.pathname.startsWith('/api/')) {
      const engine = await createWorkerEngine(env, request);
      if (url.pathname === '/api/snapshot' && url.searchParams.get('provider') !== 'yehangshe') {
        await engine.syncMarketStates();
        await engine.runBackgroundSync(false);
      }
      const apiRes = await handleApiRequest(request, engine, {
        waitUntil: (p) => ctx.waitUntil(p),
      });
      if (apiRes) {
        apiRes.headers.set('X-Dashboard-Runtime', 'worker');
        return apiRes;
      }
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('SPX Dashboard Cloudflare Worker API ready.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },
};

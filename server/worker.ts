import { handleApiRequest } from './apiCore.ts';
import { MarketEngine, parseTrackedSymbol } from './engine.ts';
import { FutuCloudRestClient } from './futuRest.ts';
import { FutuOAuthManager } from './oauth.ts';
import type { OAuthTokenPersistence, StoredOAuthData } from './oauth.ts';
import { createD1BindingStore } from './store/d1Store.ts';
import type { D1DatabaseLike } from './store/d1Store.ts';
import { createD1BindingHeatmapStore } from './store/heatmapD1Store.ts';
import type { MarketStore } from './store/types.ts';

export interface WorkerEnv {
  DB: D1DatabaseLike;
  HEATMAP_DB?: D1DatabaseLike;
  ASSETS?: { fetch(req: Request): Promise<Response> };
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

class D1KvTokenPersistence implements OAuthTokenPersistence {
  private readonly store: MarketStore;

  constructor(store: MarketStore) {
    this.store = store;
  }

  async load(): Promise<StoredOAuthData | null> {
    const raw = await this.store.getKv('futu_oauth');
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredOAuthData;
    } catch {
      return null;
    }
  }

  async save(data: StoredOAuthData): Promise<void> {
    await this.store.setKv('futu_oauth', JSON.stringify(data));
  }

  async clear(): Promise<void> {
    await this.store.deleteKv('futu_oauth');
  }
}

async function createWorkerEngine(env: WorkerEnv): Promise<MarketEngine> {
  const store = createD1BindingStore(env.DB, 'spx-dashboard-db');
  const heatmapStore = createD1BindingHeatmapStore(
    env.HEATMAP_DB ?? env.DB,
    env.HEATMAP_DB ? 'spx-heatmap-db' : 'spx-dashboard-db',
  );
  const oauth = new FutuOAuthManager(new D1KvTokenPersistence(store));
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

    // Lightweight SSE compatibility on CF Workers: pushes fresh snapshot from D1 + Cloud REST
    if (request.method === 'GET' && url.pathname === '/api/stream') {
      const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
      const engine = await createWorkerEngine(env);
      await engine.syncMarketStates();
      await engine.runBackgroundSync(false);
      const snap = engine.getSnapshot(symbol);
      const body = `event: snapshot\ndata: ${JSON.stringify(snap)}\n\nretry: 5000\n\n`;
      return new Response(body, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
        },
      });
    }

    if (url.pathname.startsWith('/api/')) {
      const engine = await createWorkerEngine(env);
      if (url.pathname === '/api/snapshot') {
        await engine.syncMarketStates();
        await engine.runBackgroundSync(false);
      }
      const apiRes = await handleApiRequest(request, engine, {
        waitUntil: (p) => ctx.waitUntil(p),
        onOAuthAuthorized: () => {
          ctx.waitUntil(
            engine.syncMarketStates().then(() => engine.runBackgroundSync(true)),
          );
        },
      });
      if (apiRes) return apiRes;
    }

    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('SPX Dashboard Cloudflare Worker API ready.', {
      status: 200,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  },

  async scheduled(_event: unknown, env: WorkerEnv, ctx: WorkerExecutionContext): Promise<void> {
    const job = (async () => {
      const engine = await createWorkerEngine(env);
      await engine.syncMarketStates();
      await engine.runBackgroundSync(true);
    })();
    ctx.waitUntil(job);
  },
};

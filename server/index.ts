import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { extname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { KeyLevelExtension } from '../shared/levelExtension.ts';
import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  type CollectorStatusResponse,
  type HiroBackfillItemResult,
  type HiroBackfillRequest,
  type SymbolFamily,
  type TrackedSymbol,
} from '../shared/types.ts';
import { decryptSecret, encryptSecret, hashPassword } from './accountCrypto.ts';
import { handleApiRequest, normalizeWatchlist, type AccountContext } from './apiCore.ts';
import { exportD1ArchiveToR2 } from './d1ArchiveExporter.ts';
import { getUsMarketWindowState } from './marketSchedule.ts';
import { MarketEngine, WS_SYMBOLS, getFamilySpec, parseTrackedSymbol } from './engine.ts';
import { FutuApiError, FutuCloudRestClient } from './futuRest.ts';
import { FutuQuoteWsClient } from './futuWs.ts';
import { listR2FlowDatesForTicker, reconstructHiroFromR2Date } from './hiroBackfill.ts';
import { FutuOAuthManager } from './oauth.ts';
import type { OAuthTokenPersistence, StoredOAuthData } from './oauth.ts';
import { handleArchiveApiRequest, runGroundTruthCronCycle } from './archiveApi.ts';
import { handleHealthOverviewRequest } from './healthApi.ts';
import { createNodeR2BucketFromEnv } from './r2S3Client.ts';
import { createD1HttpDatabaseLike, createD1HttpStore, type D1DatabaseLike } from './store/d1Store.ts';
import { createD1HttpHeatmapStore } from './store/heatmapD1Store.ts';
import { SqliteHeatmapStore } from './store/heatmapSqliteStore.ts';
import type { HeatmapStore } from './store/heatmapTypes.ts';
import { SqliteMarketStore } from './store/sqliteStore.ts';
import type { MarketStore } from './store/types.ts';
import { createD1HttpVisitStore } from './store/visitsD1Store.ts';
import { SqliteVisitStore } from './store/visitsSqliteStore.ts';
import type { VisitStore } from './store/visitsTypes.ts';
import { handleSiteAuthGate } from './siteAuth.ts';
import { handleVisitsStatsRequest, recordVisitNonBlocking } from './visitsApi.ts';
import { formatEtDate } from './yehangsheRest.ts';

const PORT = Number(process.env.PORT ?? 3001);
const HOST = process.env.HOST ?? '127.0.0.1';
const SITE_PASSWORD = process.env.SITE_PASSWORD?.trim() || '';
const ACCOUNT_SECRET = process.env.ACCOUNT_SECRET?.trim() || SITE_PASSWORD || 'local-dev-secret';
const AUTH_BOOTSTRAP_USER = process.env.AUTH_BOOTSTRAP_USER?.trim() || '';
const AUTH_BOOTSTRAP_PASSWORD = process.env.AUTH_BOOTSTRAP_PASSWORD?.trim() || '';
const DIST_DIR = resolve(process.cwd(), 'dist');
const EXTENSIONS_DIR = resolve(process.cwd(), 'extensions');
const AUTH_STORE_PATH = resolve(process.cwd(), '.futu-dashboard-auth.json');

const MARKET_STATE_SYNC_MS = 30_000;
const STRADDLE_LIVE_RECORD_MS = 30_000;

/**
 * Selects storage backend automatically for VPS / local Node deployment:
 * - If CF_ACCOUNT_ID + CF_API_TOKEN + CF_D1_DATABASE_ID are set -> Cloudflare D1 over HTTP API
 * - Otherwise -> local Node 26 `node:sqlite` (`data/market.db`)
 */
function createNodeMarketStore(): MarketStore {
  const accountId = process.env.CF_ACCOUNT_ID?.trim();
  const apiToken = process.env.CF_API_TOKEN?.trim();
  const databaseId = process.env.CF_D1_DATABASE_ID?.trim();
  if (accountId && apiToken && databaseId) {
    return createD1HttpStore({ accountId, apiToken, databaseId });
  }
  return new SqliteMarketStore();
}

function createNodeHeatmapStore(): HeatmapStore {
  const accountId = process.env.CF_ACCOUNT_ID?.trim();
  const apiToken = process.env.CF_API_TOKEN?.trim();
  const databaseId =
    process.env.CF_HEATMAP_D1_DATABASE_ID?.trim() || process.env.CF_D1_DATABASE_ID?.trim();
  if (accountId && apiToken && databaseId) {
    return createD1HttpHeatmapStore({ accountId, apiToken, databaseId });
  }
  return new SqliteHeatmapStore();
}

function createArchiveDbAdapters(
  store: MarketStore,
  heatmapStore: HeatmapStore,
): { db: D1DatabaseLike; heatmapDb: D1DatabaseLike } {
  const accountId = process.env.CF_ACCOUNT_ID?.trim();
  const apiToken = process.env.CF_API_TOKEN?.trim();
  const mainDbId = process.env.CF_D1_DATABASE_ID?.trim();
  const hmDbId = process.env.CF_HEATMAP_D1_DATABASE_ID?.trim() || mainDbId;

  const db =
    store instanceof SqliteMarketStore
      ? store.getD1Adapter()
      : createD1HttpDatabaseLike({
          accountId: accountId!,
          apiToken: apiToken!,
          databaseId: mainDbId!,
        });

  const heatmapDb =
    heatmapStore instanceof SqliteHeatmapStore
      ? heatmapStore.getD1Adapter()
      : createD1HttpDatabaseLike({
          accountId: accountId!,
          apiToken: apiToken!,
          databaseId: hmDbId!,
        });

  return { db, heatmapDb };
}

function createNodeVisitStore(): VisitStore {
  const accountId = process.env.CF_ACCOUNT_ID?.trim();
  const apiToken = process.env.CF_API_TOKEN?.trim();
  const databaseId = process.env.CF_VISITS_D1_DATABASE_ID?.trim();
  if (accountId && apiToken && databaseId) {
    return createD1HttpVisitStore({ accountId, apiToken, databaseId });
  }
  return new SqliteVisitStore();
}

class AccountOrMemoryTokenPersistence implements OAuthTokenPersistence {
  private readonly store: MarketStore;
  private readonly resolveUsername: () => Promise<string | null>;
  private readonly masterSecret: string;
  private memData: StoredOAuthData | null = null;

  constructor(
    store: MarketStore,
    resolveUsername: () => Promise<string | null>,
    masterSecret: string,
  ) {
    this.store = store;
    this.resolveUsername = resolveUsername;
    this.masterSecret = masterSecret;
  }

  async load(): Promise<StoredOAuthData | null> {
    const username = await this.resolveUsername().catch(() => null);
    if (username && this.masterSecret) {
      const acc = await this.store.getAccount(username).catch(() => null);
      if (acc?.futuOAuthEnc) {
        const plain = await decryptSecret(acc.futuOAuthEnc, this.masterSecret);
        if (plain) {
          try {
            const parsed = JSON.parse(plain) as Partial<StoredOAuthData>;
            if (parsed && parsed.accessToken && parsed.refreshToken) {
              this.memData = parsed as StoredOAuthData;
              return this.memData;
            }
          } catch {
            // fall through to memory
          }
        }
      }
    }
    return this.memData;
  }

  async save(data: StoredOAuthData): Promise<void> {
    this.memData = data;
    const username = await this.resolveUsername().catch(() => null);
    if (username && this.masterSecret) {
      const enc = await encryptSecret(JSON.stringify(data), this.masterSecret);
      await this.store.updateAccountCredentials(username, { futuOAuthEnc: enc });
    }
  }

  async clear(): Promise<void> {
    this.memData = null;
    const username = await this.resolveUsername().catch(() => null);
    if (username) {
      await this.store.updateAccountCredentials(username, { futuOAuthEnc: null });
    }
  }
}

async function loadServerLevelExtensions(): Promise<KeyLevelExtension[]> {
  if (!existsSync(EXTENSIONS_DIR)) return [];
  const loaded: KeyLevelExtension[] = [];
  for (const entry of readdirSync(EXTENSIONS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const serverEntry = join(EXTENSIONS_DIR, entry.name, 'server.ts');
    if (!existsSync(serverEntry)) continue;
    try {
      const mod = (await import(pathToFileURL(serverEntry).href)) as {
        default?: KeyLevelExtension;
      };
      if (mod?.default && typeof mod.default.name === 'string') {
        loaded.push(mod.default);
      }
    } catch (err) {
      console.warn(`[extension:${entry.name}] failed to load:`, err instanceof Error ? err.message : err);
    }
  }
  return loaded;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(reqPath: string, res: ServerResponse): void {
  if (!existsSync(DIST_DIR)) {
    res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('API server running. Run "npm run build" or "npm run dev:web" for the frontend.');
    return;
  }
  const rawPath = reqPath.split('?')[0] ?? '/';
  const safePath =
    rawPath === '/'
      ? '/index.html'
      : rawPath === '/visits' || rawPath === '/visits/'
        ? '/visits.html'
        : rawPath === '/skewbot' || rawPath === '/skewbot/'
          ? '/skewbot.html'
          : rawPath === '/hiro' || rawPath === '/hiro/'
            ? '/hiro.html'
            : rawPath === '/health' || rawPath === '/health/'
              ? '/health.html'
              : rawPath;
  const filePath = resolve(DIST_DIR, '.' + safePath);
  if (!filePath.startsWith(DIST_DIR) || !existsSync(filePath) || !statSync(filePath).isFile()) {
    const fallback = join(DIST_DIR, 'index.html');
    if (existsSync(fallback)) {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache, no-store, must-revalidate',
      });
      res.end(readFileSync(fallback));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  const ext = extname(filePath);
  res.writeHead(200, {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    ...(ext === '.html'
      ? { 'Cache-Control': 'no-cache, no-store, must-revalidate' }
      : { 'Cache-Control': 'public, max-age=31536000, immutable' }),
  });
  res.end(readFileSync(filePath));
}

async function toWebRequest(req: IncomingMessage): Promise<Request> {
  const origin = `http://${req.headers.host ?? `${HOST}:${PORT}`}`;
  const url = new URL(req.url ?? '/', origin);
  const method = req.method ?? 'GET';
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (Array.isArray(v)) headers.set(k, v.join(', '));
    else if (typeof v === 'string') headers.set(k, v);
  }
  if (method === 'GET' || method === 'HEAD') {
    return new Request(url, { method, headers });
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const body = Buffer.concat(chunks);
  return new Request(url, { method, headers, body: body.length > 0 ? body : undefined });
}

async function writeWebResponse(webRes: Response, nodeRes: ServerResponse): Promise<void> {
  const headersObj: Record<string, string> = {};
  webRes.headers.forEach((v, k) => {
    headersObj[k] = v;
  });
  nodeRes.writeHead(webRes.status, headersObj);
  const buf = Buffer.from(await webRes.arrayBuffer());
  nodeRes.end(buf);
}

const sseClients = new Map<ServerResponse, TrackedSymbol>();

function sendSseRaw(res: ServerResponse, eventName: string, payload: unknown): void {
  try {
    res.write(`event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch {
    sseClients.delete(res);
  }
}

function broadcastSse(eventName: string, payload: unknown): void {
  const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of sseClients.keys()) {
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }
}

function broadcastSymbolAware(
  engine: MarketEngine,
  eventName: 'snapshot' | 'tick',
  family?: SymbolFamily,
): void {
  const cache = new Map<TrackedSymbol, string>();
  for (const [res, sym] of sseClients.entries()) {
    if (family && getFamilySpec(sym).family !== family) continue;
    let chunk = cache.get(sym);
    if (!chunk) {
      const payload =
        eventName === 'snapshot' ? engine.getSnapshot(sym) : engine.buildTickEvent(sym);
      chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
      cache.set(sym, chunk);
    }
    try {
      res.write(chunk);
    } catch {
      sseClients.delete(res);
    }
  }
}

async function bootstrap(): Promise<void> {
  const store = createNodeMarketStore();
  const heatmapStore = createNodeHeatmapStore();
  const { db: archiveDb, heatmapDb: archiveHeatmapDb } = createArchiveDbAdapters(
    store,
    heatmapStore,
  );
  const r2Bucket = createNodeR2BucketFromEnv();
  if (r2Bucket) {
    console.log('[archive-r2] R2 S3 ground-truth bucket ENABLED on Node runtime.');
  } else {
    console.log('[archive-r2] R2 S3 credentials not set; R2 archive/rehydrate disabled.');
  }
  let visitStore: VisitStore | null = null;
  try {
    visitStore = createNodeVisitStore();
    await visitStore.init();
    console.log(`[visits-store] Backend: ${visitStore.backendName} (${visitStore.locationLabel})`);
  } catch (err) {
    console.warn('[visits-store] Failed to init (non-fatal):', err instanceof Error ? err.message : err);
    visitStore = null;
  }
  const resolveDefaultAccountUser = async (): Promise<string | null> => {
    if (AUTH_BOOTSTRAP_USER) return AUTH_BOOTSTRAP_USER;
    const users = await store.listAccountUsernames().catch(() => []);
    return users[0] ?? null;
  };
  const oauth = new FutuOAuthManager(
    new AccountOrMemoryTokenPersistence(store, resolveDefaultAccountUser, ACCOUNT_SECRET),
  );
  const rest = new FutuCloudRestClient(() => oauth.getValidAccessToken());
  const extensions = await loadServerLevelExtensions();
  if (extensions.length > 0) {
    console.log(`[extensions] Loaded ${extensions.length} local level extension(s): ${extensions.map((e) => e.name).join(', ')}`);
  }

  const parseCustomLevels =
    extensions.some((e) => typeof e.parseText === 'function')
      ? (rawText: string, symbol: string) => {
          for (const ext of extensions) {
            if (ext.parseText) {
              const res = ext.parseText(rawText, symbol);
              if (res && res.length > 0) return res;
            }
          }
          return null;
        }
      : undefined;

  const engine = new MarketEngine({
    store,
    heatmapStore,
    oauth,
    rest,
    parseCustomLevels,
    onEvent: (eventName, payload, family) => {
      if (eventName === 'snapshot' || eventName === 'tick') {
        broadcastSymbolAware(engine, eventName, family);
      } else {
        broadcastSse(eventName, payload);
      }
    },
  });

  const disableFutuAutoSync = process.env.DISABLE_FUTU_AUTO_SYNC === '1';

  const wsClient = new FutuQuoteWsClient(
    WS_SYMBOLS,
    () => oauth.getValidAccessToken(),
    {
      onQuotePush(code, partial) {
        engine.handleWsQuotePush(code, partial);
      },
      onTickerPush(code, tick) {
        engine.handleWsTickerPush(code, tick);
      },
      onStatusChange() {
        broadcastSymbolAware(engine, 'snapshot');
      },
      onConnected(connectionId, connectedAtMs) {
        engine.onFutuWsConnected(connectionId, connectedAtMs);
        if (connectionId > 1 && !disableFutuAutoSync) {
          void runSyncCycle(false);
        }
      },
      onDisconnected() {
        engine.onFutuWsDisconnected();
      },
    },
  );
  engine.setWsProvider(wsClient);

  await engine.init();
  console.log(`[store] Backend: ${store.backendName} (${store.locationLabel})`);
  console.log(`[heatmap-store] Backend: ${heatmapStore.backendName} (${heatmapStore.locationLabel})`);

  if (AUTH_BOOTSTRAP_USER && AUTH_BOOTSTRAP_PASSWORD) {
    const existingAcc = await store.getAccount(AUTH_BOOTSTRAP_USER);
    if (!existingAcc) {
      await store.upsertAccount({
        username: AUTH_BOOTSTRAP_USER,
        passwordHash: await hashPassword(AUTH_BOOTSTRAP_PASSWORD),
        yehangsheKeyEnc: null,
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
          heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
        }),
        updatedAt: Date.now(),
      });
      console.log(`[auth] Bootstrapped local account: ${AUTH_BOOTSTRAP_USER}`);
    }
  }

  await oauth.getValidAccessToken().catch(() => undefined);

  const resolveLocalAccountContext = async (
    username: string | null,
  ): Promise<AccountContext | undefined> => {
    if (!username || username === 'local') return undefined;
    const rec = await store.getAccount(username);
    if (!rec) return undefined;
    const [yhsKey, hmKey, futuPlain] = await Promise.all([
      decryptSecret(rec.yehangsheKeyEnc, ACCOUNT_SECRET),
      decryptSecret(rec.yehangsheHeatmapKeyEnc, ACCOUNT_SECRET),
      decryptSecret(rec.futuOAuthEnc, ACCOUNT_SECRET),
    ]);
    let settings = {
      spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
      heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
    };
    if (rec.settingsJson) {
      try {
        const p = JSON.parse(rec.settingsJson) as {
          spotWatchlist?: unknown;
          heatmapWatchlist?: unknown;
        };
        settings = {
          spotWatchlist: normalizeWatchlist(p.spotWatchlist, DEFAULT_SPOT_WATCHLIST),
          heatmapWatchlist: normalizeWatchlist(p.heatmapWatchlist, DEFAULT_HEATMAP_WATCHLIST),
        };
      } catch {
        // ignore invalid settings
      }
    }
    return {
      username: rec.username,
      yehangsheApiKey: yhsKey?.trim() || null,
      yehangsheHeatmapApiKey: hmKey?.trim() || null,
      hasFutuOAuth: Boolean(futuPlain),
      futuExpiresAtMs: null,
      futuScope: null,
      settings,
      updatedAt: rec.updatedAt,
      masterSecret: ACCOUNT_SECRET,
    };
  };

  let syncTimer: ReturnType<typeof setTimeout> | null = null;
  let syncInFlight = false;

  const scheduleNextSync = () => {
    if (syncTimer) clearTimeout(syncTimer);
    engine.recomputePollingInterval();
    syncTimer = setTimeout(() => {
      void runSyncCycle(false);
    }, engine.polling.currentIntervalMs);
  };

  const runSyncCycle = async (force = false) => {
    if (syncInFlight) return;
    syncInFlight = true;
    try {
      await engine.runBackgroundSync(force);
    } finally {
      syncInFlight = false;
      scheduleNextSync();
    }
  };

  let straddleRecordInFlight = false;
  let straddleRecordCooldownUntilMs = 0;

  const runStraddleLiveRecord = async () => {
    if (
      disableFutuAutoSync ||
      !oauth.getState().authorized ||
      straddleRecordInFlight ||
      Date.now() < straddleRecordCooldownUntilMs
    ) {
      return;
    }
    straddleRecordInFlight = true;
    try {
      await engine.recordLiveStraddleBatch();
    } catch (err) {
      if (err instanceof FutuApiError) {
        if (err.rateLimited) {
          straddleRecordCooldownUntilMs = Date.now() + 60_000;
        } else if (err.permissionDenied || err.unauthorized) {
          straddleRecordCooldownUntilMs = Date.now() + 5 * 60_000;
        }
      }
      console.warn('[straddle:live-record]', err instanceof Error ? err.message : err);
    } finally {
      straddleRecordInFlight = false;
    }
  };

  const buildNodeCollectorStatus = (localAcc: AccountContext | undefined): CollectorStatusResponse => {
    const win = getUsMarketWindowState(Date.now(), oauth.getState().authorized, 0);
    return {
      ok: true,
      runtime: 'node-local',
      mode: win.shouldBeAwake ? 'active' : 'sleeping',
      marketWindow: win.window,
      etDate: win.clock.dateStr,
      etTimeHms: win.clock.hms,
      hasApiKey: Boolean(localAcc?.yehangsheApiKey),
      hasFutuOAuth: oauth.getState().authorized,
      streamWsState: 'sleeping',
      streamWsDetail: 'Node local runtime uses browser/engine polling',
      flowWsState: 'sleeping',
      flowWsDetail: 'Node local runtime',
      futuWsState: engine.getTransportStatus().wsState === 'connected' ? 'connected' : 'disconnected',
      futuWsDetail: engine.getTransportStatus().wsError ?? 'Node Futu WS',
      futuRestSyncState: oauth.getState().authorized ? 'ok' : 'paused-auth',
      futuRestSyncDetail: oauth.getState().authorized
        ? 'Node background polling active'
        : 'Futu OAuth 未授权',
      lastFutuRestSyncAtMs: null,
      futuEodSyncedDate: null,
      spotWatchlist: localAcc?.settings.spotWatchlist ?? [...DEFAULT_SPOT_WATCHLIST],
      heatmapWatchlist: localAcc?.settings.heatmapWatchlist ?? [...DEFAULT_HEATMAP_WATCHLIST],
      subscribedContractsCount: 0,
      subscribedCenterStrike: null,
      frontExpiry: win.clock.dateStr,
      latestSpot: engine.getSnapshot('US..SPX', 'yehangshe').live.spxPrice ?? null,
      lastEventTsMs: null,
      lastRecvTsMs: null,
      lastBiTemporalLagMs: null,
      lastSkewbotAtMs: null,
      lastHeatmapAtMs: null,
      lastFlushAtMs: null,
      buffered: { nbbo: 0, flow: 0, ticks: 0, heatmap: 0, skewbot: 0, d1Skewbot: 0 },
      dailyStats: {
        date: win.clock.dateStr,
        activeSec: 0,
        activeSecLimit: 90_000,
        estEgressBytes: 0,
        estEgressLimitBytes: 0,
        flowEgressBytes: 0,
        d1RowsWritten: 0,
        d1RowsLimit: 300_000,
        r2Puts: 0,
        r2PutsLimit: 40_000,
        r2BytesWritten: 0,
        nbboRowsArchived: 0,
        flowRowsArchived: 0,
        tickRowsArchived: 0,
        futuBarsWritten: 0,
        heatmapCreditsUsed: 0,
        r2DroppedEntries: 0,
        capTrippedReason: null,
      },
      forceWakeUntilMs: null,
      connectedBrowsers: sseClients.size,
      nextAlarmMs: null,
    };
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${HOST}:${PORT}`}`);

    let authUsername: string | null = 'local';
    const authEnabled = Boolean(
      SITE_PASSWORD || AUTH_BOOTSTRAP_USER || process.env.ACCOUNT_SECRET?.trim(),
    );
    if (authEnabled) {
      const fallbackIp = req.socket.remoteAddress ?? undefined;
      let authReq: Request;
      if ((req.method ?? 'GET').toUpperCase() === 'POST' && url.pathname === '/api/auth/login') {
        authReq = await toWebRequest(req);
      } else {
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) headers.set(k, v.join(', '));
          else if (typeof v === 'string') headers.set(k, v);
        }
        authReq = new Request(url, { method: req.method ?? 'GET', headers });
      }
      const authGate = await handleSiteAuthGate(authReq, {
        sessionSecret: ACCOUNT_SECRET,
        accountStore: store,
        password: SITE_PASSWORD,
        allowLegacySinglePassword: Boolean(SITE_PASSWORD && !AUTH_BOOTSTRAP_USER),
        failClosedIfUnset: false,
        fallbackIp,
        rateLimitStore: visitStore,
        recordVisit: (request, action, username) =>
          recordVisitNonBlocking(visitStore, request, action, undefined, fallbackIp, username),
      });
      if (authGate.response) {
        await writeWebResponse(authGate.response, res);
        return;
      }
      authUsername = authGate.username;
    }

    if (req.method === 'GET' && url.pathname === '/api/collector/status') {
      const localAcc = await resolveLocalAccountContext(authUsername);
      const status = buildNodeCollectorStatus(localAcc);
      await writeWebResponse(Response.json(status), res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/health/overview') {
      if (authEnabled && !authUsername) {
        await writeWebResponse(
          Response.json(
            { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
            { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
          ),
          res,
        );
        return;
      }
      const includeQuota = url.searchParams.get('includeQuota') === '1';
      const localAcc = await resolveLocalAccountContext(authUsername);
      const collectorStatus = buildNodeCollectorStatus(localAcc);
      const webRes = await handleHealthOverviewRequest(url, {
        db: archiveDb,
        heatmapDb: archiveHeatmapDb,
        visitsDb: null,
        bucket: r2Bucket,
        collectorStatus,
        accountSummary: {
          username: localAcc?.username ?? authUsername,
          hasYehangsheKey: Boolean(localAcc?.yehangsheApiKey),
          hasYehangsheHeatmapKey: Boolean(localAcc?.yehangsheHeatmapApiKey),
          hasFutuOAuth: oauth.getState().authorized,
          spotWatchlist: localAcc?.settings.spotWatchlist ?? [...DEFAULT_SPOT_WATCHLIST],
          heatmapWatchlist: localAcc?.settings.heatmapWatchlist ?? [...DEFAULT_HEATMAP_WATCHLIST],
        },
        runtimeLabel: 'node',
        viewerUsername: authUsername,
        yehangsheMarketKey: includeQuota ? (localAcc?.yehangsheApiKey ?? null) : null,
        yehangsheHeatmapKey: includeQuota ? (localAcc?.yehangsheHeatmapApiKey ?? null) : null,
      });
      await writeWebResponse(webRes, res);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/collector/control') {
      const miniHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) miniHeaders.set(k, v.join(', '));
        else if (typeof v === 'string') miniHeaders.set(k, v);
      }
      recordVisitNonBlocking(
        visitStore,
        new Request(url, { method: 'POST', headers: miniHeaders }),
        'collector_control',
        undefined,
        req.socket.remoteAddress ?? undefined,
        authUsername,
      );
      await writeWebResponse(
        Response.json({ ok: true, action: 'noop-node-local' }),
        res,
      );
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/skewbot/spx/live') {
      await writeWebResponse(Response.json({ ok: true, frame: null }), res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/hiro/spx/live') {
      await writeWebResponse(
        Response.json({
          ok: true,
          ticker: 'SPX',
          sessionDate: formatEtDate(Date.now()),
          point: null,
          latestSpot: null,
          updatedAtMs: null,
        }),
        res,
      );
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/hiro/spx/backfill') {
      if (authEnabled && !authUsername) {
        await writeWebResponse(
          Response.json(
            { ok: false, results: [], totalWritten: 0, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
            { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
          ),
          res,
        );
        return;
      }
      if (!r2Bucket) {
        await writeWebResponse(
          Response.json({ ok: false, results: [], totalWritten: 0, error: 'R2 S3 bucket not configured' }, { status: 503 }),
          res,
        );
        return;
      }
      try {
        const webReq = await toWebRequest(req);
        const body = (await webReq.json().catch(() => ({}))) as Partial<HiroBackfillRequest> | null;
        const reqDate = typeof body?.date === 'string' ? body.date.trim() : '';
        if (reqDate && !/^\d{4}-\d{2}-\d{2}$/.test(reqDate)) {
          await writeWebResponse(
            Response.json({ ok: false, results: [], totalWritten: 0, error: 'Invalid date format' }, { status: 400 }),
            res,
          );
          return;
        }
        const stepSec = typeof body?.stepSec === 'number' && Number.isFinite(body.stepSec) ? body.stepSec : 5;
        const targetDates = body?.all
          ? (await listR2FlowDatesForTicker(r2Bucket, 'SPX')).slice(0, 10)
          : reqDate
            ? [reqDate]
            : [(await listR2FlowDatesForTicker(r2Bucket, 'SPX'))[0] ?? formatEtDate(Date.now())];
        const results: HiroBackfillItemResult[] = [];
        let totalWritten = 0;
        for (const sessionDate of targetDates) {
          const item = await reconstructHiroFromR2Date(
            { bucket: r2Bucket, store, heatmapStore },
            { ticker: 'SPX', sessionDate, stepSec },
          );
          results.push(item);
          totalWritten += item.written;
        }
        if (totalWritten > 0) {
          void exportD1ArchiveToR2(
            {
              db: archiveDb,
              heatmapDb: archiveHeatmapDb,
              bucket: r2Bucket,
            },
            { streams: ['hiro_points'] },
          ).catch((err) => console.warn('[hiro-backfill:r2-export]', err));
        }
        await writeWebResponse(Response.json({ ok: true, results, totalWritten }), res);
      } catch (err) {
        await writeWebResponse(
          Response.json(
            { ok: false, results: [], totalWritten: 0, error: err instanceof Error ? err.message : String(err) },
            { status: 500 },
          ),
          res,
        );
      }
      return;
    }

    if (url.pathname.startsWith('/api/archive/')) {
      const webReq = await toWebRequest(req);
      const archiveRes = await handleArchiveApiRequest(webReq, url, {
        db: archiveDb,
        heatmapDb: archiveHeatmapDb,
        bucket: r2Bucket,
        authUsername,
        runtimeLabel: 'node',
        emptyListWhenUnconfigured: true,
      });
      if (archiveRes) {
        await writeWebResponse(archiveRes, res);
        return;
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/visits/stats') {
      if (authEnabled && !authUsername) {
        await writeWebResponse(
          Response.json(
            { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
            { status: 401, headers: { 'Cache-Control': 'no-store', 'X-Site-Auth-Required': '1' } },
          ),
          res,
        );
        return;
      }
      const webRes = await handleVisitsStatsRequest(url, visitStore, authUsername);
      await writeWebResponse(webRes, res);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/stream') {
      const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      sseClients.set(res, symbol);
      sendSseRaw(res, 'snapshot', engine.getSnapshot(symbol));
      // When switching back from Yehangshe -> Futu, auto-repair any zero-volume SPX/NDX bars from Futu
      if (oauth.getState().authorized && !disableFutuAutoSync) {
        void engine.repairZeroVolumeIndexBarsFromFutu(false);
      }
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      try {
        const webReq = await toWebRequest(req);
        const fallbackIp = req.socket.remoteAddress ?? undefined;
        const account = await resolveLocalAccountContext(authUsername);
        const webRes = await handleApiRequest(webReq, engine, {
          account,
          r2Bucket,
          onOAuthAuthorized: () => {
            console.log('[futu-oauth] Authorized (quote:read). Starting pure cloud WS + REST.');
            void wsClient.start();
            void engine.syncMarketStates().then(() => {
              void runSyncCycle(true);
              void runStraddleLiveRecord();
            });
          },
          onOAuthLogout: () => {
            wsClient.stop();
            broadcastSymbolAware(engine, 'snapshot');
          },
          onConfigChanged: () => {
            scheduleNextSync();
            broadcastSymbolAware(engine, 'snapshot');
          },
          recordVisit: (request, action, username) =>
            recordVisitNonBlocking(
              visitStore,
              request,
              action,
              undefined,
              fallbackIp,
              username ?? authUsername,
            ),
        });
        if (webRes) {
          await writeWebResponse(webRes, res);
          return;
        }
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        return;
      }
    }

    if (req.method === 'GET') {
      const pageAction =
        url.pathname === '/' || url.pathname === '/index.html'
          ? 'visit_site'
          : url.pathname === '/visits' || url.pathname === '/visits/' || url.pathname === '/visits.html'
            ? 'visit_visits'
            : url.pathname === '/skewbot' || url.pathname === '/skewbot/' || url.pathname === '/skewbot.html'
              ? 'visit_skewbot'
              : url.pathname === '/hiro' || url.pathname === '/hiro/' || url.pathname === '/hiro.html'
                ? 'visit_hiro'
                : url.pathname === '/health' || url.pathname === '/health/' || url.pathname === '/health.html'
                  ? 'visit_health'
                  : null;
      if (pageAction) {
        const miniHeaders = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) miniHeaders.set(k, v.join(', '));
          else if (typeof v === 'string') miniHeaders.set(k, v);
        }
        recordVisitNonBlocking(
          visitStore,
          new Request(url, { method: 'GET', headers: miniHeaders }),
          pageAction,
          undefined,
          req.socket.remoteAddress ?? undefined,
          authUsername,
        );
      }
    }

    serveStatic(url.pathname, res);
  });

  server.listen(PORT, HOST, () => {
    console.log(`[spx-dashboard] Pure-cloud WS+REST dashboard ready at http://${HOST}:${PORT}`);
    console.log(
      SITE_PASSWORD || AUTH_BOOTSTRAP_USER || process.env.ACCOUNT_SECRET?.trim()
        ? '[site-auth] Auth gate ENABLED.'
        : '[site-auth] Auth secret/password not set; running in open local dev mode.',
    );
  });

  if (oauth.getState().authorized && !disableFutuAutoSync) {
    console.log(`[futu-cloud] OAuth quote:read active. Connecting WebSocket (${WS_SYMBOLS.join(', ')})...`);
    void wsClient.start();
    await engine.syncMarketStates();
    await runSyncCycle(true);
    await engine.repairZeroVolumeIndexBarsFromFutu(false);
    void runStraddleLiveRecord();
  } else if (disableFutuAutoSync) {
    console.log('[futu-cloud] DISABLE_FUTU_AUTO_SYNC=1 active (skipping Futu startup auto-sync).');
  } else {
    console.log('[futu-cloud] Not authorized yet. Click "连接 WS" in UI to authorize quote:read.');
  }

  let straddleRecordTimer: ReturnType<typeof setInterval> | null = null;
  if (!disableFutuAutoSync) {
    setInterval(() => {
      void engine.syncMarketStates();
    }, MARKET_STATE_SYNC_MS);
    straddleRecordTimer = setInterval(() => {
      void runStraddleLiveRecord();
    }, STRADDLE_LIVE_RECORD_MS);
  }

  let wsFlushCount = 0;
  const wsFlushTimer = setInterval(() => {
    wsFlushCount += 1;
    engine.flushFutuWsTick(wsFlushCount % 3 === 0);
  }, 3_000);

  setInterval(() => {
    broadcastSse('heartbeat', { serverTimeMs: Date.now() });
  }, 15_000);

  let r2ArchiveTimer: ReturnType<typeof setInterval> | null = null;
  let r2SyncInFlight = false;
  if (r2Bucket && process.env.DISABLE_R2_AUTO_SYNC !== '1') {
    const runNodeR2Convergence = async () => {
      if (r2SyncInFlight) return;
      r2SyncInFlight = true;
      try {
        await runGroundTruthCronCycle(
          { db: archiveDb, heatmapDb: archiveHeatmapDb, bucket: r2Bucket },
          Date.now(),
        );
      } catch (err) {
        console.warn('[archive-r2:cron]', err instanceof Error ? err.message : err);
      } finally {
        r2SyncInFlight = false;
      }
    };
    r2ArchiveTimer = setInterval(() => {
      void runNodeR2Convergence();
    }, 15 * 60_000);
  }

  let shuttingDown = false;
  const handleShutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[spx-dashboard] Received ${signal}, flushing WS bars before exit...`);
    clearInterval(wsFlushTimer);
    if (straddleRecordTimer) clearInterval(straddleRecordTimer);
    if (r2ArchiveTimer) clearInterval(r2ArchiveTimer);
    if (syncTimer) clearTimeout(syncTimer);
    wsClient.stop();
    try {
      await engine.flushFutuWsShutdown();
    } catch (err) {
      console.warn('[shutdown:ws-flush]', err instanceof Error ? err.message : err);
    }
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2500).unref();
  };
  process.once('SIGINT', () => void handleShutdown('SIGINT'));
  process.once('SIGTERM', () => void handleShutdown('SIGTERM'));
}

void bootstrap();

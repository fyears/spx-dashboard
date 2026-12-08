import type {
  AccountProfileResponse,
  AccountWatchlistSettings,
  BackfillRequest,
  DataProvider,
  HeatmapBackfillEstimateRequest,
  HeatmapBackfillRunRequest,
  HeatmapBackfillStepRequest,
  HeatmapDteFilter,
  HeatmapIntervalSec,
  HeatmapPollSnapshotRequest,
  HeatmapTicker,
  HiroGexLevelsSummary,
  HiroSavePointsRequest,
  OpeningDealerGexFetchRequest,
  SaveLevelsRequest,
  SkewbotExpirationInfo,
  SkewbotOptionContract,
  SkewbotSavePointsRequest,
  StockSymbol,
  StoredHiroPoint,
  StoredSkewbotPoint,
  StraddleFillRequest,
  StraddleRecordLiveRequest,
  StraddleTicker,
  VisitAction,
  WsIngestRequest,
} from '../shared/types.ts';
import {
  DEFAULT_HEATMAP_WATCHLIST,
  DEFAULT_SPOT_WATCHLIST,
  isStockSymbol,
  normalizeStockTicker,
} from '../shared/types.ts';
import { addUsTradingDays, isUsTradingDayStr } from '../shared/usHolidays.ts';
import { expiryToYears } from '../shared/skewbotMath.ts';
import {
  encryptSecret,
  hashPassword,
  maskApiKeyHint,
  verifyPasswordHash,
} from './accountCrypto.ts';
import type { PendingOAuthFlow, StoredOAuthData } from './oauth.ts';
import { FutuOAuthManager } from './oauth.ts';
import { getFamilySpec, parseTrackedSymbol } from './engine.ts';
import type { MarketEngine } from './engine.ts';
import { FutuApiError, FutuCloudRestClient } from './futuRest.ts';
import { listR2FlowDatesForTicker } from './hiroBackfill.ts';
import { etWallTimeToEpochMs } from './marketSchedule.ts';
import { type R2BucketLike } from './r2Archive.ts';
import { YehangsheApiError, formatEtDate } from './yehangsheRest.ts';

const SKEWBOT_EXPIRATIONS_TTL_MS = 15 * 60 * 1000;
const SKEWBOT_CHAIN_TTL_MS = 10 * 60 * 1000;

interface SpxChainItem {
  code: string;
  strikePrice: number;
  strikeTime: string;
  optionType: 'CALL' | 'PUT';
  expirationCycle: string;
}

let spxExpirationsCache: { cachedAt: number; expirations: SkewbotExpirationInfo[] } | null = null;
const spxChainCache = new Map<string, { cachedAt: number; items: SpxChainItem[] }>();

async function resolveSkewbotRest(
  request: Request,
  engine: MarketEngine,
): Promise<FutuCloudRestClient> {
  const existing = await engine.oauth.getValidAccessToken();
  if (existing) return engine.rest;
  const parsed = FutuOAuthManager.parseHeaderToken(request.headers.get('x-futu-oauth'));
  if (!parsed) return engine.rest;
  let mem: StoredOAuthData | null = parsed;
  const reqOauth = new FutuOAuthManager({
    async load() { return mem; },
    async save(d) { mem = d; },
    async clear() { mem = null; },
  });
  return new FutuCloudRestClient(() => reqOauth.getValidAccessToken());
}

async function getCachedSpxExpirations(
  rest: FutuCloudRestClient,
  forceRefresh = false,
): Promise<SkewbotExpirationInfo[]> {
  const now = Date.now();
  if (
    !forceRefresh &&
    spxExpirationsCache &&
    now - spxExpirationsCache.cachedAt < SKEWBOT_EXPIRATIONS_TTL_MS
  ) {
    return spxExpirationsCache.expirations;
  }
  const expirations = await rest.fetchOptionExpirations('US..SPX');
  spxExpirationsCache = { cachedAt: now, expirations };
  return expirations;
}

async function getCachedSpxChainForExpiry(
  rest: FutuCloudRestClient,
  expiry: string,
): Promise<SpxChainItem[]> {
  const now = Date.now();
  const cached = spxChainCache.get(expiry);
  if (cached && now - cached.cachedAt < SKEWBOT_CHAIN_TTL_MS) {
    return cached.items;
  }
  const raw = await rest.fetchOptionChain('US..SPX', expiry, expiry);
  // On 3rd-Friday monthly expirations both SPX (AM) and SPXW (PM) exist; prefer SPXW per (strike, right)
  const dedup = new Map<string, SpxChainItem>();
  for (const item of raw) {
    if (item.strikeTime !== expiry) continue;
    const key = `${item.strikePrice}|${item.optionType}`;
    const existing = dedup.get(key);
    if (!existing || (item.code.startsWith('US.SPXW') && !existing.code.startsWith('US.SPXW'))) {
      dedup.set(key, item);
    }
  }
  const items = Array.from(dedup.values()).sort((a, b) => a.strikePrice - b.strikePrice);
  spxChainCache.set(expiry, { cachedAt: now, items });
  return items;
}

function pickEvenly<T>(arr: readonly T[], count: number): T[] {
  if (count <= 0 || arr.length === 0) return [];
  if (count >= arr.length) return [...arr];
  const out: T[] = [];
  for (let i = 0; i < count; i++) {
    const idx = Math.floor(((i + 0.5) * arr.length) / count);
    out.push(arr[idx]!);
  }
  return out;
}

/**
 * Volatility-scaled strike selection per expiry so front (0DTE) and back (1D–30DTE) maturities
 * all cover `±2.3σ` wings (`P10..ATM..C10`) plus the 7 tightest ATM strikes for parity forward.
 */
function selectContractsForExpiry(
  items: SpxChainItem[],
  spot: number,
  expiry: string,
  nowMs: number,
  isFront: boolean,
): SpxChainItem[] {
  const targetStrikes = isFront ? 65 : 35;
  const uniqueStrikes = Array.from(new Set(items.map((x) => x.strikePrice))).sort((a, b) => a - b);
  if (uniqueStrikes.length <= targetStrikes) return items;

  const allowed = new Set<number>();
  const byDist = [...uniqueStrikes].sort((a, b) => Math.abs(a - spot) - Math.abs(b - spot));
  for (const k of byDist.slice(0, 7)) allowed.add(k);

  const tYears = expiryToYears(expiry, nowMs, isFront ? 0 : 1);
  const sigmaMove = Math.max(25, spot * 0.22 * Math.sqrt(tYears));
  const loBound = spot - 2.3 * sigmaMove;
  const hiBound = spot + 2.3 * sigmaMove;

  const inBand = uniqueStrikes.filter((k) => k >= loBound && k <= hiBound && !allowed.has(k));
  const pool = inBand.length >= 10 ? inBand : byDist.slice(7, Math.min(byDist.length, targetStrikes * 2));
  const below = pool.filter((k) => k < spot).sort((a, b) => a - b);
  const above = pool.filter((k) => k >= spot).sort((a, b) => a - b);

  const rem = Math.max(0, targetStrikes - allowed.size);
  let belowQuota = Math.min(below.length, Math.ceil(rem / 2));
  let aboveQuota = Math.min(above.length, rem - belowQuota);
  if (belowQuota + aboveQuota < rem) {
    const extra = rem - (belowQuota + aboveQuota);
    if (below.length > belowQuota) belowQuota = Math.min(below.length, belowQuota + extra);
    else if (above.length > aboveQuota) aboveQuota = Math.min(above.length, aboveQuota + extra);
  }

  for (const k of pickEvenly(below, belowQuota)) allowed.add(k);
  for (const k of pickEvenly(above, aboveQuota)) allowed.add(k);
  return items.filter((x) => allowed.has(x.strikePrice));
}

/** SPX (default) / SPY / QQQ / any valid bare stock ticker. */
function parseHeatmapTicker(raw: string | null | undefined): HeatmapTicker {
  const up = (raw ?? 'SPX').trim().toUpperCase();
  if (up === 'SPY' || up === 'QQQ') return up;
  return normalizeStockTicker(up) ?? 'SPX';
}

function parseStraddleTicker(raw: string | null | undefined): StraddleTicker | null {
  const up = (raw ?? '').trim().toUpperCase();
  if (!up) return null;
  return normalizeStockTicker(up);
}

/** Valid ticker list (SPX/SPY/QQQ/stocks) for heatmap backfill endpoints. */
function parseHeatmapTickerList(raw: unknown[]): HeatmapTicker[] {
  const out: HeatmapTicker[] = [];
  for (const t of raw) {
    const n = typeof t === 'string' ? normalizeStockTicker(t) : null;
    if (n && !out.includes(n)) out.push(n);
  }
  return out.slice(0, 12);
}

function parseHeatmapDte(raw: string | null | undefined): HeatmapDteFilter {
  if (raw === '0' || raw === '1' || raw === '2' || raw === '012' || raw === 'all') return raw;
  return '0';
}

function parseProvider(raw: string | null | undefined): DataProvider {
  return raw === 'yehangshe' ? 'yehangshe' : 'futu';
}

export interface AccountContext {
  username: string;
  yehangsheApiKey: string | null;
  yehangsheHeatmapApiKey: string | null;
  hasFutuOAuth: boolean;
  futuExpiresAtMs: number | null;
  futuScope: string | null;
  settings: AccountWatchlistSettings;
  updatedAt: number;
  masterSecret: string;
}

export function normalizeWatchlist(raw: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const t = normalizeStockTicker(item);
    if (t && !out.includes(t)) out.push(t);
  }
  return out.length > 0 ? out.slice(0, 40) : [...fallback];
}

export function buildCalendarSpxwExpirations(nowMs = Date.now(), count = 12): SkewbotExpirationInfo[] {
  let d = formatEtDate(nowMs);
  if (!isUsTradingDayStr(d)) {
    d = addUsTradingDays(d, 1);
  }
  const out: SkewbotExpirationInfo[] = [];
  let cur = d;
  for (let i = 0; i < count; i++) {
    out.push({
      strikeTime: cur,
      cycle: i === 0 ? '0DTE SPXW' : `${i}DTE SPXW`,
      dteDays: i,
    });
    cur = addUsTradingDays(cur, 1);
  }
  return out;
}

export function getYehangsheApiKey(
  request: Request,
  hooks: ApiHooks,
  kind: 'market' | 'heatmap' = 'market',
): string | undefined {
  if (hooks.account) {
    if (kind === 'heatmap') {
      const hm = hooks.account.yehangsheHeatmapApiKey?.trim();
      if (hm) return hm;
    }
    const mkt = hooks.account.yehangsheApiKey?.trim();
    return mkt && mkt.length > 0 ? mkt : undefined;
  }
  const headerKey = request.headers.get('x-yehangshe-api-key')?.trim();
  return headerKey && headerKey.length > 0 ? headerKey : undefined;
}

export interface ApiHooks {
  account?: AccountContext;
  r2Bucket?: R2BucketLike | null;
  onOAuthAuthorized?: () => void;
  onOAuthLogout?: () => void;
  onAccountCredentialsChanged?: () => Promise<void> | void;
  onConfigChanged?: () => void;
  waitUntil?: (promise: Promise<unknown>) => void;
  recordVisit?: (request: Request, action: VisitAction, username?: string | null) => void;
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

function htmlResponse(html: string, status = 200): Response {
  return new Response(html, {
    status,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Pure Web-Standards Fetch API router (`/api/*`).
 * Shared identically by Cloudflare Workers (`server/worker.ts`) and Node.js VPS (`server/index.ts`).
 * Returns `null` for non-API requests so static asset handlers can serve `dist/`.
 */
export async function handleApiRequest(
  request: Request,
  engine: MarketEngine,
  hooks: ApiHooks = {},
): Promise<Response | null> {
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  if (!pathname.startsWith('/api/')) {
    return null;
  }

  return routeApiRequest(request, url, pathname, method, engine, hooks);
}

async function routeApiRequest(
  request: Request,
  url: URL,
  pathname: string,
  method: string,
  engine: MarketEngine,
  hooks: ApiHooks,
): Promise<Response> {
  if (method === 'GET' && pathname === '/api/account/me') {
    const acc = hooks.account;
    if (!acc) {
      const oauthSt = engine.oauth.getState();
      return jsonResponse({
        ok: true,
        username: 'local',
        hasYehangsheKey: false,
        yehangsheKeyHint: null,
        hasYehangsheHeatmapKey: false,
        yehangsheHeatmapKeyHint: null,
        hasFutuOAuth: oauthSt.authorized,
        futuExpiresAtMs: oauthSt.expiresAtMs,
        futuScope: oauthSt.authorized ? oauthSt.scope : null,
        settings: {
          spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
          heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
        },
        updatedAt: Date.now(),
      } satisfies AccountProfileResponse);
    }
    const oauthSt = engine.oauth.getState();
    const hmEffective = acc.yehangsheHeatmapApiKey ?? acc.yehangsheApiKey;
    return jsonResponse({
      ok: true,
      username: acc.username,
      hasYehangsheKey: Boolean(acc.yehangsheApiKey),
      yehangsheKeyHint: maskApiKeyHint(acc.yehangsheApiKey),
      hasYehangsheHeatmapKey: Boolean(acc.yehangsheHeatmapApiKey),
      yehangsheHeatmapKeyHint: maskApiKeyHint(hmEffective),
      hasFutuOAuth: oauthSt.authorized || acc.hasFutuOAuth,
      futuExpiresAtMs: oauthSt.expiresAtMs ?? acc.futuExpiresAtMs,
      futuScope: oauthSt.authorized ? oauthSt.scope : acc.futuScope,
      settings: acc.settings,
      updatedAt: acc.updatedAt,
    } satisfies AccountProfileResponse);
  }

  if ((method === 'POST' || method === 'PUT') && pathname === '/api/account/credentials') {
    const acc = hooks.account;
    if (!acc || !acc.masterSecret) {
      return jsonResponse({ ok: false, error: '当前运行模式未启用持久化账号存储' }, 400);
    }
    const body = (await request.json().catch(() => null)) as {
      yehangsheApiKey?: string | null;
      yehangsheHeatmapApiKey?: string | null;
      clearFutuOAuth?: boolean;
      settings?: Partial<AccountWatchlistSettings>;
    } | null;
    if (!body || typeof body !== 'object') {
      return jsonResponse({ ok: false, error: 'Invalid credentials payload' }, 400);
    }

    const patch: {
      yehangsheKeyEnc?: string | null;
      yehangsheHeatmapKeyEnc?: string | null;
      futuOAuthEnc?: string | null;
      settingsJson?: string | null;
    } = {};

    let nextYhsKey = acc.yehangsheApiKey;
    if ('yehangsheApiKey' in body) {
      const val = typeof body.yehangsheApiKey === 'string' ? body.yehangsheApiKey.trim() : '';
      patch.yehangsheKeyEnc = val ? await encryptSecret(val, acc.masterSecret) : null;
      nextYhsKey = val || null;
      hooks.recordVisit?.(request, 'yehangshe_market_key_save', acc.username);
    }

    let nextHmKey = acc.yehangsheHeatmapApiKey;
    if ('yehangsheHeatmapApiKey' in body) {
      const val =
        typeof body.yehangsheHeatmapApiKey === 'string'
          ? body.yehangsheHeatmapApiKey.trim()
          : '';
      patch.yehangsheHeatmapKeyEnc = val ? await encryptSecret(val, acc.masterSecret) : null;
      nextHmKey = val || null;
      hooks.recordVisit?.(request, 'yehangshe_heatmap_key_save', acc.username);
    }

    if (body.clearFutuOAuth) {
      patch.futuOAuthEnc = null;
      await engine.oauth.clearToken();
    }

    let nextSettings = acc.settings;
    if (body.settings && typeof body.settings === 'object') {
      nextSettings = {
        spotWatchlist:
          'spotWatchlist' in body.settings
            ? normalizeWatchlist(body.settings.spotWatchlist, DEFAULT_SPOT_WATCHLIST)
            : acc.settings.spotWatchlist,
        heatmapWatchlist:
          'heatmapWatchlist' in body.settings
            ? normalizeWatchlist(body.settings.heatmapWatchlist, DEFAULT_HEATMAP_WATCHLIST)
            : acc.settings.heatmapWatchlist,
      };
      patch.settingsJson = JSON.stringify(nextSettings);
    }

    await engine.store.updateAccountCredentials(acc.username, patch);
    if (hooks.onAccountCredentialsChanged) {
      await hooks.onAccountCredentialsChanged();
    }
    const oauthSt = engine.oauth.getState();
    const hasFutu = body.clearFutuOAuth ? false : oauthSt.authorized || acc.hasFutuOAuth;
    return jsonResponse({
      ok: true,
      username: acc.username,
      hasYehangsheKey: Boolean(nextYhsKey),
      yehangsheKeyHint: maskApiKeyHint(nextYhsKey),
      hasYehangsheHeatmapKey: Boolean(nextHmKey),
      yehangsheHeatmapKeyHint: maskApiKeyHint(nextHmKey ?? nextYhsKey),
      hasFutuOAuth: hasFutu,
      futuExpiresAtMs: hasFutu ? oauthSt.expiresAtMs ?? acc.futuExpiresAtMs : null,
      futuScope: hasFutu ? oauthSt.scope ?? acc.futuScope : null,
      settings: nextSettings,
      updatedAt: Date.now(),
    } satisfies AccountProfileResponse);
  }

  if (method === 'POST' && pathname === '/api/account/password') {
    const acc = hooks.account;
    if (!acc) {
      return jsonResponse({ ok: false, error: '当前运行模式不支持修改密码' }, 400);
    }
    const body = (await request.json().catch(() => null)) as {
      currentPassword?: string;
      newPassword?: string;
    } | null;
    const cur = typeof body?.currentPassword === 'string' ? body.currentPassword : '';
    const next = typeof body?.newPassword === 'string' ? body.newPassword : '';
    if (next.length < 10 || next.length > 128) {
      return jsonResponse({ ok: false, error: '新密码长度需在 10~128 位之间' }, 400);
    }
    const rec = await engine.store.getAccount(acc.username);
    if (!rec || !(await verifyPasswordHash(cur, rec.passwordHash))) {
      return jsonResponse({ ok: false, error: '当前密码错误' }, 401);
    }
    const passwordHash = await hashPassword(next);
    await engine.store.updateAccountCredentials(acc.username, { passwordHash });
    hooks.recordVisit?.(request, 'account_password_change', acc.username);
    return jsonResponse({ ok: true });
  }

  if (method === 'GET' && pathname === '/api/snapshot' && isStockSymbol(url.searchParams.get('symbol'))) {
    const code = url.searchParams.get('symbol') as StockSymbol;
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    const sinceRaw = Number(url.searchParams.get('since') ?? 0);
    const sinceSec = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    try {
      const snap = await engine.stocks.getSnapshot(code, false, {
        provider,
        yehangsheApiKey,
        hasFutuAuth: engine.oauth.getState().authorized,
      });
      if (sinceSec > 0 && snap.bars.length > 0) {
        const filtered = snap.bars.filter((b) => b.time >= sinceSec);
        snap.bars = filtered.length > 0 ? filtered : [snap.bars[snap.bars.length - 1]!];
      }
      return jsonResponse(snap);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'GET' && pathname === '/api/snapshot') {
    const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    const includeSpy = url.searchParams.get('includeSpy') !== '0';
    const sinceRaw = Number(url.searchParams.get('since') ?? 0);
    const sinceSec = Number.isFinite(sinceRaw) && sinceRaw > 0 ? Math.floor(sinceRaw) : 0;
    try {
      const snap = await engine.getSnapshotAsync(symbol, provider, yehangsheApiKey, { includeSpy });
      if (sinceSec > 0 && snap.bars.length > 0) {
        const filtered = snap.bars.filter((b) => b.time >= sinceSec);
        snap.bars = filtered.length > 0 ? filtered : [snap.bars[snap.bars.length - 1]!];
      }
      return jsonResponse(snap);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'GET' && pathname === '/api/yehangshe/quota') {
    const kind = url.searchParams.get('source') === 'save_heatmap_key' || url.searchParams.get('kind') === 'heatmap'
      ? 'heatmap'
      : 'market';
    const apiKey = getYehangsheApiKey(request, hooks, kind);
    if (!apiKey) {
      return jsonResponse({ ok: false, error: '尚未配置夜航社 API Key' }, 401);
    }
    const source = url.searchParams.get('source');
    if (source === 'save_market_key') {
      hooks.recordVisit?.(request, 'yehangshe_market_key_save', hooks.account?.username);
    } else if (source === 'save_heatmap_key') {
      hooks.recordVisit?.(request, 'yehangshe_heatmap_key_save', hooks.account?.username);
    }
    try {
      const quota = await engine.yehangshe.fetchDiscoverQuota(apiKey);
      return jsonResponse({ ok: true, quota });
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'POST' && pathname === '/api/yehangshe/stream-token') {
    const apiKey = getYehangsheApiKey(request, hooks, 'market');
    if (!apiKey) {
      return jsonResponse({ ok: false, error: '尚未配置夜航社 API Key' }, 401);
    }
    try {
      const tokenInfo = await engine.yehangshe.fetchStreamToken(apiKey);
      return jsonResponse({ ok: true, ...tokenInfo });
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'POST' && pathname === '/api/yehangshe/ws-lease') {
    const body = (await request.json().catch(() => null)) as {
      clientId?: string;
      action?: 'claim' | 'check' | 'release';
      label?: string;
      scopeHash?: string;
    } | null;
    const clientId = typeof body?.clientId === 'string' ? body.clientId.trim().slice(0, 64) : '';
    if (!clientId) {
      return jsonResponse({ ok: false, error: 'Missing clientId' }, 400);
    }
    const rawScope = typeof body?.scopeHash === 'string' ? body.scopeHash.trim().toLowerCase() : '';
    const LEASE_KEY = /^[a-f0-9]{16,64}$/.test(rawScope) ? `yhs_ws_lease:${rawScope}` : 'yhs_ws_lease';
    const raw = await engine.store.getKv(LEASE_KEY);
    let current: { clientId: string; label: string; updatedAt: number } | null = null;
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<{ clientId: string; label: string; updatedAt: number }>;
        if (parsed && typeof parsed.clientId === 'string') {
          current = {
            clientId: parsed.clientId,
            label: typeof parsed.label === 'string' ? parsed.label : '其他设备',
            updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
          };
        }
      } catch {
        current = null;
      }
    }

    const action = body?.action ?? 'check';
    if (action === 'claim') {
      const label = typeof body?.label === 'string' && body.label.trim() ? body.label.trim().slice(0, 32) : '设备';
      const next = { clientId, label, updatedAt: Date.now() };
      await engine.store.setKv(LEASE_KEY, JSON.stringify(next));
      return jsonResponse({ ok: true, ownerClientId: next.clientId, label: next.label, updatedAt: next.updatedAt });
    }
    if (action === 'release') {
      if (current && current.clientId === clientId) {
        await engine.store.deleteKv(LEASE_KEY);
      }
      return jsonResponse({ ok: true, ownerClientId: null });
    }
    return jsonResponse({
      ok: true,
      ownerClientId: current?.clientId ?? null,
      label: current?.label ?? null,
      updatedAt: current?.updatedAt ?? null,
    });
  }

  if (method === 'POST' && pathname === '/api/ws/bars') {
    const body = (await request.json().catch(() => null)) as Partial<WsIngestRequest> | null;
    if (!body || !Array.isArray(body.bars)) {
      return jsonResponse({ ok: false, error: 'Invalid WsIngestRequest body' }, 400);
    }
    const provider = parseProvider(body.provider);
    const result = await engine.ingestWsBars(provider, body.bars.slice(0, 500));
    return jsonResponse(result);
  }

  if (method === 'GET' && pathname === '/api/oauth/status') {
    await engine.oauth.getValidAccessToken();
    return jsonResponse(engine.getTransportStatus());
  }

  if (method === 'POST' && pathname === '/api/oauth/start') {
    try {
      const { authUrl, pending } = await engine.oauth.startReadOnlyFlow(url.origin);
      await engine.store.setKv(
        `futu_oauth_pending:${pending.state}`,
        JSON.stringify(pending),
      );
      hooks.recordVisit?.(request, 'futu_auth_start', hooks.account?.username);
      return jsonResponse({ ok: true, authUrl });
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  }

  if (method === 'POST' && pathname === '/api/oauth/exchange') {
    try {
      const body = (await request.json().catch(() => null)) as {
        code?: string;
        state?: string;
        pending?: PendingOAuthFlow;
      } | null;
      if (!body?.code || !body?.state) {
        return jsonResponse({ ok: false, error: 'Missing code or state' }, 400);
      }
      const pendingKey = `futu_oauth_pending:${body.state}`;
      let pending: PendingOAuthFlow | null = null;
      const rawPending = await engine.store.getKv(pendingKey);
      if (rawPending) {
        await engine.store.deleteKv(pendingKey).catch(() => undefined);
        try {
          pending = JSON.parse(rawPending) as PendingOAuthFlow;
        } catch {
          pending = null;
        }
      } else if (body.pending) {
        pending = body.pending;
      }
      const oauthData = await engine.oauth.exchangeCode(body.code, body.state, pending);
      hooks.onOAuthAuthorized?.();
      hooks.recordVisit?.(request, 'futu_auth_success', hooks.account?.username);
      return jsonResponse({
        ok: true,
        scope: oauthData.scope,
        expiresAtMs: oauthData.expiresAtMs,
      });
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        400,
      );
    }
  }

  if (method === 'GET' && pathname === '/api/oauth/callback') {
    const code = url.searchParams.get('code') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const oauthErr = url.searchParams.get('error') ?? '';
    if (oauthErr || !code) {
      return htmlResponse(
        `<!doctype html><meta charset="utf-8"><body style="font-family:sans-serif;padding:32px"><h2>授权未完成</h2><p>${oauthErr || '缺少授权码 code'}</p><p><a href="/">返回看板</a></p></body>`,
        400,
      );
    }
    const payloadJson = JSON.stringify({ code, state });
    return htmlResponse(
      `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1.0,maximum-scale=1.0,user-scalable=no"><body style="font-family:-apple-system,BlinkMacSystemFont,sans-serif;padding:32px;color:#131722">
        <h2 id="st" style="color:#089981">正在完成富途只读授权...</h2>
        <p>Token 将仅加密保存至服务端账号，浏览器不存储任何凭证。</p>
        <p><a href="/" style="color:#2962ff">返回行情看板</a></p>
        <script>
          (async function(){
            var msg = ${payloadJson};
            try {
              try {
                localStorage.removeItem('spx-dashboard.futuOAuth.v1');
                localStorage.removeItem('spx-dashboard.futuOAuthPending.v1');
              } catch (_) {}
              var res = await fetch('/api/oauth/exchange', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ code: msg.code, state: msg.state })
              });
              var data = await res.json();
              if (!res.ok || !data.ok) {
                throw new Error(data.error || ('Exchange failed (HTTP ' + res.status + ')'));
              }
              document.getElementById('st').textContent = '✅ 富途只读授权成功 (已加密保存至云端账号)';
              if (window.opener && !window.opener.closed) {
                try {
                  window.opener.postMessage({ type: 'futu-oauth-done', scope: data.scope, expiresAtMs: data.expiresAtMs }, window.location.origin);
                } catch (postErr) {}
                setTimeout(function(){ window.close(); }, 600);
                return;
              }
              setTimeout(function(){ location.replace('/'); }, 400);
            } catch (e) {
              document.getElementById('st').style.color = '#f23645';
              document.getElementById('st').textContent = '授权交换失败: ' + (e && e.message ? e.message : e);
            }
          })();
        </script>
      </body>`,
    );
  }

  if (method === 'POST' && pathname === '/api/oauth/logout') {
    await engine.oauth.clearToken();
    hooks.onOAuthLogout?.();
    return jsonResponse({ ok: true, transport: engine.getTransportStatus() });
  }

  if (method === 'GET' && pathname === '/api/history' && isStockSymbol(url.searchParams.get('symbol'))) {
    const code = url.searchParams.get('symbol') as StockSymbol;
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    const beforeSec = Number(url.searchParams.get('before'));
    const numParam = Number(url.searchParams.get('num') ?? 1440);
    const num = Math.max(60, Math.min(2880, Number.isFinite(numParam) ? Math.round(numParam) : 1440));
    if (!Number.isFinite(beforeSec) || beforeSec <= 0) {
      return jsonResponse({ error: 'Invalid before timestamp (seconds)' }, 400);
    }
    try {
      return jsonResponse(
        await engine.stocks.getHistoryBefore(code, beforeSec, num, {
          provider,
          yehangsheApiKey,
          hasFutuAuth: engine.oauth.getState().authorized,
        }),
      );
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  }

  if (method === 'GET' && pathname === '/api/history') {
    const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    const beforeSec = Number(url.searchParams.get('before'));
    const numParam = Number(url.searchParams.get('num') ?? 1440);
    const num = Math.max(60, Math.min(2880, Number.isFinite(numParam) ? Math.round(numParam) : 1440));
    if (!Number.isFinite(beforeSec) || beforeSec <= 0) {
      return jsonResponse({ error: 'Invalid before timestamp (seconds)' }, 400);
    }
    try {
      const payload = await engine.fetchHistoryBefore(symbol, beforeSec, num, {
        provider,
        yehangsheApiKey,
      });
      return jsonResponse(payload);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'GET' && pathname === '/api/daily' && isStockSymbol(url.searchParams.get('symbol'))) {
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    try {
      return jsonResponse(
        await engine.stocks.getDaily(url.searchParams.get('symbol') as StockSymbol, {
          provider,
          yehangsheApiKey,
          hasFutuAuth: engine.oauth.getState().authorized,
        }),
      );
    } catch (err) {
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 502);
    }
  }

  if (method === 'GET' && pathname === '/api/daily') {
    const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    try {
      const payload = await engine.fetchDailyHistory(symbol, { provider, yehangsheApiKey });
      return jsonResponse(payload);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'GET' && pathname === '/api/storage/stats') {
    return jsonResponse(await engine.getStorageStats());
  }

  if (method === 'POST' && pathname === '/api/storage/backfill') {
    if (engine.isBackfillRunning()) {
      return jsonResponse(
        { ok: false, error: '回填任务正在运行中', stats: await engine.getStorageStats() },
        409,
      );
    }
    try {
      const body = (await request.json().catch(() => ({}))) as BackfillRequest;
      const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
      const job = engine.runBackfillJob(body, yehangsheApiKey);
      if (hooks.waitUntil) {
        hooks.waitUntil(job);
      } else {
        void job;
      }
      hooks.recordVisit?.(request, 'manual_backfill_db', hooks.account?.username);
      return jsonResponse(
        {
          ok: true,
          stats: {
            ...(await engine.getStorageStats()),
            backfillRunning: true,
            backfillProgress: '正在启动历史回填...',
          },
        },
        202,
      );
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
    }
  }

  if (method === 'GET' && pathname === '/api/storage/bars') {
    const symbol = (url.searchParams.get('symbol') ?? 'US..SPX').trim();
    const ktype = Number(url.searchParams.get('ktype') ?? 1) === 2 ? 2 : 1;
    const startDate = url.searchParams.get('startDate') ?? undefined;
    const endDate = url.searchParams.get('endDate') ?? undefined;
    const startSecRaw = url.searchParams.get('startSec');
    const endSecRaw = url.searchParams.get('endSec');
    const limitRaw = Number(url.searchParams.get('limit') ?? 5000);
    const resp = await engine.getStorageBars(symbol, ktype, {
      startDate,
      endDate,
      startSec:
        startSecRaw !== null && Number.isFinite(Number(startSecRaw)) ? Number(startSecRaw) : undefined,
      endSec: endSecRaw !== null && Number.isFinite(Number(endSecRaw)) ? Number(endSecRaw) : undefined,
      limit: Number.isFinite(limitRaw) ? limitRaw : 5000,
    });
    return jsonResponse(resp);
  }

  if (method === 'GET' && pathname === '/api/levels') {
    const symbol = (url.searchParams.get('symbol') ?? 'US..SPX').trim() || 'US..SPX';
    const startDate = url.searchParams.get('startDate') ?? undefined;
    const endDate = url.searchParams.get('endDate') ?? undefined;
    return jsonResponse(await engine.getKeyLevels(symbol, { startDate, endDate }));
  }

  if (method === 'POST' && pathname === '/api/levels') {
    try {
      const body = (await request.json().catch(() => ({}))) as SaveLevelsRequest;
      const updated = await engine.saveKeyLevels(body);
      hooks.recordVisit?.(request, 'update_levels', hooks.account?.username);
      return jsonResponse(updated);
    } catch (err) {
      return jsonResponse(
        { error: err instanceof Error ? err.message : 'Failed to save levels' },
        400,
      );
    }
  }

  if (method === 'DELETE' && pathname === '/api/levels') {
    const symbol = (url.searchParams.get('symbol') ?? 'US..SPX').trim() || 'US..SPX';
    const date = url.searchParams.get('date') ?? undefined;
    const res = await engine.deleteKeyLevels(symbol, date);
    hooks.recordVisit?.(request, 'update_levels', hooks.account?.username);
    return jsonResponse(res);
  }

  if (method === 'POST' && pathname === '/api/config') {
    try {
      const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
      if (typeof body.activeIntervalMs === 'number') {
        engine.polling.activeIntervalMs = Math.max(
          5000,
          Math.min(60_000, Math.round(body.activeIntervalMs)),
        );
      }
      engine.recomputePollingInterval();
      hooks.onConfigChanged?.();
      return jsonResponse({ ok: true, polling: engine.polling });
    } catch {
      return jsonResponse({ ok: false, error: 'Invalid JSON body' }, 400);
    }
  }

  if (method === 'GET' && pathname === '/api/heatmap/stats') {
    return jsonResponse(await engine.getHeatmapStats());
  }

  if (method === 'GET' && pathname === '/api/heatmap/opening-gex') {
    const ticker = parseHeatmapTicker(url.searchParams.get('ticker'));
    const from = url.searchParams.get('from') ?? undefined;
    const to = url.searchParams.get('to') ?? undefined;
    return jsonResponse(await engine.getOpeningDealerGexRange(ticker, from, to));
  }

  if (method === 'POST' && pathname === '/api/heatmap/opening-gex/fetch') {
    const apiKey = getYehangsheApiKey(request, hooks, 'heatmap');
    if (!apiKey) {
      return jsonResponse({ ok: false, error: '尚未配置 Heatmap API Key' }, 401);
    }
    const body = (await request.json().catch(() => null)) as Partial<OpeningDealerGexFetchRequest> | null;
    const sessionDate = typeof body?.sessionDate === 'string' ? body.sessionDate.trim() : '';
    if (!body?.ticker || !/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
      return jsonResponse({ ok: false, error: 'Invalid ticker or sessionDate (YYYY-MM-DD)' }, 400);
    }
    try {
      const res = await engine.fetchOpeningDealerGex(apiKey, {
        ticker: parseHeatmapTicker(body.ticker),
        sessionDate,
        slot: body.slot === 'close' ? 'close' : 'open',
        force: Boolean(body.force),
      });
      return jsonResponse(res);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'GET' && pathname === '/api/heatmap/range') {
    const ticker = parseHeatmapTicker(url.searchParams.get('ticker'));
    const fromSec = Number(url.searchParams.get('fromSec'));
    const toSec = Number(url.searchParams.get('toSec'));
    const dte = parseHeatmapDte(url.searchParams.get('dte'));
    const preferRaw = Number(url.searchParams.get('preferInterval') ?? 300);
    const preferInterval: HeatmapIntervalSec = preferRaw === 60 ? 60 : 300;
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || fromSec > toSec) {
      return jsonResponse({ error: 'Invalid fromSec / toSec' }, 400);
    }
    return jsonResponse(
      await engine.getHeatmapRange(ticker, Math.floor(fromSec), Math.ceil(toSec), dte, preferInterval),
    );
  }

  if (method === 'POST' && pathname === '/api/heatmap/poll-snapshot') {
    const apiKey = getYehangsheApiKey(request, hooks, 'heatmap');
    if (!apiKey) {
      return jsonResponse({ ok: false, error: '尚未配置 Heatmap API Key' }, 401);
    }
    const body = (await request.json().catch(() => null)) as Partial<HeatmapPollSnapshotRequest> | null;
    if (!body?.ticker) {
      return jsonResponse({ ok: false, error: 'Missing ticker' }, 400);
    }
    try {
      const res = await engine.pollHeatmapSnapshot(apiKey, {
        ticker: parseHeatmapTicker(body.ticker),
        targetBucketSec: typeof body.targetBucketSec === 'number' ? body.targetBucketSec : undefined,
        etag: typeof body.etag === 'string' ? body.etag : null,
      });
      return jsonResponse(res);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'POST' && pathname === '/api/heatmap/backfill/estimate') {
    const body = (await request.json().catch(() => null)) as Partial<HeatmapBackfillEstimateRequest> | null;
    if (!body?.startDate || !body?.endDate || !Array.isArray(body.tickers)) {
      return jsonResponse({ error: 'Invalid estimate request' }, 400);
    }
    const tickers = parseHeatmapTickerList(body.tickers);
    return jsonResponse(
      await engine.estimateHeatmapBackfill({
        tickers: tickers.length > 0 ? tickers : ['SPX'],
        startDate: body.startDate,
        endDate: body.endDate,
        dteMode: body.dteMode === '0dte' ? '0dte' : 'nearest3',
      }),
    );
  }

  if (method === 'POST' && pathname === '/api/heatmap/backfill/plan') {
    const body = (await request.json().catch(() => null)) as Partial<HeatmapBackfillEstimateRequest> | null;
    if (!body?.startDate || !body?.endDate || !Array.isArray(body.tickers)) {
      return jsonResponse({ error: 'Invalid plan request' }, 400);
    }
    const tickers = parseHeatmapTickerList(body.tickers);
    return jsonResponse(
      await engine.planHeatmapBackfill({
        tickers: tickers.length > 0 ? tickers : ['SPX'],
        startDate: body.startDate,
        endDate: body.endDate,
        dteMode: body.dteMode === '0dte' ? '0dte' : 'nearest3',
      }),
    );
  }

  if (method === 'POST' && pathname === '/api/heatmap/backfill/step') {
    const apiKey = getYehangsheApiKey(request, hooks, 'heatmap');
    if (!apiKey) {
      return jsonResponse({ ok: false, error: '尚未配置 Heatmap API Key' }, 401);
    }
    const body = (await request.json().catch(() => null)) as Partial<HeatmapBackfillStepRequest> | null;
    const tickerRaw = typeof body?.ticker === 'string' ? body.ticker.trim().toUpperCase() : '';
    const ticker = normalizeStockTicker(tickerRaw);
    if (
      !ticker ||
      !body?.expiration ||
      !body?.fromIso ||
      !body?.toIso ||
      !body?.winStart ||
      !body?.winEnd
    ) {
      return jsonResponse({ ok: false, error: 'Invalid backfill step request' }, 400);
    }
    if (body.isFirstStep && !body.cursor) {
      hooks.recordVisit?.(request, 'manual_backfill_db', hooks.account?.username);
    }
    try {
      const result = await engine.runHeatmapBackfillStep(apiKey, {
        ticker,
        expiration: body.expiration,
        fromIso: body.fromIso,
        toIso: body.toIso,
        winStart: body.winStart,
        winEnd: body.winEnd,
        cursor: body.cursor ?? null,
        maxPages: typeof body.maxPages === 'number' ? body.maxPages : 2,
        isFirstStep: Boolean(body.isFirstStep),
      });
      return jsonResponse(result);
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ ok: false, error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'POST' && pathname === '/api/heatmap/backfill') {
    const apiKey = getYehangsheApiKey(request, hooks, 'heatmap');
    if (!apiKey) {
      return jsonResponse({ ok: false, error: '尚未配置 Heatmap API Key' }, 401);
    }
    if (engine.isHeatmapBackfillRunning()) {
      return jsonResponse(
        { ok: false, error: 'Heatmap 历史补录正在进行中', stats: await engine.getHeatmapStats() },
        409,
      );
    }
    const body = (await request.json().catch(() => null)) as Partial<HeatmapBackfillRunRequest> | null;
    if (!body?.startDate || !body?.endDate || !Array.isArray(body.tickers)) {
      return jsonResponse({ ok: false, error: 'Invalid backfill request' }, 400);
    }
    const tickers = parseHeatmapTickerList(body.tickers);
    const job = engine.runHeatmapBackfill(apiKey, {
      tickers: tickers.length > 0 ? tickers : ['SPX'],
      startDate: body.startDate,
      endDate: body.endDate,
      dteMode: body.dteMode === '0dte' ? '0dte' : 'nearest3',
    });
    if (hooks.waitUntil) hooks.waitUntil(job);
    else void job;
    hooks.recordVisit?.(request, 'manual_backfill_db', hooks.account?.username);
    return jsonResponse(
      {
        ok: true,
        stats: {
          ...(await engine.getHeatmapStats()),
          backfillRunning: true,
          backfillProgress: '正在启动 Heatmap 历史补录...',
        },
      },
      202,
    );
  }

  if (method === 'POST' && pathname === '/api/refresh' && isStockSymbol(url.searchParams.get('symbol'))) {
    const code = url.searchParams.get('symbol') as StockSymbol;
    const provider = parseProvider(url.searchParams.get('provider'));
    const yehangsheApiKey = getYehangsheApiKey(request, hooks, 'market');
    if (url.searchParams.get('auto') !== '1') {
      hooks.recordVisit?.(request, 'refresh_ticker', hooks.account?.username);
    }
    try {
      return jsonResponse(
        await engine.stocks.getSnapshot(code, true, {
          provider,
          yehangsheApiKey,
          hasFutuAuth: engine.oauth.getState().authorized,
        }),
      );
    } catch (err) {
      const status = err instanceof YehangsheApiError ? err.status : 502;
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
    }
  }

  if (method === 'POST' && pathname === '/api/refresh') {
    const symbol = parseTrackedSymbol(url.searchParams.get('symbol'));
    const provider = parseProvider(url.searchParams.get('provider'));
    const scope = url.searchParams.get('scope') === 'minute' ? 'minute' : 'full';
    const includeSpy = url.searchParams.get('includeSpy') !== '0';
    if (url.searchParams.get('auto') !== '1') {
      hooks.recordVisit?.(request, 'refresh_ticker', hooks.account?.username);
    }
    if (provider === 'yehangshe') {
      const apiKey = getYehangsheApiKey(request, hooks, 'market');
      if (!apiKey) {
        return jsonResponse({ error: '尚未配置夜航社 API Key' }, 401);
      }
      try {
        return jsonResponse(await engine.refreshYehangsheRecent(symbol, apiKey, { scope, includeSpy }));
      } catch (err) {
        const status = err instanceof YehangsheApiError ? err.status : 502;
        return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, status);
      }
    }
    await engine.syncMarketStates();
    if (scope === 'minute') {
      await engine.runBackgroundSync(true, {
        family: getFamilySpec(symbol).family,
        skipFreshDaily: true,
      });
      await engine.repairZeroVolumeIndexBarsFromFutu(false);
    } else {
      await engine.runBackgroundSync(true);
      await engine.repairZeroVolumeIndexBarsFromFutu(true);
    }
    return jsonResponse(engine.getSnapshot(symbol, 'futu'));
  }

  if (method === 'GET' && pathname === '/api/straddle/range') {
    const ticker = parseStraddleTicker(url.searchParams.get('ticker'));
    if (!ticker) {
      return jsonResponse({ error: 'Invalid ticker (SPX|SPY|QQQ)' }, 400);
    }
    const fromSec = Number(url.searchParams.get('from') ?? 0);
    const toSec = Number(url.searchParams.get('to') ?? 0);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || toSec < fromSec) {
      return jsonResponse({ error: 'Invalid from/to range' }, 400);
    }
    return jsonResponse(
      await engine.getStraddleRange(ticker, Math.floor(fromSec), Math.ceil(toSec)),
    );
  }

  if (method === 'POST' && pathname === '/api/straddle/fill') {
    const body = (await request.json().catch(() => null)) as Partial<StraddleFillRequest> | null;
    const ticker = parseStraddleTicker(body?.ticker);
    if (!ticker || !Array.isArray(body?.points)) {
      return jsonResponse({ ok: false, error: 'Invalid straddle fill request' }, 400);
    }
    try {
      const res = await engine.fillStraddlePoints({
        ticker,
        points: body.points,
        maxStrikes: typeof body.maxStrikes === 'number' ? body.maxStrikes : 8,
      });
      return jsonResponse(res);
    } catch (err) {
      if (err instanceof FutuApiError) {
        const status = err.unauthorized ? 401 : err.rateLimited ? 429 : err.permissionDenied ? 403 : 502;
        return jsonResponse({ ok: false, ticker, error: err.message }, status);
      }
      return jsonResponse(
        { ok: false, ticker, error: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  }

  if (method === 'GET' && pathname === '/api/straddle/live') {
    const ticker = parseStraddleTicker(url.searchParams.get('ticker'));
    const spot = Number(url.searchParams.get('spot') ?? 0);
    if (!ticker || !Number.isFinite(spot) || spot <= 0) {
      return jsonResponse({ ok: false, error: 'Invalid ticker or spot' }, 400);
    }
    try {
      return jsonResponse(await engine.fetchLiveStraddle(ticker, spot));
    } catch (err) {
      if (err instanceof FutuApiError) {
        const status = err.unauthorized ? 401 : err.rateLimited ? 429 : err.permissionDenied ? 403 : 502;
        return jsonResponse({ ok: false, ticker, error: err.message }, status);
      }
      return jsonResponse(
        { ok: false, ticker, error: err instanceof Error ? err.message : String(err) },
        502,
      );
    }
  }

  if (method === 'POST' && pathname === '/api/straddle/record-live') {
    const body = (await request.json().catch(() => null)) as Partial<StraddleRecordLiveRequest> | null;
    let tickers: StraddleTicker[] | undefined;
    if (Array.isArray(body?.tickers) && body.tickers.length > 0) {
      const parsed: StraddleTicker[] = [];
      for (const raw of body.tickers) {
        const t = parseStraddleTicker(typeof raw === 'string' ? raw : null);
        if (t && !parsed.includes(t)) parsed.push(t);
      }
      if (parsed.length > 0) tickers = parsed.slice(0, 6);
    }
    let spots: Partial<Record<StraddleTicker, number>> | undefined;
    if (body?.spots && typeof body.spots === 'object') {
      const sanitized: Partial<Record<StraddleTicker, number>> = {};
      for (const [rawKey, rawVal] of Object.entries(body.spots)) {
        const t = parseStraddleTicker(rawKey);
        if (t && typeof rawVal === 'number' && Number.isFinite(rawVal) && rawVal > 0) {
          sanitized[t] = rawVal;
        }
      }
      if (Object.keys(sanitized).length > 0) spots = sanitized;
    }
    try {
      const res = await engine.recordLiveStraddleBatch({
        tickers,
        spots,
        force: body?.force === true,
      });
      return jsonResponse(res);
    } catch (err) {
      if (err instanceof FutuApiError) {
        const status = err.unauthorized ? 401 : err.rateLimited ? 429 : err.permissionDenied ? 403 : 502;
        return jsonResponse(
          {
            ok: false,
            timeSec: Math.floor(Date.now() / 60_000) * 60,
            written: 0,
            points: [],
            ...(err.rateLimited ? { rateLimited: true } : {}),
            error: err.message,
          },
          status,
        );
      }
      return jsonResponse(
        {
          ok: false,
          timeSec: Math.floor(Date.now() / 60_000) * 60,
          written: 0,
          points: [],
          error: err instanceof Error ? err.message : String(err),
        },
        502,
      );
    }
  }

  if (method === 'GET' && pathname === '/api/skewbot/spx/expirations') {
    const force = url.searchParams.get('refresh') === '1';
    const hasFutu = Boolean(await engine.oauth.getValidAccessToken());
    if (hasFutu) {
      try {
        const rest = await resolveSkewbotRest(request, engine);
        const expirations = await getCachedSpxExpirations(rest, force);
        if (expirations.length > 0) {
          return jsonResponse({
            ok: true,
            provider: 'futu',
            quotaUsed: 0,
            expirations,
          });
        }
      } catch {
        // Fall through to Yehangshe/calendar SPXW 0DTE expirations when Futu fails or lacks quote rights
      }
    }
    return jsonResponse({
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      expirations: buildCalendarSpxwExpirations(),
    });
  }

  if (method === 'GET' && pathname === '/api/skewbot/spx/snapshot') {
    try {
      const rest = await resolveSkewbotRest(request, engine);
      const expirations = await getCachedSpxExpirations(rest);
      if (expirations.length === 0) {
        return jsonResponse(
          { ok: false, provider: 'futu', quotaUsed: 0, error: '未获取到 US..SPX 期权到期日' },
          502,
        );
      }

      const etToday = formatEtDate(Date.now());
      const reqFront = url.searchParams.get('front')?.trim() ?? '';
      const validDateRe = /^\d{4}-\d{2}-\d{2}$/;
      const defaultFront =
        expirations.find((e) => e.strikeTime >= etToday)?.strikeTime ??
        expirations[0]!.strikeTime;
      const frontExpiry = validDateRe.test(reqFront) ? reqFront : defaultFront;

      const rawTerm = url.searchParams.get('termExpiries')?.trim() ?? '';
      const termExpiries = rawTerm
        ? Array.from(
            new Set(
              rawTerm
                .split(',')
                .map((s) => s.trim())
                .filter((s) => validDateRe.test(s) && s !== frontExpiry),
            ),
          ).slice(0, 6)
        : [];

      // Obtain initial spot reference to center strike window
      const cachedSpxLive = engine.getSnapshot('US..SPX', 'futu').live;
      let refSpot = cachedSpxLive.spxPrice ?? 0;
      let refPrevClose = cachedSpxLive.spxPrevClose ?? 0;
      if (!(refSpot > 0)) {
        const idxMap = await rest.fetchSnapshots(['US..SPX']);
        const spxSnap = idxMap.get('US..SPX');
        refSpot = spxSnap?.lastPrice ?? 0;
        refPrevClose = spxSnap?.prevClosePrice ?? 0;
      }
      if (!(refSpot > 0)) {
        return jsonResponse(
          { ok: false, provider: 'futu', quotaUsed: 0, error: '无法获取 US..SPX 现价' },
          502,
        );
      }

      const targetExpiries = [frontExpiry, ...termExpiries];
      const snapNowMs = Date.now();
      const chainEntries = await Promise.all(
        targetExpiries.map(async (exp) => {
          const items = await getCachedSpxChainForExpiry(rest, exp);
          return [exp, selectContractsForExpiry(items, refSpot, exp, snapNowMs, exp === frontExpiry)] as const;
        }),
      );

      const allCodes: string[] = ['US..SPX'];
      for (const [, list] of chainEntries) {
        for (const item of list) {
          allCodes.push(item.code);
        }
      }

      const snapMap = await rest.fetchSnapshots(allCodes);
      const spxSnap = snapMap.get('US..SPX');
      const spot = spxSnap && spxSnap.lastPrice > 0 ? spxSnap.lastPrice : refSpot;
      const prevClose =
        spxSnap && spxSnap.prevClosePrice > 0 ? spxSnap.prevClosePrice : refPrevClose;

      const expInfoByDate = new Map(expirations.map((e) => [e.strikeTime, e]));
      const chains: Record<string, SkewbotOptionContract[]> = {};
      for (const [exp, list] of chainEntries) {
        const expDte = expInfoByDate.get(exp)?.dteDays ?? 0;
        const contracts: SkewbotOptionContract[] = [];
        for (const item of list) {
          const s = snapMap.get(item.code);
          if (!s) continue;
          contracts.push({
            code: item.code,
            expiry: exp,
            strike: s.strikePrice ?? item.strikePrice,
            right: s.optionType ?? item.optionType,
            dteDays: s.dteDays ?? expDte,
            lastPrice: s.lastPrice,
            bidPrice: s.bidPrice,
            askPrice: s.askPrice,
            bidVol: s.bidVol,
            askVol: s.askVol,
            volume: s.volume,
            openInterest: s.openInterest,
            futuIv: s.impliedVolatility,
            futuDelta: s.delta,
            futuGamma: s.gamma,
            futuVega: s.vega,
            futuTheta: s.theta,
            updateTimeMs: s.updateTimeMs,
          });
        }
        contracts.sort((a, b) => a.strike - b.strike || (a.right === 'CALL' ? -1 : 1));
        chains[exp] = contracts;
      }

      return jsonResponse({
        ok: true,
        provider: 'futu',
        quotaUsed: 0,
        timestampMs: Date.now(),
        spot,
        prevClose,
        frontExpiry,
        chains,
      });
    } catch (err) {
      if (err instanceof FutuApiError) {
        const status = err.unauthorized ? 401 : err.rateLimited ? 429 : err.permissionDenied ? 403 : 502;
        return jsonResponse(
          { ok: false, provider: 'futu', quotaUsed: 0, error: err.message },
          status,
        );
      }
      return jsonResponse(
        {
          ok: false,
          provider: 'futu',
          quotaUsed: 0,
          error: err instanceof Error ? err.message : String(err),
        },
        502,
      );
    }
  }

  if (method === 'GET' && pathname === '/api/skewbot/spx/history') {
    const reqDate = url.searchParams.get('date')?.trim() ?? '';
    const sessionDate = /^\d{4}-\d{2}-\d{2}$/.test(reqDate) ? reqDate : formatEtDate(Date.now());
    const front = url.searchParams.get('front')?.trim() || undefined;
    try {
      const [session, dates] = await Promise.all([
        engine.store.getSkewbotSession(sessionDate, front),
        engine.store.listSkewbotDates(30),
      ]);
      return jsonResponse({
        ok: true,
        sessionDate,
        frontExpiry: session.frontExpiry,
        points: session.points,
        dates,
      });
    } catch (err) {
      return jsonResponse(
        { ok: false, sessionDate, frontExpiry: '', points: [], dates: [], error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  }

  if (method === 'POST' && pathname === '/api/skewbot/spx/points') {
    const body = (await request.json().catch(() => null)) as Partial<SkewbotSavePointsRequest> | null;
    const validDate = /^\d{4}-\d{2}-\d{2}$/;
    if (
      !body ||
      typeof body.sessionDate !== 'string' ||
      !validDate.test(body.sessionDate) ||
      typeof body.frontExpiry !== 'string' ||
      !validDate.test(body.frontExpiry) ||
      !Array.isArray(body.points)
    ) {
      return jsonResponse({ ok: false, error: 'Invalid skewbot points payload' }, 400);
    }
    const clean: StoredSkewbotPoint[] = [];
    for (const p of body.points.slice(0, 300)) {
      if (
        p &&
        typeof p.timeSec === 'number' &&
        Number.isFinite(p.timeSec) &&
        p.timeSec > 0 &&
        typeof p.spot === 'number' &&
        Number.isFinite(p.spot) &&
        p.spot > 0 &&
        typeof p.payloadJson === 'string' &&
        p.payloadJson.length > 2 &&
        p.payloadJson.length <= 16_384
      ) {
        let eventTsMs = Math.floor(p.timeSec) * 1000;
        let recvTsMs = Date.now();
        try {
          const parsedPayload = JSON.parse(p.payloadJson) as {
            eventTimeMs?: number;
            recvTimeMs?: number;
            timeMs?: number;
          };
          if (typeof parsedPayload.eventTimeMs === 'number' && Number.isFinite(parsedPayload.eventTimeMs)) {
            eventTsMs = parsedPayload.eventTimeMs;
          } else if (typeof parsedPayload.timeMs === 'number' && Number.isFinite(parsedPayload.timeMs)) {
            eventTsMs = parsedPayload.timeMs;
          }
          if (typeof parsedPayload.recvTimeMs === 'number' && Number.isFinite(parsedPayload.recvTimeMs)) {
            recvTsMs = parsedPayload.recvTimeMs;
          }
        } catch {
          // ignore
        }
        clean.push({
          sessionDate: body.sessionDate,
          frontExpiry: body.frontExpiry,
          timeSec: Math.floor(p.timeSec),
          spot: p.spot,
          payloadJson: p.payloadJson,
          eventTsMs,
          recvTsMs,
        });
      }
    }
    try {
      const written = await engine.store.upsertSkewbotPoints(clean);
      return jsonResponse({ ok: true, written });
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  }

  if (method === 'GET' && pathname === '/api/hiro/spx/history') {
    const reqDate = url.searchParams.get('date')?.trim() ?? '';
    const sessionDate = /^\d{4}-\d{2}-\d{2}$/.test(reqDate) ? reqDate : formatEtDate(Date.now());
    const rthOpenSec = Math.floor(etWallTimeToEpochMs(sessionDate, 9, 30) / 1000);
    const rthCloseSec = Math.floor(etWallTimeToEpochMs(sessionDate, 16, 0) / 1000);
    try {
      const hmStore = engine.heatmapStore;
      const [points, dates, r2AvailableDates, openGex, hmBucketsAll] = await Promise.all([
        engine.store.getHiroSession('SPX', sessionDate),
        engine.store.listHiroDates('SPX', 60),
        hooks.r2Bucket ? listR2FlowDatesForTicker(hooks.r2Bucket, 'SPX').catch(() => []) : Promise.resolve([]),
        hmStore ? hmStore.getOpeningDealerGex('SPX', sessionDate).catch(() => null) : Promise.resolve(null),
        hmStore
          ? hmStore
              .getBucketsRange({
                ticker: 'SPX',
                intervalSec: 300,
                fromSec: rthOpenSec - 300,
                toSec: rthCloseSec + 300,
                dteFilter: 'all',
              })
              .catch(() => [])
          : Promise.resolve([]),
      ]);
      const hmBuckets =
        hmBucketsAll.length > 0 || !hmStore
          ? hmBucketsAll
          : await hmStore
              .getBucketsRange({
                ticker: 'SPX',
                intervalSec: 300,
                fromSec: rthOpenSec - 300,
                toSec: rthCloseSec + 300,
                dteFilter: '0',
              })
              .catch(() => []);

      let netGexUsd: number | null = openGex?.closeTotalGexUsd ?? openGex?.totalGexUsd ?? null;
      let callWall: number | null = openGex?.callWallStrikeUsd ?? null;
      let putWall: number | null = openGex?.putWallStrikeUsd ?? null;
      const gammaFlip: number | null = openGex?.gammaFlipUsd ?? null;
      let kingStrike: number | null = openGex?.kingStrikeUsd ?? null;

      if (hmBuckets.length > 0) {
        let latestBucketSec = -1;
        for (const b of hmBuckets) {
          if (b.timeSec > latestBucketSec) latestBucketSec = b.timeSec;
        }
        const byStrike = new Map<number, number>();
        for (const b of hmBuckets) {
          if (b.timeSec !== latestBucketSec) continue;
          for (const c of b.cells) {
            if (Number.isFinite(c.strike) && Number.isFinite(c.gex)) {
              byStrike.set(c.strike, (byStrike.get(c.strike) ?? 0) + c.gex);
            }
          }
        }
        if (byStrike.size > 0) {
          let sumGex = 0;
          let maxPosStrike: number | null = null;
          let maxPosGex = 0;
          let minNegStrike: number | null = null;
          let minNegGex = 0;
          let maxAbsStrike: number | null = null;
          let maxAbsGex = 0;
          for (const [strike, gex] of byStrike.entries()) {
            sumGex += gex;
            if (gex > maxPosGex) {
              maxPosGex = gex;
              maxPosStrike = strike;
            }
            if (gex < minNegGex) {
              minNegGex = gex;
              minNegStrike = strike;
            }
            if (Math.abs(gex) > maxAbsGex) {
              maxAbsGex = Math.abs(gex);
              maxAbsStrike = strike;
            }
          }
          if (netGexUsd === null && sumGex !== 0) netGexUsd = sumGex;
          if (callWall === null) callWall = maxPosStrike;
          if (putWall === null) putWall = minNegStrike;
          if (kingStrike === null) kingStrike = maxAbsStrike;
        }
      }

      const gexLevels: HiroGexLevelsSummary | null =
        netGexUsd !== null ||
        callWall !== null ||
        putWall !== null ||
        gammaFlip !== null ||
        kingStrike !== null
          ? { netGexUsd, callWall, putWall, gammaFlip, kingStrike }
          : null;

      return jsonResponse({
        ok: true,
        ticker: 'SPX',
        sessionDate,
        points,
        dates,
        r2AvailableDates,
        gexLevels,
      });
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          ticker: 'SPX',
          sessionDate,
          points: [],
          dates: [],
          error: err instanceof Error ? err.message : String(err),
        },
        500,
      );
    }
  }

  if (method === 'POST' && pathname === '/api/hiro/spx/points') {
    const body = (await request.json().catch(() => null)) as Partial<HiroSavePointsRequest> | null;
    const validDate = /^\d{4}-\d{2}-\d{2}$/;
    if (
      !body ||
      typeof body.sessionDate !== 'string' ||
      !validDate.test(body.sessionDate) ||
      !Array.isArray(body.points)
    ) {
      return jsonResponse({ ok: false, error: 'Invalid hiro points payload' }, 400);
    }
    const ticker =
      typeof body.ticker === 'string' && /^[A-Z0-9._-]{1,12}$/i.test(body.ticker.trim())
        ? body.ticker.trim().toUpperCase()
        : 'SPX';
    const source =
      typeof body.source === 'string' && body.source.trim().length > 0
        ? body.source.trim().slice(0, 48)
        : 'client-import';
    const clean: StoredHiroPoint[] = [];
    for (const p of body.points.slice(0, 5000)) {
      if (
        p &&
        typeof p.timeSec === 'number' &&
        Number.isFinite(p.timeSec) &&
        p.timeSec > 0 &&
        typeof p.spot === 'number' &&
        Number.isFinite(p.spot) &&
        p.spot > 0 &&
        typeof p.hiroAll === 'number' &&
        Number.isFinite(p.hiroAll) &&
        typeof p.hiro0dte === 'number' &&
        Number.isFinite(p.hiro0dte) &&
        typeof p.payloadJson === 'string' &&
        p.payloadJson.length > 2 &&
        p.payloadJson.length <= 16_384
      ) {
        let eventTsMs = Math.floor(p.timeSec) * 1000;
        let recvTsMs = Date.now();
        try {
          const parsedPayload = JSON.parse(p.payloadJson) as {
            eventTimeMs?: number;
            timeMs?: number;
          };
          if (typeof parsedPayload.eventTimeMs === 'number' && Number.isFinite(parsedPayload.eventTimeMs)) {
            eventTsMs = parsedPayload.eventTimeMs;
          } else if (typeof parsedPayload.timeMs === 'number' && Number.isFinite(parsedPayload.timeMs)) {
            eventTsMs = parsedPayload.timeMs;
          }
        } catch {
          // ignore
        }
        clean.push({
          ticker,
          sessionDate: body.sessionDate,
          timeSec: Math.floor(p.timeSec),
          spot: p.spot,
          hiroAll: p.hiroAll,
          hiro0dte: p.hiro0dte,
          payloadJson: p.payloadJson,
          source,
          eventTsMs,
          recvTsMs,
        });
      }
    }
    try {
      const written = await engine.store.upsertHiroPoints(clean);
      return jsonResponse({ ok: true, written });
    } catch (err) {
      return jsonResponse(
        { ok: false, error: err instanceof Error ? err.message : String(err) },
        500,
      );
    }
  }

  return jsonResponse({ error: 'Not found' }, 404);
}

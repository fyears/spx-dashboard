import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { encryptSecret, hashPassword } from '../server/accountCrypto.ts';
import { MarketCollectorDO } from '../server/collectorDo.ts';
import {
  createFutuCollectorSyncCursor,
  syncFutuEodDailyAndMappings,
  syncFutuIntradayBars,
  syncFutuOvernightStocks,
} from '../server/futuCollectorSync.ts';
import { FutuCloudRestClient } from '../server/futuRest.ts';
import {
  COLLECTOR_SCHEDULE_SPEC,
  computeNextCollectorWakeMs,
  etWallTimeToEpochMs,
  getEtClockSnapshot,
  getNextUsTradingDayStr,
  getUsMarketWindowState,
  isCmeFuturesSyncWindow,
  isFutuEodSyncWindow,
  isFutuIndexSyncWindow,
  isFutuOvernightStocksSyncWindow,
  resolveCollectorFutuWsMode,
} from '../server/marketSchedule.ts';
import {
  FutuOAuthManager,
  type OAuthTokenPersistence,
  type StoredOAuthData,
} from '../server/oauth.ts';
import { createD1BindingStore, type D1DatabaseLike, type D1PreparedStatementLike } from '../server/store/d1Store.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { formatEtDate } from '../server/yehangsheRest.ts';
import type { CollectorStatusResponse } from '../shared/types.ts';

class SqliteD1Adapter implements D1DatabaseLike {
  readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  prepare(sql: string): D1PreparedStatementLike {
    const stmt = this.db.prepare(sql);
    let bound: SQLInputValue[] = [];
    const wrapper: D1PreparedStatementLike = {
      bind(...values: unknown[]) {
        bound = values.map((v) => (v === undefined ? null : (v as SQLInputValue)));
        return wrapper;
      },
      async all<T = Record<string, unknown>>() {
        const rows = stmt.all(...bound) as T[];
        return { results: rows };
      },
      async first<T = Record<string, unknown>>() {
        const row = stmt.get(...bound) as T | undefined;
        return row ?? null;
      },
      async run() {
        return stmt.run(...bound);
      },
    };
    return wrapper;
  }

  async batch(statements: D1PreparedStatementLike[]): Promise<unknown[]> {
    const out: unknown[] = [];
    for (const s of statements) {
      out.push(await s.run());
    }
    return out;
  }

  async exec(sql: string): Promise<unknown> {
    this.db.exec(sql);
    return {};
  }

  close(): void {
    this.db.close();
  }
}

function makeFakeDoCtx(initialStorage?: Record<string, unknown>) {
  const storageMap = new Map<string, unknown>(Object.entries(initialStorage ?? {}));
  let alarmMs: number | null = null;
  let blockPromise: Promise<unknown> = Promise.resolve();
  const ctx = {
    id: { toString: () => 'test-collector-do' },
    storage: {
      async get<T = unknown>(key: string): Promise<T | undefined> {
        return storageMap.get(key) as T | undefined;
      },
      async put(key: string, value: unknown): Promise<void> {
        storageMap.set(key, value);
      },
      async setAlarm(scheduledTimeMs: number | Date): Promise<void> {
        alarmMs = typeof scheduledTimeMs === 'number' ? scheduledTimeMs : scheduledTimeMs.getTime();
      },
      async getAlarm(): Promise<number | null> {
        return alarmMs;
      },
      async deleteAlarm(): Promise<void> {
        alarmMs = null;
      },
    },
    acceptWebSocket() {},
    getWebSockets() {
      return [];
    },
    blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
      const p = fn();
      blockPromise = p;
      return p;
    },
  };
  return { ctx, storageMap, waitReady: () => blockPromise };
}

class MemoryOAuthPersistence implements OAuthTokenPersistence {
  data: StoredOAuthData | null;

  constructor(initial: StoredOAuthData | null = null) {
    this.data = initial;
  }

  async load(): Promise<StoredOAuthData | null> {
    return this.data ? { ...this.data } : null;
  }

  async save(data: StoredOAuthData): Promise<void> {
    this.data = { ...data };
  }

  async clear(): Promise<void> {
    this.data = null;
  }
}

describe('marketSchedule Futu sync windows', () => {
  it('evaluates CME futures, cash index, and EOD windows accurately across the week and holidays', () => {
    // 2026-12-07 is a Monday (normal trading day)
    const monRth = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 10, 0));
    assert.equal(isCmeFuturesSyncWindow(monRth), true);
    assert.equal(isFutuIndexSyncWindow(monRth), true);
    assert.equal(isFutuEodSyncWindow(monRth), false);

    const monPre = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 4, 0));
    assert.equal(isCmeFuturesSyncWindow(monPre), true);
    assert.equal(isFutuIndexSyncWindow(monPre), false);
    assert.equal(isFutuEodSyncWindow(monPre), false);

    const monEod = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 16, 10));
    assert.equal(isCmeFuturesSyncWindow(monEod), true);
    assert.equal(isFutuIndexSyncWindow(monEod), true);
    assert.equal(isFutuEodSyncWindow(monEod), true);

    const monLateEod = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 16, 30));
    assert.equal(isCmeFuturesSyncWindow(monLateEod), true);
    assert.equal(isFutuIndexSyncWindow(monLateEod), false);
    assert.equal(isFutuEodSyncWindow(monLateEod), true);

    const monBuffer = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 17, 15));
    assert.equal(isCmeFuturesSyncWindow(monBuffer), true);

    const monBreak = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 17, 30));
    assert.equal(isCmeFuturesSyncWindow(monBreak), false);

    const monReopen = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 18, 0));
    assert.equal(isCmeFuturesSyncWindow(monReopen), true);

    // Friday evening & Saturday closed; Sunday 18:00 ET opens for Monday
    const friEvening = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-11', 17, 30));
    assert.equal(isCmeFuturesSyncWindow(friEvening), false);
    const friNight = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-11', 20, 0));
    assert.equal(isCmeFuturesSyncWindow(friNight), false);

    const sat = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-12', 12, 0));
    assert.equal(isCmeFuturesSyncWindow(sat), false);

    const sunOpen = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-06', 18, 0));
    assert.equal(isCmeFuturesSyncWindow(sunOpen), true);

    // Thanksgiving 2026-11-26 is a US market holiday
    const thanksgiving = getEtClockSnapshot(etWallTimeToEpochMs('2026-11-26', 11, 0));
    assert.equal(isCmeFuturesSyncWindow(thanksgiving), false);
    assert.equal(isFutuIndexSyncWindow(thanksgiving), false);
    assert.equal(isFutuEodSyncWindow(thanksgiving), false);

    // Night before Christmas 2026-12-24 20:00 ET -> 2026-12-25 is holiday
    const xmasEveNight = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-24', 20, 0));
    assert.equal(isCmeFuturesSyncWindow(xmasEveNight), false);
    assert.equal(isFutuOvernightStocksSyncWindow(xmasEveNight), false);

    // Overnight equity/ETF sync window: Sun-Thu 19:58..04:15 ET (skip holidays & Fri night/Sat)
    const monNightOv = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-07', 20, 45));
    assert.equal(isFutuOvernightStocksSyncWindow(monNightOv), true);
    const tueEarlyOv = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-08', 2, 30));
    assert.equal(isFutuOvernightStocksSyncWindow(tueEarlyOv), true);
    const tueWrapupOv = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-08', 4, 10));
    assert.equal(isFutuOvernightStocksSyncWindow(tueWrapupOv), true);
    const tuePremarketAfterWrapup = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-08', 4, 20));
    assert.equal(isFutuOvernightStocksSyncWindow(tuePremarketAfterWrapup), false);
    const friNightOv = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-11', 20, 30));
    assert.equal(isFutuOvernightStocksSyncWindow(friNightOv), false);
    const sunEveningOv = getEtClockSnapshot(etWallTimeToEpochMs('2026-12-06', 20, 0));
    assert.equal(isFutuOvernightStocksSyncWindow(sunEveningOv), true);
  });
});

describe('FutuOAuthManager reload and broker coordination', () => {
  it('reloads newly added tokens, reuses external D1 refresh, and handles refreshBroker states', async () => {
    const origFetch = globalThis.fetch;
    try {
      const persistence = new MemoryOAuthPersistence(null);
      const mgr = new FutuOAuthManager(persistence);

      // Initial load sees null
      assert.equal(await mgr.getValidAccessToken(), null);
      assert.equal(mgr.getState().authorized, false);

      // Persistence receives an expired token externally -> reload() picks it up
      persistence.data = {
        clientId: 'cid-1',
        redirectUri: 'https://example.com/cb',
        scope: 'quote:read',
        accessToken: 'stale-access',
        refreshToken: 'stale-refresh',
        expiresAtMs: Date.now() - 10_000,
        updatedAtMs: 1000,
      };
      await mgr.reload();
      assert.equal(mgr.getState().authorized, true);

      // Before refreshing, persistence was already updated by another isolate -> zero token POSTs
      let tokenPosts = 0;
      globalThis.fetch = (async () => {
        tokenPosts += 1;
        throw new Error('fetch should not be called');
      }) as typeof fetch;

      persistence.data = {
        clientId: 'cid-1',
        redirectUri: 'https://example.com/cb',
        scope: 'quote:read',
        accessToken: 'fresh-external-token',
        refreshToken: 'fresh-refresh',
        expiresAtMs: Date.now() + 3_600_000,
        updatedAtMs: 2000,
      };
      assert.equal(await mgr.getValidAccessToken(), 'fresh-external-token');
      assert.equal(tokenPosts, 0);

      // refreshBroker succeeds
      const brokerSuccessPersistence = new MemoryOAuthPersistence({
        clientId: 'cid-2',
        redirectUri: 'https://example.com/cb',
        scope: 'quote:read',
        accessToken: 'old-2',
        refreshToken: 'ref-2',
        expiresAtMs: Date.now() - 10_000,
        updatedAtMs: 1000,
      });
      const brokerMgrOk = new FutuOAuthManager(brokerSuccessPersistence, {
        refreshBroker: async () => ({
          ok: true,
          data: {
            clientId: 'cid-2',
            redirectUri: 'https://example.com/cb',
            scope: 'quote:read',
            accessToken: 'broker-access-ok',
            refreshToken: 'broker-refresh-ok',
            expiresAtMs: Date.now() + 3_600_000,
            updatedAtMs: 3000,
          },
        }),
      });
      assert.equal(await brokerMgrOk.getValidAccessToken(), 'broker-access-ok');
      assert.equal(tokenPosts, 0);

      // refreshBroker returns authFailed -> MUST NOT fall back to duplicate direct POST
      const brokerFailMgr = new FutuOAuthManager(
        new MemoryOAuthPersistence({
          clientId: 'cid-3',
          redirectUri: 'https://example.com/cb',
          scope: 'quote:read',
          accessToken: 'old-3',
          refreshToken: 'ref-3',
          expiresAtMs: Date.now() - 10_000,
          updatedAtMs: 1000,
        }),
        {
          refreshBroker: async () => ({
            ok: false,
            authFailed: true,
            status: 401,
            error: 'invalid_grant',
          }),
        },
      );
      assert.equal(await brokerFailMgr.getValidAccessToken(), null);
      assert.equal(brokerFailMgr.getLastRefreshStatus(), 401);
      assert.equal(brokerFailMgr.getLastRefreshError(), 'invalid_grant');
      assert.equal(tokenPosts, 0);

      // refreshBroker returns null (DO unavailable) -> falls back to direct /oauth2/token POST
      globalThis.fetch = (async () => {
        tokenPosts += 1;
        return new Response(
          JSON.stringify({
            access_token: 'fallback-direct-token',
            refresh_token: 'fallback-direct-refresh',
            expires_in: 7200,
            scope: 'quote:read',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as typeof fetch;

      const brokerNullMgr = new FutuOAuthManager(
        new MemoryOAuthPersistence({
          clientId: 'cid-4',
          redirectUri: 'https://example.com/cb',
          scope: 'quote:read',
          accessToken: 'old-4',
          refreshToken: 'ref-4',
          expiresAtMs: Date.now() - 10_000,
          updatedAtMs: 1000,
        }),
        { refreshBroker: async () => null },
      );
      assert.equal(await brokerNullMgr.getValidAccessToken(), 'fallback-direct-token');
      assert.equal(tokenPosts, 1);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

describe('WS bar source rank vs Futu official REST calibration', () => {
  it('promotes partial -> yehangshe-ws-1m -> futu-cur-1m and ignores late yehangshe-ws-1m', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-rank-'));
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const t = Math.floor(etWallTimeToEpochMs('2026-12-07', 10, 0) / 1000);

      await store.upsertBars(
        'US..SPX',
        1,
        [{ time: t, open: 6000, high: 6001, low: 5999, close: 6000.5, volume: 0 }],
        'yehangshe-ws-1m-partial',
      );
      await store.upsertBars(
        'US..SPX',
        1,
        [{ time: t, open: 6000, high: 6002, low: 5998, close: 6001.5, volume: 0 }],
        'yehangshe-ws-1m',
      );
      let bars = await store.getLatestBars('US..SPX', 1, 5);
      assert.equal(bars[0]!.close, 6001.5);
      assert.equal((await store.getLatestBarMeta('US..SPX', 1))?.source, 'yehangshe-ws-1m');

      // Official Futu REST bar calibrates OHLC and adds real constituent volume
      await store.upsertBars(
        'US..SPX',
        1,
        [{ time: t, open: 6000.2, high: 6002.4, low: 5997.8, close: 6001.9, volume: 12345 }],
        'futu-cur-1m',
      );
      bars = await store.getLatestBars('US..SPX', 1, 5);
      assert.equal(bars[0]!.close, 6001.9);
      assert.equal(bars[0]!.volume, 12345);

      // Late yehangshe-ws-1m (rank 2) must NOT overwrite futu-cur-1m (rank 3)
      await store.upsertBars(
        'US..SPX',
        1,
        [{ time: t, open: 5990, high: 5995, low: 5985, close: 5991, volume: 0 }],
        'yehangshe-ws-1m',
      );
      bars = await store.getLatestBars('US..SPX', 1, 5);
      assert.equal(bars[0]!.close, 6001.9);
      assert.equal(bars[0]!.volume, 12345);
      assert.equal((await store.getLatestBarMeta('US..SPX', 1))?.source, 'futu-cur-1m');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enriches zero-volume higher-rank index bars with Futu WS volume across SQLite and D1 without overwriting OHLC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-zero-vol-enrich-'));
    try {
      const sqliteStore = new SqliteMarketStore(join(dir, 'sqlite.db'));
      const d1Adapter = new SqliteD1Adapter(join(dir, 'd1.db'));
      const d1Store = createD1BindingStore(d1Adapter, 'test-d1');
      await Promise.all([sqliteStore.init(), d1Store.init()]);

      const t1 = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 0) / 1000);
      const t2 = t1 + 60;
      const t3 = t1 + 120;

      for (const [label, store] of [
        ['sqlite', sqliteStore],
        ['d1', d1Store],
      ] as const) {
        // Case 1: yehangshe-ws-1m (rank 2, vol=0) enriched by futu-ws-1m-partial (rank 1, vol=4200) -> keeps OHLC, updates volume
        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t1, open: 6050, high: 6052, low: 6049, close: 6051, volume: 0 }],
          'yehangshe-ws-1m',
        );
        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t1, open: 6040, high: 6060, low: 6030, close: 6045, volume: 4200 }],
          'futu-ws-1m-partial',
        );
        let meta = await store.getLatestBarMeta('US..SPX', 1);
        let bars = await store.getBarsRange('US..SPX', 1, { startSec: t1, endSec: t1 });
        assert.equal(bars[0]!.open, 6050, `${label}: partial must not overwrite rank-2 OHLC`);
        assert.equal(bars[0]!.close, 6051, `${label}: partial must not overwrite rank-2 close`);
        assert.equal(bars[0]!.volume, 4200, `${label}: partial volume must enrich zero-volume rank-2 bar`);
        assert.equal(meta?.source, 'yehangshe-ws-1m', `${label}: rank-2 source stays preserved`);

        // Case 2: rank-3 yehangshe-1m (vol=0) enriched by rank-2 futu-ws-1m (vol=6500), then calibrated by rank-3 futu-cur-1m (vol=7100)
        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t2, open: 6051, high: 6053, low: 6050, close: 6052.5, volume: 0 }],
          'yehangshe-1m',
        );
        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t2, open: 6041, high: 6059, low: 6039, close: 6049, volume: 6500 }],
          'futu-ws-1m',
        );
        bars = await store.getBarsRange('US..SPX', 1, { startSec: t2, endSec: t2 });
        meta = await store.getLatestBarMeta('US..SPX', 1);
        assert.equal(bars[0]!.close, 6052.5, `${label}: rank-2 WS must not overwrite rank-3 close`);
        assert.equal(bars[0]!.volume, 6500, `${label}: rank-2 WS volume enriches zero-volume rank-3 bar`);
        assert.equal(meta?.source, 'yehangshe-1m', `${label}: rank-3 source stays preserved`);

        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t2, open: 6051.1, high: 6053.2, low: 6050.1, close: 6052.6, volume: 7100 }],
          'futu-cur-1m',
        );
        bars = await store.getBarsRange('US..SPX', 1, { startSec: t2, endSec: t2 });
        meta = await store.getLatestBarMeta('US..SPX', 1);
        assert.equal(bars[0]!.close, 6052.6);
        assert.equal(bars[0]!.volume, 7100);
        assert.equal(meta?.source, 'futu-cur-1m');

        // Case 3: both rank-1 partials -> preserves positive volume and source when another rank-1 has vol=0
        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t3, open: 6053, high: 6054, low: 6052, close: 6053.5, volume: 3300 }],
          'futu-ws-1m-partial',
        );
        await store.upsertBars(
          'US..SPX',
          1,
          [{ time: t3, open: 6053, high: 6055, low: 6052, close: 6054, volume: 0 }],
          'yehangshe-ws-1m-partial',
        );
        bars = await store.getBarsRange('US..SPX', 1, { startSec: t3, endSec: t3 });
        meta = await store.getLatestBarMeta('US..SPX', 1);
        assert.equal(bars[0]!.volume, 3300);
        assert.equal(meta?.source, 'futu-ws-1m-partial');
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('syncFutuIntradayBars incremental & rate-limit behavior', () => {
  it('syncs futures/indices without open-minute bars, incrementally on second pass, and handles -12011', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-intraday-sync-'));
    const origFetch = globalThis.fetch;
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const rest = new FutuCloudRestClient(async () => 'token-ok');
      const cursor = createFutuCollectorSyncCursor();

      const t1000 = Math.floor(etWallTimeToEpochMs('2026-12-07', 10, 0) / 1000);
      const t1001 = t1000 + 60;
      const t1002 = t1000 + 120;
      const t1003 = t1000 + 180;
      const t1004 = t1000 + 240;

      // Pass 1 at 10:02:20 ET -> open minute is t1002; t1000 & t1001 are closed
      const nowPass1 = t1002 * 1000 + 20_000;
      let rateLimitTrigger = false;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (rateLimitTrigger) {
          return new Response(
            JSON.stringify({ ret_code: -12011, ret_msg: 'rate limit exceeded' }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // Futu intraday time_key uses right endpoint (+60s)
        if (url.includes('/US.ESmain/history-kline')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  { time_key: t1000 + 60, open: 6010, high: 6012, low: 6009, close: 6011, volume: 100 },
                  { time_key: t1001 + 60, open: 6011, high: 6013, low: 6010, close: 6012, volume: 120 },
                  { time_key: t1002 + 60, open: 6012, high: 6014, low: 6011, close: 6013, volume: 30 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/US.NQmain/history-kline')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  { time_key: t1000 + 60, open: 21000, high: 21010, low: 20995, close: 21005, volume: 50 },
                  { time_key: t1001 + 60, open: 21005, high: 21015, low: 21000, close: 21012, volume: 60 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (url.includes('/US..SPX/cur-kline')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  { time_key: t1000 + 60, open_price: 6000, high_price: 6002, low_price: 5999, close_price: 6001, volume: 5000 },
                  { time_key: t1001 + 60, open_price: 6001, high_price: 6003, low_price: 6000, close_price: 6002, volume: 5100 },
                  { time_key: t1002 + 60, open_price: 6002, high_price: 6004, low_price: 6001, close_price: 6003, volume: 1000 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        // US..NDX cur-kline empty -> triggers fallback to history-kline
        if (url.includes('/US..NDX/cur-kline')) {
          return new Response(JSON.stringify({ ret_code: 0, data: { kline_list: [] } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.includes('/US..NDX/history-kline')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  { time_key: t1000 + 60, open: 20900, high: 20905, low: 20895, close: 20902, volume: 3000 },
                  { time_key: t1001 + 60, open: 20902, high: 20908, low: 20901, close: 20906, volume: 3200 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }) as typeof fetch;

      const res1 = await syncFutuIntradayBars({
        store,
        rest,
        cursor,
        nowMs: nowPass1,
        clock: getEtClockSnapshot(nowPass1),
        includeFutures: true,
        includeIndices: true,
        paceMs: 0,
      });

      assert.equal(res1.rateLimited, false);
      assert.equal(res1.authError, null);
      assert.deepEqual(res1.syncedSymbols, ['US.ESmain', 'US.NQmain', 'US..SPX', 'US..NDX']);
      assert.equal(res1.barsWritten, 8);
      const esStored = await store.getLatestBars('US.ESmain', 1, 10);
      assert.deepEqual(esStored.map((b) => b.time), [t1000, t1001]); // t1002 open minute excluded
      assert.equal((await store.getLatestBarMeta('US..SPX', 1))?.source, 'futu-cur-1m');
      assert.equal((await store.getLatestBarMeta('US..NDX', 1))?.source, 'futu-hist-1m');

      // Pass 2 at 10:04:10 ET -> only t1000..t1003 closed; toWrite filters t >= t1001 - 120,
      // and when a symbol returns older bars + 1 new bar, only >= lastSec - 120 are upserted
      const nowPass2 = t1004 * 1000 + 10_000;
      const t0950 = t1000 - 600;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('/US.ESmain/history-kline')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  { time_key: t0950 + 60, open: 6005, high: 6006, low: 6004, close: 6005, volume: 10 },
                  { time_key: t1001 + 60, open: 6011, high: 6013, low: 6010, close: 6012, volume: 120 },
                  { time_key: t1002 + 60, open: 6012, high: 6014, low: 6011, close: 6013, volume: 130 },
                  { time_key: t1003 + 60, open: 6013, high: 6015, low: 6012, close: 6014, volume: 140 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ ret_code: 0, data: { kline_list: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      const res2 = await syncFutuIntradayBars({
        store,
        rest,
        cursor,
        nowMs: nowPass2,
        clock: getEtClockSnapshot(nowPass2),
        includeFutures: true,
        includeIndices: false,
        paceMs: 0,
      });
      // t0950 (< t1001 - 120) must be skipped; only t1001, t1002, t1003 upserted (3 rows)
      assert.equal(res2.barsWritten, 3);
      assert.equal(cursor.lastSyncedBarSec.get('US.ESmain'), t1003);

      // Rate-limit (-12011) sets rateLimited flag cleanly without throwing
      rateLimitTrigger = true;
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({ ret_code: -12011, ret_msg: 'rate limit exceeded' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const resRl = await syncFutuIntradayBars({
        store,
        rest,
        cursor,
        nowMs: nowPass2,
        clock: getEtClockSnapshot(nowPass2),
        includeFutures: true,
        includeIndices: true,
        paceMs: 0,
      });
      assert.equal(resRl.rateLimited, true);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('syncFutuEodDailyAndMappings', () => {
  it('repairs zero-volume index bars, syncs 6 daily series, defers completion until SPX daily arrives, and writes daily_mappings', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-eod-sync-'));
    const origFetch = globalThis.fetch;
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const rest = new FutuCloudRestClient(async () => 'token-ok');
      const cursor = createFutuCollectorSyncCursor();

      const etDate = '2026-12-07';
      const t1000 = Math.floor(etWallTimeToEpochMs(etDate, 10, 0) / 1000);
      const t1001 = t1000 + 60;
      const dailyTodaySec = Math.floor(etWallTimeToEpochMs(etDate, 0, 0) / 1000);
      const dailyPrevSec = Math.floor(etWallTimeToEpochMs('2026-12-04', 0, 0) / 1000);

      // Seed zero-volume SPX bar and real ES/SPY bars at t1000..t1001
      await store.upsertBars(
        'US..SPX',
        1,
        [{ time: t1000, open: 6000, high: 6001, low: 5999, close: 6000, volume: 0 }],
        'yehangshe-ws-1m',
      );
      await store.upsertBars(
        'US.ESmain',
        1,
        [
          { time: t1000, open: 6020, high: 6021, low: 6019, close: 6020, volume: 100 },
          { time: t1001, open: 6021, high: 6022, low: 6020, close: 6021, volume: 110 },
        ],
        'futu-hist-1m',
      );
      await store.upsertBars(
        'US.SPY',
        1,
        [
          { time: t1000, open: 600, high: 600.1, low: 599.9, close: 600, volume: 1000 },
          { time: t1001, open: 600.1, high: 600.2, low: 600, close: 600.1, volume: 1100 },
        ],
        'yehangshe-ws-1m',
      );
      await store.upsertBars(
        'US..NDX',
        1,
        [{ time: t1000, open: 21000, high: 21005, low: 20995, close: 21000, volume: 500 }],
        'futu-cur-1m',
      );
      await store.upsertBars(
        'US.NQmain',
        1,
        [{ time: t1000, open: 21080, high: 21085, low: 21075, close: 21080, volume: 50 }],
        'futu-hist-1m',
      );
      await store.upsertBars(
        'US.QQQ',
        1,
        [{ time: t1000, open: 500, high: 500.2, low: 499.8, close: 500, volume: 900 }],
        'yehangshe-ws-1m',
      );

      let publishTodaySpxDaily = false;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const parsed = new URL(url);
        const ktype = Number(parsed.searchParams.get('ktype') ?? 1);
        if (ktype === 1 && url.includes('/US..SPX/history-kline')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  { time_key: t1000 + 60, open: 6000, high: 6001, low: 5999, close: 6000, volume: 9000 },
                  { time_key: t1001 + 60, open: 6001, high: 6002, low: 6000, close: 6001, volume: 9100 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (ktype === 2) {
          const rows = [{ time_key: dailyPrevSec, open: 5980, high: 5995, low: 5975, close: 5990, volume: 100 }];
          if (publishTodaySpxDaily || !url.includes('US..SPX')) {
            const baseClose = url.includes('US..SPX')
              ? 6010
              : url.includes('US.ESmain')
                ? 6030
                : url.includes('US.SPY')
                  ? 601
                  : url.includes('US..NDX')
                    ? 21050
                    : url.includes('US.NQmain')
                      ? 21130
                      : 501;
            rows.push({
              time_key: dailyTodaySec,
              open: baseClose - 5,
              high: baseClose + 5,
              low: baseClose - 10,
              close: baseClose,
              volume: 200,
            });
          }
          return new Response(JSON.stringify({ ret_code: 0, data: { kline_list: rows } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(JSON.stringify({ ret_code: 0, data: { kline_list: [] } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as typeof fetch;

      // At 16:06 ET before SPX daily bar is published -> eodComplete stays false
      const at1606 = etWallTimeToEpochMs(etDate, 16, 6);
      const resEarly = await syncFutuEodDailyAndMappings({
        store,
        rest,
        cursor,
        nowMs: at1606,
        etDate,
        clockMins: 16 * 60 + 6,
        paceMs: 0,
      });
      assert.equal(resEarly.eodComplete, false);
      assert.equal(cursor.eodSyncedDate, null);

      // SPX zero-volume bar should now be repaired and daily_mappings populated
      const repairedSpx = await store.getLatestBars('US..SPX', 1, 5);
      assert.equal(repairedSpx[0]!.volume, 9000);
      const spxMappings = await store.getAllDailyMappings('US..SPX');
      assert.equal(spxMappings[etDate]?.basis, 20);
      assert.equal(spxMappings[etDate]?.basisSource, 'live-aligned');
      assert.equal(spxMappings[etDate]?.ratio, 10);
      const ndxMappings = await store.getAllDailyMappings('US..NDX');
      assert.equal(ndxMappings[etDate]?.basis, 80);
      assert.equal(ndxMappings[etDate]?.ratio, 42);

      // Once SPX daily bar is published -> eodComplete becomes true
      publishTodaySpxDaily = true;
      const at1611 = etWallTimeToEpochMs(etDate, 16, 11);
      const resFinal = await syncFutuEodDailyAndMappings({
        store,
        rest,
        cursor,
        nowMs: at1611,
        etDate,
        clockMins: 16 * 60 + 11,
        paceMs: 0,
      });
      assert.equal(resFinal.eodComplete, true);
      assert.equal(cursor.eodSyncedDate, etDate);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MarketCollectorDO OAuth token broker, reload, and status hydration', () => {
  it('serializes concurrent /internal/futu-token refreshes, reloads credentials, and hydrates legacy dailyStats', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-collector-do-'));
    const origFetch = globalThis.fetch;
    const d1 = new SqliteD1Adapter(join(dir, 'collector.db'));
    try {
      // Pre-initialize schema directly on D1 adapter via MarketCollectorDO constructor + store
      const masterSecret = 'do-test-secret-1234';
      const todayEt = formatEtDate(Date.now());
      const { ctx, waitReady } = makeFakeDoCtx({
        // Legacy dailyStats without futuBarsWritten
        dailyStats: {
          date: todayEt,
          activeSec: 120,
          estEgressBytes: 0,
          d1RowsWritten: 10,
          r2Puts: 1,
          r2BytesWritten: 1024,
          nbboRowsArchived: 0,
          flowRowsArchived: 0,
          tickRowsArchived: 0,
          heatmapCreditsUsed: 0,
          capTrippedReason: null,
        },
      });

      const doInstance = new MarketCollectorDO(ctx, {
        DB: d1,
        ACCOUNT_SECRET: masterSecret,
      });
      await waitReady();

      // Initially no account in D1 -> status reports paused-auth and futuBarsWritten === 0 (not NaN)
      const stInitRes = await doInstance.fetch(new Request('https://collector/internal/status'));
      const stInit = (await stInitRes.json()) as CollectorStatusResponse;
      assert.equal(stInit.ok, true);
      assert.equal(stInit.hasFutuOAuth, false);
      assert.equal(stInit.futuRestSyncState, 'paused-auth');
      assert.equal(stInit.dailyStats.futuBarsWritten, 0);

      // Insert account with expired Futu OAuth directly into D1
      const encOAuth = await encryptSecret(
        JSON.stringify({
          clientId: 'do-client',
          redirectUri: 'https://example.com/cb',
          scope: 'quote:read',
          accessToken: 'expired-token',
          refreshToken: 'valid-refresh',
          expiresAtMs: Date.now() - 10_000,
          updatedAtMs: 1000,
        }),
        masterSecret,
      );
      const pwHash = await hashPassword('pw-123456', 10_000);
      await d1
        .prepare(
          `INSERT INTO accounts (username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at)
           VALUES (?, ?, NULL, NULL, ?, NULL, ?)`,
        )
        .bind('trader', pwHash, encOAuth, Date.now())
        .run();

      // Reload DO config without restarting isolate -> picks up new Futu OAuth and clears paused-auth
      let tokenRefreshCalls = 0;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/oauth2/token')) {
          tokenRefreshCalls += 1;
          await new Promise((r) => setTimeout(r, 25));
          return new Response(
            JSON.stringify({
              access_token: 'do-refreshed-access',
              refresh_token: 'do-refreshed-refresh',
              expires_in: 7200,
              scope: 'quote:read',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch in DO test: ${url}`);
      }) as typeof fetch;

      const reloadRes = await doInstance.fetch(
        new Request('https://collector/internal/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reload' }),
        }),
      );
      const reloadJson = (await reloadRes.json()) as { ok: boolean; status: CollectorStatusResponse };
      assert.equal(reloadJson.ok, true);
      assert.equal(reloadJson.status.hasFutuOAuth, true);
      assert.notEqual(reloadJson.status.futuRestSyncState, 'paused-auth');

      // Stop any background timers spawned by reload during market hours so test runner exits cleanly
      await doInstance.fetch(
        new Request('https://collector/internal/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'sleep' }),
        }),
      );

      // Re-seed expired token in D1 and fire 4 concurrent /internal/futu-token calls -> only 1 upstream POST
      const encExpiredAgain = await encryptSecret(
        JSON.stringify({
          clientId: 'do-client',
          redirectUri: 'https://example.com/cb',
          scope: 'quote:read',
          accessToken: 'expired-token-2',
          refreshToken: 'valid-refresh-2',
          expiresAtMs: Date.now() - 10_000,
          updatedAtMs: Date.now() + 1000,
        }),
        masterSecret,
      );
      await d1
        .prepare('UPDATE accounts SET futu_oauth_enc = ? WHERE username = ?')
        .bind(encExpiredAgain, 'trader')
        .run();

      // Fresh DO instance reloads expired-token-2 without running ensureScheduleState(true)
      const { ctx: brokerCtx, waitReady: waitBrokerReady } = makeFakeDoCtx({});
      const doBroker = new MarketCollectorDO(brokerCtx, {
        DB: d1,
        ACCOUNT_SECRET: masterSecret,
      });
      await waitBrokerReady();

      tokenRefreshCalls = 0;
      const responses = await Promise.all(
        [1, 2, 3, 4].map(() =>
          doBroker
            .fetch(
              new Request('https://collector/internal/futu-token', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ username: 'trader' }),
              }),
            )
            .then((r) => r.json() as Promise<{ ok: boolean; data?: StoredOAuthData }>),
        ),
      );
      assert.equal(tokenRefreshCalls, 1);
      for (const r of responses) {
        assert.equal(r.ok, true);
        assert.equal(r.data?.accessToken, 'do-refreshed-access');
      }
    } finally {
      globalThis.fetch = origFetch;
      d1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('selects collector account via COLLECTOR_ACCOUNT env or credential-ranked fallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-collector-do-select-'));
    const d1 = new SqliteD1Adapter(join(dir, 'collector.db'));
    let bootDo: MarketCollectorDO | null = null;
    let doAuto: MarketCollectorDO | null = null;
    let doExplicit: MarketCollectorDO | null = null;
    try {
      const masterSecret = 'do-select-secret-1234';
      const boot = makeFakeDoCtx();
      bootDo = new MarketCollectorDO(boot.ctx, {
        DB: d1,
        ACCOUNT_SECRET: masterSecret,
      });
      await boot.waitReady();
      await bootDo.fetch(
        new Request('https://collector/internal/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'sleep' }),
        }),
      );

      const pwHash = await hashPassword('pw-select-123456', 10_000);
      const encYhs = await encryptSecret('yhs-collector-key', masterSecret);
      const encOAuth = await encryptSecret(
        JSON.stringify({
          clientId: 'do-client',
          redirectUri: 'https://example.com/cb',
          scope: 'quote:read',
          accessToken: 'valid-access',
          refreshToken: 'valid-refresh',
          expiresAtMs: Date.now() + 3_600_000,
          updatedAtMs: Date.now(),
        }),
        masterSecret,
      );

      await d1
        .prepare(
          `INSERT INTO accounts (username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        )
        .bind('alpha', pwHash, null, null, JSON.stringify({ spotWatchlist: ['AAPL'] }), Date.now())
        .run();

      await d1
        .prepare(
          `INSERT INTO accounts (username, password_hash, yehangshe_key_enc, yehangshe_heatmap_key_enc, futu_oauth_enc, settings_json, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        )
        .bind('zeta', pwHash, encYhs, encOAuth, JSON.stringify({ spotWatchlist: ['NVDA'] }), Date.now())
        .run();

      // Without COLLECTOR_ACCOUNT: skips key-less 'alpha' and picks credential-complete 'zeta'
      const auto = makeFakeDoCtx();
      doAuto = new MarketCollectorDO(auto.ctx, {
        DB: d1,
        ACCOUNT_SECRET: masterSecret,
      });
      await auto.waitReady();
      const autoRes = await doAuto.fetch(new Request('https://collector/internal/status'));
      const stAuto = (await autoRes.json()) as CollectorStatusResponse;
      assert.equal(stAuto.hasApiKey, true);
      assert.equal(stAuto.hasFutuOAuth, true);
      assert.equal(stAuto.spotWatchlist.includes('NVDA'), true);
      assert.equal(stAuto.spotWatchlist.includes('AAPL'), false);

      // With COLLECTOR_ACCOUNT='alpha': honors explicit override even without credentials
      const explicit = makeFakeDoCtx();
      doExplicit = new MarketCollectorDO(explicit.ctx, {
        DB: d1,
        ACCOUNT_SECRET: masterSecret,
        COLLECTOR_ACCOUNT: 'alpha',
      });
      await explicit.waitReady();
      const explicitRes = await doExplicit.fetch(new Request('https://collector/internal/status'));
      const stExplicit = (await explicitRes.json()) as CollectorStatusResponse;
      assert.equal(stExplicit.hasApiKey, false);
      assert.equal(stExplicit.hasFutuOAuth, false);
      assert.equal(stExplicit.spotWatchlist.includes('AAPL'), true);
      assert.equal(stExplicit.spotWatchlist.includes('NVDA'), false);
    } finally {
      for (const inst of [doAuto, doExplicit]) {
        if (!inst) continue;
        await inst
          .fetch(
            new Request('https://collector/internal/control', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action: 'sleep' }),
            }),
          )
          .catch(() => undefined);
      }
      d1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('heals earlier overnight equity/ETF 1m gaps on cold start via Futu cur-kline extended_time=2 and upgrades partials', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-ov-stocks-sync-'));
    const store = new SqliteMarketStore(join(dir, 'market.db'));
    const origFetch = globalThis.fetch;
    try {
      await store.init();
      const nvdaSym = 'US.NVDA';
      const tsStart = Date.UTC(2026, 11, 8, 1, 0, 0) / 1000; // 2026-12-07 20:00 EST
      const tsMidPartial = Date.UTC(2026, 11, 8, 1, 44, 0) / 1000; // 20:44 EST
      const tsLateWs = Date.UTC(2026, 11, 8, 1, 46, 0) / 1000; // 20:46 EST
      const nowMs = Date.UTC(2026, 11, 8, 1, 50, 30); // 20:50:30 EST

      // Seed later WS bars in D1 leaving 01:00-01:43 UTC missing (DO outage scenario)
      await store.registerInstrument({
        symbol: nvdaSym,
        name: 'NVDA',
        assetClass: 'stock',
        underlying: null,
        extendedTime: 1,
        tickSize: 0.01,
      });
      await store.upsertBars(
        nvdaSym,
        1,
        [{ time: tsMidPartial, open: 130.4, high: 130.5, low: 130.3, close: 130.45, volume: 10 }],
        'futu-ws-1m-partial',
      );
      await store.upsertBars(
        nvdaSym,
        1,
        [{ time: tsLateWs, open: 130.5, high: 130.6, low: 130.45, close: 130.55, volume: 50 }],
        'futu-ws-1m',
      );

      const seenRequests: Array<{ symbol: string; num: string; ext: string }> = [];
      let failSymbolOnce = false;
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
        const symbol = decodeURIComponent(url.pathname.split('/')[4] ?? '');
        const num = url.searchParams.get('num') ?? '';
        const ext = url.searchParams.get('extended_time') ?? '';
        seenRequests.push({ symbol, num, ext });

        if (failSymbolOnce) {
          return Response.json({ ret_code: -12011, ret_msg: 'rate limit' });
        }

        // Return ext=1 postmarket bars (must be filtered out) + overnight 01:00..01:50 (1:50 is open minute -> filtered out)
        const postmarketBarSec = Date.UTC(2026, 11, 8, 0, 59, 0) / 1000; // 19:59 EST (ext=1)
        const klineList = [
          {
            time_key: postmarketBarSec + 60,
            open_price: 130.1,
            high_price: 130.2,
            low_price: 130.0,
            close_price: 130.15,
            volume: 9999,
          },
          {
            time_key: tsStart + 60,
            open_price: 130.2,
            high_price: 130.3,
            low_price: 130.15,
            close_price: 130.25,
            volume: 1200,
          },
          {
            time_key: tsMidPartial + 60,
            open_price: 130.38,
            high_price: 130.52,
            low_price: 130.3,
            close_price: 130.48,
            volume: 420,
          },
          {
            time_key: Date.UTC(2026, 11, 8, 1, 50, 0) / 1000 + 60, // current open minute
            open_price: 131.0,
            high_price: 131.0,
            low_price: 131.0,
            close_price: 131.0,
            volume: 10,
          },
        ];
        return Response.json({ ret_code: 0, data: { kline_list: klineList } });
      }) as typeof fetch;

      const rest = new FutuCloudRestClient(async () => 'test-access-token');
      const cursor = createFutuCollectorSyncCursor();
      const registered: string[] = [];

      // Cold start: fetches num=360 with extended_time=2 even though later WS bars exist in D1
      const res1 = await syncFutuOvernightStocks({
        store,
        rest,
        cursor,
        symbols: ['US.NVDA', 'US.QQQ', 'US.NVDA'],
        nowMs,
        paceMs: 0,
        ensureRegistered: async (sym) => {
          registered.push(sym);
        },
      });
      assert.equal(res1.rateLimited, false);
      assert.equal(res1.errors.length, 0);
      assert.deepEqual(res1.syncedSymbols, ['US.NVDA', 'US.QQQ']);
      assert.equal(seenRequests.length, 2);
      assert.deepEqual(seenRequests[0], { symbol: 'US.NVDA', num: '360', ext: '2' });
      assert.deepEqual(seenRequests[1], { symbol: 'US.QQQ', num: '360', ext: '2' });
      assert.deepEqual(registered, ['US.NVDA', 'US.QQQ']);

      // Verify 00:59 UTC (ext=1) and 01:50 UTC (open minute) excluded; 01:00 UTC backfilled; 01:44 partial upgraded
      const nvdaBarsRes = await store
        .getD1Adapter()
        .prepare('SELECT time_sec, source, volume FROM bars WHERE symbol = ? AND ktype = 1 ORDER BY time_sec ASC')
        .bind(nvdaSym)
        .all<{ time_sec: number; source: string; volume: number }>();
      assert.deepEqual(
        (nvdaBarsRes.results ?? []).map((b) => [b.time_sec, b.source, b.volume]),
        [
          [tsStart, 'futu-cur-1m', 1200],
          [tsMidPartial, 'futu-cur-1m', 420],
          [tsLateWs, 'futu-ws-1m', 50],
        ],
      );

      // Incremental call: uses bounded num (ceil(11.5m)+20 = 32) instead of 360
      const res2 = await syncFutuOvernightStocks({
        store,
        rest,
        cursor,
        symbols: ['US.NVDA'],
        nowMs: nowMs + 5 * 60_000,
        paceMs: 0,
      });
      assert.equal(res2.errors.length, 0);
      assert.equal(seenRequests[2]?.num, '32');
      assert.equal(seenRequests[2]?.ext, '2');

      // Rate-limit (-12011) stops loop immediately without calling subsequent symbols
      failSymbolOnce = true;
      const res3 = await syncFutuOvernightStocks({
        store,
        rest,
        cursor,
        symbols: ['US.NVDA', 'US.QQQ'],
        nowMs: nowMs + 10 * 60_000,
        paceMs: 0,
      });
      assert.equal(res3.rateLimited, true);
      assert.equal(seenRequests.length, 4);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('models extended GTH/Pre-market Flow/RTH/Curb windows, trading-day rollovers, and DO wake schedule invariants', () => {
    assert.equal(COLLECTOR_SCHEDULE_SPEC.cloudflareCron, '*/15 * * * *');
    assert.deepEqual(COLLECTOR_SCHEDULE_SPEC.doWakeEtTimes, ['04:00', '07:28', '19:58', '20:06', '20:13']);

    // 1. getNextUsTradingDayStr handles normal weekdays, Fri->Mon, and pre-holiday skips (2026-12-24 -> 2026-12-28)
    assert.equal(getNextUsTradingDayStr('2026-12-08'), '2026-12-09');
    assert.equal(getNextUsTradingDayStr('2026-12-11'), '2026-12-14'); // Friday -> Monday
    assert.equal(getNextUsTradingDayStr('2026-12-24'), '2026-12-28'); // Christmas Thu -> Fri -> next Mon

    // 2. Session state matrix across ET windows (hasYehangsheKey = true)
    const gthMorning = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 5, 50), false, 0, true);
    assert.equal(gthMorning.isSpxGthMorning, true);
    assert.equal(gthMorning.isSpxGthNight, false);
    assert.equal(gthMorning.isSpxGthWindow, true);
    assert.equal(gthMorning.isSpxOptionQuoteWindow, true);
    assert.equal(gthMorning.activeSpxOptionExpiry, '2026-12-08');
    assert.equal(gthMorning.isYehangsheFlowWindow, false);
    assert.equal(gthMorning.shouldBeAwake, true);

    const preFlow = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 7, 30), false, 0, true);
    assert.equal(preFlow.isSpxGthMorning, true);
    assert.equal(preFlow.isYehangsheHours, true);
    assert.equal(preFlow.isYehangsheFlowWindow, true);
    assert.equal(preFlow.activeSpxOptionExpiry, '2026-12-08');
    assert.equal(preFlow.window, 'EXTENDED');
    assert.equal(preFlow.shouldBeAwake, true);

    const rth = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 10, 0), false, 0, true);
    assert.equal(rth.isRth, true);
    assert.equal(rth.window, 'RTH');
    assert.equal(rth.isSpxOptionQuoteWindow, true);
    assert.equal(rth.isYehangsheFlowWindow, true);
    assert.equal(rth.activeSpxOptionExpiry, '2026-12-08');

    const tueCurb = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 16, 20), false, 0, true);
    assert.equal(tueCurb.isSpxCurbWindow, true);
    assert.equal(tueCurb.isYehangsheFlowWindow, true);
    assert.equal(tueCurb.isSpxOptionQuoteWindow, true);
    assert.equal(tueCurb.activeSpxOptionExpiry, '2026-12-09');

    const friCurb = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-11', 16, 20), false, 0, true);
    assert.equal(friCurb.isSpxCurbWindow, true);
    assert.equal(friCurb.activeSpxOptionExpiry, '2026-12-14');

    const postMarket = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 18, 0), false, 0, true);
    assert.equal(postMarket.window, 'EXTENDED');
    assert.equal(postMarket.isYehangsheHours, true);
    assert.equal(postMarket.isSpxOptionQuoteWindow, false);
    assert.equal(postMarket.isYehangsheFlowWindow, false);
    assert.equal(postMarket.activeSpxOptionExpiry, null);

    // GTH Night (20:15 ET Mon eve) must wake DO even WITHOUT Futu OAuth when YHS Key is configured
    const gthNightNoFutu = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-07', 20, 15), false, 0, true);
    assert.equal(gthNightNoFutu.isSpxGthNight, true);
    assert.equal(gthNightNoFutu.isSpxGthWindow, true);
    assert.equal(gthNightNoFutu.isSpxOptionQuoteWindow, true);
    assert.equal(gthNightNoFutu.activeSpxOptionExpiry, '2026-12-08');
    assert.equal(gthNightNoFutu.window, 'OVERNIGHT');
    assert.equal(gthNightNoFutu.shouldBeAwake, true);

    // Saturday afternoon -> closed
    const satClosed = getUsMarketWindowState(etWallTimeToEpochMs('2026-12-12', 14, 0), true, 0, true);
    assert.equal(satClosed.window, 'CLOSED');
    assert.equal(satClosed.shouldBeAwake, false);
    assert.equal(satClosed.activeSpxOptionExpiry, null);

    // 3. computeNextCollectorWakeMs invariant: every returned wake time enters an active shouldBeAwake window
    const testCases: Array<{
      label: string;
      nowMs: number;
      hasFutuOAuth: boolean;
      hasYhsKey: boolean;
      expectedEt: string;
    }> = [
      {
        label: 'Monday 20:09 ET without Futu OAuth wakes at 20:13 ET GTH Night',
        nowMs: etWallTimeToEpochMs('2026-12-07', 20, 9),
        hasFutuOAuth: false,
        hasYhsKey: true,
        expectedEt: '2026-12-07 20:13:00',
      },
      {
        label: 'Friday 20:20 ET wakes Sunday 19:58 ET with Futu OAuth',
        nowMs: etWallTimeToEpochMs('2026-12-11', 20, 20),
        hasFutuOAuth: true,
        hasYhsKey: true,
        expectedEt: '2026-12-13 19:58:00',
      },
      {
        label: 'Friday 20:20 ET without Futu OAuth wakes Sunday 20:13 ET GTH Night',
        nowMs: etWallTimeToEpochMs('2026-12-11', 20, 20),
        hasFutuOAuth: false,
        hasYhsKey: true,
        expectedEt: '2026-12-13 20:13:00',
      },
      {
        label: 'Sunday 20:20 ET without Futu or YHS wakes Monday 04:00 ET',
        nowMs: etWallTimeToEpochMs('2026-12-13', 20, 20),
        hasFutuOAuth: false,
        hasYhsKey: false,
        expectedEt: '2026-12-14 04:00:00',
      },
      {
        label: 'Tuesday 03:30 ET with Futu=false & YHS=true wakes 04:00 ET Equities',
        nowMs: etWallTimeToEpochMs('2026-12-08', 3, 30),
        hasFutuOAuth: false,
        hasYhsKey: true,
        expectedEt: '2026-12-08 04:00:00',
      },
    ];
    for (const tc of testCases) {
      const wakeMs = computeNextCollectorWakeMs(tc.nowMs, tc.hasFutuOAuth, tc.hasYhsKey);
      const wakeClock = getEtClockSnapshot(wakeMs);
      assert.equal(`${wakeClock.dateStr} ${wakeClock.hms}`, tc.expectedEt, tc.label);
      const wakeWin = getUsMarketWindowState(wakeMs, tc.hasFutuOAuth, 0, tc.hasYhsKey);
      assert.equal(wakeWin.shouldBeAwake, true, `${tc.label}: must be awake at wake time`);
    }

    // 4. resolveCollectorFutuWsMode across Overnight, Premarket, RTH, Curb, Closed, and Unauthorized
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 2, 30), true, 0, true), true),
      'overnight',
    );
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 8, 15), true, 0, true), true),
      null,
    );
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 10, 30), true, 0, true), true),
      'rth-index',
    );
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 16, 15), true, 0, true), true),
      null,
    );
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 20, 15), true, 0, true), true),
      'overnight',
    );
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-12', 14, 0), true, 0, true), true),
      null,
    );
    assert.equal(
      resolveCollectorFutuWsMode(getUsMarketWindowState(etWallTimeToEpochMs('2026-12-08', 10, 30), false, 0, true), false),
      null,
    );
  });
});

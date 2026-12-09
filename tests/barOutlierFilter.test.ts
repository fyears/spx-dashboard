import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { isNonOhlcStockTradeRow, MarketCollectorDO } from '../server/collectorDo.ts';
import { MarketEngine } from '../server/engine.ts';
import { FutuCloudRestClient } from '../server/futuRest.ts';
import { etWallTimeToEpochMs } from '../server/marketSchedule.ts';
import { FutuOAuthManager, type OAuthTokenPersistence, type StoredOAuthData } from '../server/oauth.ts';
import { StockFeed } from '../server/stockFeed.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../server/store/d1Store.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { YehangsheRestClient } from '../server/yehangsheRest.ts';
import { sanitize1mBarSpikes } from '../shared/barSanitizer.ts';
import type { CandleBar, PollingConfig, TransportStatus } from '../shared/types.ts';
import { WsBarAggregator, findRecentExtended1Gap, isUsExtended1Session } from '../shared/wsBarAggregator.ts';

class LocalSqliteD1Adapter implements D1DatabaseLike {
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

describe('WsBarAggregator strictly causal outlier-confirmation gate', () => {
  it('rejects isolated single-tick spikes for GOOGL and SNDK and produces clean bars', () => {
    const agg = new WsBarAggregator({ graceMs: 1000, lateTickWindowMs: 5000 });
    const baseMs = Date.UTC(2026, 11, 4, 21, 50, 0);
    agg.markConnected(baseMs);

    // GOOGL 21:50: 285.0164 -> 301.9765 (isolated spike) -> 285.1221
    const r1 = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 285.0164,
      volumeDelta: 5,
      timeMs: baseMs + 20,
      nowMs: baseMs + 20,
    });
    assert.equal(r1.accepted, true);

    const rSpike = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 301.9765,
      volumeDelta: 108,
      timeMs: baseMs + 1566,
      nowMs: baseMs + 1566,
    });
    assert.equal(rSpike.accepted, false);
    assert.equal(rSpike.closed.length, 0);

    const rBack = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 285.1221,
      volumeDelta: 10,
      timeMs: baseMs + 2213,
      nowMs: baseMs + 2213,
    });
    assert.equal(rBack.accepted, true);

    // GOOGL 21:53: isolated open spike 290.1248 after 285.40 close
    const min2152Ms = Date.UTC(2026, 11, 4, 21, 52, 0);
    agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 285.4,
      volumeDelta: 20,
      timeMs: min2152Ms + 1000,
      nowMs: min2152Ms + 1000,
    });
    const min2153Ms = Date.UTC(2026, 11, 4, 21, 53, 0);
    const rOpenSpike = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 290.1248,
      volumeDelta: 84,
      timeMs: min2153Ms + 2508,
      nowMs: min2153Ms + 2508,
    });
    assert.equal(rOpenSpike.accepted, false);
    const rNormal2153 = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 285.48,
      volumeDelta: 15,
      timeMs: min2153Ms + 5455,
      nowMs: min2153Ms + 5455,
    });
    assert.equal(rNormal2153.accepted, true);

    const flushed = agg.flushExpired(min2153Ms + 65_000);
    assert.equal(flushed.length, 1);
    assert.equal(flushed[0]!.bar.open, 285.48);
    assert.equal(flushed[0]!.bar.high, 285.48);
    assert.equal(flushed[0]!.bar.volume, 15);

    // SNDK: 99.59 -> 755.16 -> 99.55
    agg.seedReferencePrice('US.SNDK', 99.59, baseMs);
    assert.equal(
      agg.ingestTickWithStatus({
        symbol: 'US.SNDK',
        price: 755.16,
        volumeDelta: 500,
        timeMs: baseMs + 10_000,
        nowMs: baseMs + 10_000,
      }).accepted,
      false,
    );
    const sndkOk = agg.ingestTickWithStatus({
      symbol: 'US.SNDK',
      price: 99.55,
      volumeDelta: 40,
      timeMs: baseMs + 12_000,
      nowMs: baseMs + 12_000,
    });
    assert.equal(sndkOk.accepted, true);
    const sndkFlushed = agg.flushExpired(baseMs + 75_000).filter((x) => x.symbol === 'US.SNDK');
    assert.equal(sndkFlushed.length, 1);
    assert.equal(sndkFlushed[0]!.bar.high, 99.55);
  });

  it('rejects same-millisecond split dark-pool bursts at an identical anomalous price', () => {
    const agg = new WsBarAggregator({ graceMs: 1000 });
    const t0 = Date.UTC(2026, 11, 4, 21, 30, 0);
    agg.markConnected(t0);
    agg.ingestTickWithStatus({
      symbol: 'US.SPY',
      price: 726.0,
      volumeDelta: 100,
      timeMs: t0 + 100,
      nowMs: t0 + 100,
    });

    // 4 identical prints at 739.297 within 20ms must NOT confirm
    for (let k = 0; k < 4; k++) {
      const res = agg.ingestTickWithStatus({
        symbol: 'US.SPY',
        price: 739.297,
        volumeDelta: 500,
        timeMs: t0 + 5000 + k * 5,
        nowMs: t0 + 5000 + k * 5,
      });
      assert.equal(res.accepted, false);
    }

    // Next normal trade clears pending and records only normal prints
    const ok = agg.ingestTickWithStatus({
      symbol: 'US.SPY',
      price: 726.01,
      volumeDelta: 80,
      timeMs: t0 + 7000,
      nowMs: t0 + 7000,
    });
    assert.equal(ok.accepted, true);
    const bars = agg.flushExpired(t0 + 65_000);
    assert.equal(bars.length, 1);
    assert.equal(bars[0]!.bar.high, 726.01);
    assert.equal(bars[0]!.bar.volume, 180);
  });

  it('confirms genuine earnings/news gaps via >=1500ms follow-through OR >=5-tick diverse burst', () => {
    const agg = new WsBarAggregator({ graceMs: 1000 });
    const t0 = Date.UTC(2026, 11, 4, 21, 0, 0);
    agg.markConnected(t0);

    // (a) Slow 2-tick sustained gap >= 1500ms apart
    assert.equal(
      agg.ingestTickWithStatus({
        symbol: 'US.GOOGL',
        price: 285.0,
        volumeDelta: 100,
        timeMs: t0 + 1000,
        nowMs: t0 + 1000,
      }).accepted,
      true,
    );
    const g1 = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 302.0,
      volumeDelta: 200,
      timeMs: t0 + 2000,
      nowMs: t0 + 2000,
    });
    assert.equal(g1.accepted, false);
    const g2 = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 302.1,
      volumeDelta: 150,
      timeMs: t0 + 4000, // 2000ms span >= 1500ms
      nowMs: t0 + 4000,
    });
    assert.equal(g2.accepted, true);
    const googlBars = agg.flushExpired(t0 + 65_000).filter((x) => x.symbol === 'US.GOOGL');
    assert.equal(googlBars.length, 1);
    assert.equal(googlBars[0]!.bar.open, 285.0);
    assert.equal(googlBars[0]!.bar.high, 302.1);
    assert.equal(googlBars[0]!.bar.close, 302.1);
    assert.equal(googlBars[0]!.bar.volume, 450);

    // (b) Fast burst >= 5 ticks with >= 3 distinct prices within 500ms
    const t1 = Date.UTC(2026, 11, 4, 21, 5, 0);
    agg.ingestTickWithStatus({
      symbol: 'US.NVDA',
      price: 135.0,
      volumeDelta: 50,
      timeMs: t1 + 100,
      nowMs: t1 + 100,
    });
    const burstPrices = [145.0, 145.2, 145.4, 145.2, 145.6];
    for (let i = 0; i < burstPrices.length; i++) {
      const res = agg.ingestTickWithStatus({
        symbol: 'US.NVDA',
        price: burstPrices[i]!,
        volumeDelta: 25,
        timeMs: t1 + 1000 + i * 80,
        nowMs: t1 + 1000 + i * 80,
      });
      assert.equal(res.accepted, i === burstPrices.length - 1);
    }
    const nvdaBars = agg.flushExpired(t1 + 65_000).filter((x) => x.symbol === 'US.NVDA');
    assert.equal(nvdaBars.length, 1);
    assert.equal(nvdaBars[0]!.bar.high, 145.6);
    assert.equal(nvdaBars[0]!.bar.close, 145.6);
    assert.equal(nvdaBars[0]!.bar.volume, 175);
  });

  it('never flushes unconfirmed pending outliers on flushExpired/disconnect and preserves anchor across reconnect', () => {
    const agg = new WsBarAggregator({ graceMs: 1000 });
    const t0 = Date.UTC(2026, 11, 4, 21, 10, 0);
    agg.markConnected(t0);
    agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 285.0,
      volumeDelta: 10,
      timeMs: t0 + 100,
      nowMs: t0 + 100,
    });
    // Flush the 21:10 bar
    assert.equal(agg.flushExpired(t0 + 62_000).length, 1);

    // Unconfirmed outlier arrives in 21:11
    const t1 = t0 + 60_000;
    const held = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 305.0,
      volumeDelta: 99,
      timeMs: t1 + 5000,
      nowMs: t1 + 5000,
    });
    assert.equal(held.accepted, false);

    // flushExpired and flushAllOnDisconnect must NOT emit the unconfirmed outlier
    assert.equal(agg.flushExpired(t1 + 65_000).length, 0);
    assert.equal(agg.flushAllOnDisconnect(t1 + 70_000).length, 0);

    // After reconnect, anchor (285.0) is preserved while pending (305.0) was cleared
    const t2 = t1 + 80_000;
    agg.markConnected(t2);
    const anotherIsolated = agg.ingestTickWithStatus({
      symbol: 'US.GOOGL',
      price: 305.1,
      volumeDelta: 10,
      timeMs: t2 + 100,
      nowMs: t2 + 100,
    });
    assert.equal(anotherIsolated.accepted, false);
  });
});

describe('sanitize1mBarSpikes historical bar sanitization', () => {
  it('repairs GOOGL, SNDK, and adjacent QQQ spikes while preserving real step moves and RTH volatility', () => {
    const t = (hourUtc: number, min: number) => Date.UTC(2026, 11, 4, hourUtc, min, 0) / 1000;

    // GOOGL 21:50, 21:53, 22:03 scenarios
    const googlBars: CandleBar[] = [
      { time: t(21, 49), open: 285.09, high: 285.09, low: 285, close: 285, volume: 994 },
      { time: t(21, 50), open: 285.0164, high: 301.9765, low: 285, close: 285.1172, volume: 229 },
      { time: t(21, 51), open: 285.22, high: 285.26, low: 285.22, close: 285.26, volume: 1217 },
      { time: t(21, 52), open: 285.4, high: 285.44, low: 285.4, close: 285.4, volume: 1041 },
      { time: t(21, 53), open: 290.1248, high: 290.1248, low: 285.37, close: 285.52, volume: 165 },
      { time: t(21, 54), open: 285.4047, high: 285.4047, low: 285.4047, close: 285.4047, volume: 936 },
      { time: t(22, 2), open: 285.35, high: 285.35, low: 285.3494, close: 285.35, volume: 838 },
      { time: t(22, 3), open: 285.4776, high: 291.42, low: 285.34, close: 285.34, volume: 279 },
      { time: t(22, 4), open: 285.5051, high: 285.5051, low: 285.24, close: 285.24, volume: 1152 },
    ];
    const gRes = sanitize1mBarSpikes(googlBars);
    assert.equal(gRes.repairedCount, 3);
    assert.equal(gRes.bars[1]!.high, 285.22);
    assert.equal(gRes.bars[4]!.open, 285.4);
    assert.equal(gRes.bars[4]!.high, 285.52);
    assert.equal(gRes.bars[7]!.high, 285.5051);

    // SNDK 755.16 spike + trailing bar wick clamp (never alters close on trailing bar)
    const sndkBars: CandleBar[] = [
      { time: t(22, 46), open: 99.6, high: 99.65, low: 99.5, close: 99.59, volume: 1000 },
      { time: t(22, 47), open: 99.59, high: 755.16, low: 99.23, close: 99.3, volume: 25050 },
      { time: t(22, 48), open: 99.3, high: 99.4, low: 99.2, close: 99.29, volume: 500 },
      { time: t(22, 49), open: 99.29, high: 150.0, low: 99.2, close: 99.31, volume: 100 },
    ];
    const sRes = sanitize1mBarSpikes(sndkBars);
    assert.equal(sRes.repairedCount, 2);
    assert.equal(sRes.bars[1]!.high, 99.59);
    assert.equal(sRes.bars[3]!.high, 99.31);
    assert.equal(sRes.bars[3]!.close, 99.31);

    // Adjacent bad close/low QQQ 21:43 -> 21:44
    const qqqBars: CandleBar[] = [
      { time: t(21, 42), open: 654.8, high: 654.9, low: 654.7, close: 654.82, volume: 1000 },
      { time: t(21, 43), open: 654.92, high: 654.9765, low: 615.8821, close: 615.8821, volume: 1958 },
      { time: t(21, 44), open: 654.85, high: 654.9465, low: 629.2916, close: 654.8228, volume: 760 },
      { time: t(21, 45), open: 654.79, high: 654.9, low: 654.75, close: 654.8, volume: 500 },
    ];
    const qRes = sanitize1mBarSpikes(qqqBars);
    assert.equal(qRes.repairedCount, 2);
    assert.equal(qRes.bars[1]!.close, 654.85);
    assert.equal(qRes.bars[1]!.low, 654.82);
    assert.equal(qRes.bars[2]!.low, 654.79);

    // Genuine earnings step move + normal volatile RTH bar (14:30 UTC = 09:30 ET) must stay untouched
    const genuineBars: CandleBar[] = [
      { time: t(14, 30), open: 100, high: 101.4, low: 99.9, close: 101.2, volume: 500000 },
      { time: t(14, 31), open: 101.2, high: 101.5, low: 101.1, close: 101.3, volume: 200000 },
      { time: t(21, 0), open: 101.3, high: 101.4, low: 101.2, close: 101.3, volume: 10000 },
      { time: t(21, 1), open: 101.3, high: 112.0, low: 101.2, close: 111.5, volume: 80000 },
      { time: t(21, 2), open: 111.6, high: 112.2, low: 111.4, close: 111.9, volume: 50000 },
    ];
    const gUntouched = sanitize1mBarSpikes(genuineBars);
    assert.equal(gUntouched.repairedCount, 0);
    assert.deepEqual(gUntouched.bars[3], genuineBars[3]);
  });
});

describe('StockFeed Futu session-coverage merge boundary', () => {
  it('excludes leftover D1 bars inside Futu ext=1/2 coverage while preserving older D1 history', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-stockfeed-merge-'));
    const origFetch = globalThis.fetch;
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      await store.registerInstrument({
        symbol: 'US.GOOGL',
        name: 'GOOGL',
        assetClass: 'stock',
        underlying: null,
        extendedTime: 1,
        tickSize: 0.01,
      });

      const oldBarSec = Math.floor(etWallTimeToEpochMs('2026-12-03', 15, 59) / 1000);
      const ext1StartSec = Math.floor(etWallTimeToEpochMs('2026-12-04', 9, 30) / 1000);
      const ext1NormalSec = Math.floor(etWallTimeToEpochMs('2026-12-04', 16, 49) / 1000);
      const ext1LeftoverThinSec = Math.floor(etWallTimeToEpochMs('2026-12-04', 16, 50) / 1000);
      const ext1AfterSec = Math.floor(etWallTimeToEpochMs('2026-12-04', 16, 51) / 1000);
      assert.equal(isUsExtended1Session(ext1LeftoverThinSec), true);

      // Seed D1 with an old prior-day bar plus a leftover DO WS bar inside Futu's ext=1 window
      await store.upsertBars(
        'US.GOOGL',
        1,
        [
          { time: oldBarSec, open: 291, high: 291.5, low: 290.8, close: 291.2, volume: 10000 },
          {
            time: ext1LeftoverThinSec,
            open: 285.01,
            high: 301.9765,
            low: 285,
            close: 285.11,
            volume: 229,
          },
        ],
        'yehangshe-ws-1m',
      );

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const u = new URL(urlStr);
        if (u.pathname.endsWith('/quote/stock-quote')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                quote_list: [
                  {
                    code: 'US.GOOGL',
                    last_price: 285.2,
                    prev_close_price: 291.71,
                    data_time: ext1AfterSec,
                  },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.pathname.endsWith('/quote/market-state')) {
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: { market_state_list: [{ code: 'US.GOOGL', market_state: 'AFTER_HOURS_BEGIN' }] },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (u.pathname.endsWith('/cur-kline')) {
          const ext = Number(u.searchParams.get('extended_time') ?? 0);
          const klineList =
            ext === 1
              ? [
                  // Futu timestamps right endpoint (+60s)
                  {
                    time_key: ext1StartSec + 60,
                    open_price: 289.53,
                    high_price: 290.61,
                    low_price: 289.08,
                    close_price: 290.12,
                    volume: 500999,
                  },
                  {
                    time_key: ext1NormalSec + 60,
                    open_price: 285.09,
                    high_price: 285.09,
                    low: 285,
                    low_price: 285,
                    close_price: 285,
                    volume: 994,
                  },
                  // Note: 16:50 ET omitted by Futu
                  {
                    time_key: ext1AfterSec + 60,
                    open_price: 285.2,
                    high_price: 285.26,
                    low_price: 285.2,
                    close_price: 285.26,
                    volume: 1217,
                  },
                ]
              : [];
          return new Response(JSON.stringify({ ret_code: 0, data: { kline_list: klineList } }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch: ${urlStr}`);
      }) as typeof fetch;

      const rest = new FutuCloudRestClient(async () => 'test-access-token');
      const transport: TransportStatus = {
        mode: 'rest-cloud',
        oauthAuthorized: true,
        oauthScope: 'quote:read',
        oauthExpiresAtMs: Date.now() + 3600_000,
        wsState: 'disconnected',
        wsSubscribed: [],
        wsLastPushMs: null,
        wsError: null,
      };
      const polling: PollingConfig = {
        intervalMs: 8000,
        marketActive: true,
        reason: 'test',
      };
      const feed = new StockFeed(rest, store, new YehangsheRestClient(), () => transport, () => polling);

      const snap = await feed.getSnapshot('US.GOOGL', false, {
        provider: 'futu',
        hasFutuAuth: true,
      });

      const times = snap.bars.map((b) => b.time);
      assert.equal(times.includes(oldBarSec), true, 'older D1 history before Futu coverage must be kept');
      assert.equal(
        times.includes(ext1LeftoverThinSec),
        false,
        'leftover D1 bar inside Futu ext=1 coverage must NOT bleed back in',
      );
      assert.equal(times.includes(ext1StartSec), true);
      assert.equal(times.includes(ext1NormalSec), true);
      assert.equal(times.includes(ext1AfterSec), true);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supplements Futu overnight ext=2 bars when single stock is requested in yehangshe provider mode during OVERNIGHT', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-stockfeed-overnight-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    try {
      // 2026-12-08 01:30:00 UTC = 2026-12-07 20:30:00 EST (OVERNIGHT)
      const nowMs = Date.UTC(2026, 11, 8, 1, 30, 0);
      Date.now = () => nowMs;

      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      await store.registerInstrument({
        symbol: 'US.NVDA',
        name: 'NVDA',
        assetClass: 'stock',
        underlying: null,
        extendedTime: 1,
        tickSize: 0.01,
      });

      // Seed >30 recent after-hours bars ending at 19:59 ET (00:59 UTC) so YHS catchup skips during OVERNIGHT
      const seedBars: CandleBar[] = [];
      const firstSeedSec = Date.UTC(2026, 11, 8, 0, 20, 0) / 1000;
      for (let i = 0; i < 40; i++) {
        seedBars.push({
          time: firstSeedSec + i * 60,
          open: 185,
          high: 185.2,
          low: 184.9,
          close: 185.1,
          volume: 1000,
        });
      }
      await store.upsertBars('US.NVDA', 1, seedBars, 'yehangshe-1m');

      const ov1Sec = Date.UTC(2026, 11, 8, 1, 10, 0) / 1000; // 20:10 EST (Blue Ocean overnight)
      const ov2Sec = Date.UTC(2026, 11, 8, 1, 29, 0) / 1000; // 20:29 EST
      let futuCalls = 0;
      let yhsOhlc1mCalls = 0;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (urlStr.includes('/api/v1.0/quote/US.NVDA/cur-kline')) {
          futuCalls += 1;
          const u = new URL(urlStr);
          assert.equal(u.searchParams.get('extended_time'), '2');
          return new Response(
            JSON.stringify({
              ret_code: 0,
              data: {
                kline_list: [
                  // Daytime/after-hours bar in ext=2 window should be filtered out as ext=1 session
                  { time_key: firstSeedSec + 60, open_price: 184, high_price: 184, low_price: 184, close_price: 184, volume: 10 },
                  { time_key: ov1Sec + 60, open_price: 186.1, high_price: 186.3, low_price: 186.0, close_price: 186.2, volume: 500 },
                  { time_key: ov2Sec + 60, open_price: 186.2, high_price: 186.5, low_price: 186.2, close_price: 186.4, volume: 700 },
                ],
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        if (urlStr.includes('yehangshe.com')) {
          if (
            urlStr.includes('/ohlc') ||
            urlStr.includes('candle_size=1m') ||
            urlStr.includes('timeframe=1m')
          ) {
            yhsOhlc1mCalls += 1;
          }
          return Response.json({ data: [] });
        }
        throw new Error(`Unexpected fetch: ${urlStr}`);
      }) as typeof fetch;

      const rest = new FutuCloudRestClient(async () => 'test-access-token');
      const transport: TransportStatus = {
        mode: 'rest-cloud',
        oauthAuthorized: true,
        oauthScope: 'quote:read',
        oauthExpiresAtMs: nowMs + 3600_000,
        wsState: 'disconnected',
        wsSubscribed: [],
        wsLastPushMs: null,
        wsError: null,
      };
      const polling: PollingConfig = {
        intervalMs: 8000,
        marketActive: true,
        reason: 'overnight',
      };
      const feed = new StockFeed(rest, store, new YehangsheRestClient(), () => transport, () => polling);

      const snap = await feed.getSnapshot('US.NVDA', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
        hasFutuAuth: true,
      });

      assert.equal(futuCalls, 1, 'must supplement Futu ext=2 overnight bars even in yehangshe provider mode');
      assert.equal(yhsOhlc1mCalls, 0, 'must skip redundant YHS 1m OHLC poll during OVERNIGHT when seed bars exist');
      assert.equal(snap.live.marketPhase, 'OVERNIGHT');
      assert.equal(snap.live.spyPrice, 186.4);
      assert.ok(snap.bars.some((b) => b.time === ov1Sec));
      assert.ok(snap.bars.some((b) => b.time === ov2Sec));
      const storedAfter = await store.getLatestBars('US.NVDA', 1, 100);
      assert.ok(storedAfter.some((b) => b.time === ov2Sec), 'supplemented overnight bar must persist to store');
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('MarketCollectorDO stock-trades condition & outlier broadcast gating', () => {
  it('filters canceled/SIP non-OHLC trades and blocks unconfirmed outlier broadcasts while allowing normal ticks', async () => {
    assert.equal(isNonOhlcStockTradeRow({ canceled: true }), true);
    assert.equal(isNonOhlcStockTradeRow({ cancelled: true }), true);
    assert.equal(isNonOhlcStockTradeRow({ conditions: ['W'] }), true);
    assert.equal(isNonOhlcStockTradeRow({ sale_conditions: ['P'] }), true);
    assert.equal(isNonOhlcStockTradeRow({ condition: 'Z' }), true);
    assert.equal(isNonOhlcStockTradeRow({ condition: 1 }), false);
    assert.equal(isNonOhlcStockTradeRow({ condition: 115 }), false);

    const dir = mkdtempSync(join(tmpdir(), 'spx-do-outlier-'));
    const d1 = new LocalSqliteD1Adapter(join(dir, 'collector.db'));
    try {
      const sentTickMsgs: string[] = [];
      const mockClientWs = {
        send(data: string) {
          sentTickMsgs.push(data);
        },
      };
      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'test-do-outlier' },
        storage: {
          async get<T = unknown>(key: string): Promise<T | undefined> {
            return storageMap.get(key) as T | undefined;
          },
          async put(key: string, value: unknown): Promise<void> {
            storageMap.set(key, value);
          },
          async setAlarm(): Promise<void> {},
          async getAlarm(): Promise<number | null> {
            return null;
          },
          async deleteAlarm(): Promise<void> {},
        },
        acceptWebSocket() {},
        getWebSockets(tag?: string) {
          return tag === 'ticks' ? ([mockClientWs] as unknown as WebSocket[]) : [];
        },
        blockConcurrencyWhile<T>(fn: () => Promise<T>): Promise<T> {
          const p = fn();
          blockPromise = p;
          return p;
        },
      };

      const doInstance = new MarketCollectorDO(ctx, {
        DB: d1,
        ACCOUNT_SECRET: 'test-secret-key-1234',
      });
      await blockPromise;

      const internalDo = doInstance as unknown as {
        handleYehangsheStreamMessage(raw: string, recvTsMs: number): void;
        flushD1Batches(): Promise<void>;
      };

      const t0 = Date.UTC(2026, 11, 4, 21, 50, 0);
      // 1. Normal trade (numeric condition 1) -> accepted & broadcast
      internalDo.handleYehangsheStreamMessage(
        JSON.stringify({
          channel: 'stock-trades',
          rows: [{ ticker: 'GOOGL', price_usd: 285.0164, size: 5, condition: 1, reported_at: t0 + 20 }],
        }),
        t0 + 25,
      );
      assert.equal(sentTickMsgs.length, 1);

      // 2. Canceled trade & SIP 'W' trade -> skipped before ingest
      internalDo.handleYehangsheStreamMessage(
        JSON.stringify({
          channel: 'stock-trades',
          rows: [
            { ticker: 'GOOGL', price_usd: 305.0, size: 50, canceled: true, reported_at: t0 + 500 },
            { ticker: 'GOOGL', price_usd: 305.0, size: 50, conditions: ['W'], reported_at: t0 + 700 },
          ],
        }),
        t0 + 710,
      );
      assert.equal(sentTickMsgs.length, 1);

      // 3. Isolated outlier print (301.9765) -> held, NOT broadcast
      internalDo.handleYehangsheStreamMessage(
        JSON.stringify({
          channel: 'stock-trades',
          rows: [{ ticker: 'GOOGL', price_usd: 301.9765, size: 108, condition: 1, reported_at: t0 + 1566 }],
        }),
        t0 + 1570,
      );
      assert.equal(sentTickMsgs.length, 1);

      // 4. Subsequent normal trade (>250ms later) -> broadcast & clears pending outlier
      internalDo.handleYehangsheStreamMessage(
        JSON.stringify({
          channel: 'stock-trades',
          rows: [{ ticker: 'GOOGL', price_usd: 285.1221, size: 10, condition: 1, reported_at: t0 + 2213 }],
        }),
        t0 + 2220,
      );
      assert.equal(sentTickMsgs.length, 2);
      const parsedBroadcasts = sentTickMsgs.map((m) => JSON.parse(m) as { price: number });
      assert.deepEqual(
        parsedBroadcasts.map((m) => m.price),
        [285.0164, 285.1221],
      );

      // 5. Flush to D1 -> GOOGL bar must be clean without 301.9765
      await internalDo.flushD1Batches();
      const { results } = await d1
        .prepare(`SELECT open, high, low, close, volume FROM bars WHERE symbol = 'US.GOOGL' AND ktype = 1`)
        .all<{ open: number; high: number; low: number; close: number; volume: number }>();
      assert.equal(results?.length, 1);
      assert.equal(results![0]!.high, 285.1221);
      assert.equal(results![0]!.volume, 15);
    } finally {
      d1.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Extended-hours interior gap detection & automatic 1-unit OHLC healing', () => {
  it('findRecentExtended1Gap detects same-day 04:00-19:59 ET gaps >= 15m and ignores overnight, cross-day, small, or stale gaps', () => {
    const mk = (sec: number): CandleBar => ({
      time: sec,
      open: 280,
      high: 281,
      low: 279,
      close: 280.5,
      volume: 100,
    });
    const nowMs = etWallTimeToEpochMs('2026-12-09', 9, 0);

    // Same-day premarket gap 05:14 -> 08:32 ET (198 min >= 15m)
    const t0514 = Math.floor(etWallTimeToEpochMs('2026-12-09', 5, 14) / 1000);
    const t0832 = Math.floor(etWallTimeToEpochMs('2026-12-09', 8, 32) / 1000);
    const gap = findRecentExtended1Gap([mk(t0514), mk(t0832), mk(t0832 + 60)], nowMs);
    assert.ok(gap);
    assert.equal(gap.prevTimeSec, t0514);
    assert.equal(gap.nextTimeSec, t0832);
    assert.equal(gap.gapSec, t0832 - t0514);
    assert.equal(gap.etDate, '2026-12-09');

    // < 15m gap -> null
    assert.equal(findRecentExtended1Gap([mk(t0832), mk(t0832 + 14 * 60)], nowMs), null);

    // Overnight gap (20:10 -> 03:50 ET) -> null
    const tOv1 = Math.floor(etWallTimeToEpochMs('2026-12-08', 20, 10) / 1000);
    const tOv2 = Math.floor(etWallTimeToEpochMs('2026-12-09', 3, 50) / 1000);
    assert.equal(findRecentExtended1Gap([mk(tOv1), mk(tOv2)], nowMs), null);

    // Cross-day gap (19:55 ET Dec 8 -> 04:05 ET Dec 9) -> null
    const tPrevDayEnd = Math.floor(etWallTimeToEpochMs('2026-12-08', 19, 55) / 1000);
    const tNextDayStart = Math.floor(etWallTimeToEpochMs('2026-12-09', 4, 5) / 1000);
    assert.equal(findRecentExtended1Gap([mk(tPrevDayEnd), mk(tNextDayStart)], nowMs), null);

    // Older than 18h lookback -> null
    const staleNowMs = etWallTimeToEpochMs('2026-12-10', 8, 0);
    assert.equal(findRecentExtended1Gap([mk(t0514), mk(t0832)], staleNowMs), null);
  });

  it('StockFeed heals interior extended-hours gap even when tail is fresh, retries stale cache after 15s, and suppresses same quiet gap for 30m', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-stockfeed-gap-heal-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    try {
      let fakeNowMs = etWallTimeToEpochMs('2026-12-09', 8, 35);
      Date.now = () => fakeNowMs;

      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      await store.registerInstrument({
        symbol: 'US.GOOGL',
        name: 'GOOGL',
        assetClass: 'stock',
        underlying: null,
        extendedTime: 1,
        tickSize: 0.01,
      });

      // Seed >=30 premarket bars up to 05:14 ET, then a gap until 08:32..08:34 ET (fresh tail!)
      const bars: CandleBar[] = [];
      const startMorningSec = Math.floor(etWallTimeToEpochMs('2026-12-09', 4, 40) / 1000);
      for (let i = 0; i <= 34; i++) {
        const t = startMorningSec + i * 60;
        bars.push({ time: t, open: 282, high: 282.3, low: 281.9, close: 282.1, volume: 100 });
      }
      const gapNextSec = Math.floor(etWallTimeToEpochMs('2026-12-09', 8, 32) / 1000);
      for (let i = 0; i < 3; i++) {
        const t = gapNextSec + i * 60;
        bars.push({ time: t, open: 284, high: 284.2, low: 283.9, close: 284.1, volume: 200 });
      }
      await store.upsertBars('US.GOOGL', 1, bars, 'yehangshe-ws-1m');
      await store.upsertBars(
        'US.GOOGL',
        2,
        [{ time: Math.floor(etWallTimeToEpochMs('2026-12-08', 0, 0) / 1000), open: 280, high: 285, low: 279, close: 284, volume: 10000 }],
        'yehangshe-1d',
      );

      const healBarSec = Math.floor(etWallTimeToEpochMs('2026-12-09', 6, 30) / 1000);
      const yhsCalls: string[] = [];
      let callPhase = 0;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        yhsCalls.push(urlStr);
        if (urlStr.includes('/v1/stocks/ohlc/GOOGL')) {
          callPhase += 1;
          if (callPhase === 1) {
            // Stale yesterday cache (ohlcMaxSec < gapNextSec)
            return Response.json({
              data: {
                bars: [
                  {
                    bar_start: new Date(etWallTimeToEpochMs('2026-12-08', 21, 0)).toISOString(),
                    open_usd: 284,
                    high_usd: 284.1,
                    low_usd: 283.9,
                    close_usd: 284.0,
                    volume_shares: 500,
                  },
                ],
              },
            });
          }
          // Fresh response past gapNextSec, healing 06:30 ET (and leaving another 07:00..08:32 quiet gap)
          return Response.json({
            data: {
              bars: [
                {
                  bar_start: new Date(healBarSec * 1000).toISOString(),
                  open_usd: 283.0,
                  high_usd: 283.2,
                  low_usd: 282.9,
                  close_usd: 283.1,
                  volume_shares: 1200,
                },
                {
                  bar_start: new Date((gapNextSec + 120) * 1000).toISOString(),
                  open_usd: 284.0,
                  high_usd: 284.2,
                  low_usd: 283.9,
                  close_usd: 284.1,
                  volume_shares: 200,
                },
              ],
            },
          });
        }
        throw new Error(`Unexpected fetch URL: ${urlStr}`);
      }) as typeof fetch;

      const rest = new FutuCloudRestClient(async () => 'unused');
      const transport: TransportStatus = {
        mode: 'yehangshe-ws',
        oauthAuthorized: false,
        oauthScope: null,
        oauthExpiresAtMs: null,
        wsState: 'connected',
        wsSubscribed: [],
        wsLastPushMs: null,
        wsError: null,
      };
      const polling: PollingConfig = { intervalMs: 15000, marketActive: true, reason: 'test' };
      const feed = new StockFeed(rest, store, new YehangsheRestClient(), () => transport, () => polling);

      // Call 1: fresh tail, stale upstream -> triggers fetchLatestOhlc1m, schedules 15s retry
      const snap1 = await feed.getSnapshot('US.GOOGL', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
      });
      assert.equal(yhsCalls.length, 1);
      assert.equal(snap1.bars.some((b) => b.time === healBarSec), false);

      // +5s: still inside 15s stale retry window -> no extra API call
      fakeNowMs += 5_000;
      await feed.getSnapshot('US.GOOGL', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
      });
      assert.equal(yhsCalls.length, 1);

      // +11s (16s total): retries fetchLatestOhlc1m, heals 06:30 ET bar!
      fakeNowMs += 11_000;
      const snap2 = await feed.getSnapshot('US.GOOGL', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
      });
      assert.equal(yhsCalls.length, 2);
      assert.equal(snap2.bars.some((b) => b.time === healBarSec), true, 'healed bar must appear in snapshot');

      let tailSec = gapNextSec + 120;
      const advanceAndKeepTailFresh = async (deltaMs: number): Promise<void> => {
        fakeNowMs += deltaMs;
        const targetTailSec = Math.floor(fakeNowMs / 60_000) * 60 - 60;
        const wsTailBars: CandleBar[] = [];
        while (tailSec < targetTailSec) {
          tailSec += 60;
          wsTailBars.push({ time: tailSec, open: 284, high: 284.2, low: 283.9, close: 284.1, volume: 150 });
        }
        if (wsTailBars.length > 0) {
          await store.upsertBars('US.GOOGL', 1, wsTailBars, 'yehangshe-ws-1m');
        }
      };

      // Advance +1m while keeping tail fresh via simulated WS bars:
      // call 2 healed 06:30 ET so remaining gap key changed to (06:30->08:32), which waits 10m cooldown -> still 2 calls.
      await advanceAndKeepTailFresh(60_000);
      await feed.getSnapshot('US.GOOGL', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
      });
      assert.equal(yhsCalls.length, 2, 'must respect gap cooldown without spinning');

      // Advance +10m so 06:30->08:32 is probed once; upstream returns fresh past 08:32 without new bars -> sets 30m same-gap cooldown
      await advanceAndKeepTailFresh(10 * 60_000);
      await feed.getSnapshot('US.GOOGL', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
      });
      assert.equal(yhsCalls.length, 3);

      // Advance +20m (<30m) while keeping tail fresh: same quiet gap suppressed for 30m!
      await advanceAndKeepTailFresh(20 * 60_000);
      await feed.getSnapshot('US.GOOGL', false, {
        provider: 'yehangshe',
        yehangsheApiKey: 'test-yhs-key',
      });
      assert.equal(yhsCalls.length, 3, 'same quiet gap must be suppressed for 30m');
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('MarketEngine.getSnapshotAsync heals US.QQQ interior gap via 1-unit fetchLatestOhlc1m without calling /bars', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-engine-qqq-gap-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    try {
      const fakeNowMs = etWallTimeToEpochMs('2026-12-09', 8, 35);
      Date.now = () => fakeNowMs;

      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const t0514 = Math.floor(etWallTimeToEpochMs('2026-12-09', 5, 14) / 1000);
      const t0834 = Math.floor(etWallTimeToEpochMs('2026-12-09', 8, 34) / 1000);
      const tHealed = Math.floor(etWallTimeToEpochMs('2026-12-09', 7, 15) / 1000);
      await store.upsertBars(
        'US.QQQ',
        1,
        [
          { time: t0514, open: 520, high: 520.2, low: 519.9, close: 520.1, volume: 300 },
          { time: t0834, open: 521, high: 521.2, low: 520.9, close: 521.1, volume: 400 },
        ],
        'yehangshe-ws-1m',
      );
      await store.upsertBars(
        'US.QQQ',
        2,
        [{ time: Math.floor(etWallTimeToEpochMs('2026-12-09', 0, 0) / 1000), open: 519, high: 522, low: 518, close: 521, volume: 10000 }],
        'yehangshe-1d',
      );

      const dummyPersist: OAuthTokenPersistence = {
        async load(): Promise<StoredOAuthData | null> { return null; },
        async save(): Promise<void> {},
        async clear(): Promise<void> {},
      };
      const oauth = new FutuOAuthManager(dummyPersist);
      const rest = new FutuCloudRestClient(async () => 'unused');
      const engine = new MarketEngine({ store, heatmapStore: null, oauth, rest });
      await engine.init();

      const urls: string[] = [];
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        urls.push(urlStr);
        if (urlStr.includes('/v1/stocks/ohlc/QQQ')) {
          return Response.json({
            data: {
              bars: [
                {
                  bar_start: new Date(tHealed * 1000).toISOString(),
                  open_usd: 520.5,
                  high_usd: 520.7,
                  low_usd: 520.4,
                  close_usd: 520.6,
                  volume_shares: 900,
                },
                {
                  bar_start: new Date(t0834 * 1000).toISOString(),
                  open_usd: 521,
                  high_usd: 521.2,
                  low_usd: 520.9,
                  close_usd: 521.1,
                  volume_shares: 400,
                },
              ],
            },
          });
        }
        if (urlStr.includes('/v1/discover')) {
          return Response.json({ data: { quota: { monthly_limit: 10000, monthly_remaining: 9999 } } });
        }
        throw new Error(`Unexpected fetch URL: ${urlStr}`);
      }) as typeof fetch;

      const snap = await engine.getSnapshotAsync('US.QQQ', 'yehangshe', 'test-yhs-key');
      assert.equal(urls.some((u) => u.includes('/v1/stocks/ohlc/QQQ')), true, 'must call 1-unit stocks.ohlc');
      assert.equal(urls.some((u) => u.includes('/v1/stocks/bars/')), false, 'must NOT call expensive /v1/stocks/bars');
      assert.equal(snap.bars.some((b) => b.time === tHealed), true, 'QQQ snapshot must contain healed premarket bar');
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

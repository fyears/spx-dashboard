import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MarketEngine } from '../server/engine.ts';
import { FutuCloudRestClient } from '../server/futuRest.ts';
import { etWallTimeToEpochMs } from '../server/marketSchedule.ts';
import { FutuOAuthManager, type OAuthTokenPersistence, type StoredOAuthData } from '../server/oauth.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { computeEffectiveStraddleLoadedToSec } from '../shared/straddleRange.ts';

function makeDummyEngine(store: SqliteMarketStore): MarketEngine {
  const persist: OAuthTokenPersistence = {
    async load(): Promise<StoredOAuthData | null> {
      return {
        accessToken: 'tok-test',
        refreshToken: 'ref-test',
        expiresAtMs: Date.now() + 3_600_000,
        scope: 'quote:read',
        updatedAtMs: Date.now(),
      };
    },
    async save(): Promise<void> {},
    async clear(): Promise<void> {},
  };
  const oauth = new FutuOAuthManager(persist);
  const rest = new FutuCloudRestClient(async () => 'tok-test');
  return new MarketEngine({ store, oauth, rest });
}

describe('Straddle live cache clamping and MarketEngine D1 reuse', () => {
  it('computeEffectiveStraddleLoadedToSec clamps future padding without blocking historical ranges', () => {
    const curMinSec = 1_796_828_100; // 14:55:00 UTC

    // Live chart padded +3600s into the future when current minute is not yet stored
    assert.equal(
      computeEffectiveStraddleLoadedToSec(curMinSec + 3600, curMinSec, curMinSec - 60),
      curMinSec - 60,
    );

    // Empty straddle table on initial live load
    assert.equal(
      computeEffectiveStraddleLoadedToSec(curMinSec + 60, curMinSec, null),
      curMinSec - 60,
    );

    // Current minute already persisted in D1 -> watermark reaches currentMinuteSec
    assert.equal(
      computeEffectiveStraddleLoadedToSec(curMinSec + 60, curMinSec, curMinSec),
      curMinSec,
    );

    // Historical viewport far in the past -> retains full requested fetchTo
    const histFetchTo = curMinSec - 86_400;
    assert.equal(
      computeEffectiveStraddleLoadedToSec(histFetchTo, curMinSec, curMinSec - 86_460),
      histFetchTo,
    );
  });

  it('fillStraddlePoints returns existing DO rows when no missing minutes remain (zero Futu REST calls)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-straddle-fill-'));
    const origFetch = globalThis.fetch;
    try {
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const engine = makeDummyEngine(store);
      await engine.init();

      const t1 = Math.floor(etWallTimeToEpochMs('2026-12-09', 10, 0) / 1000);
      const t2 = t1 + 60;
      await store.upsertStraddlePoints([
        {
          ticker: 'SPX',
          timeSec: t1,
          sessionDate: '2026-12-09',
          strike: 7250,
          spot: 7248.5,
          callPrice: 29.1,
          putPrice: 28.9,
          straddle: 58.0,
          callIv: 0.371,
          putIv: 0.369,
          source: 'do-nbbo',
        },
        {
          ticker: 'SPX',
          timeSec: t2,
          sessionDate: '2026-12-09',
          strike: 7250,
          spot: 7251.2,
          callPrice: 30.0,
          putPrice: 28.2,
          straddle: 58.2,
          callIv: 0.372,
          putIv: 0.368,
          source: 'do-nbbo',
        },
      ]);

      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error('Unexpected Futu REST call');
      }) as typeof fetch;

      const res = await engine.fillStraddlePoints({
        ticker: 'SPX',
        points: [
          { timeSec: t1, sessionDate: '2026-12-09', spot: 7248.5 },
          { timeSec: t2, sessionDate: '2026-12-09', spot: 7251.2 },
        ],
      });
      assert.equal(fetchCalls, 0);
      assert.equal(res.ok, true);
      assert.equal(res.done, true);
      assert.equal(res.written, 0);
      assert.equal(res.points.length, 2);
      assert.deepEqual(
        res.points.map((p) => p.timeSec),
        [t1, t2],
      );
      assert.deepEqual(res.attemptedTimeSecs, [t1, t2]);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recordLiveStraddleBatch returns already-recorded DO points and fetchLiveStraddle preserves do-nbbo without Futu REST calls', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-straddle-live-'));
    const origDateNow = Date.now;
    const origFetch = globalThis.fetch;
    try {
      const fakeNowMs = etWallTimeToEpochMs('2026-12-09', 10, 15) + 30_000;
      Date.now = () => fakeNowMs;
      const curMinSec = Math.floor(fakeNowMs / 60_000) * 60;

      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      const engine = makeDummyEngine(store);
      await engine.init();

      await store.upsertStraddlePoints([
        {
          ticker: 'SPX',
          timeSec: curMinSec,
          sessionDate: '2026-12-09',
          strike: 7280,
          spot: 7279.5,
          callPrice: 28.0,
          putPrice: 28.4,
          straddle: 56.4,
          callIv: 0.365,
          putIv: 0.366,
          source: 'do-nbbo',
        },
        {
          ticker: 'SPY',
          timeSec: curMinSec,
          sessionDate: '2026-12-09',
          strike: 728,
          spot: 727.9,
          callPrice: 2.9,
          putPrice: 3.05,
          straddle: 5.95,
          callIv: 0.36,
          putIv: 0.362,
          source: 'do-flow-nbbo',
        },
        {
          ticker: 'QQQ',
          timeSec: curMinSec,
          sessionDate: '2026-12-09',
          strike: 652,
          spot: 652.1,
          callPrice: 3.85,
          putPrice: 3.72,
          straddle: 7.57,
          callIv: 0.41,
          putIv: 0.41,
          source: 'do-flow-nbbo',
        },
        {
          ticker: 'NVDA',
          timeSec: curMinSec,
          sessionDate: '2026-12-09',
          strike: 139,
          spot: 139.0,
          callPrice: 3.45,
          putPrice: 3.44,
          straddle: 6.89,
          callIv: 0.48,
          putIv: 0.48,
          source: 'do-flow-approx',
        },
      ]);

      let fetchCalls = 0;
      globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error('Unexpected Futu REST call');
      }) as typeof fetch;

      // 1st call reads D1 and returns all 3 existing DO rows
      const batch1 = await engine.recordLiveStraddleBatch({ tickers: ['SPX', 'SPY', 'QQQ'] });
      assert.equal(fetchCalls, 0);
      assert.equal(batch1.skipped, 'already-recorded');
      assert.equal(batch1.written, 0);
      assert.equal(batch1.points.length, 3);
      assert.equal(batch1.points.find((p) => p.ticker === 'SPX')?.source, 'do-nbbo');

      // 2nd call hits in-memory point cache and still returns the points
      const batch2 = await engine.recordLiveStraddleBatch({ tickers: ['SPX', 'SPY', 'QQQ'] });
      assert.equal(fetchCalls, 0);
      assert.equal(batch2.skipped, 'already-recorded');
      assert.equal(batch2.points.length, 3);

      // fetchLiveStraddle preserves DO's do-nbbo / do-flow-nbbo row without calling Futu REST
      const liveSpx = await engine.fetchLiveStraddle('SPX', 7279.5);
      assert.equal(fetchCalls, 0);
      assert.equal(liveSpx.ok, true);
      assert.equal(liveSpx.point?.source, 'do-nbbo');
      assert.equal(liveSpx.point?.straddle, 56.4);

      const liveSpy = await engine.fetchLiveStraddle('SPY', 727.9);
      assert.equal(fetchCalls, 0);
      assert.equal(liveSpy.ok, true);
      assert.equal(liveSpy.point?.source, 'do-flow-nbbo');
      assert.equal(liveSpy.point?.straddle, 5.95);

      const liveNvda = await engine.fetchLiveStraddle('NVDA', 139.0);
      assert.equal(fetchCalls, 0);
      assert.equal(liveNvda.ok, true);
      assert.equal(liveNvda.point?.source, 'do-flow-approx');
      assert.equal(liveNvda.point?.straddle, 6.89);
    } finally {
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

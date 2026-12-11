import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptSecret, hashPassword } from '../server/accountCrypto.ts';
import { MarketCollectorDO, type CollectorDoEnv } from '../server/collectorDo.ts';
import { etWallTimeToEpochMs, getEtClockSnapshot } from '../server/marketSchedule.ts';
import { SqliteHeatmapStore } from '../server/store/heatmapSqliteStore.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import type { YehangsheRestClient } from '../server/yehangsheRest.ts';
import {
  computeEffectiveHeatmapLoadedToSec,
  evaluateHeatmapCacheFreshness,
  getLiveHeatmapClockState,
  mergeHeatmapBuckets,
} from '../shared/heatmapRange.ts';
import type { HeatmapBucketRecord } from '../shared/types.ts';

function makeBucket(
  overrides: Partial<HeatmapBucketRecord> & Pick<HeatmapBucketRecord, 'timeSec'>,
): HeatmapBucketRecord {
  return {
    ticker: 'SPX',
    intervalSec: 300,
    sessionDate: '2026-12-08',
    expiration: '2026-12-08',
    dteTd: 0,
    spotUsd: 6050,
    source: 'yehangshe-5m-live',
    cells: [
      { strike: 6050, gex: 1_200_000 },
      { strike: 6000, gex: -800_000 },
    ],
    ...overrides,
  };
}

describe('shared/heatmapRange helpers', () => {
  it('computeEffectiveHeatmapLoadedToSec clamps future padding for live queries and keeps full range for history', () => {
    // Tue 2026-12-08 10:06:00 ET -> currentBucketSec = 10:05 ET
    const nowMs = etWallTimeToEpochMs('2026-12-08', 10, 6);
    const t1000 = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 0) / 1000);
    const t1005 = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 5) / 1000);
    const futureTo = t1005 + 3600;

    // Empty response: clamped to currentBucketSec - 2*300 = 09:55 ET
    assert.equal(computeEffectiveHeatmapLoadedToSec(futureTo, nowMs, null, 300), t1000 - 300);

    // Response returned 10:00 ET bucket -> clamped to 10:00 ET (NOT futureTo)
    assert.equal(computeEffectiveHeatmapLoadedToSec(futureTo, nowMs, t1000, 300), t1000);

    // Response returned 10:05 ET bucket -> clamped to 10:05 ET
    assert.equal(computeEffectiveHeatmapLoadedToSec(futureTo, nowMs, t1005, 300), t1005);

    // Historical query in the past -> retains full requested fetchTo
    const histTo = t1005 - 86_400;
    assert.equal(computeEffectiveHeatmapLoadedToSec(histTo, nowMs, histTo - 600, 300), histTo);
  });

  it('evaluateHeatmapCacheFreshness handles left expansion, RTH live slot cooldowns, syncedSlotSec, and post-close', () => {
    // Tue 2026-12-08 10:05:25 ET -> liveSlotSec = 10:05 ET
    const nowRthMs = etWallTimeToEpochMs('2026-12-08', 10, 5) + 25_000;
    const clkRth = getLiveHeatmapClockState(nowRthMs);
    assert.equal(clkRth.inLiveWindow, true);
    const t0955 = Math.floor(etWallTimeToEpochMs('2026-12-08', 9, 55) / 1000);
    const t1000 = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 0) / 1000);
    const t1005 = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 5) / 1000);
    assert.equal(clkRth.liveSlotSec, t1005);

    // Left history expansion -> fetch-full
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 1000,
        cachedToSec: t1005,
        cachedSyncedSlotSec: t1005,
        cachedFetchedAtMs: nowRthMs,
        minT: 900,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fetch-full',
    );

    // Viewing historical bars far in the past -> fresh
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t0955,
        cachedSyncedSlotSec: 0,
        cachedFetchedAtMs: nowRthMs - 120_000,
        minT: 100,
        latestBarSec: clkRth.rthOpenSec - 7200,
        nowMs: nowRthMs,
      }),
      'fresh',
    );

    // 1 slot behind (cachedToSec=10:00, liveSlotSec=10:05): 45s cooldown unless forceTail
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1000,
        cachedSyncedSlotSec: t1000,
        cachedFetchedAtMs: nowRthMs - 30_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fresh',
    );
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1000,
        cachedSyncedSlotSec: t1000,
        cachedFetchedAtMs: nowRthMs - 30_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
        forceTail: true,
      }),
      'fetch-tail',
    );
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1000,
        cachedSyncedSlotSec: t1000,
        cachedFetchedAtMs: nowRthMs - 46_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fetch-tail',
    );

    // >= 2 slots behind (cachedToSec=09:55, liveSlotSec=10:05): 20s cooldown
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t0955,
        cachedSyncedSlotSec: t0955,
        cachedFetchedAtMs: nowRthMs - 19_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fresh',
    );
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t0955,
        cachedSyncedSlotSec: t0955,
        cachedFetchedAtMs: nowRthMs - 21_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fetch-tail',
    );

    // Caught up via cachedToSec or cachedSyncedSlotSec -> fresh even if old fetchedAtMs
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1005,
        cachedSyncedSlotSec: 0,
        cachedFetchedAtMs: nowRthMs - 120_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fresh',
    );
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1000,
        cachedSyncedSlotSec: t1005,
        cachedFetchedAtMs: nowRthMs - 120_000,
        minT: 100,
        latestBarSec: t1005,
        nowMs: nowRthMs,
      }),
      'fresh',
    );

    // Post-close (18:00 ET): fetched before 16:15 ET triggers one fetch-tail; after 16:15 ET stays fresh all weekend
    const tue1614Ms = etWallTimeToEpochMs('2026-12-08', 16, 14);
    const tue1800Ms = etWallTimeToEpochMs('2026-12-08', 18, 0);
    const tue1616Ms = etWallTimeToEpochMs('2026-12-08', 16, 16);
    const t1555 = Math.floor(etWallTimeToEpochMs('2026-12-08', 15, 55) / 1000);
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1555,
        cachedSyncedSlotSec: t1555,
        cachedFetchedAtMs: tue1614Ms,
        minT: 100,
        latestBarSec: t1555,
        nowMs: tue1800Ms,
      }),
      'fetch-tail',
    );
    assert.equal(
      evaluateHeatmapCacheFreshness({
        cachedFromSec: 100,
        cachedToSec: t1555,
        cachedSyncedSlotSec: t1555,
        cachedFetchedAtMs: tue1616Ms,
        minT: 100,
        latestBarSec: t1555,
        nowMs: tue1800Ms,
      }),
      'fresh',
    );
  });

  it('mergeHeatmapBuckets deduplicates, filters by DTE, detects real changes, and isolates 60s vs 300s', () => {
    const t1 = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 0) / 1000);
    const t2 = t1 + 300;
    const b0 = makeBucket({ timeSec: t1, dteTd: 0, expiration: '2026-12-08' });
    const b1 = makeBucket({ timeSec: t1, dteTd: 1, expiration: '2026-12-09' });
    const b2 = makeBucket({ timeSec: t2, dteTd: 0, expiration: '2026-12-08' });

    // DTE='0' skips dteTd=1, detects addition of t2
    const m1 = mergeHeatmapBuckets([b0], [b0, b1, b2], '0');
    assert.equal(m1.changed, true);
    assert.equal(m1.buckets.length, 2);
    assert.equal(m1.maxTimeSec, t2);
    assert.deepEqual(
      m1.buckets.map((x) => x.timeSec),
      [t1, t2],
    );

    // Identical re-delivery reports changed=false
    const b0Clone = makeBucket({ timeSec: t1, dteTd: 0, expiration: '2026-12-08' });
    const m2 = mergeHeatmapBuckets(m1.buckets, [b0Clone], '0');
    assert.equal(m2.changed, false);
    assert.equal(m2.buckets.length, 2);

    // Modified GEX cell value reports changed=true
    const b0Updated = makeBucket({
      timeSec: t1,
      dteTd: 0,
      expiration: '2026-12-08',
      cells: [
        { strike: 6050, gex: 1_500_000 },
        { strike: 6000, gex: -800_000 },
      ],
    });
    const m3 = mergeHeatmapBuckets(m1.buckets, [b0Updated], '0');
    assert.equal(m3.changed, true);

    // DTE='012' includes dteTd=1
    const m4 = mergeHeatmapBuckets([b0], [b1], '012');
    assert.equal(m4.changed, true);
    assert.equal(m4.buckets.length, 2);

    // Never mix intervalSec=60 existing with intervalSec=300 incoming
    const b60 = makeBucket({ timeSec: t1, intervalSec: 60, dteTd: 0 });
    const mMix = mergeHeatmapBuckets([b60], [b2], '0');
    assert.equal(mMix.changed, false);
    assert.equal(mMix.buckets.length, 1);
    assert.equal(mMix.buckets[0]!.intervalSec, 60);
    assert.equal(mMix.maxTimeSec, t1);
  });
});

describe('MarketCollectorDO live heatmap polling, WS broadcast, handshake replay & opening_gex', () => {
  it('retries 0-credit 304/503 within a 5m slot, caps at 1 credit once fetched, broadcasts buckets & opening_gex, and replays on /ws handshake', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-heatmap-live-'));
    const origDateNow = Date.now;
    const origFetch = globalThis.fetch;
    const OrigResponse = globalThis.Response;
    const origWebSocketPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      // Tue 2026-12-08 10:05:20 ET (RTH) -> slotSec = 10:05 ET
      let fakeNowMs = etWallTimeToEpochMs('2026-12-08', 10, 5) + 20_000;
      Date.now = () => fakeNowMs;

      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      const heatmapStore = new SqliteHeatmapStore(join(dir, 'heatmap.db'));
      await Promise.all([marketStore.init(), heatmapStore.init()]);

      const masterSecret = 'heatmap-live-test-secret-0123456';
      await marketStore.upsertAccount({
        username: 'hm-live-user',
        passwordHash: await hashPassword('pw-hm-live-99', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-hm-live-01', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'SPY'],
          heatmapWatchlist: ['SPX', 'SPY'],
        }),
        updatedAt: fakeNowMs,
      });

      const acceptedSockets: Array<{ tags: string[]; messages: Array<Record<string, unknown>> }> =
        [];
      const makeHandshakeSocket = () => {
        const messages: Array<Record<string, unknown>> = [];
        return {
          messages,
          send(raw: string) {
            messages.push(JSON.parse(raw) as Record<string, unknown>);
          },
          close() {},
        };
      };

      (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = class {
        0 = {};
        1 = makeHandshakeSocket();
      };
      globalThis.Response = class extends OrigResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
          if (init?.status === 101) {
            return { status: 101, webSocket: init.webSocket } as unknown as Response;
          }
          super(body, init);
        }
      } as unknown as typeof Response;

      const heatmapWsMsgs: Array<Record<string, unknown>> = [];
      const mockHeatmapWs = {
        send(raw: string) {
          heatmapWsMsgs.push(JSON.parse(raw) as Record<string, unknown>);
        },
      } as unknown as WebSocket;

      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-heatmap-live-test' },
        storage: {
          async get<T = unknown>(k: string) {
            return storageMap.get(k) as T | undefined;
          },
          async put(k: string, v: unknown) {
            storageMap.set(k, v);
          },
          async setAlarm() {},
          async getAlarm() {
            return null;
          },
          async deleteAlarm() {},
        },
        acceptWebSocket(ws: WebSocket, tags?: string[]) {
          acceptedSockets.push({
            tags: tags ?? [],
            messages: (ws as unknown as { messages: Array<Record<string, unknown>> }).messages,
          });
        },
        getWebSockets(tag?: string) {
          return tag === 'heatmap' ? [mockHeatmapWs] : [];
        },
        blockConcurrencyWhile<T>(fn: () => Promise<T>) {
          const next = blockPromise.then(fn, fn);
          blockPromise = next.catch(() => undefined);
          return next;
        },
      };

      const serializeD1 = (raw: ReturnType<SqliteMarketStore['getD1Adapter']>) => {
        let queue: Promise<unknown> = Promise.resolve();
        return {
          ...raw,
          batch(stmts: Parameters<typeof raw.batch>[0]) {
            const next = queue.then(() => raw.batch(stmts));
            queue = next.catch(() => undefined);
            return next;
          },
        };
      };

      const mockStreamWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener() {},
      };
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (
          url === 'https://stream.yehangshe.com/v1/stream' ||
          url === 'https://stream.yehangshe.com/v1/flow/stream'
        ) {
          return { status: 101, webSocket: mockStreamWs, text: async () => '' } as unknown as Response;
        }
        throw new Error(`Unexpected fetch URL in heatmapLive test: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, {
        DB: serializeD1(marketStore.getD1Adapter()),
        HEATMAP_DB: serializeD1(heatmapStore.getD1Adapter()),
        ACCOUNT_SECRET: masterSecret,
      } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        pollStaggeredHeatmaps: (nowMs: number) => Promise<void>;
        pollOpeningDealerGexBatch: (
          sessionDate: string,
          nowMs: number,
          clock: ReturnType<typeof getEtClockSnapshot>,
        ) => Promise<void>;
        pollClosingDealerGexBatch: (sessionDate: string, nowMs: number) => Promise<void>;
        yehangshe: YehangsheRestClient;
        dailyStats: { heatmapCreditsUsed: number };
      };

      const callsByTicker: Record<string, number> = { SPX: 0, SPY: 0 };
      const t1005Iso = new Date(etWallTimeToEpochMs('2026-12-08', 10, 5)).toISOString();
      const t1005Sec = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 5) / 1000);

      internal.yehangshe.fetchHeatmapSnapshot = async (_apiKey, ticker) => {
        callsByTicker[ticker] = (callsByTicker[ticker] ?? 0) + 1;
        const n = callsByTicker[ticker]!;
        if (ticker === 'SPX') {
          if (n === 1) {
            return { status: 'unavailable', creditsUsed: 0, retryAfterSec: 4, etag: '"etag-old"' };
          }
          return {
            status: 'fetched',
            creditsUsed: 1,
            etag: '"etag-spx-1005"',
            generatedAt: t1005Iso,
            recvTsMs: fakeNowMs,
            sessionDate: '2026-12-08',
            spotUsd: 6055.5,
            expirations: ['2026-12-08'],
            cells: [
              { expiration: '2026-12-08', strike: 6050, gex: 2_500_000 },
              { expiration: '2026-12-08', strike: 6000, gex: -1_100_000 },
            ],
          };
        }
        // SPY returns 304 not-modified twice, then fetched on 3rd attempt
        if (n <= 2) {
          return { status: 'not-modified', creditsUsed: 0, etag: '"etag-spy-old"' };
        }
        return {
          status: 'fetched',
          creditsUsed: 1,
          etag: '"etag-spy-1005"',
          generatedAt: t1005Iso,
          recvTsMs: fakeNowMs,
          sessionDate: '2026-12-08',
          spotUsd: 605.5,
          expirations: ['2026-12-08'],
          cells: [{ expiration: '2026-12-08', strike: 605, gex: 900_000 }],
        };
      };

      // Tick 1 (10:05:20 ET): SPX=503(0u), SPY=304(0u) -> 0 broadcasts, 0 credits
      await internal.pollStaggeredHeatmaps(fakeNowMs);
      assert.equal(callsByTicker.SPX, 1);
      assert.equal(callsByTicker.SPY, 1);
      assert.equal(internal.dailyStats.heatmapCreditsUsed, 0);
      assert.equal(heatmapWsMsgs.length, 0);

      // Tick 2 (10:06:20 ET, same 5m slot): SPX fetches (1u) + broadcasts with buckets; SPY=304(0u)
      fakeNowMs += 60_000;
      await internal.pollStaggeredHeatmaps(fakeNowMs);
      assert.equal(callsByTicker.SPX, 2);
      assert.equal(callsByTicker.SPY, 2);
      assert.equal(internal.dailyStats.heatmapCreditsUsed, 1);
      assert.equal(heatmapWsMsgs.length, 1);
      assert.equal(heatmapWsMsgs[0]!.type, 'heatmap');
      assert.equal(heatmapWsMsgs[0]!.ticker, 'SPX');
      assert.equal(heatmapWsMsgs[0]!.bucketTimeSec, t1005Sec);
      const spxPayloadBuckets = heatmapWsMsgs[0]!.buckets as HeatmapBucketRecord[];
      assert.ok(Array.isArray(spxPayloadBuckets) && spxPayloadBuckets.length === 1);
      assert.equal(spxPayloadBuckets[0]!.cells.length, 2);

      // Tick 3 (10:07:20 ET, same 5m slot): SPX is NOT re-polled; SPY fetches (1u) + broadcasts
      fakeNowMs += 60_000;
      await internal.pollStaggeredHeatmaps(fakeNowMs);
      assert.equal(callsByTicker.SPX, 2, 'SPX must not re-poll once fetched in same 5m slot');
      assert.equal(callsByTicker.SPY, 3);
      assert.equal(internal.dailyStats.heatmapCreditsUsed, 2);
      assert.equal(heatmapWsMsgs.length, 2);
      assert.equal(heatmapWsMsgs[1]!.ticker, 'SPY');

      // Tick 4 (10:08:20 ET, same 5m slot): neither SPX nor SPY re-polls
      fakeNowMs += 60_000;
      await internal.pollStaggeredHeatmaps(fakeNowMs);
      assert.equal(callsByTicker.SPX, 2);
      assert.equal(callsByTicker.SPY, 3);
      assert.equal(internal.dailyStats.heatmapCreditsUsed, 2);

      // Browser /ws?channels=ticks,heatmap,status handshake replays latest cached SPX & SPY heatmap buckets
      (doInst as unknown as { startInMemoryIntervals: () => void }).startInMemoryIntervals = () => {};
      const wsRes = await doInst.fetch(
        new Request('https://collector/ws?channels=ticks,heatmap,status', {
          headers: { Upgrade: 'websocket' },
        }),
      );
      assert.equal(wsRes.status, 101);
      assert.equal(acceptedSockets.length, 1);
      assert.ok(acceptedSockets[0]!.tags.includes('heatmap'));
      const replayedHeatmaps = acceptedSockets[0]!.messages.filter((m) => m.type === 'heatmap');
      assert.equal(replayedHeatmaps.length, 2);
      assert.deepEqual(
        replayedHeatmaps.map((m) => m.ticker).sort(),
        ['SPX', 'SPY'],
      );
      for (const rm of replayedHeatmaps) {
        assert.ok(Array.isArray(rm.buckets) && (rm.buckets as unknown[]).length > 0);
      }
      await new Promise((r) => setTimeout(r, 20));

      // Opening & Closing GEX saves broadcast { type: 'opening_gex', record } on 'heatmap' channel
      internal.yehangshe.fetchDealerGexLive = async (_apiKey, ticker) => ({
        status: 'fetched',
        creditsUsed: 1,
        sessionDate: '2026-12-08',
        snapshotAt: fakeNowMs > etWallTimeToEpochMs('2026-12-08', 15, 0)
          ? '2026-12-08T21:00:10Z'
          : '2026-12-08T14:31:15Z',
        snapshotTimeEt: fakeNowMs > etWallTimeToEpochMs('2026-12-08', 15, 0) ? '16:00:10' : '09:31:15',
        totalGexUsd: ticker === 'SPX' ? 2_100_000_000 : 400_000_000,
        spotUsd: ticker === 'SPX' ? 6058 : 605.8,
        gammaFlipUsd: ticker === 'SPX' ? 6030 : 603,
        kingStrikeUsd: ticker === 'SPX' ? 6060 : 606,
        callWallStrikeUsd: ticker === 'SPX' ? 6100 : 610,
        putWallStrikeUsd: ticker === 'SPX' ? 6000 : 600,
        regime: 'POS_GAMMA',
        state: 'fresh',
      });

      const t0931 = etWallTimeToEpochMs('2026-12-08', 9, 31) + 15_000;
      fakeNowMs = t0931;
      await internal.pollOpeningDealerGexBatch('2026-12-08', t0931, getEtClockSnapshot(t0931));

      const openMsgs = heatmapWsMsgs.filter((m) => m.type === 'opening_gex');
      assert.equal(openMsgs.length, 2);
      assert.equal((openMsgs[0]!.record as { totalGexUsd: number }).totalGexUsd > 0, true);

      const t1601 = etWallTimeToEpochMs('2026-12-08', 16, 1);
      fakeNowMs = t1601;
      await internal.pollClosingDealerGexBatch('2026-12-08', t1601);

      const allGexMsgs = heatmapWsMsgs.filter((m) => m.type === 'opening_gex');
      assert.equal(allGexMsgs.length, 4);
      const spxCloseMsg = [...allGexMsgs]
        .reverse()
        .find((m) => (m.record as { ticker: string }).ticker === 'SPX');
      assert.equal(
        (spxCloseMsg!.record as { closeTotalGexUsd: number | null }).closeTotalGexUsd,
        2_100_000_000,
      );
    } finally {
      for (const inst of doInstances) {
        (inst as unknown as { startInMemoryIntervals: () => void }).startInMemoryIntervals = () => {};
        inst.stopInMemoryIntervals();
      }
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      globalThis.Response = OrigResponse;
      if (origWebSocketPair === undefined) {
        delete (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
      } else {
        (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = origWebSocketPair;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

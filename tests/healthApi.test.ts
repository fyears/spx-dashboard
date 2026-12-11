import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from '../server/accountCrypto.ts';
import {
  COLLECTOR_DAILY_STATS_HISTORY_KV_KEY,
  MarketCollectorDO,
  type CollectorDoEnv,
} from '../server/collectorDo.ts';
import { D1_ARCHIVE_STATE_KV_KEY } from '../server/d1ArchiveExporter.ts';
import { buildHealthOverview, handleHealthOverviewRequest } from '../server/healthApi.ts';
import {
  buildD1ArchiveKey,
  writeArchiveBatch,
  type R2BucketLike,
  type R2ObjectBodyLike,
  type R2ObjectHeadLike,
} from '../server/r2Archive.ts';
import { R2_RAW_COMPACTION_STATE_KV_KEY } from '../server/r2Compactor.ts';
import { R2_RECONCILE_STATE_KV_KEY } from '../server/r2Rehydrator.ts';
import { handleSiteAuthGate } from '../server/siteAuth.ts';
import { SqliteHeatmapStore } from '../server/store/heatmapSqliteStore.ts';
import { createSqliteD1Adapter } from '../server/store/sqliteD1Adapter.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { SqliteVisitStore } from '../server/store/visitsSqliteStore.ts';
import { recordVisitNonBlocking } from '../server/visitsApi.ts';
import type { CollectorStatusResponse, VisitAction } from '../shared/types.ts';

function createMemoryR2Bucket() {
  const stored = new Map<
    string,
    {
      bytes: Uint8Array;
      uploaded: Date;
      httpMetadata?: { contentType?: string; contentEncoding?: string };
      customMetadata: Record<string, string>;
    }
  >();
  const bucket: R2BucketLike = {
    async put(key, value, options) {
      const u8 =
        typeof value === 'string'
          ? new TextEncoder().encode(value)
          : value instanceof Uint8Array
            ? new Uint8Array(value)
            : new Uint8Array(value);
      const uploaded = new Date();
      stored.set(key, {
        bytes: u8,
        uploaded,
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata ?? {},
      });
      return { key, size: u8.byteLength, uploaded, customMetadata: options?.customMetadata };
    },
    async get(key) {
      const hit = stored.get(key);
      if (!hit) return null;
      const out: R2ObjectBodyLike = {
        key,
        size: hit.bytes.byteLength,
        uploaded: hit.uploaded,
        customMetadata: hit.customMetadata,
        async arrayBuffer() {
          return hit.bytes.slice().buffer;
        },
      };
      return out;
    },
    async head(key) {
      const hit = stored.get(key);
      if (!hit) return null;
      const out: R2ObjectHeadLike = {
        key,
        size: hit.bytes.byteLength,
        uploaded: hit.uploaded,
        httpMetadata: hit.httpMetadata,
        customMetadata: hit.customMetadata,
      };
      return out;
    },
    async list(opts) {
      const prefix = opts?.prefix ?? '';
      const keys = Array.from(stored.keys())
        .filter((k) => !prefix || k.startsWith(prefix))
        .sort();
      const limit = Math.max(1, opts?.limit ?? 1000);
      const start = opts?.cursor ? keys.findIndex((k) => k > opts.cursor!) : 0;
      const begin = start < 0 ? 0 : start;
      const slice = keys.slice(begin, begin + limit);
      const truncated = begin + limit < keys.length;
      return {
        objects: slice.map((k) => {
          const hit = stored.get(k)!;
          return {
            key: k,
            size: hit.bytes.byteLength,
            uploaded: hit.uploaded,
            ...(opts?.include?.includes('customMetadata')
              ? { customMetadata: hit.customMetadata }
              : {}),
          };
        }),
        truncated,
        cursor: truncated ? slice[slice.length - 1] : undefined,
      };
    },
    async delete(keys) {
      const arr = Array.isArray(keys) ? keys : [keys];
      for (const k of arr) stored.delete(k);
    },
  };
  return { bucket, stored };
}

describe('/health subpage auth gate & healthApi backend', () => {
  it('enforces login on /health & /api/health/overview and logs visit_health', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-health-auth-'));
    try {
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      const visitStore = new SqliteVisitStore(join(dir, 'visits.db'));
      await Promise.all([marketStore.init(), visitStore.init()]);

      const pw = 'HealthGatePass-2026!';
      await marketStore.upsertAccount({
        username: 'healthviewer',
        passwordHash: await hashPassword(pw, 10_000),
        yehangsheKeyEnc: null,
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: null,
        updatedAt: Date.now(),
      });

      const pending: Array<Promise<unknown>> = [];
      const recordVisit = (req: Request, action: VisitAction, username?: string | null) =>
        recordVisitNonBlocking(
          visitStore,
          req,
          action,
          (p) => pending.push(p),
          '198.51.100.77',
          username,
        );

      const gateOpts = {
        sessionSecret: 'health-auth-secret-test',
        accountStore: marketStore,
        rateLimitStore: visitStore,
        failClosedIfUnset: true,
        failDelayMs: 0,
        recordVisit,
      };

      // 1. Unauthenticated /health -> 401 login HTML & logs visit_health
      const anonPage = await handleSiteAuthGate(
        new Request('https://example.com/health', { headers: { 'User-Agent': 'TestBrowser/1.0' } }),
        gateOpts,
      );
      assert.ok(anonPage.response);
      assert.equal(anonPage.response.status, 401);
      assert.match(anonPage.response.headers.get('content-type') ?? '', /text\/html/i);

      // 2. Unauthenticated /api/health/overview -> 401 JSON + X-Site-Auth-Required: 1
      const anonApi = await handleSiteAuthGate(
        new Request('https://example.com/api/health/overview', {
          headers: { 'User-Agent': 'TestBrowser/1.0' },
        }),
        gateOpts,
      );
      assert.ok(anonApi.response);
      assert.equal(anonApi.response.status, 401);
      assert.equal(anonApi.response.headers.get('X-Site-Auth-Required'), '1');

      // 3. Login -> authenticated /health & /api/health/overview pass
      const loginRes = await handleSiteAuthGate(
        new Request('https://example.com/api/auth/login', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'User-Agent': 'TestBrowser/1.0' },
          body: JSON.stringify({ username: 'healthviewer', password: pw }),
        }),
        gateOpts,
      );
      assert.ok(loginRes.response);
      assert.equal(loginRes.response.status, 200);
      const cookie = (loginRes.response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
      assert.ok(cookie.startsWith('spx_site_auth='));

      const authedHealthReq = new Request('https://example.com/health', {
        headers: { Cookie: cookie, 'User-Agent': 'TestBrowser/1.0' },
      });
      const authedGate = await handleSiteAuthGate(authedHealthReq, gateOpts);
      assert.equal(authedGate.response, null);
      assert.equal(authedGate.username, 'healthviewer');
      recordVisit(authedHealthReq, 'visit_health', authedGate.username);

      await Promise.all(pending);
      const vStats = await visitStore.getStats({ rangeDays: 1, tzOffsetMin: 480 });
      assert.ok(
        vStats.byUserAction.some(
          (ua) => ua.username === 'healthviewer' && ua.action === 'visit_health',
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-jumps after-hours/closed to latest active date, stays live in RTH, and aggregates D1/R2/Credits/Gaps on historical dates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-health-overview-'));
    try {
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      const heatmapStore = new SqliteHeatmapStore(join(dir, 'heatmap.db'));
      await Promise.all([marketStore.init(), heatmapStore.init()]);

      const db = marketStore.getD1Adapter();
      const hmDb = heatmapStore.getD1Adapter();
      const { bucket } = createMemoryR2Bucket();

      // Seed 2026-12-04 (Friday) bars, skewbot (120s gap), straddle, mappings, key levels, heatmap & opening/closing GEX
      const friBarT0 = Math.floor(Date.UTC(2026, 11, 4, 15, 0, 0) / 1000); // 10:00 ET
      await marketStore.upsertBars(
        'US..SPX',
        1,
        [
          { time: friBarT0, open: 6050, high: 6052, low: 6049, close: 6051, volume: 1000 },
          { time: friBarT0 + 60, open: 6051, high: 6054, low: 6050, close: 6053, volume: 1200 },
        ],
        'futu-cur-1m',
      );
      await marketStore.upsertBars(
        'US.SPY',
        1,
        [{ time: friBarT0, open: 604, high: 604.5, low: 603.8, close: 604.2, volume: 50000 }],
        'yehangshe-ws-1m',
      );
      await marketStore.upsertSkewbotPoints([
        {
          sessionDate: '2026-12-04',
          frontExpiry: '2026-12-04',
          timeSec: friBarT0,
          spot: 6051,
          payloadJson: JSON.stringify({
            spot: 6051,
            netGexUsd: 2_000_000_000,
            tilt: { callDealer: -0.05, putDealer: -0.25, callPaper: -0.04, putPaper: -0.22 },
            flow: { tradeCount: 55 },
            liquidity: { otmCalls: 0.15, otmPuts: 0.16, itmCalls: 0.12, itmPuts: 0.14 },
            curveSnapshot: { rows: [] },
          }),
        },
        {
          sessionDate: '2026-12-04',
          frontExpiry: '2026-12-04',
          timeSec: friBarT0 + 120,
          spot: 6053,
          payloadJson: JSON.stringify({
            spot: 6053,
            netGexUsd: 2_100_000_000,
            tilt: { callDealer: -0.06, putDealer: -0.24, callPaper: null, putPaper: null },
            flow: { tradeCount: 0 },
          }),
        },
      ]);
      await marketStore.upsertStraddlePoints([
        {
          ticker: 'SPX',
          timeSec: friBarT0,
          sessionDate: '2026-12-04',
          strike: 6050,
          spot: 6051,
          callPrice: 12.1,
          putPrice: 11.4,
          straddle: 23.5,
          callIv: 0.18,
          putIv: 0.19,
          source: 'do-nbbo',
        },
      ]);
      await marketStore.upsertDailyMapping('US..SPX', {
        date: '2026-12-04',
        basis: 9.25,
        ratio: 10.0145,
        basisSource: 'live-aligned',
        ratioSource: 'live-aligned',
      });
      await marketStore.saveKeyLevels(
        'US..SPX',
        [
          {
            symbol: 'US..SPX',
            tradeDate: '2026-12-04',
            price: 6050,
            role: 'Pivot',
            strength: 'Strong',
            direction: 'neutral',
            kind: 'balance',
          },
        ],
        'replace',
      );
      await heatmapStore.upsertBuckets([
        {
          ticker: 'SPX',
          intervalSec: 300,
          timeSec: friBarT0,
          sessionDate: '2026-12-04',
          expiration: '2026-12-04',
          dteTd: 0,
          spotUsd: 6051,
          source: 'yehangshe-5m-live',
          cells: [{ strike: 6050, gex: 1000 }],
        },
        {
          ticker: 'SPX',
          intervalSec: 300,
          timeSec: friBarT0 + 300,
          sessionDate: '2026-12-04',
          expiration: '2026-12-04',
          dteTd: 0,
          spotUsd: 6052,
          source: 'yehangshe-5m-live',
          cells: [{ strike: 6050, gex: 1100 }],
        },
        {
          ticker: 'SPY',
          intervalSec: 300,
          timeSec: friBarT0,
          sessionDate: '2026-12-04',
          expiration: '2026-12-04',
          dteTd: 0,
          spotUsd: 604.2,
          source: 'yehangshe-5m-live',
          cells: [{ strike: 604, gex: 500 }],
        },
      ]);
      await heatmapStore.upsertOpeningDealerGex([
        {
          ticker: 'SPX',
          sessionDate: '2026-12-04',
          snapshotAt: '2026-12-04T14:31:00Z',
          snapshotTimeEt: '09:31:00',
          totalGexUsd: 2_000_000_000,
          spotUsd: 6050,
          gammaFlipUsd: 6020,
          kingStrikeUsd: 6050,
          callWallStrikeUsd: 6100,
          putWallStrikeUsd: 6000,
          regime: 'POS_GAMMA',
          source: 'yehangshe-1m',
          closeSnapshotAt: '2026-12-04T21:00:00Z',
          closeSnapshotTimeEt: '16:00:00',
          closeTotalGexUsd: 1_500_000_000,
          closeSpotUsd: 6060,
          closeRegime: 'POS_GAMMA',
          closeSource: 'yehangshe-live',
        },
        {
          ticker: 'SPY',
          sessionDate: '2026-12-04',
          snapshotAt: '2026-12-04T14:31:00Z',
          snapshotTimeEt: '09:31:00',
          totalGexUsd: 350_000_000,
          spotUsd: 604,
          gammaFlipUsd: 601,
          kingStrikeUsd: 605,
          callWallStrikeUsd: 610,
          putWallStrikeUsd: 600,
          regime: 'POS_GAMMA',
          source: 'yehangshe-live',
          closeSnapshotAt: null,
          closeSnapshotTimeEt: null,
          closeTotalGexUsd: null,
          closeSpotUsd: null,
          closeRegime: null,
          closeSource: null,
        },
      ]);

      // Seed KV states (watermarks, compaction, reconcile mismatch, DO daily history)
      await marketStore.setKv(
        D1_ARCHIVE_STATE_KV_KEY,
        JSON.stringify({
          version: 2,
          lastHourlyCronSlot: '2026-12-04T21',
          lastRunAtMs: Date.UTC(2026, 11, 4, 21, 15, 0),
          fullRunActive: false,
          lastEodFinalizedDate: '2026-12-04',
          streams: {
            bars_1m: {
              watermarkMs: Date.UTC(2026, 11, 4, 21, 0, 0),
              resumeCursor: null,
              lastExportAtMs: Date.UTC(2026, 11, 4, 21, 15, 0),
              lastPartitionsWritten: 2,
              lastRowsWritten: 3,
              deferredPartitions: [],
            },
          },
        }),
      );
      await marketStore.setKv(
        R2_RAW_COMPACTION_STATE_KV_KEY,
        JSON.stringify({
          version: 2,
          lastRunAtMs: Date.UTC(2026, 11, 4, 21, 30, 0),
          lastHourlyCronSlot: '2026-12-04T21',
          lastEodFinalizedDate: '2026-12-04',
          pendingBacklog: false,
          partitions: {
            'nbbo|SPX|2026-12-04|10': {
              sourceDigest: '1:500:nbbo/SPX/2026-12-04/10/a.ndjson.gz',
              compactedAtMs: Date.UTC(2026, 11, 4, 16, 15, 0),
              rows: 100,
              sha256: 'abc',
              finalized: true,
              key: 'curated/nbbo/SPX/2026-12-04/10/nbbo-SPX-20261204T10.ndjson.gz',
            },
          },
        }),
      );
      await marketStore.setKv(
        R2_RECONCILE_STATE_KV_KEY,
        JSON.stringify({
          ok: false,
          checkedAtMs: Date.UTC(2026, 11, 4, 21, 15, 0),
          etDate: '2026-12-04',
          totalD1Partitions: 5,
          totalR2Objects: 5,
          matchedPartitions: 4,
          mismatchedPartitions: 1,
          missingInR2: 0,
          extraInR2: 0,
          unfinalizedHistorical: 0,
          missingSha256: 0,
          byStream: {
            bars_1m: {
              stream: 'bars_1m',
              d1Partitions: 2,
              r2Objects: 2,
              matchedPartitions: 2,
              mismatchedPartitions: 0,
              missingInR2: 0,
              extraInR2: 0,
              unfinalizedHistorical: 0,
              missingSha256: 0,
            },
          },
        }),
      );
      await marketStore.setKv(
        COLLECTOR_DAILY_STATS_HISTORY_KV_KEY,
        JSON.stringify({
          '2026-12-04': {
            date: '2026-12-04',
            activeSec: 23400,
            estEgressBytes: 120_000_000,
            flowEgressBytes: 45_000_000,
            d1RowsWritten: 18000,
            r2Puts: 650,
            r2BytesWritten: 4_500_000,
            nbboRowsArchived: 12000,
            flowRowsArchived: 25000,
            tickRowsArchived: 15000,
            futuBarsWritten: 420,
            heatmapCreditsUsed: 18,
            r2DroppedEntries: 0,
            capTrippedReason: null,
            updatedAtMs: Date.UTC(2026, 11, 4, 21, 5, 0),
          },
        }),
      );

      // Seed 125 raw AAPL flow shards in 10 ET hour (>120 warn threshold) + SPX bars_1m object
      const tFlow = Date.UTC(2026, 11, 4, 15, 10, 0);
      for (let i = 0; i < 125; i++) {
        await writeArchiveBatch(
          bucket,
          'flow',
          [{ ticker: 'AAPL', eventTsMs: tFlow + i, recvTsMs: tFlow + i, line: JSON.stringify({ aggregate_id: `f-${i}` }) }],
          tFlow + i,
          'AAPL',
        );
      }
      await bucket.put(
        buildD1ArchiveKey('bars_1m', 'SPX', '2026-12-04'),
        new Uint8Array([31, 139, 8, 0, 1, 2, 3]),
        { customMetadata: { count: '2', finalized: 'true', sha256: 'deadbeef' } },
      );

      // 1) Closed Sunday 2026-12-06 -> auto-jumps to 2026-12-04
      const sundayRes = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'node',
          viewerUsername: 'tester',
        },
        { nowMs: Date.UTC(2026, 11, 6, 18, 0, 0), includeR2Scan: true },
      );
      assert.equal(sundayRes.autoJumped, true);
      assert.equal(sundayRes.viewMode, 'after-hours-latest');
      assert.equal(sundayRes.isLiveSession, false);
      assert.equal(sundayRes.selectedDate, '2026-12-04');
      assert.equal(sundayRes.latestActiveDate, '2026-12-04');
      assert.ok(sundayRes.storage.dbSizeBytes && sundayRes.storage.dbSizeBytes > 0);
      assert.ok(sundayRes.storage.heatmapDbSizeBytes && sundayRes.storage.heatmapDbSizeBytes > 0);
      assert.equal(sundayRes.skewbot.maxGapSec, 120);
      assert.equal(sundayRes.skewbot.gapsOver30sCount, 1);
      assert.equal(sundayRes.skewbot.paperPoints, 1);
      assert.equal(sundayRes.skewbot.flowPoints, 1);
      assert.equal(sundayRes.credits.estimatedHeatmapCredits, 3);
      assert.equal(sundayRes.credits.estimatedOpeningGexCredits, 11);
      assert.equal(sundayRes.credits.estimatedClosingGexCredits, 1);
      assert.equal(sundayRes.credits.estimatedTotalCredits, 15);
      assert.equal(sundayRes.credits.doRecordedCredits, 18);
      assert.equal(sundayRes.storage.selectedDateRawShards, 125);

      const aaplFlow = sundayRes.r2Streams.find((r) => r.stream === 'flow' && r.ticker === 'AAPL');
      assert.ok(aaplFlow);
      assert.equal(aaplFlow.rawShards, 125);
      assert.equal(aaplFlow.maxShardsInSingleHour, 125);

      const r2CompCheck = sundayRes.checks.find((c) => c.id === 'r2_compaction');
      assert.equal(r2CompCheck?.status, 'warn');
      const recCheck = sundayRes.checks.find((c) => c.id === 'd1_r2_reconcile');
      assert.equal(recCheck?.status, 'warn');
      const spxWm = sundayRes.d1Watermarks.find((w) => w.stream === 'bars_1m');
      assert.equal(spxWm?.selectedDateRows, 2);
      assert.equal(spxWm?.selectedDateFinalized, true);

      // 2) Add Monday 2026-12-07 RTH data -> RTH keeps live, After-Hours (17:00 ET) auto-jumps to 2026-12-07
      const monT0 = Math.floor(Date.UTC(2026, 11, 7, 15, 0, 0) / 1000);
      await marketStore.upsertBars(
        'US..SPX',
        1,
        [{ time: monT0, open: 6070, high: 6072, low: 6069, close: 6071, volume: 900 }],
        'futu-cur-1m',
      );
      const monRth = await buildHealthOverview(
        { db, heatmapDb: hmDb, bucket, runtimeLabel: 'worker', viewerUsername: 'tester' },
        { nowMs: Date.UTC(2026, 11, 7, 15, 30, 0) }, // 10:30 ET
      );
      assert.equal(monRth.isLiveSession, true);
      assert.equal(monRth.viewMode, 'live');
      assert.equal(monRth.autoJumped, false);
      assert.equal(monRth.selectedDate, '2026-12-07');

      const monAfter = await buildHealthOverview(
        { db, heatmapDb: hmDb, bucket, runtimeLabel: 'worker', viewerUsername: 'tester' },
        { nowMs: Date.UTC(2026, 11, 7, 22, 0, 0) }, // 17:00 ET
      );
      assert.equal(monAfter.isLiveSession, false);
      assert.equal(monAfter.viewMode, 'after-hours-latest');
      assert.equal(monAfter.autoJumped, true);
      assert.equal(monAfter.selectedDate, '2026-12-07');

      // Explicit historical query on 2026-12-04 during RTH stays pinned on 2026-12-04
      const httpRes = await handleHealthOverviewRequest(
        new URL('https://example.com/api/health/overview?date=2026-12-04'),
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          nowMs: Date.UTC(2026, 11, 7, 15, 30, 0),
        },
      );
      assert.equal(httpRes.status, 200);
      const httpBody = (await httpRes.json()) as {
        viewMode: string;
        selectedDate: string;
        autoJumped: boolean;
      };
      assert.equal(httpBody.viewMode, 'historical');
      assert.equal(httpBody.selectedDate, '2026-12-04');
      assert.equal(httpBody.autoJumped, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('persists DO flowEgressBytes and collector_daily_stats_history_v1 into kv_store on flush/sleep', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-history-'));
    const sqlite = new DatabaseSync(join(dir, 'do.db'));
    // Minimal inline adapter via sqliteD1Adapter
    const d1 = createSqliteD1Adapter(sqlite);
    const storageMap = new Map<string, unknown>();
    let blockPromise: Promise<unknown> = Promise.resolve();
    const ctx = {
      id: { toString: () => 'do-history-test' },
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
      acceptWebSocket() {},
      getWebSockets() {
        return [];
      },
      blockConcurrencyWhile<T>(fn: () => Promise<T>) {
        const next = blockPromise.then(fn, fn);
        blockPromise = next.catch(() => undefined);
        return next;
      },
    };

    try {
      const doInst = new MarketCollectorDO(ctx, {
        DB: d1,
        ACCOUNT_SECRET: 'do-hist-secret',
      } as CollectorDoEnv);
      await blockPromise;

      const internal = doInst as unknown as {
        flowEgressBytes: number;
        dailyStats: {
          date: string;
          flowEgressBytes: number;
          heatmapCreditsUsed: number;
          d1RowsWritten: number;
        };
        enterSleepMode: (nowMs: number, etDate: string) => Promise<void>;
      };
      internal.flowEgressBytes = 42_000;
      internal.dailyStats.flowEgressBytes = 42_000;
      internal.dailyStats.heatmapCreditsUsed = 27;
      internal.dailyStats.d1RowsWritten = 1234;

      const statusRes = await doInst.fetch(new Request('https://collector/internal/status'));
      const status = (await statusRes.json()) as CollectorStatusResponse;
      assert.equal(status.dailyStats.flowEgressBytes, 42_000);
      assert.equal(status.dailyStats.heatmapCreditsUsed, 27);

      const sleepAtMs = Date.UTC(2026, 11, 7, 22, 0, 0);
      await internal.enterSleepMode(sleepAtMs, internal.dailyStats.date);

      const row = await d1
        .prepare('SELECT value FROM kv_store WHERE key = ? LIMIT 1')
        .bind(COLLECTOR_DAILY_STATS_HISTORY_KV_KEY)
        .first<{ value: string }>();
      assert.ok(row?.value);
      const parsed = JSON.parse(row.value) as Record<
        string,
        { heatmapCreditsUsed: number; flowEgressBytes: number; d1RowsWritten: number }
      >;
      assert.equal(parsed[internal.dailyStats.date]?.heatmapCreditsUsed, 27);
      assert.equal(parsed[internal.dailyStats.date]?.flowEgressBytes, 42_000);
      assert.equal(parsed[internal.dailyStats.date]?.d1RowsWritten, 1234);
    } finally {
      sqlite.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('evaluates ws_streams across GTH Morning, Pre-market Flow, and Curb while keeping after-hours auto-jump', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-health-ext-'));
    const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
    const hmStore = new SqliteHeatmapStore(join(dir, 'hm.db'));
    await marketStore.init();
    await hmStore.init();

    const db = marketStore.getD1Adapter();
    const hmDb = hmStore.getD1Adapter();
    const { bucket } = createMemoryR2Bucket();

    const makeCollectorStatus = (
      overrides: Partial<CollectorStatusResponse>,
    ): CollectorStatusResponse => ({
      runtime: 'worker-do',
      mode: 'active',
      marketWindow: 'OVERNIGHT',
      etDate: '2026-12-08',
      etTime: '03:00:00',
      hasApiKey: true,
      hasFutuOAuth: true,
      futuTransport: 'ws-cloud',
      streamWsState: 'connected',
      streamWsDetail: 'Connected',
      flowWsState: 'sleeping',
      flowWsDetail: 'Outside flow window',
      futuWsState: 'connected',
      futuWsDetail: 'Connected',
      subscribedContractsCount: 28,
      subscribedCenterStrike: 6050,
      frontExpiry: '2026-12-08',
      latestSpot: 6050,
      lastEventTsMs: Date.UTC(2026, 11, 8, 8, 0, 0),
      lastRecvTsMs: Date.UTC(2026, 11, 8, 8, 0, 0),
      lastBiTemporalLagMs: 120,
      futuReconnectAttempt: 0,
      spotWatchlist: ['SPX', 'SPY', 'QQQ'],
      heatmapWatchlist: ['SPX'],
      buffered: { nbbo: 0, flow: 0, ticks: 0, heatmap: 0, skewbot: 0 },
      lastFlushAtMs: null,
      nextAlarmMs: null,
      forceWakeUntilMs: null,
      dailyStats: {
        date: '2026-12-08',
        activeSec: 120,
        estEgressBytes: 1024,
        estEgressLimitBytes: 0,
        flowEgressBytes: 0,
        d1RowsWritten: 10,
        d1RowsLimit: 2_000_000,
        r2Puts: 1,
        r2PutsLimit: 40_000,
        r2BytesWritten: 512,
        nbboRowsArchived: 50,
        flowRowsArchived: 0,
        tickRowsArchived: 0,
        futuBarsWritten: 5,
        heatmapCreditsUsed: 0,
        r2DroppedEntries: 0,
        capTrippedReason: null,
      },
      ...overrides,
    });

    try {
      // Seed Tuesday 2026-12-08 activity
      await marketStore.upsertBars(
        'US..SPX',
        1,
        [{ time: Math.floor(Date.UTC(2026, 11, 8, 8, 0, 0) / 1000), open: 6050, high: 6051, low: 6049, close: 6050, volume: 0 }],
        'yehangshe-ws-1m',
      );

      // 1. GTH Morning (03:00 ET): expects streamWs + FutuWS connected, flowWs sleeping -> status 'ok'
      const gthOverview = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          collectorStatus: makeCollectorStatus({}),
        },
        { nowMs: Date.UTC(2026, 11, 8, 8, 0, 0) }, // 03:00 EST
      );
      assert.equal(gthOverview.viewMode, 'live');
      assert.equal(gthOverview.checks.find((c) => c.id === 'ws_streams')?.status, 'ok');

      // 2. Pre-market Flow (07:45 ET): expects streamWs + flowWs connected (Futu sleeping)
      const preFlowMissing = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          collectorStatus: makeCollectorStatus({
            marketWindow: 'EXTENDED',
            etTime: '07:45:00',
            flowWsState: 'disconnected',
            futuWsState: 'sleeping',
          }),
        },
        { nowMs: Date.UTC(2026, 11, 8, 12, 45, 0) }, // 07:45 EST
      );
      assert.equal(preFlowMissing.viewMode, 'live');
      const flowErr = preFlowMissing.checks.find((c) => c.id === 'ws_streams');
      assert.equal(flowErr?.status, 'error');
      assert.match(flowErr?.summary ?? '', /\/v1\/flow=disconnected/);

      const preFlowOk = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          collectorStatus: makeCollectorStatus({
            marketWindow: 'EXTENDED',
            etTime: '07:45:00',
            flowWsState: 'connected',
            futuWsState: 'sleeping',
          }),
        },
        { nowMs: Date.UTC(2026, 11, 8, 12, 45, 0) }, // 07:45 EST
      );
      assert.equal(preFlowOk.checks.find((c) => c.id === 'ws_streams')?.status, 'ok');

      // 2b. RTH (10:30 ET) with Futu OAuth authorized: requires FutuWS connected too
      const rthMissingFutu = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          collectorStatus: makeCollectorStatus({
            marketWindow: 'RTH',
            etTime: '10:30:00',
            flowWsState: 'connected',
            futuWsState: 'disconnected',
          }),
        },
        { nowMs: Date.UTC(2026, 11, 8, 15, 30, 0) }, // 10:30 EST
      );
      assert.equal(rthMissingFutu.viewMode, 'live');
      const rthFutuErr = rthMissingFutu.checks.find((c) => c.id === 'ws_streams');
      assert.equal(rthFutuErr?.status, 'error');
      assert.match(rthFutuErr?.summary ?? '', /FutuWS=disconnected/);

      const rthAllOk = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          collectorStatus: makeCollectorStatus({
            marketWindow: 'RTH',
            etTime: '10:30:00',
            flowWsState: 'connected',
            futuWsState: 'connected',
          }),
        },
        { nowMs: Date.UTC(2026, 11, 8, 15, 30, 0) }, // 10:30 EST
      );
      assert.equal(rthAllOk.checks.find((c) => c.id === 'ws_streams')?.status, 'ok');

      // 3. Cboe Curb (16:20 ET): auto-jumps to after-hours-latest; ws_streams becomes idle
      const curbOverview = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          collectorStatus: makeCollectorStatus({
            marketWindow: 'EXTENDED',
            etTime: '16:20:00',
            flowWsState: 'connected',
            futuWsState: 'sleeping',
          }),
        },
        { nowMs: Date.UTC(2026, 11, 8, 21, 20, 0) }, // 16:20 EST
      );
      assert.equal(curbOverview.viewMode, 'after-hours-latest');
      assert.equal(curbOverview.autoJumped, true);
      assert.equal(curbOverview.checks.find((c) => c.id === 'ws_streams')?.status, 'idle');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores Cboe scheduled breaks in Skewbot/HIRO gaps, accepts live-session reconcile drift as ok, avoids false GEX warn on non-0DTE stocks, and includes Check #9 HIRO', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-health-p2-'));
    try {
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      const hmStore = new SqliteHeatmapStore(join(dir, 'hm.db'));
      await Promise.all([marketStore.init(), hmStore.init()]);

      const db = marketStore.getD1Adapter();
      const hmDb = hmStore.getD1Adapter();
      const { bucket } = createMemoryR2Bucket();

      // Seed 2026-12-08 (Tuesday):
      // - Skewbot points across GTH->RTH break (09:24:58 -> 09:30:08 ET = 310s) + normal 5s ticks
      // - HIRO points in RTH (09:30:03 -> 09:30:08)
      // - Heatmap for SPX, SPY, QQQ, AAPL; Opening GEX only for SPX, SPY, QQQ (1u yehangshe-1m-live)
      const gthLastSec = Math.floor(Date.UTC(2026, 11, 8, 14, 24, 58) / 1000); // 09:24:58 EST
      const rthFirstSec = Math.floor(Date.UTC(2026, 11, 8, 14, 30, 8) / 1000); // 09:30:08 EST
      const rthMinSec = Math.floor(Date.UTC(2026, 11, 8, 14, 35, 0) / 1000); // 09:35:00 EST

      await marketStore.upsertBars(
        'US..SPX',
        1,
        [{ time: rthMinSec, open: 6050, high: 6052, low: 6049, close: 6051, volume: 1000 }],
        'futu-cur-1m',
      );
      await marketStore.upsertSkewbotPoints([
        {
          sessionDate: '2026-12-08',
          frontExpiry: '2026-12-08',
          timeSec: gthLastSec,
          spot: 6048,
          payloadJson: JSON.stringify({ spot: 6048, tilt: { callDealer: -0.1, putDealer: -0.2 } }),
        },
        {
          sessionDate: '2026-12-08',
          frontExpiry: '2026-12-08',
          timeSec: rthFirstSec,
          spot: 6050,
          payloadJson: JSON.stringify({ spot: 6050, tilt: { callDealer: -0.1, putDealer: -0.2 } }),
        },
        {
          sessionDate: '2026-12-08',
          frontExpiry: '2026-12-08',
          timeSec: rthFirstSec + 5,
          spot: 6050.5,
          payloadJson: JSON.stringify({ spot: 6050.5, tilt: { callDealer: -0.1, putDealer: -0.2 } }),
        },
      ]);
      await marketStore.upsertHiroPoints([
        {
          ticker: 'SPX',
          sessionDate: '2026-12-08',
          timeSec: rthFirstSec - 5,
          spot: 6049.5,
          hiroAll: 50_000_000,
          hiro0dte: 35_000_000,
          payloadJson: JSON.stringify({ hiroAll: 50_000_000, hiro0dte: 35_000_000 }),
          source: 'do-flow',
        },
        {
          ticker: 'SPX',
          sessionDate: '2026-12-08',
          timeSec: rthFirstSec,
          spot: 6050,
          hiroAll: 65_000_000,
          hiro0dte: 45_000_000,
          payloadJson: JSON.stringify({ hiroAll: 65_000_000, hiro0dte: 45_000_000 }),
          source: 'do-flow',
        },
      ]);

      await hmStore.upsertBuckets(
        (['SPX', 'SPY', 'QQQ', 'AAPL', 'MSFT', 'NVDA', 'AMZN', 'GOOGL', 'META', 'TSLA', 'SNDK', 'MU'] as const).map((ticker) => ({
          ticker,
          intervalSec: 300,
          timeSec: rthMinSec,
          sessionDate: '2026-12-08',
          expiration: '2026-12-08',
          dteTd: 0,
          spotUsd: 6050,
          source: 'yehangshe-5m-live',
          cells: [{ strike: 6050, gex: 1000 }],
        })),
      );
      await hmStore.upsertOpeningDealerGex(
        (['SPX', 'SPY', 'QQQ'] as const).map((ticker) => ({
          ticker,
          sessionDate: '2026-12-08',
          snapshotAt: '2026-12-08T14:31:05Z',
          snapshotTimeEt: '09:31:05',
          totalGexUsd: 100_000,
          spotUsd: 6050,
          gammaFlipUsd: 6020,
          kingStrikeUsd: 6050,
          callWallStrikeUsd: 6100,
          putWallStrikeUsd: 6000,
          regime: 'POS_GAMMA',
          source: 'yehangshe-1m-live',
          closeSnapshotAt: null,
          closeSnapshotTimeEt: null,
          closeTotalGexUsd: null,
          closeSpotUsd: null,
          closeRegime: null,
          closeSource: null,
        })),
      );

      // Seed live-session intraday reconcile report (3 today-only active stream mismatches)
      await marketStore.setKv(
        R2_RECONCILE_STATE_KV_KEY,
        JSON.stringify({
          ok: false,
          checkedAtMs: Date.UTC(2026, 11, 8, 16, 15, 0),
          etDate: '2026-12-08',
          totalD1Partitions: 100,
          totalR2Objects: 100,
          matchedPartitions: 97,
          mismatchedPartitions: 3,
          missingInR2: 0,
          extraInR2: 0,
          unfinalizedHistorical: 0,
          missingSha256: 0,
          byStream: {},
          samples: [
            { stream: 'atm_straddle_1m', key: 'atm_straddle_1m/SPX/2026-12-08/atm_straddle_1m-SPX-20261208.ndjson.gz', d1Count: 20, r2Count: 18, reason: 'mismatch' },
            { stream: 'skewbot_points', key: 'skewbot_points/SPX/2026-12-08/skewbot_points-SPX-20261208.ndjson.gz', d1Count: 500, r2Count: 480, reason: 'mismatch' },
            { stream: 'hiro_points', key: 'hiro_points/SPX/2026-12-08/hiro_points-SPX-20261208.ndjson.gz', d1Count: 200, r2Count: 180, reason: 'mismatch' },
          ],
        }),
      );
      await marketStore.setKv(
        R2_RAW_COMPACTION_STATE_KV_KEY,
        JSON.stringify({
          version: 2,
          lastRunAtMs: Date.UTC(2026, 11, 8, 16, 0, 0),
          lastHourlyCronSlot: '2026-12-08T15',
          lastEodFinalizedDate: '2026-12-07',
          pendingBacklog: false,
          archivedSummary: {
            beforeDate: '2026-11-28',
            partitions: 40,
            finalized: 40,
            rows: 50_000,
            rawGzBytes: 1_200_000,
          },
          partitions: {},
        }),
      );

      const res = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
          accountSummary: {
            username: 'tester',
            hasYehangsheKey: true,
            hasYehangsheHeatmapKey: false,
            hasFutuOAuth: false,
            spotWatchlist: ['SPX'],
            heatmapWatchlist: ['SPX', 'SPY', 'QQQ', 'AAPL'],
          },
        },
        { nowMs: Date.UTC(2026, 11, 8, 16, 20, 0) }, // 11:20 EST (RTH)
      );

      assert.equal(res.checks.length, 9);
      // Skewbot ignored GTH->RTH 310s break -> maxGapSec = 5, gapsOver30sCount = 0, status = 'ok'
      assert.equal(res.skewbot.maxGapSec, 5);
      assert.equal(res.skewbot.gapsOver30sCount, 0);
      assert.equal(res.checks.find((c) => c.id === 'skewbot')?.status, 'ok');

      // Heatmap/GEX: core SPX/SPY/QQQ present even though AAPL has no Opening GEX -> 'ok', 1u/live credit est
      assert.equal(res.checks.find((c) => c.id === 'heatmap')?.status, 'ok');
      assert.equal(res.credits.estimatedOpeningGexCredits, 3);

      // Reconcile: today-only live drift during RTH -> 'ok'
      assert.equal(res.checks.find((c) => c.id === 'd1_r2_reconcile')?.status, 'ok');

      // Check #9 HIRO: 2 points, gap=5s, status='ok'
      const hiroCheck = res.checks.find((c) => c.id === 'hiro');
      assert.ok(hiroCheck);
      assert.equal(hiroCheck.status, 'ok');
      assert.equal(res.hiro.totalPoints, 2);
      assert.equal(res.hiro.latestHiroAll, 65_000_000);
      assert.equal(res.hiro.latestHiro0dte, 45_000_000);

      // Storage includes archivedSummary totals
      assert.equal(res.storage.cumulativeCuratedPartitions, 40);
      assert.equal(res.storage.cumulativeCuratedRows, 50_000);
      assert.equal(res.storage.cumulativeCuratedRawGzBytes, 1_200_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exempts Cboe Curb->GTH Night (including cross-weekend) breaks and applies RTH >30s / non-RTH >120s Skewbot thresholds', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-health-curb-gth-'));
    try {
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      const hmStore = new SqliteHeatmapStore(join(dir, 'hm.db'));
      await Promise.all([marketStore.init(), hmStore.init()]);

      const db = marketStore.getD1Adapter();
      const hmDb = hmStore.getD1Adapter();
      const { bucket } = createMemoryR2Bucket();

      const mkSkewPoint = (sessionDate: string, timeSec: number, spot = 7200) => ({
        sessionDate,
        frontExpiry: sessionDate,
        timeSec,
        spot,
        payloadJson: JSON.stringify({ spot, tilt: { callDealer: -0.1, putDealer: -0.2 } }),
      });

      // 1. Session 2026-12-09: same-day Curb (12-08 16:59:56 EST) -> GTH Night (12-08 20:15:01 EST, 11705s)
      //    plus GTH gaps <=120s (37s, 40s, 35s, 40s, 101s) and one 140s gap -> maxGapSec=140, count=1, ok
      const t09Curb = Math.floor(Date.UTC(2026, 11, 8, 21, 59, 56) / 1000); // 16:59:56 EST
      const t09Gth = Math.floor(Date.UTC(2026, 11, 9, 1, 15, 1) / 1000); // 20:15:01 EST (12-08)
      const seq09 = [
        t09Curb,
        t09Gth,
        t09Gth + 37,
        t09Gth + 77,
        t09Gth + 112,
        t09Gth + 152,
        t09Gth + 253, // +101s (<=120s in GTH, not counted)
        t09Gth + 393, // +140s (>120s in GTH, counted once)
      ];
      await marketStore.upsertSkewbotPoints(seq09.map((t) => mkSkewPoint('2026-12-09', t)));

      const res09 = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
        },
        {
          requestedDate: '2026-12-09',
          nowMs: Date.UTC(2026, 11, 9, 14, 0, 0),
        },
      );
      assert.equal(res09.skewbot.maxGapSec, 140);
      assert.equal(res09.skewbot.gapsOver30sCount, 1);
      const skCheck09 = res09.checks.find((c) => c.id === 'skewbot');
      assert.equal(skCheck09?.status, 'ok');
      assert.match(skCheck09?.detail ?? '', /RTH >30s \/ 非RTH >120s/);

      // 2. Session 2026-12-10: RTH 35s gap still triggers strict >30s anomaly counter
      const t10Rth = Math.floor(Date.UTC(2026, 11, 10, 14, 30, 5) / 1000); // 09:30:05 EST
      await marketStore.upsertSkewbotPoints([
        mkSkewPoint('2026-12-10', t10Rth),
        mkSkewPoint('2026-12-10', t10Rth + 35),
        mkSkewPoint('2026-12-10', t10Rth + 40),
      ]);
      const res10 = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
        },
        {
          requestedDate: '2026-12-10',
          nowMs: Date.UTC(2026, 11, 10, 15, 0, 0),
        },
      );
      assert.equal(res10.skewbot.maxGapSec, 35);
      assert.equal(res10.skewbot.gapsOver30sCount, 1);
      assert.equal(res10.checks.find((c) => c.id === 'skewbot')?.status, 'ok');

      // 3. Session 2026-12-14: cross-weekend Fri Curb (12-11 16:59:56 EST) -> Sun GTH Night (12-13 20:15:01 EST)
      //    is exempted; a 35s GTH idle gap stays ok, then a 240s GTH outage triggers warn (>180s)
      const t14FriCurb = Math.floor(Date.UTC(2026, 11, 11, 21, 59, 56) / 1000); // Fri 16:59:56 EST
      const t14SunGth = Math.floor(Date.UTC(2026, 11, 14, 1, 15, 1) / 1000); // Sun 20:15:01 EST
      await marketStore.upsertSkewbotPoints([
        mkSkewPoint('2026-12-14', t14FriCurb),
        mkSkewPoint('2026-12-14', t14SunGth),
        mkSkewPoint('2026-12-14', t14SunGth + 35),
      ]);
      const res14Ok = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
        },
        {
          requestedDate: '2026-12-14',
          nowMs: Date.UTC(2026, 11, 14, 2, 0, 0),
        },
      );
      assert.equal(res14Ok.skewbot.maxGapSec, 35);
      assert.equal(res14Ok.skewbot.gapsOver30sCount, 0);
      assert.equal(res14Ok.checks.find((c) => c.id === 'skewbot')?.status, 'ok');

      await marketStore.upsertSkewbotPoints([mkSkewPoint('2026-12-14', t14SunGth + 35 + 240)]);
      const res14Warn = await buildHealthOverview(
        {
          db,
          heatmapDb: hmDb,
          bucket,
          runtimeLabel: 'worker',
          viewerUsername: 'tester',
        },
        {
          requestedDate: '2026-12-14',
          nowMs: Date.UTC(2026, 11, 14, 2, 5, 0),
        },
      );
      assert.equal(res14Warn.skewbot.maxGapSec, 240);
      assert.equal(res14Warn.skewbot.gapsOver30sCount, 1);
      assert.equal(res14Warn.checks.find((c) => c.id === 'skewbot')?.status, 'warn');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

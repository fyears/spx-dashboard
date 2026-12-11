import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encryptSecret, hashPassword } from '../server/accountCrypto.ts';
import {
  FLOW_CORE_TICKERS,
  MarketCollectorDO,
  buildYehangsheFlowFilterTickers,
  buildYehangsheFlowSubscribeMessage,
  buildYehangsheFlowWatchedSet,
  classifyYehangsheFlowRow,
  computeAtmStraddleFromFlowQuotes,
  type CollectorDoEnv,
  type FlowNbboQuote,
} from '../server/collectorDo.ts';
import {
  etWallTimeToEpochMs,
  getEtClockSnapshot,
  getUsMarketWindowState,
  type UsMarketWindowState,
} from '../server/marketSchedule.ts';
import { SqliteHeatmapStore } from '../server/store/heatmapSqliteStore.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { YehangsheRestClient, formatEtDate } from '../server/yehangsheRest.ts';
import type { CollectorStatusResponse } from '../shared/types.ts';

describe('Yehangshe /v1/flow/stream filter construction & row classification', () => {
  it('builds nested filter.tickers with core index/vol/ETF roots + watchlist, deduped and capped at 50', () => {
    const customWatchlist = [
      ' spy ',
      'SPX',
      'nvda',
      'brk.b',
      'qqq',
      'AAPL',
      ...Array.from({ length: 60 }, (_, i) => `SYM${i}`),
    ];

    const sub = buildYehangsheFlowSubscribeMessage(customWatchlist);
    assert.equal(sub.type, 'subscribe');
    assert.equal(sub.id, 'do-flow');
    assert.equal(sub.channel, 'flow');
    assert.equal('tickers' in sub, false, 'must NOT place tickers at top level');
    assert.equal('expirations' in sub, false, 'must NOT set top-level expirations');
    assert.equal('kind' in sub, false, 'must NOT set top-level kind');
    assert.equal('expirations' in sub.filter, false, 'must NOT limit filter.expirations to 0DTE');
    assert.equal('kind' in sub.filter, false, 'must NOT limit filter.kind to single-leg only');

    assert.equal(sub.filter.tickers.length, 50);
    assert.deepEqual(sub.filter.tickers.slice(0, 7), [...FLOW_CORE_TICKERS]);
    assert.ok(sub.filter.tickers.includes('SPY'));
    assert.ok(sub.filter.tickers.includes('NVDA'));
    assert.ok(sub.filter.tickers.includes('BRK.B'));
    assert.ok(sub.filter.tickers.includes('AAPL'));
    assert.equal(new Set(sub.filter.tickers).size, sub.filter.tickers.length);
  });

  it('classifies SPX/SPXW/SPXO/VIX/VIXW/SPY/QQQ/watchlist accurately and blocks leveraged ETF false matches', () => {
    const activeDate = '2026-12-04';
    // Even if spotWatchlist omits SPY, VIX, QQQ, SPXO, SPXW, core roots remain watched
    const watched = buildYehangsheFlowWatchedSet(buildYehangsheFlowFilterTickers(['AAPL']));

    // 1. Clean SPXW 0DTE single-leg (strategy: null and strategy: 'single')
    for (const strategy of [null, 'single']) {
      const spxw0dte = classifyYehangsheFlowRow(
        {
          ticker: 'SPX',
          contract_symbol: 'O:SPXW261204C06050000',
          expiration: '2026-12-04',
          kind: 'order',
          strategy,
          leg_count: 0,
          contains_stock_leg: false,
        },
        activeDate,
        watched,
      );
      assert.equal(spxw0dte.watched, true);
      assert.equal(spxw0dte.archiveTicker, 'SPX');
      assert.equal(spxw0dte.entersSpx0dteAnalytics, true);
    }

    // 2. SPXW non-0DTE -> archived to SPX, excluded from 0DTE analytics
    const spxwFuture = classifyYehangsheFlowRow(
      {
        ticker: 'SPX',
        contract_symbol: 'O:SPXW261207P06000000',
        expiration: '2026-12-07',
        kind: 'order',
        strategy: null,
        leg_count: 0,
      },
      activeDate,
      watched,
    );
    assert.equal(spxwFuture.watched, true);
    assert.equal(spxwFuture.archiveTicker, 'SPX');
    assert.equal(spxwFuture.entersSpx0dteAnalytics, false);

    // 3. SPX monthly (both future monthly and hypothetical same-day AM SPX root) -> archived to SPX, excluded from 0DTE analytics
    for (const sym of ['O:SPX261218C07000000', 'O:SPX261204C07000000']) {
      const spxMonthly = classifyYehangsheFlowRow(
        {
          ticker: 'SPX',
          contract_symbol: sym,
          expiration: sym.includes('261204') ? '2026-12-04' : '2026-12-18',
          kind: 'order',
          strategy: null,
          leg_count: 0,
        },
        activeDate,
        watched,
      );
      assert.equal(spxMonthly.watched, true);
      assert.equal(spxMonthly.archiveTicker, 'SPX');
      assert.equal(spxMonthly.entersSpx0dteAnalytics, false);
    }

    // 4. SPX multi-leg package -> archived to SPX, excluded from 0DTE analytics
    const spxPkg = classifyYehangsheFlowRow(
      {
        ticker: 'SPX',
        contract_symbol: null,
        expiration: null,
        kind: 'package',
        strategy: 'vertical_spread',
        leg_count: 2,
      },
      activeDate,
      watched,
    );
    assert.equal(spxPkg.watched, true);
    assert.equal(spxPkg.archiveTicker, 'SPX');
    assert.equal(spxPkg.entersSpx0dteAnalytics, false);

    // 5. SPXO AM-settled monthly orders & packages -> archived under SPXO, never enter 0DTE SPXW analytics
    for (const spxoRow of [
      {
        ticker: 'SPXO',
        contract_symbol: 'O:SPXO261216C07405000',
        expiration: '2026-12-16',
        kind: 'order',
        strategy: null,
        leg_count: 0,
      },
      {
        ticker: 'SPXO',
        contract_symbol: 'O:SPXO261204C07405000',
        expiration: '2026-12-04',
        kind: 'order',
        strategy: null,
        leg_count: 0,
      },
      {
        ticker: 'SPXO',
        contract_symbol: null,
        expiration: null,
        kind: 'package',
        strategy: 'vertical_spread',
        leg_count: 2,
      },
    ]) {
      const res = classifyYehangsheFlowRow(spxoRow, activeDate, watched);
      assert.equal(res.watched, true);
      assert.equal(res.archiveTicker, 'SPXO');
      assert.equal(res.entersSpx0dteAnalytics, false);
    }

    // 6. VIX monthly, VIXW weekly (upstream ticker='VIX', root='VIXW'), VIX package -> archived under VIX
    for (const vixRow of [
      {
        ticker: 'VIX',
        contract_symbol: 'O:VIX261216C00023000',
        expiration: '2026-12-16',
        kind: 'order',
        strategy: null,
      },
      {
        ticker: 'VIX',
        contract_symbol: 'O:VIXW261209P00019000',
        expiration: '2026-12-09',
        kind: 'order',
        strategy: null,
      },
      {
        ticker: 'VIX',
        contract_symbol: null,
        expiration: null,
        kind: 'package',
        strategy: 'vertical_spread',
        leg_count: 2,
      },
    ]) {
      const res = classifyYehangsheFlowRow(vixRow, activeDate, watched);
      assert.equal(res.watched, true);
      assert.equal(res.archiveTicker, 'VIX');
      assert.equal(res.entersSpx0dteAnalytics, false);
    }

    // 7. SPY & QQQ orders & packages -> archived under SPY / QQQ even when omitted from watchlist
    for (const etfRow of [
      {
        ticker: 'SPY',
        contract_symbol: 'O:SPY261218P00600000',
        expiration: '2026-12-18',
        kind: 'order',
      },
      {
        ticker: 'SPY',
        contract_symbol: null,
        expiration: null,
        kind: 'package',
        strategy: 'vertical_spread',
        leg_count: 2,
      },
      {
        ticker: 'QQQ',
        contract_symbol: 'O:QQQ261218C00530000',
        expiration: '2026-12-18',
        kind: 'order',
      },
      {
        ticker: 'QQQ',
        contract_symbol: null,
        expiration: null,
        kind: 'package',
        strategy: 'iron_condor',
        leg_count: 4,
      },
    ]) {
      const res = classifyYehangsheFlowRow(etfRow, activeDate, watched);
      assert.equal(res.watched, true);
      assert.equal(res.archiveTicker, etfRow.ticker);
      assert.equal(res.entersSpx0dteAnalytics, false);
    }

    // 8. Leveraged ETFs SPXL/SPXS/SPXT/SPXU must NEVER false-match SPX
    for (const etf of ['SPXL', 'SPXS', 'SPXT', 'SPXU']) {
      const unsub = classifyYehangsheFlowRow(
        {
          ticker: etf,
          contract_symbol: `O:${etf}261204C00235000`,
          expiration: activeDate,
          kind: 'order',
          strategy: null,
          leg_count: 0,
        },
        activeDate,
        watched,
      );
      assert.equal(unsub.watched, false, `${etf} must not match SPX when not in watchlist`);
      assert.equal(unsub.entersSpx0dteAnalytics, false);

      // Even if explicitly added to spotWatchlist, it archives under its own ticker and never enters SPX 0DTE analytics
      const watchedWithEtf = buildYehangsheFlowWatchedSet(buildYehangsheFlowFilterTickers([etf]));
      const subEtf = classifyYehangsheFlowRow(
        {
          ticker: etf,
          contract_symbol: `O:${etf}261204C00235000`,
          expiration: activeDate,
          kind: 'order',
          strategy: null,
          leg_count: 0,
        },
        activeDate,
        watchedWithEtf,
      );
      assert.equal(subEtf.watched, true);
      assert.equal(subEtf.archiveTicker, etf);
      assert.equal(subEtf.entersSpx0dteAnalytics, false);
    }
  });

  it('connectYehangsheFlow subscribes with nested filter.tickers, handles batches/control frames, and isolates flowEgressBytes from estEgressBytes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-flow-filter-'));
    const origFetch = globalThis.fetch;
    try {
      const masterSecret = 'flow-filter-test-secret-1234';
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      await marketStore.upsertAccount({
        username: 'collector-user',
        passwordHash: await hashPassword('pw-flow-99999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-key-test-0001', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'NVDA', 'TSLA'],
          heatmapWatchlist: ['SPX', 'QQQ'],
        }),
        updatedAt: Date.now(),
      });

      const d1 = marketStore.getD1Adapter();
      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-flow-test' },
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

      const sentMessages: string[] = [];
      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockCfWs = {
        accept() {},
        send(data: string | ArrayBuffer) {
          if (typeof data === 'string') sentMessages.push(data);
        },
        close() {},
        addEventListener(type: string, listener: (ev: unknown) => void) {
          const arr = listeners.get(type) ?? [];
          arr.push(listener);
          listeners.set(type, arr);
        },
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return {
            status: 101,
            webSocket: mockCfWs,
            text: async () => '',
          } as unknown as Response;
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, {
        DB: d1,
        ACCOUNT_SECRET: masterSecret,
      } as CollectorDoEnv);
      await blockPromise;

      const internal = doInst as unknown as {
        connectYehangsheFlow: (etDate: string) => Promise<void>;
        archiveQueues: Record<string, Map<string, { entries: Array<{ ticker?: string; line: string }>; bytes: number }>>;
        recentFlowEvents: Array<{ strike: number; right: string; buyUsd: number; sellUsd: number; size: number }>;
        cumFlowByContract: Map<string, { strike: number; right: string; cumBuyUsd: number; cumBuyVol: number; askSweep: boolean }>;
        flowEgressBytes: number;
      };

      const activeEtDate = formatEtDate(Date.now());
      const activeYymmdd = `${activeEtDate.slice(2, 4)}${activeEtDate.slice(5, 7)}${activeEtDate.slice(8, 10)}`;

      await internal.connectYehangsheFlow(activeEtDate);
      const messageHandlers = listeners.get('message') ?? [];
      assert.equal(messageHandlers.length, 1);
      const dispatchMsg = (payload: unknown) => {
        const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
        for (const fn of messageHandlers) {
          fn({ data });
        }
      };

      // 1. Hello frame -> DO must send filter.tickers without expirations/kind
      dispatchMsg({ type: 'hello', session_id: 's1' });
      assert.equal(sentMessages.length, 1);
      const subPayload = JSON.parse(sentMessages[0]!) as {
        type: string;
        id: string;
        channel: string;
        filter?: { tickers?: string[]; expirations?: unknown; kind?: unknown };
        tickers?: unknown;
        expirations?: unknown;
        kind?: unknown;
      };
      assert.equal(subPayload.type, 'subscribe');
      assert.equal(subPayload.channel, 'flow');
      assert.equal(subPayload.tickers, undefined);
      assert.equal(subPayload.expirations, undefined);
      assert.equal(subPayload.kind, undefined);
      assert.ok(subPayload.filter);
      assert.equal(subPayload.filter.expirations, undefined);
      assert.equal(subPayload.filter.kind, undefined);
      for (const expected of ['SPX', 'SPXW', 'SPXO', 'VIX', 'VIXW', 'SPY', 'QQQ', 'NVDA', 'TSLA']) {
        assert.ok(
          subPayload.filter.tickers!.includes(expected),
          `Expected filter.tickers to contain ${expected}`,
        );
      }

      // 2. Flow batch with mixed SPXW 0DTE single-leg, SPX monthly, SPX package, SPXO, VIXW, SPY, QQQ, and SPXL
      const occurredAt = `${activeEtDate}T15:30:00.000Z`;
      dispatchMsg({
        type: 'flow',
        channel: 'flow',
        rows: [
          {
            aggregate_id: 'f-spxw-0dte',
            ticker: 'SPX',
            contract_symbol: `O:SPXW${activeYymmdd}C06050000`,
            expiration: activeEtDate,
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            contains_stock_leg: false,
            contracts: 10,
            premium_usd: 15000,
            min_strike_usd: 6050,
            max_strike_usd: 6050,
            min_iv_pct: 0.16,
            max_iv_pct: 0.16,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-spx-monthly',
            ticker: 'SPX',
            contract_symbol: 'O:SPX261218C06200000',
            expiration: '2026-12-18',
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            contracts: 20,
            premium_usd: 45000,
            min_strike_usd: 6200,
            max_strike_usd: 6200,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-spx-pkg',
            ticker: 'SPX',
            contract_symbol: null,
            expiration: null,
            kind: 'package',
            strategy: 'vertical_spread',
            leg_count: 2,
            contracts: 25,
            premium_usd: 32000,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-spxo-order',
            ticker: 'SPXO',
            contract_symbol: 'O:SPXO261216C07405000',
            expiration: '2026-12-16',
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            contracts: 5,
            premium_usd: 18500,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-spxo-pkg',
            ticker: 'SPXO',
            contract_symbol: null,
            expiration: null,
            kind: 'package',
            strategy: 'vertical_spread',
            leg_count: 2,
            contracts: 10,
            premium_usd: 29000,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-vixw-order',
            ticker: 'VIX',
            contract_symbol: 'O:VIXW261209P00019000',
            expiration: '2026-12-09',
            right: 'P',
            side: 'at_bid',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            contracts: 45,
            premium_usd: 1215,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-spy-order',
            ticker: 'SPY',
            contract_symbol: 'O:SPY261218P00600000',
            expiration: '2026-12-18',
            right: 'P',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            contracts: 25,
            premium_usd: 11250,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-qqq-pkg',
            ticker: 'QQQ',
            contract_symbol: null,
            expiration: null,
            kind: 'package',
            strategy: 'strangle',
            leg_count: 2,
            contracts: 15,
            premium_usd: 9000,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'f-spxl-ignored',
            ticker: 'SPXL',
            contract_symbol: `O:SPXL${activeYymmdd}C00235000`,
            expiration: activeEtDate,
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            contracts: 100,
            premium_usd: 50000,
            min_strike_usd: 235,
            max_strike_usd: 235,
            occurred_at: occurredAt,
          },
        ],
      });

      const archivedByTicker = new Map<string, number>();
      for (const [tk, q] of internal.archiveQueues.flow!.entries()) {
        archivedByTicker.set(tk, q.entries.length);
      }
      assert.equal(archivedByTicker.get('SPX'), 3, 'SPXW 0DTE + SPX monthly + SPX package archive under SPX');
      assert.equal(archivedByTicker.get('SPXO'), 2, 'SPXO order + package archive under SPXO');
      assert.equal(archivedByTicker.get('VIX'), 1, 'VIXW order archives under VIX');
      assert.equal(archivedByTicker.get('SPY'), 1, 'SPY order archives under SPY');
      assert.equal(archivedByTicker.get('QQQ'), 1, 'QQQ package archives under QQQ');
      assert.equal(archivedByTicker.get('SPXL'), undefined, 'SPXL must be excluded');

      assert.equal(internal.recentFlowEvents.length, 1, 'only SPXW 0DTE single-leg enters recentFlowEvents');
      assert.equal(internal.recentFlowEvents[0]!.strike, 6050);
      assert.equal(internal.recentFlowEvents[0]!.buyUsd, 15000);
      assert.equal(internal.cumFlowByContract.size, 1);
      assert.equal(internal.cumFlowByContract.get('6050_C')?.cumBuyUsd, 15000);

      // 3. Control frames resync & subscribe_rejected handled cleanly + egress isolation
      dispatchMsg({ type: 'resync', channel: 'flow' });
      let status = (await (await doInst.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(status.flowWsState, 'connected');
      assert.equal(status.dailyStats.estEgressBytes, 0, 'flow WS bytes must NOT count against /v1/stream estEgressBytes cap');
      assert.ok(internal.flowEgressBytes > 1024);
      assert.match(status.flowWsDetail, /Subscribed flow \(\d+ tickers, all exp\/kinds\) \[\d+KB v2-26c\]/);

      dispatchMsg({ type: 'subscribe_rejected', channel: 'flow', reason: 'restricted' });
      status = (await (await doInst.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.match(status.flowWsDetail, /^Subscribe rejected: restricted/);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates cumulative SPXW aggregate_id updates in real-time memory and flushes heavy tickers selectively to R2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-flow-delta-flush-'));
    const origFetch = globalThis.fetch;
    try {
      const masterSecret = 'flow-delta-flush-secret-1234';
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      await marketStore.upsertAccount({
        username: 'collector-user',
        passwordHash: await hashPassword('pw-flow-99999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-key-test-0002', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'AAPL', 'NVDA'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: Date.now(),
      });

      const d1 = marketStore.getD1Adapter();
      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-flow-delta-flush' },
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

      const listeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockCfWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, listener: (ev: unknown) => void) {
          const arr = listeners.get(type) ?? [];
          arr.push(listener);
          listeners.set(type, arr);
        },
      };

      globalThis.fetch = (async () => ({
        status: 101,
        webSocket: mockCfWs,
        text: async () => '',
      }) as unknown as Response) as typeof fetch;

      const r2PutKeys: string[] = [];
      const mockR2 = {
        async put(key: string) {
          r2PutKeys.push(key);
          return { key, size: 1, uploaded: new Date() };
        },
        async get() {
          return null;
        },
        async head() {
          return null;
        },
        async list() {
          return { objects: [], truncated: false };
        },
        async delete() {},
      };

      const doInst = new MarketCollectorDO(ctx, {
        DB: d1,
        ARCHIVE_R2: mockR2,
        ACCOUNT_SECRET: masterSecret,
      } as unknown as CollectorDoEnv);
      await blockPromise;

      const internal = doInst as unknown as {
        connectYehangsheFlow: (etDate: string) => Promise<void>;
        archiveQueues: Record<string, Map<string, { entries: Array<{ ticker?: string; line: string }>; bytes: number }>>;
        streamFlushPromises: Record<string, Promise<void> | undefined>;
        pushArchiveEntry: (
          stream: 'flow',
          ticker: string,
          obj: Record<string, unknown>,
          eventTsMs: number,
          recvTsMs: number,
        ) => void;
        flushArchiveBuffers: (force?: boolean) => Promise<void>;
        recentFlowEvents: Array<{ strike: number; right: string; buyUsd: number; sellUsd: number; size: number }>;
        cumFlowByContract: Map<
          string,
          { strike: number; right: string; cumBuyUsd: number; cumBuyVol: number; askSweep: boolean }
        >;
      };

      const activeEtDate = formatEtDate(Date.now());
      const activeYymmdd = `${activeEtDate.slice(2, 4)}${activeEtDate.slice(5, 7)}${activeEtDate.slice(8, 10)}`;
      await internal.connectYehangsheFlow(activeEtDate);
      const messageHandlers = listeners.get('message') ?? [];
      const dispatchMsg = (payload: unknown) => {
        const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
        for (const fn of messageHandlers) {
          fn({ data });
        }
      };
      dispatchMsg({ type: 'hello', session_id: 's-delta' });

      // 1. Cumulative replacement updates sharing aggregate_id must NOT double-count
      const occurredAt = `${activeEtDate}T15:35:00.000Z`;
      dispatchMsg({
        type: 'flow',
        channel: 'flow',
        rows: [
          {
            aggregate_id: 'agg-cum-1',
            ticker: 'SPX',
            contract_symbol: `O:SPXW${activeYymmdd}C06050000`,
            expiration: activeEtDate,
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            print_count: 1,
            contracts: 1,
            premium_usd: 240,
            min_strike_usd: 6050,
            max_strike_usd: 6050,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'agg-cum-1',
            ticker: 'SPX',
            contract_symbol: `O:SPXW${activeYymmdd}C06050000`,
            expiration: activeEtDate,
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            print_count: 2,
            contracts: 2,
            premium_usd: 501,
            min_strike_usd: 6050,
            max_strike_usd: 6050,
            occurred_at: occurredAt,
          },
          {
            aggregate_id: 'agg-cum-1',
            ticker: 'SPX',
            contract_symbol: `O:SPXW${activeYymmdd}C06050000`,
            expiration: activeEtDate,
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            has_sweep: true,
            print_count: 3,
            contracts: 3,
            premium_usd: 755,
            min_strike_usd: 6050,
            max_strike_usd: 6050,
            occurred_at: occurredAt,
          },
          {
            // Stale out-of-order regression must be ignored in analytics
            aggregate_id: 'agg-cum-1',
            ticker: 'SPX',
            contract_symbol: `O:SPXW${activeYymmdd}C06050000`,
            expiration: activeEtDate,
            right: 'C',
            side: 'at_ask',
            kind: 'order',
            strategy: null,
            leg_count: 0,
            print_count: 2,
            contracts: 2,
            premium_usd: 501,
            min_strike_usd: 6050,
            max_strike_usd: 6050,
            occurred_at: occurredAt,
          },
        ],
      });

      assert.equal(internal.recentFlowEvents.length, 1, 'same aggregate_id updates must replace instead of appending');
      assert.equal(internal.recentFlowEvents[0]!.buyUsd, 755);
      assert.equal(internal.recentFlowEvents[0]!.size, 3);
      const cum = internal.cumFlowByContract.get('6050_C');
      assert.ok(cum);
      assert.equal(cum.cumBuyUsd, 755);
      assert.equal(cum.cumBuyVol, 3);
      assert.equal(cum.askSweep, true);
      assert.equal(
        internal.archiveQueues.flow!.get('SPX')!.entries.length,
        4,
        'raw archive preserves all frames untouched',
      );

      // 2. Selective early flush drains ONLY heavy (>3 MiB) ticker queues while sparing quiet tickers
      const nowMs = Date.UTC(2026, 11, 7, 15, 36, 0);
      for (let i = 0; i < 5; i++) {
        internal.pushArchiveEntry('flow', 'AAPL', { aggregate_id: `aapl-${i}` }, nowMs + i, nowMs + i);
        internal.pushArchiveEntry('flow', 'VIX', { aggregate_id: `vix-${i}` }, nowMs + i, nowMs + i);
      }
      const pad = 'x'.repeat(1600);
      for (let i = 0; i < 2050; i++) {
        internal.pushArchiveEntry(
          'flow',
          'SPX',
          { aggregate_id: `spx-burst-${i}`, pad },
          nowMs + i,
          nowMs + i,
        );
      }
      if (internal.streamFlushPromises.flow) {
        await internal.streamFlushPromises.flow;
      }

      assert.equal(r2PutKeys.length, 1, 'selective flush must write only the heavy SPX shard');
      assert.match(r2PutKeys[0]!, /^flow\/SPX\//);
      assert.ok(
        (internal.archiveQueues.flow!.get('SPX')?.entries.length ?? 0) < 250,
        'heavy SPX queue must be drained upon crossing threshold (leaving only post-trigger tail)',
      );
      assert.equal(internal.archiveQueues.flow!.get('AAPL')?.entries.length, 5);
      assert.equal(internal.archiveQueues.flow!.get('VIX')?.entries.length, 5);

      await internal.flushArchiveBuffers(true);
      assert.ok(r2PutKeys.length >= 3);
      assert.ok(r2PutKeys.some((k) => k.startsWith('flow/AAPL/')));
      assert.ok(r2PutKeys.some((k) => k.startsWith('flow/VIX/')));
      const st = (await (await doInst.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(st.buffered.flow, 0);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates /v1/stream 4009 close & local egress cap from flow/Futu/Heatmap, auto-clears stale local cap, and polls heatmap with heatmap-only key', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-cap-isolation-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    let fakeNowMs = Date.UTC(2026, 11, 7, 15, 36, 0); // 2026-12-07 10:36:00 EST (RTH)
    Date.now = () => fakeNowMs;

    const createCtx = (storageMap = new Map<string, unknown>()) => {
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-cap-test' },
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
      return { ctx, waitBoot: () => blockPromise, storageMap };
    };

    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      const masterSecret = 'cap-isolation-secret-1234';
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      await marketStore.upsertAccount({
        username: 'cap-user',
        passwordHash: await hashPassword('pw-cap-99999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-market-key-0001', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'SPY', 'QQQ'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs,
      });

      const d1 = marketStore.getD1Adapter();

      // Test A: Stale local capTrippedReason from old 15 GiB limit auto-clears on boot for same ET date
      const storageA = new Map<string, unknown>();
      storageA.set('dailyStats', {
        date: '2026-12-07',
        activeSec: 43_570,
        estEgressBytes: 16_108_214_757,
        flowEgressBytes: 629_807_838,
        d1RowsWritten: 34_464,
        r2Puts: 6_252,
        r2BytesWritten: 412_015_763,
        nbboRowsArchived: 10_295_897,
        flowRowsArchived: 2_810_830,
        tickRowsArchived: 5_919_371,
        futuBarsWritten: 2_929,
        heatmapCreditsUsed: 528,
        r2DroppedEntries: 0,
        capTrippedReason: 'estEgressBytes >= 16106127360',
      });
      const envA = createCtx(storageA);
      const doA = new MarketCollectorDO(envA.ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doA as unknown as { stopInMemoryIntervals: () => void });
      await envA.waitBoot();

      const statusA = (await (await doA.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(statusA.dailyStats.capTrippedReason, null, 'stale 15 GiB local cap must auto-clear when local egress limit is disabled');
      assert.equal(statusA.dailyStats.estEgressLimitBytes, 0);
      assert.equal(statusA.dailyStats.d1RowsLimit, 300_000);
      assert.equal(statusA.dailyStats.r2PutsLimit, 40_000);
      assert.equal(statusA.dailyStats.activeSecLimit, 90_000);
      assert.equal(statusA.mode, 'active');

      // Test B: Persisted Upstream 4009 cap on boot keeps stream paused-cap while DO stays active
      const storageB = new Map<string, unknown>();
      storageB.set('dailyStats', {
        date: '2026-12-07',
        activeSec: 1_000,
        estEgressBytes: 21_474_836_480,
        flowEgressBytes: 100_000,
        d1RowsWritten: 1_000,
        r2Puts: 100,
        r2BytesWritten: 10_000,
        nbboRowsArchived: 100,
        flowRowsArchived: 100,
        tickRowsArchived: 100,
        futuBarsWritten: 0,
        heatmapCreditsUsed: 12,
        r2DroppedEntries: 0,
        capTrippedReason: 'Upstream Yehangshe 4009 close: daily quota exceeded',
      });
      const envB = createCtx(storageB);
      const doB = new MarketCollectorDO(envB.ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doB as unknown as { stopInMemoryIntervals: () => void });
      await envB.waitBoot();
      const statusB = (await (await doB.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(statusB.streamWsState, 'paused-cap');
      assert.equal(statusB.mode, 'active');
      assert.equal(statusB.dailyStats.capTrippedReason, 'Upstream Yehangshe 4009 close: daily quota exceeded');

      // Test C: Runtime WebSocket close code 4009 pauses ONLY /v1/stream, leaves flowWs/Heatmap/Futu running, and clears on next ET day
      const listenersByKind: Record<string, Map<string, Array<(ev: unknown) => void>>> = {
        stream: new Map(),
        flow: new Map(),
      };
      let streamConnectCount = 0;
      let flowConnectCount = 0;
      let flowClosed = false;
      let heatmapPolls = 0;

      const makeMockWs = (kind: 'stream' | 'flow') => ({
        accept() {},
        send() {},
        close() {
          if (kind === 'flow') flowClosed = true;
        },
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const map = listenersByKind[kind]!;
          const arr = map.get(type) ?? [];
          arr.push(fn);
          map.set(type, arr);
        },
      });

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream') {
          streamConnectCount += 1;
          listenersByKind.stream = new Map();
          return { status: 101, webSocket: makeMockWs('stream'), text: async () => '' } as unknown as Response;
        }
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          flowConnectCount += 1;
          listenersByKind.flow = new Map();
          return { status: 101, webSocket: makeMockWs('flow'), text: async () => '' } as unknown as Response;
        }
        if (url.startsWith('https://api.yehangshe.com/v1/derived/heatmap/')) {
          heatmapPolls += 1;
          return Response.json({
            data: {
              ticker: 'SPX',
              generated_at: '2026-12-07T15:35:00Z',
              session_date_et: '2026-12-07',
              spot_usd: 7225,
              cells: [{ expiration: '2026-12-07', strike_usd: 7225, net_dealer_gex_usd: 1_000_000 }],
            },
          });
        }
        if (url.startsWith('https://api.yehangshe.com/v1/derived/dealer-gex/')) {
          return new Response(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'none' } }), { status: 404 });
        }
        if (url.startsWith('https://api.yehangshe.com/v1/stocks/index-price/')) {
          return Response.json({ data: { price: 7225, as_of: '2026-12-07T15:36:00Z' } });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const envC = createCtx();
      const doC = new MarketCollectorDO(envC.ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doC as unknown as { stopInMemoryIntervals: () => void });
      await envC.waitBoot();

      const internalC = doC as unknown as {
        ensureScheduleState: (allowSleep?: boolean) => Promise<void>;
        onFast5sTick: () => Promise<void>;
        onSlow60sTick: () => Promise<void>;
        reconnectActiveStreamsIfDue: (now: number, win: unknown) => void;
        checkDoWideSafetyCaps: () => string | null;
        checkStreamEgressCap: () => string | null;
        dailyStats: { estEgressBytes: number; capTrippedReason: string | null };
        streamRetryAfterMs: number;
      };

      const waitFor = async (cond: () => boolean, label: string) => {
        for (let i = 0; i < 60; i++) {
          if (cond()) return;
          await new Promise((r) => setTimeout(r, 5));
        }
        throw new Error(`Timed out waiting for: ${label}`);
      };

      await internalC.ensureScheduleState(true);
      await waitFor(
        () => streamConnectCount === 1 && flowConnectCount === 1 && (listenersByKind.stream?.get('message')?.length ?? 0) > 0 && (listenersByKind.flow?.get('message')?.length ?? 0) > 0,
        'initial stream & flow WS attach',
      );
      assert.equal(streamConnectCount, 1);
      assert.equal(flowConnectCount, 1);

      for (const fn of listenersByKind.stream!.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }
      for (const fn of listenersByKind.flow!.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }

      // Close /v1/stream with code 4009
      for (const fn of listenersByKind.stream!.get('close') ?? []) {
        fn({ code: 4009, reason: 'daily 20 GB limit' });
      }

      const statusAfter4009 = (await (await doC.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(statusAfter4009.streamWsState, 'paused-cap');
      assert.equal(statusAfter4009.flowWsState, 'connected', 'flow WS must remain connected on 4009');
      assert.equal(statusAfter4009.mode, 'active', 'DO must remain active on stream 4009');
      assert.equal(flowClosed, false, '4009 must NOT close flow WS or call enterSleepMode');
      assert.equal(internalC.streamRetryAfterMs, 0, '4009 must NOT schedule stream retry backoff');
      assert.equal(internalC.checkDoWideSafetyCaps(), null, 'DO-wide cap must not trip on 4009');

      // Watchdog + 5s tick + 60s tick must NOT reconnect /v1/stream, MUST continue Heatmap polling
      await internalC.ensureScheduleState(true);
      await internalC.onFast5sTick();
      await internalC.onSlow60sTick();
      assert.equal(streamConnectCount, 1, '/v1/stream must stay paused for rest of ET date');
      assert.equal(heatmapPolls, 1, 'Heatmap polling must continue when only /v1/stream is capped');

      // Test D: Local estEgressBytes is observational only (even 200 GiB does NOT trip cap); switching API key clears 4009 cap immediately
      internalC.dailyStats.estEgressBytes = 200 * 1024 * 1024 * 1024;
      await internalC.onFast5sTick();
      const statusStillPausedOnlyFrom4009 = (await (await doC.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(statusStillPausedOnlyFrom4009.streamWsState, 'paused-cap');

      await marketStore.upsertAccount({
        username: 'cap-user',
        passwordHash: await hashPassword('pw-cap-99999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-market-key-0002-backup', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'SPY', 'QQQ'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs + 1000,
      });
      await doC.fetch(
        new Request('https://collector/internal/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reload' }),
        }),
      );
      await waitFor(
        () => streamConnectCount === 2 && (listenersByKind.stream?.get('message')?.length ?? 0) > 0,
        'stream resume after API key change',
      );
      assert.equal(streamConnectCount, 2, 'switching Yehangshe API key must clear 4009 pause and reconnect stream');
      for (const fn of listenersByKind.stream!.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }
      internalC.dailyStats.estEgressBytes = 250 * 1024 * 1024 * 1024;
      await internalC.ensureScheduleState(true);
      await internalC.onFast5sTick();
      const statusObsOnly = (await (await doC.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(statusObsOnly.streamWsState, 'connected', 'estEgressBytes alone must never pause /v1/stream without upstream 4009');
      assert.equal(statusObsOnly.dailyStats.capTrippedReason, null);
      assert.equal(statusObsOnly.mode, 'active');

      // Test D2: Auto-resumes cleanly on next ET trading day even after 4009
      for (const fn of listenersByKind.stream!.get('close') ?? []) {
        fn({ code: 4009, reason: 'backup key 4009' });
      }
      fakeNowMs = Date.UTC(2026, 11, 8, 15, 36, 0); // Next ET trading day 2026-12-08
      await internalC.ensureScheduleState(true);
      await waitFor(
        () => streamConnectCount === 3 && (listenersByKind.stream?.get('message')?.length ?? 0) > 0,
        'next-day stream WS resume',
      );
      assert.equal(streamConnectCount, 3, 'stream must auto-resume on next ET trading day');

      // Test E: onSlow60sTick polls Heatmap/GEX when only yehangsheHeatmapKey (no yehangsheKey) is set
      const hmOnlyStore = new SqliteMarketStore(join(dir, 'market-hm-only.db'));
      await hmOnlyStore.init();
      await hmOnlyStore.upsertAccount({
        username: 'hm-only-user',
        passwordHash: await hashPassword('pw-hm-99999', 10_000),
        yehangsheKeyEnc: null,
        yehangsheHeatmapKeyEnc: await encryptSecret('yhs-heatmap-only-0001', masterSecret),
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({ spotWatchlist: ['SPX'], heatmapWatchlist: ['SPX'] }),
        updatedAt: fakeNowMs,
      });
      const envE = createCtx();
      const doE = new MarketCollectorDO(envE.ctx, {
        DB: hmOnlyStore.getD1Adapter(),
        ACCOUNT_SECRET: masterSecret,
      } as CollectorDoEnv);
      doInstances.push(doE as unknown as { stopInMemoryIntervals: () => void });
      await envE.waitBoot();
      heatmapPolls = 0;
      await (doE as unknown as { onSlow60sTick: () => Promise<void> }).onSlow60sTick();
      assert.equal(heatmapPolls, 1, 'Heatmap must poll when only yehangsheHeatmapKey is configured');
    } finally {
      for (const inst of doInstances) {
        inst.stopInMemoryIntervals();
      }
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('computes SPX flow-NBBO fallback and on-the-fly multi-ticker ATM straddles with async/multileg guardrails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-flow-straddle-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    let fakeNowMs = Date.UTC(2026, 11, 7, 16, 15, 30); // 2026-12-07 11:15:30 EST
    Date.now = () => fakeNowMs;

    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      const masterSecret = 'flow-straddle-secret-1234';
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      await marketStore.upsertAccount({
        username: 'straddle-user',
        passwordHash: await hashPassword('pw-strad-999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-strad-key-0001', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'SPY', 'SNDK', 'GOOGL'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs,
      });

      const d1 = marketStore.getD1Adapter();
      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-flow-straddle-test' },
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

      const flowListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockFlowWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = flowListeners.get(type) ?? [];
          arr.push(fn);
          flowListeners.set(type, arr);
        },
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return { status: 101, webSocket: mockFlowWs, text: async () => '' } as unknown as Response;
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        connectYehangsheFlow: (etDate: string) => Promise<void>;
        recordAtmStraddleMinute: (nowMs: number, etDate: string) => Promise<void>;
        flowNbboBook: Map<string, Map<string, FlowNbboQuote>>;
        nbboBook: Map<string, { occNoPrefix: string; expiry: string; right: 'CALL' | 'PUT'; strike: number; bid: number; ask: number; mid: number; bidSize: number; askSize: number; eventTsMs: number; recvTsMs: number }>;
        latestSpot: number | null;
      };

      await internal.connectYehangsheFlow('2026-12-07');
      const flowMsgs = flowListeners.get('message') ?? [];
      const pushFlow = (rows: Array<Record<string, unknown>>) => {
        const raw = JSON.stringify({ type: 'flow', channel: 'flow', rows });
        for (const fn of flowMsgs) fn({ data: raw });
      };
      for (const fn of flowMsgs) fn({ data: JSON.stringify({ type: 'hello' }) });

      const tsIso = (offsetSec: number) => new Date(fakeNowMs + offsetSec * 1000).toISOString();

      // 1. Feed SPX (null underlying_price_usd), SPY (0DTE), SNDK (Friday 2026-12-11 front expiry), GOOGL (0DTE drifted + invalid), and package row
      pushFlow([
        // SPX SPXW 0DTE single-leg quotes (null underlying -> Put-Call Parity infers spot ~7224.2)
        {
          aggregate_id: 'spx-c',
          ticker: 'SPX',
          contract_symbol: 'O:SPXW261207C07225000',
          expiration: '2026-12-07',
          right: 'C',
          side: 'at_ask',
          kind: 'order',
          contracts: 2,
          premium_usd: 2240,
          min_strike_usd: 7225,
          max_strike_usd: 7225,
          nbbo_bid_usd: 11.1,
          nbbo_ask_usd: 11.3,
          underlying_price_usd: null,
          occurred_at: tsIso(-8),
        },
        {
          aggregate_id: 'spx-p',
          ticker: 'SPX',
          contract_symbol: 'O:SPXW261207P07225000',
          expiration: '2026-12-07',
          right: 'P',
          side: 'at_bid',
          kind: 'order',
          contracts: 2,
          premium_usd: 2400,
          min_strike_usd: 7225,
          max_strike_usd: 7225,
          nbbo_bid_usd: 11.9,
          nbbo_ask_usd: 12.1,
          underlying_price_usd: null,
          occurred_at: tsIso(-5),
        },
        // Multi-leg SPX package at wild strike/price must NOT contaminate flowNbboBook
        {
          aggregate_id: 'spx-pkg-bad',
          ticker: 'SPX',
          contract_symbol: 'O:SPXW261207C07225000',
          expiration: '2026-12-07',
          right: 'C',
          kind: 'package',
          strategy: 'vertical_spread',
          leg_count: 2,
          premium_usd: 5000,
          min_strike_usd: 7225,
          max_strike_usd: 7225,
          nbbo_bid_usd: 99.0,
          nbbo_ask_usd: 100.0,
          occurred_at: tsIso(-1),
        },
        // SPY 0DTE
        {
          aggregate_id: 'spy-c',
          ticker: 'SPY',
          contract_symbol: 'O:SPY261207C00720000',
          expiration: '2026-12-07',
          right: 'C',
          kind: 'order',
          premium_usd: 450,
          min_strike_usd: 720,
          max_strike_usd: 720,
          nbbo_bid_usd: 1.15,
          nbbo_ask_usd: 1.17,
          underlying_price_usd: 720.2,
          occurred_at: tsIso(-6),
        },
        {
          aggregate_id: 'spy-p',
          ticker: 'SPY',
          contract_symbol: 'O:SPY261207P00720000',
          expiration: '2026-12-07',
          right: 'P',
          kind: 'order',
          premium_usd: 400,
          min_strike_usd: 720,
          max_strike_usd: 720,
          nbbo_bid_usd: 0.94,
          nbbo_ask_usd: 0.96,
          underlying_price_usd: 720.25,
          occurred_at: tsIso(-3),
        },
        // SNDK nearest Friday expiry (2026-12-11)
        {
          aggregate_id: 'sndk-c',
          ticker: 'SNDK',
          contract_symbol: 'O:SNDK261211C00045000',
          expiration: '2026-12-11',
          right: 'C',
          kind: 'order',
          premium_usd: 1200,
          min_strike_usd: 45,
          max_strike_usd: 45,
          nbbo_bid_usd: 2.1,
          nbbo_ask_usd: 2.3,
          underlying_price_usd: 45.1,
          occurred_at: tsIso(-10),
        },
        {
          aggregate_id: 'sndk-p',
          ticker: 'SNDK',
          contract_symbol: 'O:SNDK261211P00045000',
          expiration: '2026-12-11',
          right: 'P',
          kind: 'order',
          premium_usd: 1100,
          min_strike_usd: 45,
          max_strike_usd: 45,
          nbbo_bid_usd: 1.9,
          nbbo_ask_usd: 2.1,
          underlying_price_usd: 45.12,
          occurred_at: tsIso(-4),
        },
        // GOOGL async spot-drifted legs (288 vs 292 -> 1.38% > 0.35% guardrail) must be rejected
        {
          aggregate_id: 'googl-c',
          ticker: 'GOOGL',
          contract_symbol: 'O:GOOGL261207C00290000',
          expiration: '2026-12-07',
          right: 'C',
          kind: 'order',
          premium_usd: 200,
          min_strike_usd: 290,
          max_strike_usd: 290,
          nbbo_bid_usd: 1.5,
          nbbo_ask_usd: 1.7,
          underlying_price_usd: 288.0,
          occurred_at: tsIso(-40),
        },
        {
          aggregate_id: 'googl-p',
          ticker: 'GOOGL',
          contract_symbol: 'O:GOOGL261207P00290000',
          expiration: '2026-12-07',
          right: 'P',
          kind: 'order',
          premium_usd: 200,
          min_strike_usd: 290,
          max_strike_usd: 290,
          nbbo_bid_usd: 1.1,
          nbbo_ask_usd: 1.3,
          underlying_price_usd: 292.0,
          occurred_at: tsIso(-2),
        },
      ]);

      const min1Sec = Math.floor(fakeNowMs / 60_000) * 60;
      await internal.recordAtmStraddleMinute(fakeNowMs, '2026-12-07');

      const [spx1, spy1, sndk1, googl1] = await Promise.all([
        marketStore.getStraddleRange('SPX', min1Sec, min1Sec),
        marketStore.getStraddleRange('SPY', min1Sec, min1Sec),
        marketStore.getStraddleRange('SNDK', min1Sec, min1Sec),
        marketStore.getStraddleRange('GOOGL', min1Sec, min1Sec),
      ]);

      assert.equal(spx1.length, 1, 'SPX must fallback to flowNbboBook when /v1/stream nbboBook is empty');
      assert.equal(spx1[0]!.source, 'do-flow-nbbo');
      assert.equal(spx1[0]!.strike, 7225);
      assert.equal(spx1[0]!.straddle, 23.2);
      assert.ok(spx1[0]!.spot > 7223 && spx1[0]!.spot < 7225, 'Put-Call Parity inferred SPX spot ~7224.2');
      assert.ok(spx1[0]!.callIv !== null && spx1[0]!.putIv !== null);

      assert.equal(spy1.length, 1);
      assert.equal(spy1[0]!.source, 'do-flow-nbbo');
      assert.equal(spy1[0]!.straddle, 2.11);

      assert.equal(sndk1.length, 1, 'SNDK must select Friday front expiry 2026-12-11 automatically');
      assert.equal(sndk1[0]!.source, 'do-flow-nbbo');
      assert.equal(sndk1[0]!.straddle, 4.2);

      const googlQuotes = Array.from(internal.flowNbboBook.get('GOOGL')?.values() ?? []);
      assert.equal(
        computeAtmStraddleFromFlowQuotes({
          ticker: 'GOOGL',
          etDate: '2026-12-07',
          nowMs: fakeNowMs,
          minSec: min1Sec,
          quotes: googlQuotes,
          latestSpot: 292.0,
          allowApprox: false,
        }),
        null,
        'async spot-drifted legs (>0.35%) must still be rejected by Tier 1 do-flow-nbbo',
      );
      assert.equal(googl1.length, 1, 'recordAtmStraddleMinute falls back to Tier 2 causal IV BS re-marking');
      assert.equal(googl1[0]!.source, 'do-flow-approx');
      assert.equal(googl1[0]!.spot, 292);
      assert.ok(googl1[0]!.straddle > 3.5, 'BS re-marking at live spot avoids raw async-pair distortion');
      assert.equal(googl1[0]!.callIv, googl1[0]!.putIv);

      // 2. Next minute with primary nbboBook populated: SPX must prefer primary 'do-nbbo'
      fakeNowMs += 60_000;
      const min2Sec = Math.floor(fakeNowMs / 60_000) * 60;
      internal.latestSpot = 7226;
      internal.nbboBook.set('SPXW261207C07225000', {
        occNoPrefix: 'SPXW261207C07225000',
        expiry: '2026-12-07',
        right: 'CALL',
        strike: 7225,
        bid: 12.0,
        ask: 12.4,
        mid: 12.2,
        bidSize: 5,
        askSize: 5,
        eventTsMs: fakeNowMs - 1000,
        recvTsMs: fakeNowMs - 1000,
      });
      internal.nbboBook.set('SPXW261207P07225000', {
        occNoPrefix: 'SPXW261207P07225000',
        expiry: '2026-12-07',
        right: 'PUT',
        strike: 7225,
        bid: 11.0,
        ask: 11.4,
        mid: 11.2,
        bidSize: 5,
        askSize: 5,
        eventTsMs: fakeNowMs - 1000,
        recvTsMs: fakeNowMs - 1000,
      });
      await internal.recordAtmStraddleMinute(fakeNowMs, '2026-12-07');
      const spx2 = await marketStore.getStraddleRange('SPX', min2Sec, min2Sec);
      assert.equal(spx2.length, 1);
      assert.equal(spx2[0]!.source, 'do-nbbo', 'SPX must prefer primary /v1/stream NBBO over flow fallback');
      assert.equal(spx2[0]!.straddle, 23.4);

      // 3. POST /internal/control { action: 'reset_cap' } clears 4009 cap, resets activeSec=0, and persists KV snapshot
      const resetCtxStorage = new Map<string, unknown>();
      resetCtxStorage.set('dailyStats', {
        date: '2026-12-07',
        activeSec: 44_295,
        estEgressBytes: 16_108_214_757,
        flowEgressBytes: 0,
        d1RowsWritten: 100,
        r2Puts: 10,
        r2BytesWritten: 1024,
        nbboRowsArchived: 0,
        flowRowsArchived: 0,
        tickRowsArchived: 0,
        futuBarsWritten: 0,
        heatmapCreditsUsed: 0,
        r2DroppedEntries: 0,
        capTrippedReason: 'Upstream Yehangshe 4009 close: daily 20 GB limit',
      });
      let resetBlockPromise: Promise<unknown> = Promise.resolve();
      const resetCtx = {
        id: { toString: () => 'do-reset-cap-test' },
        storage: {
          async get<T = unknown>(k: string) {
            return resetCtxStorage.get(k) as T | undefined;
          },
          async put(k: string, v: unknown) {
            resetCtxStorage.set(k, v);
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
          const next = resetBlockPromise.then(fn, fn);
          resetBlockPromise = next.catch(() => undefined);
          return next;
        },
      };
      const makeQuickMockWs = () => ({
        accept() {},
        send() {},
        close() {},
        addEventListener() {},
      });
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream' || url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return { status: 101, webSocket: makeQuickMockWs(), text: async () => '' } as unknown as Response;
        }
        if (url.startsWith('https://api.yehangshe.com/v1/stocks/index-price/')) {
          return Response.json({ data: { price: 7225, as_of: '2026-12-07T16:15:00Z' } });
        }
        throw new Error(`Unexpected fetch URL in reset_cap test: ${url}`);
      }) as typeof fetch;

      const doReset = new MarketCollectorDO(resetCtx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doReset as unknown as { stopInMemoryIntervals: () => void });
      await resetCtx.blockConcurrencyWhile(async () => {});

      const beforeStatus = (await (await doReset.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(beforeStatus.streamWsState, 'paused-cap');
      assert.equal(beforeStatus.dailyStats.activeSec, 44_295);

      const resetRes = await doReset.fetch(
        new Request('https://collector/internal/control', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'reset_cap' }),
        }),
      );
      const resetJson = (await resetRes.json()) as { ok: boolean; status: CollectorStatusResponse };
      assert.equal(resetJson.ok, true);
      assert.equal(resetJson.status.dailyStats.capTrippedReason, null);
      assert.equal(resetJson.status.dailyStats.activeSec, 0);
      assert.notEqual(resetJson.status.streamWsState, 'paused-cap');

      const savedKvRaw = await marketStore.getKv('collector_daily_stats_history_v1');
      assert.ok(savedKvRaw);
      const savedKv = JSON.parse(savedKvRaw) as Record<string, { activeSec: number; capTrippedReason: string | null }>;
      assert.equal(savedKv['2026-12-07']?.activeSec, 0);
      assert.equal(savedKv['2026-12-07']?.capTrippedReason, null);
    } finally {
      for (const inst of doInstances) {
        inst.stopInMemoryIntervals();
      }
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports concurrent YHS option-quotes + Futu overnight WS, dynamic 04:00/20:06 equity subs, causal spot hierarchy, midnight GTH preservation, and extended straddles without polluting Flow Pulse', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-gth-extended-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    let fakeNowMs = etWallTimeToEpochMs('2026-12-07', 20, 15); // Mon 20:15 ET: GTH Night + Futu Overnight concurrently!
    Date.now = () => fakeNowMs;

    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      const masterSecret = 'gth-extended-secret-1234';
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      await marketStore.upsertAccount({
        username: 'gth-user',
        passwordHash: await hashPassword('pw-gth-99999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-gth-key-0001', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: await encryptSecret(
          JSON.stringify({
            clientId: 'gth-client',
            redirectUri: 'https://example.com/cb',
            scope: 'quote:read',
            accessToken: 'futu-access-gth',
            refreshToken: 'futu-refresh-gth',
            expiresAtMs: fakeNowMs + 86_400_000,
            updatedAtMs: fakeNowMs,
          }),
          masterSecret,
        ),
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'SPY', 'QQQ'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs,
      });

      // Seed daily mapping & previous close for US..SPX (basis = +25, ratio = 10)
      await marketStore.upsertDailyMapping('US..SPX', {
        date: '2026-12-07',
        basis: 25.0,
        ratio: 10.0,
        basisSource: 'live-aligned',
        ratioSource: 'live-aligned',
      });
      await marketStore.upsertBars(
        'US..SPX',
        2,
        [{ time: Math.floor(Date.UTC(2026, 11, 7, 5, 0, 0) / 1000), open: 6040, high: 6055, low: 6035, close: 6050, volume: 0 }],
        'futu-eod-daily',
      );

      const d1 = marketStore.getD1Adapter();
      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-gth-test' },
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

      const streamSent: Array<Record<string, unknown>> = [];
      const streamListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockStreamWs = {
        accept() {},
        send(raw: string) {
          streamSent.push(JSON.parse(raw) as Record<string, unknown>);
        },
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = streamListeners.get(type) ?? [];
          arr.push(fn);
          streamListeners.set(type, arr);
        },
      };

      const flowListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockFlowWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = flowListeners.get(type) ?? [];
          arr.push(fn);
          flowListeners.set(type, arr);
        },
      };

      const futuSent: Array<Record<string, unknown>> = [];
      const futuListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockFutuWs = {
        accept() {},
        send(raw: string) {
          futuSent.push(JSON.parse(raw) as Record<string, unknown>);
        },
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = futuListeners.get(type) ?? [];
          arr.push(fn);
          futuListeners.set(type, arr);
        },
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream') {
          return { status: 101, webSocket: mockStreamWs, text: async () => '' } as unknown as Response;
        }
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return { status: 101, webSocket: mockFlowWs, text: async () => '' } as unknown as Response;
        }
        if (url === 'https://webapi-quote.futunn.com/ws') {
          return { status: 101, webSocket: mockFutuWs, text: async () => '' } as unknown as Response;
        }
        if (url.startsWith('https://api.yehangshe.com/v1/stocks/index-price/')) {
          return Response.json({ data: { price: 6050, as_of: '2026-12-07T21:00:00Z' } });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        ensureScheduleState: (allowSleep: boolean) => Promise<void>;
        ensurePrevCloseAndSkewbotHydrated: (sessionDate: string) => Promise<void>;
        resetDailyStatsIfNeeded: (etDate: string, activeOptionExpiry?: string | null) => void;
        resolveSpxReferenceSpot: (nowMs: number, win: UsMarketWindowState, targetExpiry?: string | null) => number | null;
        onFast5sTick: () => Promise<void>;
        recordAtmStraddleMinute: (nowMs: number, etDate: string, win?: UsMarketWindowState) => Promise<void>;
        latestSpot: number | null;
        latestSpxCashTickAtMs: number;
        spxPrevClose: number;
        spxLatestBasis: number | null;
        spxLatestRatio: number | null;
        lastSpotByTicker: Map<string, { price: number; tsMs: number }>;
        nbboBook: Map<string, { occNoPrefix: string; expiry: string; right: 'CALL' | 'PUT'; strike: number; bid: number; ask: number; mid: number; bidSize: number; askSize: number; eventTsMs: number; recvTsMs: number }>;
        subscribedContracts: string[];
        subscribedCenterStrike: number | null;
        frontExpiry: string | null;
        skewbotSession: unknown;
        latestFlowPulseResult: unknown;
        flowPulseGenerations: unknown[];
        cumFlowByContract: Map<string, unknown>;
      };

      const waitFor = async (pred: () => boolean, label: string) => {
        for (let i = 0; i < 40; i++) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for ${label}`);
      };

      // 1. Mon 20:15 ET GTH Night: BOTH streamWs AND futuWs open concurrently; streamWs subscribes ONLY option-quotes!
      await internal.ensureScheduleState(false);
      await waitFor(
        () =>
          (streamListeners.get('message')?.length ?? 0) > 0 &&
          futuSent.some((m) => m.action === 'auth'),
        'concurrent GTH streamWs & FutuWS handshake',
      );
      for (const fn of streamListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }
      for (const fn of futuListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ event: 'auth', data: { ret_code: 0 } }) });
      }

      const stNight = (await (await doInst.fetch(new Request('https://collector/internal/status'))).json()) as CollectorStatusResponse;
      assert.equal(stNight.streamWsState, 'connected', 'streamWs must run during 20:15 ET GTH Night');
      assert.equal(stNight.futuWsState, 'connected', 'futuWs must run concurrently during 20:15 ET GTH Night');
      assert.equal(stNight.flowWsState, 'sleeping', 'flowWs must sleep during 20:15 ET GTH Night');
      assert.equal(stNight.frontExpiry, '2026-12-08', 'GTH Night must subscribe to next trading day SPXW expiry');
      assert.equal(
        streamSent.some((m) => m.type === 'subscribe' && m.channel === 'option-quotes'),
        true,
        'streamWs must subscribe option-quotes during GTH Night',
      );
      assert.equal(
        streamSent.some((m) => m.type === 'subscribe' && (m.channel === 'stock-trades' || m.channel === 'index-price')),
        false,
        'streamWs must NOT subscribe stock-trades/index-price before 04:00 ET',
      );

      // 2. Midnight rollover (Tue 00:01 ET) must preserve active GTH Night SPXW subscription & nbboBook
      internal.nbboBook.set('SPXW261208C06050000', {
        occNoPrefix: 'SPXW261208C06050000',
        expiry: '2026-12-08',
        right: 'CALL',
        strike: 6050,
        bid: 18.0,
        ask: 18.4,
        mid: 18.2,
        bidSize: 10,
        askSize: 10,
        eventTsMs: fakeNowMs,
        recvTsMs: fakeNowMs,
      });
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 0, 1);
      await internal.ensureScheduleState(false);
      assert.equal(internal.frontExpiry, '2026-12-08');
      assert.equal(internal.nbboBook.has('SPXW261208C06050000'), true, 'midnight rollover preserves active GTH nbboBook');
      assert.ok(internal.subscribedContracts.length > 0, 'midnight rollover preserves subscribed SPXW contracts');

      // 3. At 04:00 ET Equities Open, streamWs dynamically adds index-price & stock-trades WITHOUT dropping option-quotes
      streamSent.length = 0;
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 4, 0);
      await internal.ensureScheduleState(false);
      assert.equal(streamSent.some((m) => m.type === 'subscribe' && m.channel === 'index-price'), true);
      assert.equal(streamSent.some((m) => m.type === 'subscribe' && m.channel === 'stock-trades'), true);
      assert.equal(streamSent.some((m) => m.type === 'unsubscribe' && m.channel === 'option-quotes'), false);

      // And at 20:06 ET (before 20:13 Night GTH), equities are dynamically unsubscribed without closing streamWs
      streamSent.length = 0;
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 20, 14);
      const preNightWin = getUsMarketWindowState(fakeNowMs, true, 0, true);
      internal.frontExpiry = '2026-12-09';
      await internal.ensureScheduleState(false);
      assert.equal(preNightWin.isYehangsheHours, false);
      assert.equal(streamSent.some((m) => m.type === 'unsubscribe' && m.channel === 'index-price'), true);
      assert.equal(streamSent.some((m) => m.type === 'unsubscribe' && m.channel === 'stock-trades'), true);

      // 4. Causal resolveSpxReferenceSpot hierarchy:
      // Reset to Tue 2026-12-08 05:50 ET GTH Morning
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 5, 50);
      const gthWin = getUsMarketWindowState(fakeNowMs, false, 0, true);
      internal.frontExpiry = '2026-12-08';
      internal.spxPrevClose = 6050;
      internal.spxLatestBasis = 25;
      internal.spxLatestRatio = 10;
      internal.latestSpot = 6048;
      internal.latestSpxCashTickAtMs = fakeNowMs - 500_000; // stale cash
      internal.lastSpotByTicker.clear();
      internal.nbboBook.clear();

      // Only stale cash + prevClose -> fallback to latestSpot/prevClose
      assert.equal(internal.resolveSpxReferenceSpot(fakeNowMs, gthWin, '2026-12-08'), 6048);

      // Add Put-Call Parity paired NBBO at K=6060 (C=12.0, P=10.5 -> PCP = 6061.5)
      internal.nbboBook.set('SPXW261208C06060000', {
        occNoPrefix: 'SPXW261208C06060000',
        expiry: '2026-12-08',
        right: 'CALL',
        strike: 6060,
        bid: 11.8,
        ask: 12.2,
        mid: 12.0,
        bidSize: 5,
        askSize: 5,
        eventTsMs: fakeNowMs - 1000,
        recvTsMs: fakeNowMs - 1000,
      });
      internal.nbboBook.set('SPXW261208P06060000', {
        occNoPrefix: 'SPXW261208P06060000',
        expiry: '2026-12-08',
        right: 'PUT',
        strike: 6060,
        bid: 10.3,
        ask: 10.7,
        mid: 10.5,
        bidSize: 5,
        askSize: 5,
        eventTsMs: fakeNowMs - 1000,
        recvTsMs: fakeNowMs - 1000,
      });
      assert.equal(internal.resolveSpxReferenceSpot(fakeNowMs, gthWin, '2026-12-08'), 6061.5, 'PCP overrides stale cash');

      // Add fresh ESmain (6088 - 25 = 6063) -> overrides PCP
      internal.lastSpotByTicker.set('ESMAIN', { price: 6088, tsMs: fakeNowMs - 20_000 });
      assert.equal(internal.resolveSpxReferenceSpot(fakeNowMs, gthWin, '2026-12-08'), 6063, 'fresh ESmain - basis overrides PCP');

      // Add fresher SPY (606.8 * 10 = 6068) -> overrides older ESmain
      internal.lastSpotByTicker.set('SPY', { price: 606.8, tsMs: fakeNowMs - 2_000 });
      assert.equal(internal.resolveSpxReferenceSpot(fakeNowMs, gthWin, '2026-12-08'), 6068, 'fresher SPY * ratio overrides older ESmain');

      // Add fresh cash tick (6069.5) -> highest priority
      internal.latestSpot = 6069.5;
      internal.latestSpxCashTickAtMs = fakeNowMs - 1_000;
      assert.equal(internal.resolveSpxReferenceSpot(fakeNowMs, gthWin, '2026-12-08'), 6069.5, 'fresh cash SPX tick takes top priority');

      // 5. Extended-session recordAtmStraddleMinute & Flow Pulse strict RTH isolation:
      // GTH Morning 05:50 ET SPX straddle recorded at K=6060 (when reference spot = 6061.5 via PCP)
      internal.latestSpxCashTickAtMs = 0;
      internal.lastSpotByTicker.clear();
      const minGthSec = Math.floor(fakeNowMs / 60_000) * 60;
      await internal.recordAtmStraddleMinute(fakeNowMs, '2026-12-08', gthWin);
      const spxGthRows = await marketStore.getStraddleRange('SPX', minGthSec, minGthSec);
      assert.equal(spxGthRows.length, 1, 'SPX ATM straddle records during GTH Morning');
      assert.equal(spxGthRows[0]!.source, 'do-nbbo');
      assert.equal(spxGthRows[0]!.straddle, 22.5);

      // Pre-market Flow 07:45 ET -> flowWs connects; SPY pre-market flow creates SPY straddle; Flow Pulse stays null (non-RTH)
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 7, 45);
      await internal.ensureScheduleState(false);
      await waitFor(() => (flowListeners.get('message')?.length ?? 0) > 0, 'pre-market flowWs connect');
      for (const fn of flowListeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            type: 'flow',
            channel: 'flow',
            rows: [
              {
                aggregate_id: 'pre-spy-c',
                ticker: 'SPY',
                contract_symbol: 'O:SPY261208C00607000',
                expiration: '2026-12-08',
                right: 'C',
                kind: 'order',
                contracts: 5,
                premium_usd: 900,
                min_strike_usd: 607,
                max_strike_usd: 607,
                nbbo_bid_usd: 1.78,
                nbbo_ask_usd: 1.82,
                underlying_price_usd: 607.1,
                occurred_at: new Date(fakeNowMs - 2000).toISOString(),
              },
              {
                aggregate_id: 'pre-spy-p',
                ticker: 'SPY',
                contract_symbol: 'O:SPY261208P00607000',
                expiration: '2026-12-08',
                right: 'P',
                kind: 'order',
                contracts: 5,
                premium_usd: 850,
                min_strike_usd: 607,
                max_strike_usd: 607,
                nbbo_bid_usd: 1.68,
                nbbo_ask_usd: 1.72,
                underlying_price_usd: 607.1,
                occurred_at: new Date(fakeNowMs - 1000).toISOString(),
              },
            ],
          }),
        });
      }
      const preFlowWin = getUsMarketWindowState(fakeNowMs, false, 0, true);
      const minPreSec = Math.floor(fakeNowMs / 60_000) * 60;
      await internal.recordAtmStraddleMinute(fakeNowMs, '2026-12-08', preFlowWin);
      const spyPreRows = await marketStore.getStraddleRange('SPY', minPreSec, minPreSec);
      assert.equal(spyPreRows.length, 1, 'SPY pre-market 07:45 ET flow records ATM straddle');
      assert.equal(spyPreRows[0]!.source, 'do-flow-nbbo');
      assert.equal(spyPreRows[0]!.straddle, 3.5);

      // Even if SPX 0DTE flow arrives outside RTH, onFast5sTick must NOT update Flow Pulse
      internal.cumFlowByContract.set('6060_C', {
        strike: 6060,
        right: 'CALL',
        cumBuyUsd: 100_000,
        cumSellUsd: 0,
        cumBuyVol: 10,
        cumSellVol: 0,
        askSweep: false,
        bidSweep: false,
      });
      await internal.onFast5sTick();
      assert.equal(internal.latestFlowPulseResult, null, 'Flow Pulse must stay null outside RTH');
      assert.equal(internal.flowPulseGenerations.length, 0);

      // Cboe Curb 16:20 ET -> SPX ATM straddle rolls cleanly to next trading day expiry (2026-12-09)
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 16, 20);
      const curbWin = getUsMarketWindowState(fakeNowMs, false, 0, true);
      internal.frontExpiry = '2026-12-09';
      internal.latestSpot = 6065;
      internal.latestSpxCashTickAtMs = fakeNowMs - 1000;
      internal.nbboBook.set('SPXW261209C06065000', {
        occNoPrefix: 'SPXW261209C06065000',
        expiry: '2026-12-09',
        right: 'CALL',
        strike: 6065,
        bid: 16.0,
        ask: 16.4,
        mid: 16.2,
        bidSize: 5,
        askSize: 5,
        eventTsMs: fakeNowMs - 1000,
        recvTsMs: fakeNowMs - 1000,
      });
      internal.nbboBook.set('SPXW261209P06065000', {
        occNoPrefix: 'SPXW261209P06065000',
        expiry: '2026-12-09',
        right: 'PUT',
        strike: 6065,
        bid: 15.6,
        ask: 16.0,
        mid: 15.8,
        bidSize: 5,
        askSize: 5,
        eventTsMs: fakeNowMs - 1000,
        recvTsMs: fakeNowMs - 1000,
      });
      const minCurbSec = Math.floor(fakeNowMs / 60_000) * 60;
      await internal.recordAtmStraddleMinute(fakeNowMs, '2026-12-08', curbWin);
      const spxCurbRows = await marketStore.getStraddleRange('SPX', minCurbSec, minCurbSec);
      assert.equal(spxCurbRows.length, 1, 'SPX ATM straddle records during 16:20 ET Curb');
      assert.equal(spxCurbRows[0]!.sessionDate, '2026-12-09', 'Curb SPX straddle uses rolled next-day expiry');
      assert.equal(spxCurbRows[0]!.source, 'do-nbbo');
      assert.equal(spxCurbRows[0]!.straddle, 32.0);
    } finally {
      for (const inst of doInstances) {
        inst.stopInMemoryIntervals();
      }
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents infinite Opening GEX retries on no-0dte / metered-unavailable ticks and prefers 1-credit /live at 09:31 ET', async () => {
    const origFetch = globalThis.fetch;
    const dir = mkdtempSync(join(tmpdir(), 'spx-open-gex-guard-'));
    try {
      // 1. YehangsheRestClient.fetchOpeningDealerGex1m: no-0dte rows -> status 'fetched' with 0 GEX (not 'unavailable')
      const client = new YehangsheRestClient();
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                minute_at: '2026-12-08T14:32:00Z', // 09:32 ET (missing 09:31 row)
                session_date_et: '2026-12-08',
                state: 'no-0dte',
                spot_usd: 348.5,
                summary: { total_gex_usd: 0 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;

      const no0dteRes = await client.fetchOpeningDealerGex1m('test-key', 'AAPL', '2026-12-08');
      assert.equal(no0dteRes.status, 'fetched');
      assert.equal(no0dteRes.creditsUsed, 10);
      assert.equal(no0dteRes.record?.totalGexUsd, 0);
      assert.equal(no0dteRes.record?.regime, 'UNKNOWN');

      // Past 09:46 ET with non-matching rows (e.g. non-zero rows only at 10:00) -> 'not-found' (not 'unavailable')
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                minute_at: '2026-12-08T15:00:00Z', // 10:00 ET
                session_date_et: '2026-12-08',
                spot_usd: 349.0,
                summary: { total_gex_usd: 12345 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;
      const pastWindowRes = await client.fetchOpeningDealerGex1m('test-key', 'AAPL', '2026-12-08');
      assert.equal(pastWindowRes.status, 'not-found');
      assert.equal(pastWindowRes.record, null);

      // Single 09:30:00 ET row with state:'fresh', strikes:[], total_gex_usd:0 (exact Tuesday AAPL live payload):
      // - at 09:33 ET -> 'unavailable' (still inside opening window)
      // - at 10:00 ET -> 'fetched' (past wall-clock opening window, persists 0-GEX row so restarts spend 0u)
      globalThis.fetch = (async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                minute_at: '2026-12-08T14:30:00.000Z', // 09:30:00 ET
                session_date_et: '2026-12-08',
                state: 'fresh',
                spot_usd: 350.48,
                strikes: [],
                summary: { total_gex_usd: 0 },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )) as typeof fetch;
      const inWindowFreshZero = await client.fetchOpeningDealerGex1m(
        'test-key',
        'AAPL',
        '2026-12-08',
        etWallTimeToEpochMs('2026-12-08', 9, 33),
      );
      assert.equal(inWindowFreshZero.status, 'unavailable');
      assert.equal(inWindowFreshZero.record, null);

      const postWindowFreshZero = await client.fetchOpeningDealerGex1m(
        'test-key',
        'AAPL',
        '2026-12-08',
        etWallTimeToEpochMs('2026-12-08', 10, 0),
      );
      assert.equal(postWindowFreshZero.status, 'fetched');
      assert.equal(postWindowFreshZero.record?.totalGexUsd, 0);
      assert.equal(postWindowFreshZero.record?.snapshotTimeEt, '09:30:00');
      assert.equal(postWindowFreshZero.record?.regime, 'UNKNOWN');

      // 2. MarketCollectorDO.pollOpeningDealerGexBatch:
      //    - at 09:31:15 ET uses /live (1 credit) and records source 'yehangshe-1m-live'
      //    - at >= 09:32 ET stops immediately when metered unavailable (creditsUsed > 0) and caps unmetered 202 retries at 3
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      const heatmapStore = new SqliteHeatmapStore(join(dir, 'heatmap.db'));
      await Promise.all([marketStore.init(), heatmapStore.init()]);

      const masterSecret = 'open-gex-test-secret';
      await marketStore.upsertAccount({
        username: 'gex-user',
        passwordHash: await hashPassword('pw-gex-99999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-key-gex-test', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'AAPL', 'NVDA'],
          heatmapWatchlist: ['SPX', 'AAPL', 'NVDA'],
        }),
        updatedAt: Date.now(),
      });

      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-open-gex-test' },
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

      const doInst = new MarketCollectorDO(ctx, {
        DB: marketStore.getD1Adapter(),
        HEATMAP_DB: heatmapStore.getD1Adapter(),
        ACCOUNT_SECRET: masterSecret,
      } as CollectorDoEnv);
      await blockPromise;

      const internal = doInst as unknown as {
        pollOpeningDealerGexBatch: (
          sessionDate: string,
          nowMs: number,
          clock: ReturnType<typeof getEtClockSnapshot>,
        ) => Promise<void>;
        yehangshe: YehangsheRestClient;
        dailyStats: { heatmapCreditsUsed: number };
      };

      let liveCalls = 0;
      let histCalls = 0;
      let nvdaCalls = 0;

      internal.yehangshe.fetchDealerGexLive = async (_apiKey, ticker) => {
        liveCalls += 1;
        if (ticker === 'SPX') {
          return {
            status: 'fetched',
            creditsUsed: 1,
            sessionDate: '2026-12-08',
            snapshotAt: '2026-12-08T14:31:15Z',
            snapshotTimeEt: '09:31:15',
            totalGexUsd: 1_500_000_000,
            spotUsd: 6050,
            gammaFlipUsd: 6025,
            kingStrikeUsd: 6050,
            callWallStrikeUsd: 6100,
            putWallStrikeUsd: 6000,
            regime: 'POS_GAMMA',
            state: 'fresh',
          };
        }
        return { status: 'unavailable', creditsUsed: 0, retryAfterSec: 5 };
      };

      internal.yehangshe.fetchOpeningDealerGex1m = async (_apiKey, ticker) => {
        histCalls += 1;
        if (ticker === 'AAPL') {
          // Simulate a weird metered unavailable response: MUST stop immediately after 1 call
          return { status: 'unavailable', record: null, creditsUsed: 10, retryAfterSec: 15 };
        }
        nvdaCalls += 1;
        // Simulate unmetered 202 materializing: MUST stop after 3 attempts
        return { status: 'unavailable', record: null, creditsUsed: 0, retryAfterSec: 5 };
      };

      // Step A: 09:31:15 ET -> calls /live once per ticker (3 live calls, 0 history-1m calls), persists SPX as yehangshe-1m-live
      const t0931 = etWallTimeToEpochMs('2026-12-08', 9, 31) + 15_000;
      await internal.pollOpeningDealerGexBatch('2026-12-08', t0931, getEtClockSnapshot(t0931));
      assert.equal(liveCalls, 3);
      assert.equal(histCalls, 0);
      assert.equal(internal.dailyStats.heatmapCreditsUsed, 1);
      const spxOpen = await heatmapStore.getOpeningDealerGex('SPX', '2026-12-08');
      assert.equal(spxOpen?.source, 'yehangshe-1m-live');
      assert.equal(spxOpen?.totalGexUsd, 1_500_000_000);

      // Step B: 09:35..10:00 ET across 6 spaced ticks -> AAPL called ONCE (stopped by creditsUsed>0 guard), NVDA capped at 3 attempts
      const base0935 = etWallTimeToEpochMs('2026-12-08', 9, 35);
      for (let i = 0; i < 6; i++) {
        const tickMs = base0935 + i * 10 * 60_000;
        await internal.pollOpeningDealerGexBatch('2026-12-08', tickMs, getEtClockSnapshot(tickMs));
      }
      assert.equal(histCalls, 4, '1 metered AAPL call + max 3 unmetered NVDA retries = 4 total calls');
      assert.equal(nvdaCalls, 3);
      assert.equal(internal.dailyStats.heatmapCreditsUsed, 11);

      doInst.stopInMemoryIntervals();
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('recovers stock-trades on subscription error, unacked retry, and silent-channel watchdog without dropping option-quotes', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-stock-watchdog-'));
    const origFetch = globalThis.fetch;
    const origDateNow = Date.now;
    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];
    try {
      let fakeNowMs = etWallTimeToEpochMs('2026-12-09', 5, 18);
      Date.now = () => fakeNowMs;

      const masterSecret = 'stock-watchdog-secret-1234';
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      await marketStore.upsertAccount({
        username: 'watchdog-user',
        passwordHash: await hashPassword('pw-watchdog-99', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-key-watchdog-01', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'GOOGL', 'NVDA', 'AAPL'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs,
      });
      await marketStore.upsertBars(
        'US..SPX',
        2,
        [{ time: Math.floor(Date.UTC(2026, 11, 8, 5, 0, 0) / 1000), open: 6050, high: 6060, low: 6040, close: 6055, volume: 0 }],
        'futu-1d',
      );

      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-stock-watchdog-test' },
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

      interface MockStreamSocket {
        id: number;
        sent: Array<Record<string, unknown>>;
        closed: boolean;
        listeners: Map<string, Array<(ev: unknown) => void>>;
      }
      const sockets: MockStreamSocket[] = [];
      let streamConnectCount = 0;

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream') {
          streamConnectCount += 1;
          const sock: MockStreamSocket = {
            id: streamConnectCount,
            sent: [],
            closed: false,
            listeners: new Map(),
          };
          sockets.push(sock);
          const ws = {
            accept() {},
            send(raw: string) {
              sock.sent.push(JSON.parse(raw) as Record<string, unknown>);
            },
            close() {
              sock.closed = true;
            },
            addEventListener(type: string, fn: (ev: unknown) => void) {
              const arr = sock.listeners.get(type) ?? [];
              arr.push(fn);
              sock.listeners.set(type, arr);
            },
          };
          return { status: 101, webSocket: ws, text: async () => '' } as unknown as Response;
        }
        if (url.startsWith('https://api.yehangshe.com/v1/stocks/index-price')) {
          return Response.json({ data: { price: 6055, as_of: new Date(fakeNowMs).toISOString() } });
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, {
        DB: marketStore.getD1Adapter(),
        ACCOUNT_SECRET: masterSecret,
      } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        ensureScheduleState: (allowSleep: boolean) => Promise<void>;
        onFast5sTick: () => Promise<void>;
        streamSubStockTickers: string[];
        streamEquitiesSubAcked: boolean;
        stockTradeSilentStage: 0 | 1;
        stockTradeConsecutiveReconnects: number;
        stockWatchlist?: string[];
        spotWatchlist: string[];
        forceReconnectStreamWs: (reason: string, nowMs: number) => void;
      };

      const waitFor = async (pred: () => boolean, label: string) => {
        for (let i = 0; i < 40; i++) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for ${label}`);
      };
      const dispatchOn = (sock: MockStreamSocket, msg: unknown) => {
        const data = JSON.stringify(msg);
        for (const fn of sock.listeners.get('message') ?? []) {
          fn({ data });
        }
      };

      // A. Initial connect + stock-trades error backoff + unacked retry + ACK
      await internal.ensureScheduleState(false);
      await waitFor(() => sockets.length === 1 && (sockets[0]!.listeners.get('message')?.length ?? 0) > 0, 'WS #1');
      const ws1 = sockets[0]!;
      dispatchOn(ws1, { type: 'hello' });
      assert.deepEqual(internal.streamSubStockTickers, ['GOOGL', 'NVDA', 'AAPL']);
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 1);

      // Simulate server rejecting stock-trades subscription -> clears streamSubStockTickers and backs off 15s
      dispatchOn(ws1, { type: 'error', id: 'do-eq', channel: 'stock-trades', code: '4000', message: 'sub rejected' });
      assert.deepEqual(internal.streamSubStockTickers, []);

      fakeNowMs += 5_000;
      await internal.onFast5sTick();
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 1, 'must respect 15s error backoff');

      fakeNowMs += 11_000; // +16s
      await internal.onFast5sTick();
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 2, 'must re-subscribe after 15s backoff');
      assert.equal(internal.streamEquitiesSubAcked, false);

      // Unacked retry at +15s and +30s (capped at 2 retries)
      fakeNowMs += 15_000;
      await internal.onFast5sTick();
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 3);
      fakeNowMs += 15_000;
      await internal.onFast5sTick();
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 4);
      fakeNowMs += 15_000;
      await internal.onFast5sTick();
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 4, 'unacked retries capped at 2');

      dispatchOn(ws1, { type: 'subscribed', id: 'do-eq', channel: 'stock-trades' });
      assert.equal(internal.streamEquitiesSubAcked, true);

      // B. Silent channel watchdog during extended hours (180s threshold -> hot-resubscribe -> +60s reconnect),
      //    even while option-quotes is actively receiving NBBO frames!
      dispatchOn(ws1, {
        channel: 'option-quotes',
        rows: [{ contract_symbol: 'SPXW261209C06055000', bid_usd: 15, ask_usd: 15.5, quoted_at: fakeNowMs }],
      });
      fakeNowMs += 165_000; // total 180s since last streamEquitiesSubSentAtMs (which was at second unacked retry)
      await internal.onFast5sTick();
      assert.equal(internal.stockTradeSilentStage, 1, 'stage 0 hot-resubscribe must fire at 180s extended silence');
      assert.equal(ws1.closed, false, 'stage 0 must NOT close WS');
      assert.equal(ws1.sent.some((m) => m.type === 'unsubscribe' && m.id === 'do-eq-unsub'), true);
      assert.equal(ws1.sent.filter((m) => m.id === 'do-eq' && m.type === 'subscribe').length, 5);

      fakeNowMs += 60_000;
      await internal.onFast5sTick();
      assert.equal(ws1.closed, true, 'stage 1 must force reconnect after +60s silent grace');
      assert.equal(internal.stockTradeConsecutiveReconnects, 1);

      fakeNowMs += 3_000;
      await internal.onFast5sTick();
      await waitFor(() => sockets.length === 2 && (sockets[1]!.listeners.get('message')?.length ?? 0) > 0, 'WS #2');
      const ws2 = sockets[1]!;
      dispatchOn(ws2, { type: 'hello' });

      // Receiving a real stock-trades frame resets stage & consecutive reconnect count
      dispatchOn(ws2, {
        channel: 'stock-trades',
        rows: [{ ticker: 'GOOGL', price_usd: 282.5, size: 10, condition: 1, reported_at: fakeNowMs }],
      });
      assert.equal(internal.stockTradeConsecutiveReconnects, 0);
      assert.equal(internal.stockTradeSilentStage, 0);

      // C. RTH 90s threshold + 5m escalated cooldown after 2 consecutive silent reconnects
      fakeNowMs = etWallTimeToEpochMs('2026-12-09', 10, 0);
      await internal.ensureScheduleState(false);
      dispatchOn(ws2, {
        channel: 'stock-trades',
        rows: [{ ticker: 'GOOGL', price_usd: 284.0, size: 50, condition: 1, reported_at: fakeNowMs }],
      });

      // Silent 90s in RTH -> stage 0 hot-resubscribe, +60s -> reconnect #1 (ws2 closed)
      fakeNowMs += 90_000;
      await internal.onFast5sTick();
      assert.equal(internal.stockTradeSilentStage, 1);
      fakeNowMs += 60_000;
      await internal.onFast5sTick();
      assert.equal(ws2.closed, true);
      assert.equal(internal.stockTradeConsecutiveReconnects, 1);

      fakeNowMs += 3_000;
      await internal.onFast5sTick();
      await waitFor(() => sockets.length === 3 && (sockets[2]!.listeners.get('message')?.length ?? 0) > 0, 'WS #3');
      const ws3 = sockets[2]!;
      dispatchOn(ws3, { type: 'hello' });
      dispatchOn(ws3, { type: 'subscribed', id: 'do-eq', channel: 'stock-trades' });

      // Silent 90s + 60s -> reconnect #2 (ws3 closed), sets 5m escalated cooldown
      fakeNowMs += 90_000;
      await internal.onFast5sTick();
      fakeNowMs += 60_000;
      await internal.onFast5sTick();
      assert.equal(ws3.closed, true);
      assert.equal(internal.stockTradeConsecutiveReconnects, 2);

      fakeNowMs += 3_000;
      await internal.onFast5sTick();
      await waitFor(() => sockets.length === 4 && (sockets[3]!.listeners.get('message')?.length ?? 0) > 0, 'WS #4');
      const ws4 = sockets[3]!;
      dispatchOn(ws4, { type: 'hello' });
      dispatchOn(ws4, { type: 'subscribed', id: 'do-eq', channel: 'stock-trades' });

      // Stage 0 runs at +90s, but Stage 1 reconnect must wait for the 5m escalated cooldown!
      fakeNowMs += 90_000;
      await internal.onFast5sTick();
      assert.equal(internal.stockTradeSilentStage, 1);
      fakeNowMs += 60_000;
      await internal.onFast5sTick();
      assert.equal(ws4.closed, false, 'must NOT reconnect again before 5m escalated cooldown');

      fakeNowMs += 200_000;
      await internal.onFast5sTick();
      assert.equal(ws4.closed, true, 'must reconnect once 5m escalated cooldown elapses');

      // D. Post-close 20:01 ET & illiquid single-ticker guards must NOT trigger silent watchdog
      fakeNowMs += 3_000;
      await internal.onFast5sTick();
      await waitFor(() => sockets.length === 5 && (sockets[4]!.listeners.get('message')?.length ?? 0) > 0, 'WS #5');
      const ws5 = sockets[4]!;
      dispatchOn(ws5, { type: 'hello' });
      dispatchOn(ws5, { type: 'subscribed', id: 'do-eq', channel: 'stock-trades' });

      fakeNowMs = etWallTimeToEpochMs('2026-12-09', 20, 1);
      await internal.onFast5sTick();
      fakeNowMs += 200_000; // 20:04:20 ET (still inside 20:05 ET isYehangsheHours, >= 20:00 ET)
      await internal.onFast5sTick();
      assert.equal(internal.stockTradeSilentStage, 0, 'watchdog must not trigger at >= 20:00 ET post-close');

      // Single illiquid stock during 10:00 ET
      fakeNowMs = etWallTimeToEpochMs('2026-12-09', 10, 10);
      await marketStore.upsertAccount({
        username: 'watchdog-user',
        passwordHash: await hashPassword('pw-watchdog-99', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-key-watchdog-01', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'ILLQ'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs,
      });
      await internal.ensureScheduleState(false);
      assert.deepEqual(internal.streamSubStockTickers, ['ILLQ']);
      dispatchOn(ws5, { type: 'subscribed', id: 'do-eq', channel: 'stock-trades' });
      fakeNowMs += 200_000;
      await internal.onFast5sTick();
      assert.equal(internal.stockTradeSilentStage, 0, 'watchdog must not trigger on a single illiquid stock');
    } finally {
      for (const inst of doInstances) {
        inst.stopInMemoryIntervals();
      }
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('connects Futu RTH index WS concurrently with Yehangshe, broadcasts immediate SPX volume deltas, and persists without disturbing Yehangshe aggregator', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-rth-futu-vol-'));
    const origDateNow = Date.now;
    const origFetch = globalThis.fetch;
    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      const d1 = marketStore.getD1Adapter();
      const masterSecret = 'rth-futu-ws-secret-0123456789abcdef';

      // Tue 2026-12-08 10:00:05 ET (RTH)
      let fakeNowMs = etWallTimeToEpochMs('2026-12-08', 10, 0) + 5_000;
      Date.now = () => fakeNowMs;

      await marketStore.upsertAccount({
        username: 'rth-futu-user',
        passwordHash: await hashPassword('pw-rth-futu-99', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-key-rth-01', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: await encryptSecret(
          JSON.stringify({
            accessToken: 'futu-rth-token-ok',
            refreshToken: 'futu-rth-refresh-ok',
            expiresAtMs: fakeNowMs + 3_600_000,
            updatedAtMs: fakeNowMs,
          }),
          masterSecret,
        ),
        settingsJson: JSON.stringify({ spotWatchlist: ['SPX', 'SPY'], heatmapWatchlist: ['SPX'] }),
        updatedAt: fakeNowMs,
      });

      const broadcastTicks: Array<Record<string, unknown>> = [];
      const mockBrowserTickWs = {
        send(raw: string) {
          broadcastTicks.push(JSON.parse(raw) as Record<string, unknown>);
        },
      } as unknown as WebSocket;

      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-rth-futu-test' },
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
        getWebSockets(tag?: string) {
          return tag === 'ticks' ? [mockBrowserTickWs] : [];
        },
        blockConcurrencyWhile<T>(fn: () => Promise<T>) {
          const next = blockPromise.then(fn, fn);
          blockPromise = next.catch(() => undefined);
          return next;
        },
      };

      const streamSent: Array<Record<string, unknown>> = [];
      const streamListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockStreamWs = {
        accept() {},
        send(raw: string) {
          streamSent.push(JSON.parse(raw) as Record<string, unknown>);
        },
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = streamListeners.get(type) ?? [];
          arr.push(fn);
          streamListeners.set(type, arr);
        },
      };

      const flowListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockFlowWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = flowListeners.get(type) ?? [];
          arr.push(fn);
          flowListeners.set(type, arr);
        },
      };

      const futuSockets: Array<{
        sent: Array<Record<string, unknown>>;
        listeners: Map<string, Array<(ev: unknown) => void>>;
        closed: boolean;
      }> = [];
      const createMockFutuWs = () => {
        const entry = {
          sent: [] as Array<Record<string, unknown>>,
          listeners: new Map<string, Array<(ev: unknown) => void>>(),
          closed: false,
        };
        futuSockets.push(entry);
        return {
          accept() {},
          send(raw: string) {
            entry.sent.push(JSON.parse(raw) as Record<string, unknown>);
          },
          close() {
            entry.closed = true;
          },
          addEventListener(type: string, fn: (ev: unknown) => void) {
            const arr = entry.listeners.get(type) ?? [];
            arr.push(fn);
            entry.listeners.set(type, arr);
          },
        };
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream') {
          return { status: 101, webSocket: mockStreamWs, text: async () => '' } as unknown as Response;
        }
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return { status: 101, webSocket: mockFlowWs, text: async () => '' } as unknown as Response;
        }
        if (url === 'https://webapi-quote.futunn.com/ws') {
          return { status: 101, webSocket: createMockFutuWs(), text: async () => '' } as unknown as Response;
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        ensureScheduleState: (allowSleep: boolean) => Promise<void>;
        flushD1Batches: () => Promise<void>;
        barAggregator: { checkpointDirtyOpenBars: (nowMs?: number) => Array<{ symbol: string }> };
      };

      const waitFor = async (pred: () => boolean, label: string) => {
        for (let i = 0; i < 40; i++) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for ${label}`);
      };

      await internal.ensureScheduleState(false);
      await waitFor(
        () =>
          (streamListeners.get('message')?.length ?? 0) > 0 &&
          futuSockets.length >= 1 &&
          futuSockets[0]!.sent.some((m) => m.action === 'auth'),
        'RTH concurrent YHS & Futu WS auth',
      );
      const futuWs1 = futuSockets[0]!;
      for (const fn of streamListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }
      for (const fn of futuWs1.listeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ event: 'auth', data: { ret_code: 0 } }) });
      }

      const stRth = (await (
        await doInst.fetch(new Request('https://collector/internal/status'))
      ).json()) as CollectorStatusResponse;
      assert.equal(stRth.streamWsState, 'connected');
      assert.equal(stRth.futuWsState, 'connected');
      assert.match(stRth.futuWsDetail, /RTH index volume connected/);

      const quoteSub = futuWs1.sent.find((m) => m.action === 'subscribe' && Array.isArray(m.quote));
      const tickerSub = futuWs1.sent.find((m) => m.action === 'subscribe' && Array.isArray(m.ticker));
      assert.deepEqual(quoteSub?.quote, ['US..SPX', 'US..NDX']);
      assert.equal(tickerSub, undefined, 'RTH index mode must subscribe quote only (no ticker)');

      // Emit a pre-RTH (09:29:30 ET) quote first -> must be ignored without polluting baseline
      const preRthMs = etWallTimeToEpochMs('2026-12-08', 9, 29) + 30_000;
      for (const fn of futuWs1.listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            type: 'QUOTE',
            symbol: 'US..SPX',
            data: { symbol: 'US..SPX', last_price: 6048, volume: 999999, data_time_ms: preRthMs },
          }),
        });
      }
      assert.equal(broadcastTicks.length, 0);

      // Emit Yehangshe US..SPX tick at t=10:00:05.000 -> broadcasts with source='yehangshe', does NOT throttle Futu tick 50ms later
      for (const fn of streamListeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            channel: 'index-price',
            rows: [{ ticker: 'SPX', index_points: 6050.25, as_of: new Date(fakeNowMs).toISOString() }],
          }),
        });
      }
      assert.equal(broadcastTicks.length, 1);
      assert.equal(broadcastTicks[0]!.source, 'yehangshe');

      // 50ms later: Futu QUOTE #1 (baseline volume = 0) -> delta = 0, does not get throttled or emit spurious jump
      fakeNowMs += 50;
      for (const fn of futuWs1.listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            type: 'QUOTE',
            symbol: 'US..SPX',
            data: { symbol: 'US..SPX', last_price: 6050.25, volume: 0, data_time_ms: fakeNowMs },
          }),
        });
      }

      // 60ms later: Futu QUOTE #2 (volume = 1200) -> delta = 1200, MUST broadcast immediately despite <250ms!
      fakeNowMs += 60;
      for (const fn of futuWs1.listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            type: 'QUOTE',
            symbol: 'US..SPX',
            data: { symbol: 'US..SPX', last_price: 6050.5, volume: 1200, data_time_ms: fakeNowMs },
          }),
        });
      }

      // 40ms later: out-of-order lower volume 900 -> delta = 0 (must NOT corrupt baseline)
      fakeNowMs += 40;
      for (const fn of futuWs1.listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            type: 'QUOTE',
            symbol: 'US..SPX',
            data: { symbol: 'US..SPX', last_price: 6050.4, volume: 900, data_time_ms: fakeNowMs },
          }),
        });
      }

      // 40ms later: Futu QUOTE #3 (volume = 1550) -> delta = 350 from 1200 (NOT 650 from 900!), immediate broadcast
      fakeNowMs += 40;
      for (const fn of futuWs1.listeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            type: 'QUOTE',
            symbol: 'US..SPX',
            data: { symbol: 'US..SPX', last_price: 6050.75, volume: 1550, data_time_ms: fakeNowMs },
          }),
        });
      }

      const futuVolTicks = broadcastTicks.filter((t) => t.source === 'futu' && Number(t.size) > 0);
      assert.equal(futuVolTicks.length, 2);
      assert.equal(futuVolTicks[0]!.ticker, 'SPX');
      assert.equal(futuVolTicks[0]!.size, 1200);
      assert.equal(futuVolTicks[1]!.ticker, 'SPX');
      assert.equal(futuVolTicks[1]!.size, 350);

      // Flush D1 batches: verify SPX bar has volume=1550 in DB while Yehangshe aggregator remains open/independent
      await internal.flushD1Batches();
      const spxBarSec = Math.floor(etWallTimeToEpochMs('2026-12-08', 10, 0) / 1000);
      const storedBars = await marketStore.getBarsRange('US..SPX', 1, { startSec: spxBarSec, endSec: spxBarSec });
      assert.equal(storedBars.length, 1);
      assert.equal(storedBars[0]!.volume, 1550);

      // Emit one fresh Yehangshe tick so barAggregator has a dirty open US..SPX bar before Futu WS closes
      fakeNowMs += 500;
      for (const fn of streamListeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            channel: 'index-price',
            rows: [{ ticker: 'SPX', index_points: 6050.8, as_of: new Date(fakeNowMs).toISOString() }],
          }),
        });
      }

      // Simulate Futu WS disconnect -> must NOT touch Yehangshe barAggregator dirty state
      for (const fn of futuWs1.listeners.get('close') ?? []) {
        fn({ code: 1006, reason: 'reset' });
      }
      assert.equal(
        internal.barAggregator.checkpointDirtyOpenBars(fakeNowMs + 500).some((b) => b.symbol === 'US..SPX'),
        true,
        'Futu WS close must not flush Yehangshe barAggregator',
      );

      // Advance past 5s reconnect backoff, reconnect Futu WS, and verify auth -> connected
      fakeNowMs += 6_000;
      await internal.ensureScheduleState(false);
      await waitFor(
        () =>
          futuSockets.length >= 2 &&
          futuSockets[1]!.sent.some((m) => m.action === 'auth'),
        'RTH Futu WS reconnect auth',
      );
      const futuWs2 = futuSockets[1]!;
      for (const fn of futuWs2.listeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ event: 'auth', data: { ret_code: 0 } }) });
      }
      const stReconn = (await (
        await doInst.fetch(new Request('https://collector/internal/status'))
      ).json()) as CollectorStatusResponse;
      assert.equal(stReconn.futuWsState, 'connected');

      // Transition to 16:03 ET Curb -> Futu WS closes and sleeps cleanly
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 16, 3);
      await internal.ensureScheduleState(false);
      const stCurb = (await (
        await doInst.fetch(new Request('https://collector/internal/status'))
      ).json()) as CollectorStatusResponse;
      assert.equal(stCurb.futuWsState, 'sleeping');
      assert.equal(futuWs2.closed, true);
    } finally {
      for (const inst of doInstances) {
        inst.stopInMemoryIntervals();
      }
      Date.now = origDateNow;
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('pushes live SPX straddle on WS straddle channel, triggers :50 persistence without duplicates, serves /internal/straddle-live, and replays cached point on handshake', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-straddle-ws-'));
    const origDateNow = Date.now;
    const origFetch = globalThis.fetch;
    const OrigResponse = globalThis.Response;
    const origWebSocketPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      const d1 = marketStore.getD1Adapter();
      const masterSecret = 'straddle-ws-secret-0123456789abcdef';

      // Tue 2026-12-08 10:00:05 ET (RTH)
      let fakeNowMs = etWallTimeToEpochMs('2026-12-08', 10, 0) + 5_000;
      Date.now = () => fakeNowMs;

      await marketStore.upsertAccount({
        username: 'straddle-ws-user',
        passwordHash: await hashPassword('pw-straddle-ws-99', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-strad-ws-01', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({ spotWatchlist: ['SPX', 'SPY'], heatmapWatchlist: ['SPX'] }),
        updatedAt: fakeNowMs,
      });

      const acceptedSockets: Array<{ tags: string[]; messages: Array<Record<string, unknown>> }> = [];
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

      const broadcastStraddleMsgs: Array<Record<string, unknown>> = [];
      const mockStraddleWs = {
        send(raw: string) {
          broadcastStraddleMsgs.push(JSON.parse(raw) as Record<string, unknown>);
        },
      } as unknown as WebSocket;

      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-straddle-ws-test' },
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
          return tag === 'straddle' ? [mockStraddleWs] : [];
        },
        blockConcurrencyWhile<T>(fn: () => Promise<T>) {
          const next = blockPromise.then(fn, fn);
          blockPromise = next.catch(() => undefined);
          return next;
        },
      };

      const streamListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockStreamWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = streamListeners.get(type) ?? [];
          arr.push(fn);
          streamListeners.set(type, arr);
        },
      };
      const flowListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockFlowWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = flowListeners.get(type) ?? [];
          arr.push(fn);
          flowListeners.set(type, arr);
        },
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream') {
          return { status: 101, webSocket: mockStreamWs, text: async () => '' } as unknown as Response;
        }
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return { status: 101, webSocket: mockFlowWs, text: async () => '' } as unknown as Response;
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        ensureScheduleState: (allowSleep: boolean) => Promise<void>;
        onFast5sTick: () => Promise<void>;
        nbboBook: Map<
          string,
          {
            occNoPrefix: string;
            expiry: string;
            right: 'CALL' | 'PUT';
            strike: number;
            bid: number;
            ask: number;
            mid: number;
            bidSize: number;
            askSize: number;
            eventTsMs: number;
            recvTsMs: number;
          }
        >;
      };

      const waitFor = async (pred: () => boolean, label: string) => {
        for (let i = 0; i < 40; i++) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for ${label}`);
      };

      await internal.ensureScheduleState(false);
      await waitFor(() => (streamListeners.get('message')?.length ?? 0) > 0, 'stream WS ready');
      for (const fn of streamListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
        fn({
          data: JSON.stringify({
            channel: 'index-price',
            rows: [{ ticker: 'SPX', index_points: 6050.2, as_of: new Date(fakeNowMs).toISOString() }],
          }),
        });
      }

      internal.nbboBook.set('SPXW261208C06050000', {
        occNoPrefix: 'SPXW261208C06050000',
        expiry: '2026-12-08',
        right: 'CALL',
        strike: 6050,
        bid: 12.1,
        ask: 12.5,
        mid: 12.3,
        bidSize: 10,
        askSize: 10,
        eventTsMs: fakeNowMs,
        recvTsMs: fakeNowMs,
      });
      internal.nbboBook.set('SPXW261208P06050000', {
        occNoPrefix: 'SPXW261208P06050000',
        expiry: '2026-12-08',
        right: 'PUT',
        strike: 6050,
        bid: 11.5,
        ask: 11.9,
        mid: 11.7,
        bidSize: 10,
        askSize: 10,
        eventTsMs: fakeNowMs,
        recvTsMs: fakeNowMs,
      });

      const minSec = Math.floor(fakeNowMs / 60_000) * 60;

      // 1. At :05, onFast5sTick emits live SPX straddle broadcast without writing D1 yet
      await internal.onFast5sTick();
      assert.equal(broadcastStraddleMsgs.length, 1);
      assert.equal(broadcastStraddleMsgs[0]!.type, 'straddle');
      const livePts1 = broadcastStraddleMsgs[0]!.points as Array<Record<string, unknown>>;
      assert.equal(livePts1[0]!.ticker, 'SPX');
      assert.equal(livePts1[0]!.timeSec, minSec);
      assert.equal(livePts1[0]!.straddle, 24);
      assert.equal((await marketStore.getStraddleRange('SPX', minSec, minSec)).length, 0);

      // 2. At :10 (+5s), 10s throttle suppresses duplicate live broadcast; at :20 (+15s) it broadcasts again
      fakeNowMs += 5_000;
      await internal.onFast5sTick();
      assert.equal(broadcastStraddleMsgs.length, 1, '10s throttle skips intermediate 5s broadcast');

      fakeNowMs += 10_000;
      await internal.onFast5sTick();
      assert.equal(broadcastStraddleMsgs.length, 2, 'broadcasts again once 10s elapsed');

      // 3. At :52 (secInMin >= 50), onFast5sTick auto-persists to D1 and broadcasts persisted point
      fakeNowMs = minSec * 1000 + 52_000;
      internal.nbboBook.get('SPXW261208C06050000')!.mid = 12.6;
      internal.nbboBook.get('SPXW261208C06050000')!.recvTsMs = fakeNowMs;
      internal.nbboBook.get('SPXW261208P06050000')!.recvTsMs = fakeNowMs;
      await internal.onFast5sTick();
      const persisted = await marketStore.getStraddleRange('SPX', minSec, minSec);
      assert.equal(persisted.length, 1, ':52 triggers D1 straddle persistence');
      assert.equal(persisted[0]!.straddle, 24.3);
      assert.equal(persisted[0]!.source, 'do-nbbo');
      assert.equal(broadcastStraddleMsgs.length, 4);

      // 4. At :57 (same minute), D1 row is NOT duplicated
      fakeNowMs = minSec * 1000 + 57_000;
      await internal.onFast5sTick();
      assert.equal((await marketStore.getStraddleRange('SPX', minSec, minSec)).length, 1);

      // 5. /internal/straddle-live returns live SPX straddle point
      const liveRes = await doInst.fetch(new Request('https://collector/internal/straddle-live?ticker=SPX'));
      assert.equal(liveRes.status, 200);
      const liveBody = (await liveRes.json()) as {
        ok: boolean;
        ticker: string;
        point: { ticker: string; timeSec: number; straddle: number } | null;
      };
      assert.equal(liveBody.ok, true);
      assert.equal(liveBody.ticker, 'SPX');
      assert.equal(liveBody.point?.timeSec, minSec);
      assert.equal(liveBody.point?.straddle, 24.3);

      // 6. Browser /ws?channels=straddle,status handshake attaches 'straddle' tag & pushes cached point
      (doInst as unknown as { startInMemoryIntervals: () => void }).startInMemoryIntervals = () => {};
      const wsUpgradeRes = await doInst.fetch(
        new Request('https://collector/ws?channels=straddle,status', {
          headers: { Upgrade: 'websocket' },
        }),
      );
      assert.equal(wsUpgradeRes.status, 101);
      assert.equal(acceptedSockets.length, 1);
      assert.ok(acceptedSockets[0]!.tags.includes('straddle'));
      const handshakeStraddle = acceptedSockets[0]!.messages.find((m) => m.type === 'straddle');
      assert.ok(handshakeStraddle, 'WS handshake sends cached straddle snapshot');
      assert.equal(
        (handshakeStraddle!.points as Array<{ straddle: number }>)[0]!.straddle,
        24.3,
      );
      await new Promise((r) => setTimeout(r, 40));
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

  it('computes real-time do-flow-approx equity straddles from single-sided/fill-only/monthly flow, re-marks to live stock-trades spot, pins front expiry, broadcasts 10s WS without spxRefSpot, and halts post-16:00 ET', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-do-flow-approx-'));
    const origDateNow = Date.now;
    const origFetch = globalThis.fetch;
    const OrigResponse = globalThis.Response;
    const origWebSocketPair = (globalThis as unknown as { WebSocketPair?: unknown }).WebSocketPair;
    const doInstances: Array<{ stopInMemoryIntervals: () => void }> = [];

    try {
      // 1. Pure unit assertions for fill-only rejection in Tier 1 and front-expiry pinning in Tier 2
      const baseNowMs = etWallTimeToEpochMs('2026-12-08', 10, 5) + 5_000;
      const baseMinSec = Math.floor(baseNowMs / 60_000) * 60;
      const fillQuote: FlowNbboQuote = {
        ticker: 'AAPL',
        expiry: '2026-12-11',
        right: 'PUT',
        strike: 240,
        bid: 0,
        ask: 0,
        mid: 3.1,
        spotAtRecv: 241.0,
        ivDecimal: null,
        eventTsMs: baseNowMs - 2_000,
        recvTsMs: baseNowMs - 1_000,
        quoteQuality: 'fill',
      };
      assert.equal(
        computeAtmStraddleFromFlowQuotes({
          ticker: 'AAPL',
          etDate: '2026-12-08',
          nowMs: baseNowMs,
          minSec: baseMinSec,
          quotes: [fillQuote],
          latestSpot: 241.0,
          allowApprox: false,
        }),
        null,
        'fill-only quotes without bid/ask must be ignored by Tier 1 do-flow-nbbo',
      );

      const pinnedFrontQuotes: FlowNbboQuote[] = [
        {
          ticker: 'NVDA',
          expiry: '2026-12-11',
          right: 'CALL',
          strike: 140,
          bid: 2.0,
          ask: 2.2,
          mid: 2.1,
          spotAtRecv: 138.2,
          ivDecimal: null,
          eventTsMs: baseNowMs - 3_000,
          recvTsMs: baseNowMs - 2_000,
          quoteQuality: 'nbbo',
        },
        {
          ticker: 'NVDA',
          expiry: '2026-12-18',
          right: 'CALL',
          strike: 138,
          bid: 4.5,
          ask: 4.7,
          mid: 4.6,
          spotAtRecv: 138.2,
          ivDecimal: null,
          eventTsMs: baseNowMs - 2_000,
          recvTsMs: baseNowMs - 1_000,
          quoteQuality: 'nbbo',
        },
        {
          ticker: 'NVDA',
          expiry: '2026-12-18',
          right: 'PUT',
          strike: 138,
          bid: 4.2,
          ask: 4.4,
          mid: 4.3,
          spotAtRecv: 138.2,
          ivDecimal: null,
          eventTsMs: baseNowMs - 1_000,
          recvTsMs: baseNowMs - 1_000,
          quoteQuality: 'nbbo',
        },
      ];
      const pinnedPt = computeAtmStraddleFromFlowQuotes({
        ticker: 'NVDA',
        etDate: '2026-12-08',
        nowMs: baseNowMs,
        minSec: baseMinSec,
        quotes: pinnedFrontQuotes,
        latestSpot: 138.2,
        allowApprox: true,
        pinnedExpiry: '2026-12-11',
      });
      assert.ok(pinnedPt, 'pinned front expiry computes Tier 2 approx even when later expiry has paired NBBO');
      assert.equal(pinnedPt.source, 'do-flow-approx');
      assert.equal(pinnedPt.strike, 138);
      assert.ok(pinnedPt.straddle < 7.0, 'stays pinned to front expiry 2026-12-11 rather than jumping to 2026-12-18');

      // 2. Full DO integration test (without spxRefSpot)
      const marketStore = new SqliteMarketStore(join(dir, 'market.db'));
      await marketStore.init();
      const d1 = marketStore.getD1Adapter();
      const masterSecret = 'flow-approx-secret-0123456789abcdef';

      let fakeNowMs = baseNowMs;
      Date.now = () => fakeNowMs;

      await marketStore.upsertAccount({
        username: 'approx-user',
        passwordHash: await hashPassword('pw-approx-999', 10_000),
        yehangsheKeyEnc: await encryptSecret('yhs-approx-key-01', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: JSON.stringify({
          spotWatchlist: ['SPX', 'NVDA', 'AAPL', 'MSFT'],
          heatmapWatchlist: ['SPX'],
        }),
        updatedAt: fakeNowMs,
      });

      const broadcastStraddleMsgs: Array<Record<string, unknown>> = [];
      const mockStraddleWs = {
        send(raw: string) {
          broadcastStraddleMsgs.push(JSON.parse(raw) as Record<string, unknown>);
        },
      } as unknown as WebSocket;

      (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = class {
        0 = {};
        1 = { send() {}, close() {} };
      };
      globalThis.Response = class extends OrigResponse {
        constructor(body?: BodyInit | null, init?: ResponseInit & { webSocket?: unknown }) {
          if (init?.status === 101) {
            return { status: 101, webSocket: init.webSocket } as unknown as Response;
          }
          super(body, init);
        }
      } as unknown as typeof Response;

      const storageMap = new Map<string, unknown>();
      let blockPromise: Promise<unknown> = Promise.resolve();
      const ctx = {
        id: { toString: () => 'do-flow-approx-test' },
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
        getWebSockets(tag?: string) {
          return tag === 'straddle' ? [mockStraddleWs] : [];
        },
        blockConcurrencyWhile<T>(fn: () => Promise<T>) {
          const next = blockPromise.then(fn, fn);
          blockPromise = next.catch(() => undefined);
          return next;
        },
      };

      const streamListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockStreamWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = streamListeners.get(type) ?? [];
          arr.push(fn);
          streamListeners.set(type, arr);
        },
      };
      const flowListeners = new Map<string, Array<(ev: unknown) => void>>();
      const mockFlowWs = {
        accept() {},
        send() {},
        close() {},
        addEventListener(type: string, fn: (ev: unknown) => void) {
          const arr = flowListeners.get(type) ?? [];
          arr.push(fn);
          flowListeners.set(type, arr);
        },
      };

      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url === 'https://stream.yehangshe.com/v1/stream') {
          return { status: 101, webSocket: mockStreamWs, text: async () => '' } as unknown as Response;
        }
        if (url === 'https://stream.yehangshe.com/v1/flow/stream') {
          return { status: 101, webSocket: mockFlowWs, text: async () => '' } as unknown as Response;
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const doInst = new MarketCollectorDO(ctx, { DB: d1, ACCOUNT_SECRET: masterSecret } as CollectorDoEnv);
      doInstances.push(doInst as unknown as { stopInMemoryIntervals: () => void });
      await blockPromise;

      const internal = doInst as unknown as {
        ensureScheduleState: (allowSleep: boolean) => Promise<void>;
        onFast5sTick: () => Promise<void>;
        recordAtmStraddleMinute: (nowMs: number, etDate: string, win?: UsMarketWindowState) => Promise<void>;
        startInMemoryIntervals: () => void;
      };
      internal.startInMemoryIntervals = () => {};

      const waitFor = async (pred: () => boolean, label: string) => {
        for (let i = 0; i < 40; i++) {
          if (pred()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw new Error(`Timed out waiting for ${label}`);
      };

      await internal.ensureScheduleState(false);
      await waitFor(
        () =>
          (streamListeners.get('message')?.length ?? 0) > 0 &&
          (flowListeners.get('message')?.length ?? 0) > 0,
        'stream & flow WS ready',
      );
      for (const fn of streamListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }
      for (const fn of flowListeners.get('message') ?? []) {
        fn({ data: JSON.stringify({ type: 'hello' }) });
      }

      const pushFlow = (rows: Array<Record<string, unknown>>) => {
        const raw = JSON.stringify({ type: 'flow', channel: 'flow', rows });
        for (const fn of flowListeners.get('message') ?? []) fn({ data: raw });
      };

      // Deliberately omit SPX ticks/NBBO so spxRefSpot === null
      pushFlow([
        // NVDA: single-sided OTM Call only at K=140 while spot=138.2
        {
          aggregate_id: 'nvda-c-140',
          ticker: 'NVDA',
          contract_symbol: 'O:NVDA261211C00140000',
          expiration: '2026-12-11',
          right: 'C',
          kind: 'order',
          contracts: 10,
          premium_usd: 2100,
          min_strike_usd: 140,
          max_strike_usd: 140,
          nbbo_bid_usd: 2.0,
          nbbo_ask_usd: 2.2,
          underlying_price_usd: 138.2,
          occurred_at: new Date(fakeNowMs - 3_000).toISOString(),
        },
        // AAPL: fill-only Put without nbbo_bid_usd / nbbo_ask_usd
        {
          aggregate_id: 'aapl-p-240',
          ticker: 'AAPL',
          contract_symbol: 'O:AAPL261211P00240000',
          expiration: '2026-12-11',
          right: 'P',
          kind: 'order',
          contracts: 5,
          premium_usd: 1550,
          min_strike_usd: 240,
          max_strike_usd: 240,
          avg_fill_usd: 3.1,
          underlying_price_usd: 241.0,
          occurred_at: new Date(fakeNowMs - 2_000).toISOString(),
        },
        // MSFT: monthly expiry 25 calendar days out (<= 45d horizon)
        {
          aggregate_id: 'msft-c-450',
          ticker: 'MSFT',
          contract_symbol: 'O:MSFT270102C00450000',
          expiration: '2027-01-02',
          right: 'C',
          kind: 'order',
          contracts: 4,
          premium_usd: 3400,
          min_strike_usd: 450,
          max_strike_usd: 450,
          nbbo_bid_usd: 8.4,
          nbbo_ask_usd: 8.6,
          underlying_price_usd: 450.5,
          occurred_at: new Date(fakeNowMs - 1_000).toISOString(),
        },
      ]);

      // A. At 10:05:05, onFast5sTick emits live 10s straddle broadcast for NVDA/AAPL/MSFT even with spxRefSpot=null
      await internal.onFast5sTick();
      assert.equal(broadcastStraddleMsgs.length, 1);
      const pts1 = broadcastStraddleMsgs[0]!.points as Array<{
        ticker: string;
        source: string;
        spot: number;
        strike: number;
        straddle: number;
        callPrice: number;
        putPrice: number;
        callIv: number | null;
        putIv: number | null;
      }>;
      const nvda1 = pts1.find((p) => p.ticker === 'NVDA');
      const aapl1 = pts1.find((p) => p.ticker === 'AAPL');
      const msft1 = pts1.find((p) => p.ticker === 'MSFT');
      assert.ok(nvda1 && aapl1 && msft1, 'all three watchlist stocks emit live do-flow-approx points');
      assert.equal(nvda1.source, 'do-flow-approx');
      assert.equal(nvda1.spot, 138.2);
      assert.equal(nvda1.strike, 138);
      assert.ok(nvda1.callPrice > 0 && nvda1.putPrice > 0 && nvda1.straddle > 0);
      assert.ok(nvda1.callIv !== null && nvda1.putIv !== null);
      assert.equal(aapl1.source, 'do-flow-approx');
      assert.equal(msft1.source, 'do-flow-approx');
      assert.equal((await marketStore.getStraddleRange('NVDA', baseMinSec, baseMinSec)).length, 0);

      // B. +15s later (10:05:20), live stock-trades tick moves NVDA spot to 139.0 without new option flow -> re-marks live straddle
      fakeNowMs += 15_000;
      for (const fn of streamListeners.get('message') ?? []) {
        fn({
          data: JSON.stringify({
            channel: 'stock-trades',
            rows: [
              {
                ticker: 'NVDA',
                price_usd: 139.0,
                size: 200,
                reported_at: new Date(fakeNowMs).toISOString(),
              },
            ],
          }),
        });
      }
      await internal.onFast5sTick();
      assert.equal(broadcastStraddleMsgs.length, 2);
      const pts2 = broadcastStraddleMsgs[1]!.points as Array<{
        ticker: string;
        spot: number;
        strike: number;
        straddle: number;
      }>;
      const nvda2 = pts2.find((p) => p.ticker === 'NVDA');
      assert.ok(nvda2);
      assert.equal(nvda2.spot, 139);
      assert.equal(nvda2.strike, 139);
      assert.notEqual(nvda2.straddle, nvda1.straddle);

      // C. At :52 (10:05:52), :50 persistence writes D1 once without duplicates at :57
      fakeNowMs = baseMinSec * 1000 + 52_000;
      await internal.onFast5sTick();
      const nvdaPersisted = await marketStore.getStraddleRange('NVDA', baseMinSec, baseMinSec);
      const aaplPersisted = await marketStore.getStraddleRange('AAPL', baseMinSec, baseMinSec);
      const msftPersisted = await marketStore.getStraddleRange('MSFT', baseMinSec, baseMinSec);
      assert.equal(nvdaPersisted.length, 1);
      assert.equal(nvdaPersisted[0]!.source, 'do-flow-approx');
      assert.equal(nvdaPersisted[0]!.spot, 139);
      assert.equal(aaplPersisted.length, 1);
      assert.equal(aaplPersisted[0]!.source, 'do-flow-approx');
      assert.equal(msftPersisted.length, 1);
      assert.equal(msftPersisted[0]!.source, 'do-flow-approx');

      fakeNowMs = baseMinSec * 1000 + 57_000;
      await internal.onFast5sTick();
      assert.equal((await marketStore.getStraddleRange('NVDA', baseMinSec, baseMinSec)).length, 1);

      // D. /internal/straddle-live computes fresh NVDA flow straddle on demand
      const liveNvdaRes = await doInst.fetch(
        new Request('https://collector/internal/straddle-live?ticker=NVDA'),
      );
      assert.equal(liveNvdaRes.status, 200);
      const liveNvdaBody = (await liveNvdaRes.json()) as {
        ok: boolean;
        point: { ticker: string; source: string; spot: number } | null;
      };
      assert.equal(liveNvdaBody.ok, true);
      assert.equal(liveNvdaBody.point?.source, 'do-flow-approx');
      assert.equal(liveNvdaBody.point?.spot, 139);

      // E. Post equity option close (16:05 ET during SPX Curb) halts single-stock do-flow-approx
      fakeNowMs = etWallTimeToEpochMs('2026-12-08', 16, 5) + 10_000;
      pushFlow([
        {
          aggregate_id: 'nvda-c-post-1605',
          ticker: 'NVDA',
          contract_symbol: 'O:NVDA261211C00140000',
          expiration: '2026-12-11',
          right: 'C',
          kind: 'order',
          contracts: 3,
          premium_usd: 600,
          min_strike_usd: 140,
          max_strike_usd: 140,
          nbbo_bid_usd: 1.9,
          nbbo_ask_usd: 2.1,
          underlying_price_usd: 139.0,
          occurred_at: new Date(fakeNowMs - 1_000).toISOString(),
        },
      ]);
      const curbWin = getUsMarketWindowState(fakeNowMs, false, 0, true);
      const postMinSec = Math.floor(fakeNowMs / 60_000) * 60;
      await internal.recordAtmStraddleMinute(fakeNowMs, '2026-12-08', curbWin);
      assert.equal(
        (await marketStore.getStraddleRange('NVDA', postMinSec, postMinSec)).length,
        0,
        'single stocks must not persist stale approx straddles post-16:00 ET',
      );
      const postLiveRes = await doInst.fetch(
        new Request('https://collector/internal/straddle-live?ticker=NVDA'),
      );
      const postLiveBody = (await postLiveRes.json()) as { ok: boolean; point: unknown };
      assert.equal(postLiveBody.ok, true);
      assert.equal(
        postLiveBody.point,
        null,
        '/internal/straddle-live must not serve stale approx equity straddles post-16:00 ET',
      );
      await new Promise((r) => setTimeout(r, 40));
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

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
  type CollectorDoEnv,
} from '../server/collectorDo.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { formatEtDate } from '../server/yehangsheRest.ts';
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
});

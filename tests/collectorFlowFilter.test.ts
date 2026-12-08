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

      assert.equal(googl1.length, 0, 'async spot-drifted legs (>0.35%) must be rejected');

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
});

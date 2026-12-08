import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  HiroAccumulator,
  computeCausalHiroSignals,
  filterHiroDisplaySeries,
  inferCustomerTradeDirection,
  isSpxFlowSessionEtTimestamp,
  parseHiroOccContract,
  resolveTradeVolatility,
  type HiroSeriesPoint,
} from '../shared/hiroMath.ts';
import { reconstructHiroFromR2Date, listR2FlowDatesForTicker } from '../server/hiroBackfill.ts';
import type { R2BucketLike, R2ObjectBodyLike, R2ObjectMetaLike } from '../server/r2Archive.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { etWallTimeToEpochMs } from '../server/marketSchedule.ts';

function createMockR2(entries: Record<string, Buffer>): R2BucketLike {
  const map = new Map<string, Buffer>(Object.entries(entries));
  return {
    async put(key, value) {
      const buf = typeof value === 'string' ? Buffer.from(value) : Buffer.from(value);
      map.set(key, buf);
      return { key, size: buf.byteLength };
    },
    async get(key) {
      const buf = map.get(key);
      if (!buf) return null;
      const body: R2ObjectBodyLike = {
        key,
        size: buf.byteLength,
        async arrayBuffer() {
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        },
        async text() {
          return buf.toString('utf8');
        },
      };
      return body;
    },
    async head(key) {
      const buf = map.get(key);
      if (!buf) return null;
      const meta: R2ObjectMetaLike = { key, size: buf.byteLength };
      return meta;
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) map.delete(k);
    },
    async list(opts) {
      const prefix = opts?.prefix ?? '';
      const matched = Array.from(map.keys())
        .filter((k) => k.startsWith(prefix))
        .sort()
        .map((key) => ({ key, size: map.get(key)!.byteLength }));
      return { objects: matched, truncated: false };
    },
  };
}

describe('hiroMath strict-causal core', () => {
  it('parses OCC symbols cleanly', () => {
    const parsed = parseHiroOccContract('O:SPXW261207C06050000');
    assert.deepEqual(parsed, {
      root: 'SPXW',
      expiry: '2026-12-07',
      right: 'CALL',
      strike: 6050,
    });
    assert.equal(parseHiroOccContract('INVALID'), null);
  });

  it('produces exact 4-quadrant HIRO sign semantics (Buy/Sell Call/Put)', () => {
    const sessionDate = '2026-12-07';
    const eventTsMs = etWallTimeToEpochMs(sessionDate, 10, 0);
    const spot = 6050;

    // 1. Buy Call -> d=+1, Delta>0 => HIRO > 0
    const accBuyCall = new HiroAccumulator('SPX', sessionDate);
    accBuyCall.ingestFlowRow(
      {
        kind: 'order',
        contract_symbol: 'O:SPXW261207C06050000',
        right: 'C',
        max_strike_usd: 6050,
        expiration: sessionDate,
        contracts: 10,
        premium_usd: 25000,
        side: 'at_ask',
        avg_fill_usd: 25.0,
        nbbo_bid_usd: 24.5,
        nbbo_ask_usd: 25.0,
        min_iv_pct: 0.16,
      },
      { spot, eventTsMs },
    );
    const s1 = accBuyCall.snapshot(eventTsMs, { spot });
    assert.ok(s1.hiroAll > 2_000_000, `Buy ATM Call should give >+$2M HIRO, got ${s1.hiroAll}`);
    assert.equal(s1.hiroAll, s1.hiro0dte);
    assert.equal(s1.hiroRest, 0);

    // 2. Sell Call -> d=-1, Delta>0 => HIRO < 0
    const accSellCall = new HiroAccumulator('SPX', sessionDate);
    accSellCall.ingestFlowRow(
      {
        kind: 'order',
        contract_symbol: 'O:SPXW261207C06050000',
        contracts: 10,
        premium_usd: 24500,
        side: 'at_bid',
        avg_fill_usd: 24.5,
        nbbo_bid_usd: 24.5,
        nbbo_ask_usd: 25.0,
        min_iv_pct: 0.16,
      },
      { spot, eventTsMs },
    );
    const s2 = accSellCall.snapshot(eventTsMs, { spot });
    assert.ok(s2.hiroAll < -2_000_000, `Sell ATM Call should give <-$2M HIRO, got ${s2.hiroAll}`);

    // 3. Buy Put -> d=+1, Delta<0 => HIRO < 0
    const accBuyPut = new HiroAccumulator('SPX', sessionDate);
    accBuyPut.ingestFlowRow(
      {
        kind: 'order',
        contract_symbol: 'O:SPXW261207P06050000',
        contracts: 10,
        premium_usd: 25000,
        side: 'above_ask',
        avg_fill_usd: 25.2,
        nbbo_bid_usd: 24.5,
        nbbo_ask_usd: 25.0,
        min_iv_pct: 0.16,
      },
      { spot, eventTsMs },
    );
    const s3 = accBuyPut.snapshot(eventTsMs, { spot });
    assert.ok(s3.hiroAll < -2_000_000, `Buy ATM Put should give <-$2M HIRO, got ${s3.hiroAll}`);

    // 4. Sell Put -> d=-1, Delta<0 => HIRO > 0
    const accSellPut = new HiroAccumulator('SPX', sessionDate);
    accSellPut.ingestFlowRow(
      {
        kind: 'order',
        contract_symbol: 'O:SPXW261207P06050000',
        contracts: 10,
        premium_usd: 24500,
        side: 'below_bid',
        avg_fill_usd: 24.3,
        nbbo_bid_usd: 24.5,
        nbbo_ask_usd: 25.0,
        min_iv_pct: 0.16,
      },
      { spot, eventTsMs },
    );
    const s4 = accSellPut.snapshot(eventTsMs, { spot });
    assert.ok(s4.hiroAll > 2_000_000, `Sell ATM Put should give >+$2M HIRO, got ${s4.hiroAll}`);
  });

  it('applies continuous Quote Rule and causal Lee-Ready mid tick rule without lookahead', () => {
    // At mid (5.00 inside [4.80, 5.20]) after prevFill=4.95 -> +0.5 uptick
    assert.equal(
      inferCustomerTradeDirection({
        side: 'mid',
        avgFillUsd: 5.0,
        bidUsd: 4.8,
        askUsd: 5.2,
        prevFillUsd: 4.95,
      }),
      0.5,
    );
    // Mid after prevFill=5.05 -> -0.5 downtick
    assert.equal(
      inferCustomerTradeDirection({
        side: 'mid',
        avgFillUsd: 5.0,
        bidUsd: 4.8,
        askUsd: 5.2,
        prevFillUsd: 5.05,
      }),
      -0.5,
    );
    // 75% toward ask: (5.15 - 5.00) / 0.20 = 0.75
    const q75 = inferCustomerTradeDirection({
      side: 'above_mid',
      avgFillUsd: 5.15,
      bidUsd: 4.8,
      askUsd: 5.2,
      prevFillUsd: 5.2,
    });
    assert.ok(Math.abs(q75 - 0.75) < 1e-9);
    assert.equal(inferCustomerTradeDirection({ side: 'above_ask' }), 1);
    assert.equal(inferCustomerTradeDirection({ side: 'below_bid' }), -1);
  });

  it('rejects degenerate upstream decimal IV spikes (e.g. 11.34) and falls back cleanly', () => {
    const iv = resolveTradeVolatility({
      minIvPct: 11.34,
      maxIvPct: 11.34,
      fillPrice: 22.5,
      bid: 22.0,
      ask: 23.0,
      effSpot: 6050,
      strike: 6050,
      tYears: 1 / 252,
      right: 'CALL',
      atmIv: 0.16,
    });
    // BS inversion at ~$22.50 ATM SPXW 1dte is ~14-18%, definitely NOT 0.1134
    assert.ok(iv >= 0.10 && iv <= 0.30 && Math.abs(iv - 0.1134) > 0.01, `Unexpected IV ${iv}`);
  });

  it('isolates packages, splits 0DTE vs Rest, and deduplicates cumulative aggregate_id snapshots', () => {
    const sessionDate = '2026-12-07';
    const tsMs = etWallTimeToEpochMs(sessionDate, 10, 5);
    const acc = new HiroAccumulator('SPX', sessionDate);

    // 1. Package trade must NOT alter hiroAll, only cumPackage*
    acc.ingestFlowRow(
      {
        aggregate_id: 'pkg-1',
        kind: 'package',
        strategy: 'iron_condor',
        leg_count: 4,
        contracts: 40,
        premium_usd: 15000,
      },
      { spot: 6050, eventTsMs: tsMs },
    );
    let snap = acc.snapshot(tsMs, { spot: 6050 });
    assert.equal(snap.hiroAll, 0);
    assert.equal(snap.cumPackageContracts, 40);
    assert.equal(snap.cumPackagePremiumUsd, 15000);

    // 2. Cumulative replacement on single-leg order agg-1: 5 contracts -> later updated to 12 contracts
    acc.ingestFlowRow(
      {
        aggregate_id: 'agg-1',
        kind: 'order',
        contract_symbol: 'O:SPXW261207C06050000',
        contracts: 5,
        print_count: 1,
        premium_usd: 12000,
        side: 'at_ask',
        avg_fill_usd: 24.0,
        nbbo_bid_usd: 23.5,
        nbbo_ask_usd: 24.0,
        min_iv_pct: 0.16,
      },
      { spot: 6050, eventTsMs: tsMs + 1000 },
    );
    const after5 = acc.snapshot(tsMs + 1000, { spot: 6050 }).hiroAll;

    // Out-of-order smaller update must be ignored
    acc.ingestFlowRow(
      {
        aggregate_id: 'agg-1',
        kind: 'order',
        contract_symbol: 'O:SPXW261207C06050000',
        contracts: 3,
        print_count: 1,
        premium_usd: 7200,
        side: 'at_ask',
        avg_fill_usd: 24.0,
        nbbo_bid_usd: 23.5,
        nbbo_ask_usd: 24.0,
        min_iv_pct: 0.16,
      },
      { spot: 6050, eventTsMs: tsMs + 1500 },
    );
    assert.equal(acc.snapshot(tsMs + 1500, { spot: 6050 }).cumContractsAll, 5);

    // Valid replacement with 12 contracts replaces 5 -> net must be 12, not 17
    acc.ingestFlowRow(
      {
        aggregate_id: 'agg-1',
        kind: 'order',
        contract_symbol: 'O:SPXW261207C06050000',
        contracts: 12,
        print_count: 2,
        premium_usd: 28800,
        side: 'at_ask',
        avg_fill_usd: 24.0,
        nbbo_bid_usd: 23.5,
        nbbo_ask_usd: 24.0,
        min_iv_pct: 0.16,
      },
      { spot: 6050, eventTsMs: tsMs + 2000 },
    );
    snap = acc.snapshot(tsMs + 2000, { spot: 6050 });
    const refAcc = new HiroAccumulator('SPX', sessionDate);
    refAcc.ingestFlowRow(
      {
        aggregate_id: 'agg-1',
        kind: 'order',
        contract_symbol: 'O:SPXW261207C06050000',
        contracts: 12,
        print_count: 2,
        premium_usd: 28800,
        side: 'at_ask',
        avg_fill_usd: 24.0,
        nbbo_bid_usd: 23.5,
        nbbo_ask_usd: 24.0,
        min_iv_pct: 0.16,
      },
      { spot: 6050, eventTsMs: tsMs + 2000 },
    );
    const refSnap = refAcc.snapshot(tsMs + 2000, { spot: 6050 });
    assert.ok(after5 > 0);
    assert.equal(snap.cumContractsAll, 12);
    assert.equal(snap.cumTradesAll, 1);
    assert.ok(Math.abs(snap.hiroAll - refSnap.hiroAll) < 1e-6);

    // 3. Non-0DTE contract goes to hiroRest, not hiro0dte
    acc.ingestFlowRow(
      {
        aggregate_id: 'agg-rest',
        kind: 'order',
        contract_symbol: 'O:SPXW261214P06050000',
        expiration: '2026-12-14',
        max_dte: 7,
        contracts: 10,
        premium_usd: 45000,
        side: 'at_ask',
        avg_fill_usd: 45.0,
        nbbo_bid_usd: 44.5,
        nbbo_ask_usd: 45.0,
        min_iv_pct: 0.16,
      },
      { spot: 6050, eventTsMs: tsMs + 3000 },
    );
    snap = acc.snapshot(tsMs + 3000, { spot: 6050 });
    assert.ok(snap.hiroRest < 0);
    assert.ok(Math.abs(snap.hiroAll - (snap.hiro0dte + snap.hiroRest)) < 1e-6);
  });

  it('computes strictly causal 30m Z-score and divergence signals without future leakage', () => {
    const baseMs = etWallTimeToEpochMs('2026-12-07', 10, 0);
    const makePt = (idx: number, d5mAll: number, spot = 6050): HiroSeriesPoint => ({
      timeMs: baseMs + idx * 30_000,
      eventTimeMs: baseMs + idx * 30_000,
      spot,
      impliedForward: null,
      atmIv: 0.15,
      netGexUsd: 100e6,
      hiroAll: d5mAll,
      hiroAllCall: d5mAll,
      hiroAllPut: 0,
      hiro0dte: d5mAll,
      hiro0dteCall: d5mAll,
      hiro0dtePut: 0,
      hiroRest: 0,
      hiroRestCall: 0,
      hiroRestPut: 0,
      d1mAll: d5mAll * 0.2,
      d5mAll,
      d15mAll: d5mAll,
      d5m0dte: d5mAll,
      cumContractsAll: idx + 1,
      cumContracts0dte: idx + 1,
      cumTradesAll: idx + 1,
      cumPackageContracts: 0,
      cumPackagePremiumUsd: 0,
      cumSingleLegPremiumUsd: 1000,
      cumSweepHiroUsd: 0,
      nbboFallbackCount: 0,
    });

    const prefix = Array.from({ length: 25 }, (_, i) => makePt(i, (i % 2 === 0 ? 1 : -1) * 5e6, 6050));
    const sigPrefix = computeCausalHiroSignals(prefix);

    const withFutureSpike = [...prefix, makePt(25, 250e6, 6060), makePt(26, -300e6, 6035)];
    const sigWithFuture = computeCausalHiroSignals(withFutureSpike);

    for (let i = 0; i < prefix.length; i++) {
      assert.deepEqual(sigWithFuture[i], sigPrefix[i], `Future leakage detected at index ${i}`);
    }
    assert.equal(sigWithFuture[25]!.surgeDirection, 'BULL');
  });

  it('reconstructs historical HIRO from R2 curated flow/ticks into SQLite hiro_points', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-hiro-backfill-'));
    const store = new SqliteMarketStore(join(dir, 'mkt.db'));
    await store.init();
    try {
      const sessionDate = '2026-12-07';
      const t0 = etWallTimeToEpochMs(sessionDate, 10, 0);
      const t1 = t0 + 12_000;
      const tickLines = [
        JSON.stringify({ event_ts_ms: t0 - 1000, price: 6050.0, outlier_filtered: false }),
        JSON.stringify({ event_ts_ms: t1 - 500, price: 6052.5, outlier_filtered: false }),
      ].join('\n');
      const flowLines = [
        JSON.stringify({
          event_ts_ms: t0 + 1000,
          kind: 'order',
          contract_symbol: 'O:SPXW261207C06050000',
          right: 'C',
          max_strike_usd: 6050,
          expiration: sessionDate,
          contracts: 15,
          premium_usd: 37500,
          side: 'at_ask',
          avg_fill_usd: 25.0,
          nbbo_bid_usd: 24.5,
          nbbo_ask_usd: 25.0,
          min_iv_pct: 0.16,
        }),
        JSON.stringify({
          event_ts_ms: t1 + 1000,
          kind: 'order',
          contract_symbol: 'O:SPXW261207P06050000',
          right: 'P',
          max_strike_usd: 6050,
          expiration: sessionDate,
          contracts: 10,
          premium_usd: 24500,
          side: 'at_bid',
          avg_fill_usd: 24.5,
          nbbo_bid_usd: 24.5,
          nbbo_ask_usd: 25.0,
          min_iv_pct: 0.16,
        }),
      ].join('\n');

      const bucket = createMockR2({
        'curated/ticks/SPX/2026-12-07/10/ticks-SPX-20261207T10.ndjson.gz': gzipSync(tickLines),
        'curated/flow/SPX/2026-12-07/10/flow-SPX-20261207T10.ndjson.gz': gzipSync(flowLines),
      });

      const r2Dates = await listR2FlowDatesForTicker(bucket, 'SPX');
      assert.deepEqual(r2Dates, [sessionDate]);

      const res = await reconstructHiroFromR2Date(
        { bucket, store },
        { ticker: 'SPX', sessionDate, stepSec: 5 },
      );
      assert.equal(res.flowRows, 2);
      assert.ok(res.written >= 2);

      const saved = await store.getHiroSession('SPX', sessionDate);
      assert.equal(saved.length, res.written);
      assert.ok(saved[saved.length - 1]!.hiroAll > 4_000_000);

      const dates = await store.listHiroDates('SPX', 10);
      assert.equal(dates.length, 1);
      assert.equal(dates[0]!.sessionDate, sessionDate);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('filters RTH vs Cboe Curb HIRO series and reconstructs 16:00-17:00 ET Curb flow from R2 with Curb spot fallback', async () => {
    const sessionDate = '2026-12-08';
    const preOpenMs = etWallTimeToEpochMs(sessionDate, 9, 25);
    const rthOpenMs = etWallTimeToEpochMs(sessionDate, 9, 30);
    const rthMidMs = etWallTimeToEpochMs(sessionDate, 15, 50);
    const curbMidMs = etWallTimeToEpochMs(sessionDate, 16, 25);
    const afterCurbMs = etWallTimeToEpochMs(sessionDate, 17, 5);
    const satMs = etWallTimeToEpochMs('2026-12-12', 12, 0);

    assert.equal(isSpxFlowSessionEtTimestamp(preOpenMs), false);
    assert.equal(isSpxFlowSessionEtTimestamp(rthOpenMs), true);
    assert.equal(isSpxFlowSessionEtTimestamp(curbMidMs), true);
    assert.equal(isSpxFlowSessionEtTimestamp(afterCurbMs), false);
    assert.equal(isSpxFlowSessionEtTimestamp(satMs), false);

    const pts = [preOpenMs, rthOpenMs, rthMidMs, curbMidMs, afterCurbMs].map((timeMs) => ({ timeMs }));
    assert.deepEqual(
      filterHiroDisplaySeries(pts, 0).map((p) => p.timeMs),
      [rthOpenMs, rthMidMs],
      'default HIRO filter remains strictly 09:30-16:00 ET',
    );
    assert.deepEqual(
      filterHiroDisplaySeries(pts, 0, { includeCurb: true }).map((p) => p.timeMs),
      [rthOpenMs, rthMidMs, curbMidMs],
      'includeCurb=true with closeTrimMinutes=0 includes 16:00-17:00 ET Curb',
    );
    assert.deepEqual(
      filterHiroDisplaySeries(pts, 30, { includeCurb: true }).map((p) => p.timeMs),
      [rthOpenMs],
      'closeTrimMinutes > 0 disables Curb and trims trailing 30m before RTH close',
    );

    const dir = mkdtempSync(join(tmpdir(), 'spx-hiro-curb-'));
    const store = new SqliteMarketStore(join(dir, 'mkt.db'));
    await store.init();
    try {
      const tCurb = etWallTimeToEpochMs(sessionDate, 16, 20);
      const curbFlowLines = [
        JSON.stringify({
          event_ts_ms: tCurb,
          kind: 'order',
          contract_symbol: 'O:SPXW261209C06055000',
          right: 'C',
          max_strike_usd: 6055,
          expiration: '2026-12-09',
          contracts: 20,
          premium_usd: 42000,
          side: 'at_ask',
          avg_fill_usd: 21.0,
          nbbo_bid_usd: 20.5,
          nbbo_ask_usd: 21.0,
          min_iv_pct: 0.16,
          underlying_price_usd: 6056.25,
        }),
      ].join('\n');
      const bucket = createMockR2({
        'curated/flow/SPX/2026-12-08/16/flow-SPX-20261208T16.ndjson.gz': gzipSync(curbFlowLines),
      });

      const res = await reconstructHiroFromR2Date(
        { bucket, store },
        { ticker: 'SPX', sessionDate, stepSec: 5 },
      );
      assert.equal(res.flowRows, 1);
      assert.ok(res.written >= 1);

      const saved = await store.getHiroSession('SPX', sessionDate);
      const curbSaved = saved.filter((p) => p.timeSec >= Math.floor(tCurb / 1000));
      assert.ok(curbSaved.length >= 1, 'Curb flow rows at 16:xx must produce stored hiro_points');
      assert.equal(curbSaved[0]!.spot, 6056.25, 'Curb spot falls back cleanly to underlying_price_usd');
      assert.ok(curbSaved[0]!.hiroAll > 4_000_000);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

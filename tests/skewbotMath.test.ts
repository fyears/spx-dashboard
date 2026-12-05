import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bsDelta,
  bsGamma,
  bsPrice,
  computeCausalFlexAlarmThreshold,
  computeImpliedForward,
  computeSkewbotFrame,
  createEmptySessionState,
  expiryToYears,
  type SkewbotFlowWindowInput,
  type SkewbotSeriesPoint,
} from '../shared/skewbotMath.ts';
import type { SkewbotOptionContract, SkewbotSpxSnapshotResponse } from '../shared/types.ts';

function buildSyntheticChain(
  spot: number,
  forward: number,
  expiry: string,
  nowMs: number,
  wingBumpCall = 0,
  wingBumpPut = 0,
): SkewbotOptionContract[] {
  const tYears = expiryToYears(expiry, nowMs, 0);
  const contracts: SkewbotOptionContract[] = [];
  for (let strike = spot - 70; strike <= spot + 70; strike += 5) {
    const dist = (strike - forward) / forward;
    const baseIv = 0.16 + Math.max(0, -dist) * 0.6 + (dist > 0 ? wingBumpCall : wingBumpPut) * Math.min(1, Math.abs(dist) / 0.01);
    for (const right of ['CALL', 'PUT'] as const) {
      const iv = Math.max(0.06, Math.min(0.95, baseIv));
      const mid = bsPrice(spot, strike, tYears, iv, right);
      const spread = Math.max(0.05, mid * 0.03);
      contracts.push({
        code: `SPXW-${strike}-${right[0]}`,
        expiry,
        strike,
        right,
        dteDays: 0,
        lastPrice: mid,
        bidPrice: Math.max(0.05, +(mid - spread * 0.5).toFixed(2)),
        askPrice: +(mid + spread * 0.5).toFixed(2),
        bidVol: 10,
        askVol: 10,
        volume: 100,
        openInterest: 500,
        futuIv: null,
        futuDelta: null,
        futuGamma: null,
        futuVega: null,
        futuTheta: null,
        updateTimeMs: nowMs - 400,
      });
    }
  }
  return contracts;
}

describe('skewbotMath institutional calculations & bi-temporal preservation', () => {
  it('solves Put-Call parity implied forward and consistent BS Greeks', () => {
    const expiry = '2026-12-04';
    const nowMs = Date.UTC(2026, 11, 4, 19, 0, 0); // 14:00 ET
    const tYears = expiryToYears(expiry, nowMs, 0);
    const spot = 6050;
    const contracts = buildSyntheticChain(spot, spot, expiry, nowMs);
    const fwd = computeImpliedForward(contracts, spot, tYears);
    assert.ok(Math.abs(fwd - spot) < 10, `implied forward ${fwd} should stay near spot ${spot}`);

    const cDelta = bsDelta(fwd, fwd, tYears, 0.18, 'CALL');
    const pDelta = bsDelta(fwd, fwd, tYears, 0.18, 'PUT');
    assert.ok(cDelta > 0.48 && cDelta < 0.56);
    assert.ok(pDelta < -0.44 && pDelta > -0.52);
    assert.ok(Math.abs(cDelta - pDelta - 1) < 1e-6);

    const g = bsGamma(fwd, fwd, tYears, 0.18);
    assert.ok(g > 0 && Number.isFinite(g));
  });

  it('computes 0-based Flex, 25D Tilt, Taker/Txn Flow, causal Alarm, and bi-temporal timestamps', () => {
    const expiry = '2026-12-04';
    const eventTs = Date.UTC(2026, 11, 4, 19, 0, 0);
    const recvTs = eventTs + 350;
    const spot = 6050;
    const session = createEmptySessionState(expiry, expiry);

    const flow: SkewbotFlowWindowInput = {
      windowSec: 60,
      callBuyUsd: 2_500_000,
      callSellUsd: 400_000,
      putBuyUsd: 350_000,
      putSellUsd: 900_000,
      tradeCount: 42,
      byStrike: [
        { strike: 6075, right: 'CALL', buyUsd: 1_500_000, sellUsd: 100_000, txnIv: 0.195 },
        { strike: 6025, right: 'PUT', buyUsd: 200_000, sellUsd: 500_000, txnIv: 0.205 },
      ],
    };

    for (let i = 0; i < 12; i++) {
      const bump = i === 11 ? 0.08 : 0.01;
      const t = eventTs + i * 5000;
      const snap: SkewbotSpxSnapshotResponse = {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: t,
        recvTimestampMs: t + 350,
        spot,
        prevClose: 6040,
        frontExpiry: expiry,
        chains: {
          [expiry]: buildSyntheticChain(spot, spot, expiry, t, bump, bump * 0.5),
        },
      };
      const frame = computeSkewbotFrame(snap, session, i === 11 ? flow : null);
      assert.equal(frame.timestampMs, t);
      assert.equal(frame.recvTimestampMs, t + 350);
      assert.equal(frame.latestPoint.eventTimeMs, t);
      assert.equal(frame.latestPoint.recvTimeMs, t + 350);
      assert.ok(frame.latestPoint.fdvRaw.P25 !== null && frame.latestPoint.fdvRaw.C25 !== null);
    }

    const last = session.series[session.series.length - 1]!;
    assert.ok(last.flow && last.flow.tradeCount === 42);
    assert.ok((last.flex.callDealer ?? 0) > 0);
    assert.ok((last.flex.callPaper ?? 0) !== 0);
    assert.ok((last.repricingImpulse?.total ?? 0) > 0);

    const alarm = computeCausalFlexAlarmThreshold(session.series as SkewbotSeriesPoint[]);
    assert.ok(alarm >= 1.8 && Number.isFinite(alarm));
    assert.equal(recvTs - eventTs, 350);
  });

  it('returns null liquidity buckets when historical 1m NBBO quotes have zero bid/ask size', () => {
    const expiry = '2026-12-04';
    const eventTs = Date.UTC(2026, 11, 4, 15, 0, 0);
    const recvTs = eventTs + 65_000;
    const spot = 7350;
    const session = createEmptySessionState(expiry, expiry);
    const contracts = buildSyntheticChain(spot, spot, expiry, eventTs).map((c) => ({
      ...c,
      bidVol: 0,
      askVol: 0,
    }));
    const snap: SkewbotSpxSnapshotResponse = {
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      timestampMs: eventTs,
      recvTimestampMs: recvTs,
      spot,
      prevClose: 7405.98,
      frontExpiry: expiry,
      chains: { [expiry]: contracts },
    };
    const frame = computeSkewbotFrame(snap, session, null);
    assert.equal(frame.latestPoint.liquidity.otmCalls, null);
    assert.equal(frame.latestPoint.liquidity.otmPuts, null);
    assert.equal(frame.latestPoint.liquidity.itmCalls, null);
    assert.equal(frame.latestPoint.liquidity.itmPuts, null);
    assert.equal(frame.latestPoint.eventTimeMs, eventTs);
    assert.equal(frame.latestPoint.recvTimeMs, recvTs);
  });
});

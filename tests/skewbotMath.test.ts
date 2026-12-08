import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  bsDelta,
  bsGamma,
  bsPrice,
  classifySurfaceRegime,
  computeCausalCallFlexTopSignals,
  computeCausalFlexAlarmThreshold,
  computeImpliedForward,
  computeSkewbotFrame,
  createEmptySessionState,
  detectCausalRichnessArrows,
  expiryToYears,
  FDV_DISPLAY_KEYS,
  filterSkewbotDisplaySeries,
  findRichStrikes,
  isInCloseTrimWindow,
  isRthEtTimestamp,
  isSpxExtendedOptionEtTimestamp,
  recomputeSkewbotPointFromCurveSnapshot,
  reconstructReplayFrame,
  stabilizeCausalLiquidity,
  stabilizeCausalSeriesValues,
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

  it('computes 1.0-based Flex, WLS Tilt, EWMA Paper Curve, causal Alarm, and bi-temporal timestamps', () => {
    const expiry = '2026-12-04';
    const eventTs = Date.UTC(2026, 11, 4, 16, 0, 0);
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
        { strike: 6075, right: 'CALL', buyUsd: 1_500_000, sellUsd: 100_000, txnIv: 0.22 },
        { strike: 6025, right: 'PUT', buyUsd: 200_000, sellUsd: 500_000, txnIv: 0.215 },
      ],
      trades: [
        { strike: 6075, right: 'CALL', size: 80, txnIv: 0.22, tsMs: eventTs + 54_000 },
        { strike: 6025, right: 'PUT', size: 60, txnIv: 0.215, tsMs: eventTs + 54_200 },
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
    assert.ok((last.flex.callDealer ?? 0) > 1.0);
    assert.ok(last.flex.callPaper !== null && last.flex.callPaper > 0.9);
    assert.ok((last.repricingImpulse?.total ?? 0) > 0);

    const alarm = computeCausalFlexAlarmThreshold(session.series as SkewbotSeriesPoint[]);
    assert.ok(alarm >= 3.5 && Number.isFinite(alarm));
    assert.equal(recvTs - eventTs, 350);
  });

  it('orthogonally separates the 4 volatility surface regimes (A Linear, B Smooth, C Dislocated Flat, D Dislocated Stressed)', () => {
    const expiry = '2026-12-04';
    const nowMs = Date.UTC(2026, 11, 4, 15, 0, 0); // 10:00 ET
    const spot = 6050;
    const tYears = expiryToYears(expiry, nowMs, 0);
    const atmRef = 0.16;
    const zScale = atmRef * Math.sqrt(tYears);

    const buildSmileSnap = (ivFn: (z: number, strike: number) => number): SkewbotSpxSnapshotResponse => {
      const contracts: SkewbotOptionContract[] = [];
      for (let strike = spot - 95; strike <= spot + 95; strike += 5) {
        const z = Math.log(strike / spot) / zScale;
        const iv = Math.max(0.06, Math.min(0.85, ivFn(z, strike)));
        for (const right of ['CALL', 'PUT'] as const) {
          const mid = bsPrice(spot, strike, tYears, iv, right);
          const spread = Math.max(0.04, mid * 0.02);
          const bid = +(mid - spread * 0.5).toFixed(2);
          if (bid <= 0.04) continue;
          contracts.push({
            code: `SPXW-${strike}-${right[0]}`,
            expiry,
            strike,
            right,
            dteDays: 0,
            lastPrice: mid,
            bidPrice: bid,
            askPrice: +(mid + spread * 0.5).toFixed(2),
            bidVol: 25,
            askVol: 25,
            volume: 200,
            openInterest: 500,
            futuIv: null,
            futuDelta: null,
            futuGamma: null,
            futuVega: null,
            futuTheta: null,
            updateTimeMs: nowMs,
          });
        }
      }
      return {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: nowMs,
        recvTimestampMs: nowMs + 100,
        spot,
        prevClose: spot,
        frontExpiry: expiry,
        chains: { [expiry]: contracts },
      };
    };

    const runCase = (ivFn: (z: number, strike: number) => number) =>
      computeSkewbotFrame(buildSmileSnap(ivFn), createEmptySessionState(expiry, expiry), null).latestPoint;

    const sviSmooth = (z: number) =>
      0.16 * Math.sqrt(1 - 0.15 * z + 0.55 * (Math.sqrt(z * z + 0.64) - 0.8));

    const deltaLinear = (_z: number, k: number) => {
      const right = k >= spot ? 'CALL' : 'PUT';
      const d = Math.abs(bsDelta(spot, k, tYears, 0.16, right));
      const signed = k >= spot ? 0.5 - d : d - 0.5;
      return 0.16 * (1 - 0.08 * signed);
    };

    const ptA = runCase(deltaLinear);
    assert.ok(Math.abs((ptA.flex.fullDealer ?? 0) - 1.0) < 0.15, `Case A Flex ${ptA.flex.fullDealer}`);
    assert.ok((ptA.shear.fullDealer ?? 9) < 0.015, `Case A Shear ${ptA.shear.fullDealer}`);
    assert.equal(classifySurfaceRegime(ptA.flex.fullDealer, ptA.shear.fullDealer), 'Quiescent & Linear');

    const ptB = runCase((z) => sviSmooth(z));
    assert.ok((ptB.flex.fullDealer ?? 0) >= 3.5, `Case B Flex ${ptB.flex.fullDealer}`);
    assert.ok((ptB.shear.fullDealer ?? 9) < 0.02, `Case B Shear ${ptB.shear.fullDealer}`);
    assert.equal(classifySurfaceRegime(ptB.flex.fullDealer, ptB.shear.fullDealer), 'Wide & Smooth');

    const spikeStrike = spot - 30;
    const ptC = runCase((z, k) => deltaLinear(z, k) + (k === spikeStrike ? 0.035 : 0));
    assert.ok(Math.abs((ptC.flex.fullDealer ?? 0) - 1.0) < 0.25, `Case C Flex ${ptC.flex.fullDealer}`);
    assert.ok((ptC.shear.downsideDealer ?? 0) > 0.15, `Case C Put Shear ${ptC.shear.downsideDealer}`);
    assert.ok((ptC.shear.upsideDealer ?? 9) < 0.02, `Case C Call Shear ${ptC.shear.upsideDealer}`);
    assert.equal(classifySurfaceRegime(ptC.flex.fullDealer, ptC.shear.fullDealer), 'Flat & Dislocated');

    const ptD = runCase((z, k) => sviSmooth(z) + (k === spikeStrike ? 0.035 : 0));
    assert.ok((ptD.flex.fullDealer ?? 0) >= 3.5, `Case D Flex ${ptD.flex.fullDealer}`);
    assert.ok((ptD.shear.downsideDealer ?? 0) > 0.15, `Case D Put Shear ${ptD.shear.downsideDealer}`);
    assert.ok((ptD.shear.upsideDealer ?? 9) < 0.02, `Case D Call Shear ${ptD.shear.upsideDealer}`);
    assert.equal(classifySurfaceRegime(ptD.flex.fullDealer, ptD.shear.fullDealer), 'Stressed & Dislocated');
  });

  it('applies Cboe VIX 2-consecutive-zero-bid truncation to ignore toxic far-wing quotes', () => {
    const expiry = '2026-12-04';
    const nowMs = Date.UTC(2026, 11, 4, 15, 0, 0);
    const spot = 6050;
    const baseContracts = buildSyntheticChain(spot, spot, expiry, nowMs);
    const withZeroAndToxic = baseContracts.map((c) => {
      if (c.right !== 'CALL') return c;
      if (c.strike === spot + 25) return { ...c, bidPrice: 0, askPrice: 0.45 };
      if (c.strike === spot + 35 || c.strike === spot + 40) return { ...c, bidPrice: 0, askPrice: 0.25 };
      if (c.strike >= spot + 50) return { ...c, bidPrice: 8.5, askPrice: 9.0 };
      return c;
    });
    const cleanExpectedOmitted = withZeroAndToxic.filter(
      (c) => !(c.right === 'CALL' && c.strike >= spot + 35),
    );
    const furtherOmitPlus30 = cleanExpectedOmitted.filter(
      (c) => !(c.right === 'CALL' && c.strike === spot + 30),
    );

    const runSnap = (contracts: SkewbotOptionContract[]) =>
      computeSkewbotFrame(
        {
          ok: true,
          provider: 'yehangshe',
          quotaUsed: 0,
          timestampMs: nowMs,
          recvTimestampMs: nowMs + 50,
          spot,
          prevClose: spot,
          frontExpiry: expiry,
          chains: { [expiry]: contracts },
        },
        createEmptySessionState(expiry, expiry),
        null,
      ).latestPoint;

    const ptTruncated = runSnap(withZeroAndToxic);
    const ptOmitted = runSnap(cleanExpectedOmitted);
    const ptNoPlus30 = runSnap(furtherOmitPlus30);

    assert.equal(ptTruncated.tilt.callDealer, ptOmitted.tilt.callDealer);
    assert.equal(ptTruncated.flex.callDealer, ptOmitted.flex.callDealer);
    assert.equal(ptTruncated.shear.upsideDealer, ptOmitted.shear.upsideDealer);
    assert.ok((ptTruncated.shear.upsideDealer ?? 9) < 0.05);
    assert.notEqual(
      ptTruncated.flex.callDealer,
      ptNoPlus30.flex.callDealer,
      'single zero bid at +25 must NOT truncate inner strike +30',
    );
  });

  it('freezes Flex/Shear to null on 0DTE tail collapse (< 3 OTM strikes) and enforces 60s expiryToYears floor', () => {
    const expiry = '2026-12-04';
    const closeTailMs = Date.UTC(2026, 11, 4, 20, 59, 45); // 15:59:45 ET (15s left -> floor 60s)
    assert.equal(expiryToYears(expiry, closeTailMs, 0), 60 / (365 * 86400));

    const nowMs = Date.UTC(2026, 11, 4, 20, 58, 0);
    const spot = 6050;
    const sparse = buildSyntheticChain(spot, spot, expiry, nowMs).filter(
      (c) => Math.abs(c.strike - spot) <= 10,
    );
    const frame = computeSkewbotFrame(
      {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: nowMs,
        recvTimestampMs: nowMs + 50,
        spot,
        prevClose: spot,
        frontExpiry: expiry,
        chains: { [expiry]: sparse },
      },
      createEmptySessionState(expiry, expiry),
      null,
    );
    assert.ok(frame.latestPoint.atmStraddleIv !== null && frame.latestPoint.atmStraddleIv > 0);
    assert.equal(frame.latestPoint.flex.callDealer, null);
    assert.equal(frame.latestPoint.flex.putDealer, null);
    assert.equal(frame.latestPoint.flex.fullDealer, null);
    assert.equal(frame.latestPoint.shear.upsideDealer, null);
    assert.equal(frame.latestPoint.shear.downsideDealer, null);
    assert.equal(frame.latestPoint.shear.fullDealer, null);
  });

  it('keeps Paper & Richness null when zero flow exists, reacts to single-leg trades, and decays with 60s half-life EWMA', () => {
    const expiry = '2026-12-04';
    const t0 = Date.UTC(2026, 11, 4, 16, 0, 0);
    const spot = 6050;
    const session = createEmptySessionState(expiry, expiry);
    const makeSnap = (ts: number): SkewbotSpxSnapshotResponse => ({
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      timestampMs: ts,
      recvTimestampMs: ts + 50,
      spot,
      prevClose: spot,
      frontExpiry: expiry,
      chains: { [expiry]: buildSyntheticChain(spot, spot, expiry, ts) },
    });

    const p0 = computeSkewbotFrame(makeSnap(t0), session, null).latestPoint;
    assert.equal(p0.tilt.callPaper, null);
    assert.equal(p0.tilt.putPaper, null);
    assert.equal(p0.tilt.callRichness, null);
    assert.equal(p0.flex.fullPaper, null);

    const t1 = t0 + 5_000;
    const flow1: SkewbotFlowWindowInput = {
      windowSec: 60,
      callBuyUsd: 800_000,
      callSellUsd: 0,
      putBuyUsd: 0,
      putSellUsd: 0,
      tradeCount: 3,
      byStrike: [],
      trades: [
        { strike: 6075, right: 'CALL', size: 80, txnIv: 0.22, tsMs: t1 - 500 },
        { strike: 6085, right: 'CALL', size: 60, txnIv: 0.23, tsMs: t1 - 400 },
      ],
    };
    const p1 = computeSkewbotFrame(makeSnap(t1), session, flow1).latestPoint;
    assert.ok(p1.tilt.callPaper !== null);
    assert.ok((p1.tilt.callRichness ?? -1) > 0, `expected positive callRichness, got ${p1.tilt.callRichness}`);
    assert.ok(p1.flex.callPaper !== null);

    let pLate = p1;
    for (let k = 1; k <= 72; k++) {
      pLate = computeSkewbotFrame(makeSnap(t1 + k * 5_000), session, null).latestPoint;
    }
    assert.ok(
      Math.abs(pLate.tilt.callRichness ?? 9) < Math.abs(p1.tilt.callRichness ?? 0) * 0.30,
      `expected EWMA richness decay over 360s: t1=${p1.tilt.callRichness} -> tLate=${pLate.tilt.callRichness}`,
    );
  });

  it('enforces Liquidity guardrails (bid < 0.10, |delta| < 0.05, avgSize = 0) and uses eps = 0.5', () => {
    const expiry = '2026-12-04';
    const eventTs = Date.UTC(2026, 11, 4, 15, 0, 0);
    const recvTs = eventTs + 65_000;
    const spot = 7350;

    const zeroSizeContracts = buildSyntheticChain(spot, spot, expiry, eventTs).map((c) => ({
      ...c,
      bidVol: 0,
      askVol: 0,
    }));
    const fZero = computeSkewbotFrame(
      {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: eventTs,
        recvTimestampMs: recvTs,
        spot,
        prevClose: 7405.98,
        frontExpiry: expiry,
        chains: { [expiry]: zeroSizeContracts },
      },
      createEmptySessionState(expiry, expiry),
      null,
    );
    assert.equal(fZero.latestPoint.liquidity.otmCalls, null);
    assert.equal(fZero.latestPoint.liquidity.otmPuts, null);
    assert.equal(fZero.latestPoint.liquidity.itmCalls, null);
    assert.equal(fZero.latestPoint.liquidity.itmPuts, null);
    assert.equal(fZero.latestPoint.eventTimeMs, eventTs);
    assert.equal(fZero.latestPoint.recvTimeMs, recvTs);

    const tYears = expiryToYears(expiry, eventTs, 0);
    const controlled = buildSyntheticChain(spot, spot, expiry, eventTs).map((c) => {
      if (c.right === 'CALL' && c.strike > spot) {
        const d = bsDelta(spot, c.strike, tYears, 0.18, 'CALL');
        if (d >= 0.08 && d <= 0.45) {
          return { ...c, bidPrice: 1.9, askPrice: 2.1, bidVol: 4, askVol: 4 };
        }
        return { ...c, bidPrice: 0.05, askPrice: 0.15, bidVol: 100, askVol: 100 };
      }
      return c;
    });
    const fCtrl = computeSkewbotFrame(
      {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: eventTs,
        recvTimestampMs: recvTs,
        spot,
        prevClose: 7405.98,
        frontExpiry: expiry,
        chains: { [expiry]: controlled },
      },
      createEmptySessionState(expiry, expiry),
      null,
    );
    // relSpreadPct = (0.2 / 2.0) * 100 = 10%, denom = sqrt(4) + 0.5 = 2.5 => exact 4.0
    assert.ok(
      Math.abs((fCtrl.latestPoint.liquidity.otmCalls ?? 0) - 4.0) < 0.05,
      `expected otmCalls ~4.0, got ${fCtrl.latestPoint.liquidity.otmCalls}`,
    );
  });

  it('resists 15:06-style tight-spread outlier in Flex/Tilt while still flagging Shear dislocation', () => {
    const expiry = '2026-12-04';
    const nowMs = Date.UTC(2026, 11, 4, 20, 6, 0); // 15:06 ET
    const spot = 7280;
    const tYears = expiryToYears(expiry, nowMs, 0);
    const zScale = 0.375 * Math.sqrt(tYears);
    const contracts: SkewbotOptionContract[] = [];
    for (let strike = 7250; strike <= 7335; strike += 5) {
      const z = Math.log(strike / spot) / zScale;
      const baseIv = 0.375 * (1 - 0.13 * z + 0.03 * z * z);
      for (const right of ['CALL', 'PUT'] as const) {
        const isOutlierPut = right === 'PUT' && strike === 7270;
        const iv = isOutlierPut ? baseIv + 0.065 : baseIv;
        const mid = bsPrice(spot, strike, tYears, iv, right);
        const spread = isOutlierPut ? Math.max(0.05, mid * 0.008) : Math.max(0.05, mid * 0.03);
        const bid = +(mid - spread * 0.5).toFixed(2);
        if (bid <= 0.01) continue;
        contracts.push({
          code: `SPXW-${strike}-${right[0]}`,
          expiry,
          strike,
          right,
          dteDays: 0,
          lastPrice: mid,
          bidPrice: bid,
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
          updateTimeMs: nowMs,
        });
      }
    }
    const pt = computeSkewbotFrame(
      {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: nowMs,
        recvTimestampMs: nowMs + 50,
        spot,
        prevClose: 7350,
        frontExpiry: expiry,
        chains: { [expiry]: contracts },
      },
      createEmptySessionState(expiry, expiry),
      null,
    ).latestPoint;

    assert.ok(
      pt.flex.putDealer !== null && pt.flex.putDealer > 0.8 && pt.flex.putDealer < 3.5,
      `expected robust Delta-space putFlex below stressed threshold 3.5 despite +0.065 outlier, got ${pt.flex.putDealer}`,
    );
    assert.ok(
      pt.tilt.putDealer !== null && pt.tilt.putDealer < -0.05 && pt.tilt.putDealer > -0.95,
      `expected clean putTilt, got ${pt.tilt.putDealer}`,
    );
    assert.ok(
      pt.shear.downsideDealer !== null && pt.shear.downsideDealer > 0.1,
      `expected Shear to still flag K=7270P dislocation, got ${pt.shear.downsideDealer}`,
    );
  });

  it('keeps Shear low on smooth core smiles with far-wing |z| > 1.85 ticks and isolates OTM ATM IV', () => {
    const expiry = '2026-12-04';
    const nowMs = Date.UTC(2026, 11, 4, 20, 26, 0); // 15:26 ET
    const spot = 7271;
    const tYears = expiryToYears(expiry, nowMs, 0);
    const zScale = 0.45 * Math.sqrt(tYears);
    const contracts: SkewbotOptionContract[] = [];
    for (let strike = 7200; strike <= 7340; strike += 5) {
      const z = Math.log(strike / spot) / zScale;
      // Smooth core smile; far wing |z| > 2.0 flares upward smoothly without local kink
      const wingExtra = Math.abs(z) > 1.9 ? 0.06 * (Math.abs(z) - 1.9) : 0;
      const otmIv = 0.45 * (1 - 0.1 * z + 0.025 * z * z) + wingExtra;
      for (const right of ['CALL', 'PUT'] as const) {
        // Poison ITM strikes near ATM (7265 CALL / 7275 PUT) with huge wide spreads
        const isToxicItm = (right === 'CALL' && strike < spot - 3) || (right === 'PUT' && strike > spot + 3);
        const iv = isToxicItm ? 0.88 : otmIv;
        const mid = bsPrice(spot, strike, tYears, iv, right);
        const spread = Math.max(0.05, mid * 0.025);
        const bid = +(mid - spread * 0.5).toFixed(2);
        if (bid <= 0.01) continue;
        contracts.push({
          code: `SPXW-${strike}-${right[0]}`,
          expiry,
          strike,
          right,
          dteDays: 0,
          lastPrice: mid,
          bidPrice: bid,
          askPrice: +(mid + spread * 0.5).toFixed(2),
          bidVol: 12,
          askVol: 12,
          volume: 100,
          openInterest: 500,
          futuIv: null,
          futuDelta: null,
          futuGamma: null,
          futuVega: null,
          futuTheta: null,
          updateTimeMs: nowMs,
        });
      }
    }
    const pt = computeSkewbotFrame(
      {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: nowMs,
        recvTimestampMs: nowMs + 50,
        spot,
        prevClose: 7350,
        frontExpiry: expiry,
        chains: { [expiry]: contracts },
      },
      createEmptySessionState(expiry, expiry),
      null,
    ).latestPoint;

    assert.ok(
      pt.atmStraddleIv !== null && pt.atmStraddleIv < 0.50,
      `expected OTM-only ATM IV near 0.45 without ITM pollution, got ${pt.atmStraddleIv}`,
    );
    assert.ok(
      pt.shear.upsideDealer !== null && pt.shear.upsideDealer < 0.03,
      `expected low core Shear despite |z| > 1.9 wing flare, got ${pt.shear.upsideDealer}`,
    );
  });

  it('hardens Liquidity with median/delta guardrails and strictly causal 5-sample stabilization', () => {
    const expiry = '2026-12-04';
    const baseMs = Date.UTC(2026, 11, 4, 19, 0, 0); // 14:00 ET (multiple OTM strikes active)
    const spot = 7296;

    // 1. Single 1-lot wide stub quote should not blow up median OTM Liquidity, and deep ITM |delta|>0.92 excluded
    const contracts = buildSyntheticChain(spot, spot, expiry, baseMs).map((c) => {
      if (c.right === 'CALL' && c.strike === spot + 15) {
        return { ...c, bidPrice: 0.2, askPrice: 0.6, bidVol: 1, askVol: 1 };
      }
      if (c.right === 'PUT' && c.strike >= spot + 35) {
        // Deep ITM put with |delta| > 0.92 and wide quote
        return { ...c, bidPrice: 30, askPrice: 55, bidVol: 1, askVol: 1 };
      }
      return c;
    });
    const ptWithStub = computeSkewbotFrame(
      {
        ok: true,
        provider: 'yehangshe',
        quotaUsed: 0,
        timestampMs: baseMs,
        recvTimestampMs: baseMs + 50,
        spot,
        prevClose: spot,
        frontExpiry: expiry,
        chains: { [expiry]: contracts },
      },
      createEmptySessionState(expiry, expiry),
      null,
    ).latestPoint;
    assert.ok(
      ptWithStub.liquidity.otmCalls !== null && ptWithStub.liquidity.otmCalls < 2.5,
      `expected median OTM liquidity to ignore single 100% stub quote, got ${ptWithStub.liquidity.otmCalls}`,
    );
    assert.ok(
      ptWithStub.liquidity.itmPuts === null || ptWithStub.liquidity.itmPuts < 3.0,
      `expected deep ITM |delta|>0.92 wide quote to be rejected, got ${ptWithStub.liquidity.itmPuts}`,
    );

    // 2. Causal trailing 5-sample median suppresses 1-frame 15:50-style blink without look-ahead
    const lateMs = Date.UTC(2026, 11, 4, 20, 49, 40);
    const mkPt = (i: number, liqVal: number): SkewbotSeriesPoint => ({
      ...ptWithStub,
      timeMs: lateMs + i * 5_000,
      liquidity: { otmCalls: liqVal, otmPuts: liqVal, itmCalls: liqVal, itmPuts: liqVal },
    });
    const seriesA = [mkPt(0, 0.5), mkPt(1, 0.6), mkPt(2, 0.55), mkPt(3, 0.65), mkPt(4, 15.27), mkPt(5, 0.7)];
    const seriesB = [...seriesA.slice(0, 5), mkPt(5, 999.0)];
    const stabA = stabilizeCausalLiquidity(seriesA);
    const stabB = stabilizeCausalLiquidity(seriesB);
    assert.ok((stabA[4]?.otmCalls ?? 99) < 1.0, `expected 1-frame blink suppressed, got ${stabA[4]?.otmCalls}`);
    assert.equal(stabA[4]?.otmCalls, stabB[4]?.otmCalls, 'stabilizeCausalLiquidity must be strictly causal');
  });

  it('isolates historical replay Term structure from different-date liveFrame and deterministically recomputes curveSnapshots', () => {
    const histDate = '2026-12-03';
    const liveDate = '2026-12-07';
    const tHist = Date.UTC(2026, 11, 3, 20, 6, 0);
    const session = createEmptySessionState(histDate, histDate);
    const snap = {
      ok: true,
      provider: 'yehangshe' as const,
      quotaUsed: 0,
      timestampMs: tHist,
      recvTimestampMs: tHist + 50,
      spot: 7400,
      prevClose: 7400,
      frontExpiry: histDate,
      chains: { [histDate]: buildSyntheticChain(7400, 7400, histDate, tHist) },
    };
    const histFrame = computeSkewbotFrame(snap, session, null);
    const ptHist = histFrame.latestPoint;
    assert.ok(ptHist.curveSnapshot && ptHist.curveSnapshot.length > 10);

    const poisonedPt: SkewbotSeriesPoint = {
      ...ptHist,
      flex: { ...ptHist.flex, putDealer: 0.5, fullDealer: 0.65 },
    };
    const recomputed = recomputeSkewbotPointFromCurveSnapshot(poisonedPt, histDate, [], -Infinity, -Infinity);
    assert.ok((recomputed.flex.putDealer ?? 0) > 0.95, 'recomputeSkewbotPointFromCurveSnapshot should restore clean Flex');

    const fakeLiveFrame = {
      ...histFrame,
      frontExpiry: liveDate,
      termNodes: [
        { expiry: liveDate, dteDays: 2, deltas: ptHist.fdvRaw },
        { expiry: '2026-12-10', dteDays: 5, deltas: ptHist.fdvRaw },
      ],
    };
    const replay = reconstructReplayFrame([recomputed], 0, fakeLiveFrame, histDate);
    assert.equal(replay.frame?.termNodes.length, 1);
    assert.equal(replay.frame?.termNodes[0]?.expiry, histDate);
    assert.equal(replay.termMode, '仅0DTE历史');
  });

  it('exposes 9 official FDV keys, retains P40/C40 via ATM anchoring, detects discrete Richness arrows & strikes, and stabilizes causally', () => {
    assert.deepEqual(FDV_DISPLAY_KEYS, ['P10', 'P20', 'P30', 'P40', 'ATM', 'C40', 'C30', 'C20', 'C10']);

    const expiry = '2026-12-04';
    const t0 = Date.UTC(2026, 11, 4, 15, 30, 0);
    const spot = 7300;
    const snap: SkewbotSpxSnapshotResponse = {
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      timestampMs: t0,
      recvTimestampMs: t0 + 100,
      spot,
      prevClose: spot,
      frontExpiry: expiry,
      chains: { [expiry]: buildSyntheticChain(spot, spot, expiry, t0) },
    };
    const flowWindow: SkewbotFlowWindowInput = {
      windowSec: 60,
      callBuyUsd: 500_000,
      callSellUsd: 100_000,
      putBuyUsd: 400_000,
      putSellUsd: 100_000,
      tradeCount: 25,
      trades: [
        { strike: 7320, right: 'CALL', size: 30, txnIv: 0.24, tsMs: t0 - 2_000 },
        { strike: 7330, right: 'CALL', size: 20, txnIv: 0.26, tsMs: t0 - 1_500 },
        { strike: 7275, right: 'PUT', size: 35, txnIv: 0.28, tsMs: t0 - 1_000 },
      ],
    };
    const frame = computeSkewbotFrame(snap, createEmptySessionState(expiry, expiry), flowWindow);
    const fdv = frame.latestPoint.fdvRaw;
    assert.ok(fdv.P40 !== null && fdv.C40 !== null && fdv.ATM !== null, 'P40/C40 should stay anchored via ATM');

    const rich = findRichStrikes(frame.curvesByExpiry[expiry] ?? []);
    assert.ok(rich.calls.some((c) => c.strike === 7320 || c.strike === 7330), 'findRichStrikes finds rich OTM Calls');
    assert.ok(rich.puts.some((p) => p.strike === 7275), 'findRichStrikes finds rich OTM Puts');

    const basePt = frame.latestPoint;
    const mkPt = (offsetSec: number, callRich: number, putRich: number, flexVal: number): SkewbotSeriesPoint => ({
      ...basePt,
      timeMs: t0 + offsetSec * 1000,
      flex: { ...basePt.flex, fullDealer: flexVal },
      tilt: { ...basePt.tilt, callRichness: callRich, putRichness: putRich },
    });
    const seq: SkewbotSeriesPoint[] = [
      mkPt(0, 0.01, 0.01, 2.0),
      mkPt(60, 0.02, 0.01, 2.1),
      mkPt(120, 0.015, 0.01, 2.05),
      mkPt(180, 0.02, 0.01, 12.0), // single-frame spike
      mkPt(240, 0.08, 0.01, 2.05), // call richness surge -> arrow
      mkPt(300, 0.09, 0.01, 2.02), // within 4-min cooldown -> suppressed
      mkPt(540, 0.095, 0.09, 2.04), // cooldown expired -> next arrow
    ];
    const callArrows = detectCausalRichnessArrows(seq, 'call', 240_000);
    assert.equal(callArrows[4], true);
    assert.equal(callArrows[5], false);
    assert.equal(callArrows[6], true);

    const stabilized = stabilizeCausalSeriesValues(seq, (p) => p.flex.fullDealer, 240_000, 4);
    // At index 3 (isolated spike 12.0), causal median of [12.0, 2.05, 2.1, 2.0] is ~2.075 (not 12.0)
    assert.ok(stabilized[3]! < 3.0, `Expected spike muted causally, got ${stabilized[3]}`);
    // Modifying future points after index 3 must NOT affect stabilized[3]
    const mutated = seq.map((p, idx) => (idx > 3 ? mkPt(idx * 60, 0, 0, 99) : p));
    const stabilizedMut = stabilizeCausalSeriesValues(mutated, (p) => p.flex.fullDealer, 240_000, 4);
    assert.equal(stabilized[3], stabilizedMut[3]);
  });

  it('filters RTH points and trims 5m/30m pre-close windows accurately across EST and EDT without mutating source', () => {
    const expiry = '2026-12-04';
    const baseMs = Date.UTC(2026, 11, 4, 15, 0, 0);
    const snap: SkewbotSpxSnapshotResponse = {
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      timestampMs: baseMs,
      recvTimestampMs: baseMs + 50,
      spot: 6050,
      prevClose: 6050,
      frontExpiry: expiry,
      chains: { [expiry]: buildSyntheticChain(6050, 6050, expiry, baseMs) },
    };
    const template = computeSkewbotFrame(snap, createEmptySessionState(expiry, expiry), null).latestPoint;
    const mkAt = (timeMs: number): SkewbotSeriesPoint => ({ ...template, timeMs });

    // EST date: 2026-12-04 (UTC-5 -> 09:30 ET = 14:30 UTC, 16:00 ET = 21:00 UTC)
    const estPreOpen = Date.UTC(2026, 11, 4, 14, 29, 55); // 09:29:55 ET
    const estOpen = Date.UTC(2026, 11, 4, 14, 30, 0); // 09:30:00 ET
    const est1430 = Date.UTC(2026, 11, 4, 19, 30, 0); // 14:30:00 ET
    const est152955 = Date.UTC(2026, 11, 4, 20, 29, 55); // 15:29:55 ET
    const est153000 = Date.UTC(2026, 11, 4, 20, 30, 0); // 15:30:00 ET
    const est155455 = Date.UTC(2026, 11, 4, 20, 54, 55); // 15:54:55 ET
    const est155500 = Date.UTC(2026, 11, 4, 20, 55, 0); // 15:55:00 ET
    const est155800 = Date.UTC(2026, 11, 4, 20, 58, 0); // 15:58:00 ET
    const estClose = Date.UTC(2026, 11, 4, 21, 0, 0); // 16:00:00 ET
    const estPostClose = Date.UTC(2026, 11, 4, 21, 0, 5); // 16:00:05 ET

    assert.equal(isRthEtTimestamp(estPreOpen), false);
    assert.equal(isRthEtTimestamp(estOpen), true);
    assert.equal(isRthEtTimestamp(estClose), true);
    assert.equal(isRthEtTimestamp(estPostClose), false);
    assert.equal(isInCloseTrimWindow(est155455, 5), false);
    assert.equal(isInCloseTrimWindow(est155500, 5), true);
    assert.equal(isInCloseTrimWindow(estClose, 5), true);
    assert.equal(isInCloseTrimWindow(est152955, 30), false);
    assert.equal(isInCloseTrimWindow(est153000, 30), true);

    const estSeries = [
      estPreOpen,
      estOpen,
      est1430,
      est152955,
      est153000,
      est155455,
      est155500,
      est155800,
      estClose,
      estPostClose,
    ].map(mkAt);
    const snapshotBefore = estSeries.map((p) => p.timeMs);

    assert.deepEqual(
      filterSkewbotDisplaySeries(estSeries, { closeTrimMinutes: 0 }).map((p) => p.timeMs),
      [estOpen, est1430, est152955, est153000, est155455, est155500, est155800, estClose],
    );
    assert.deepEqual(
      filterSkewbotDisplaySeries(estSeries, { closeTrimMinutes: 5 }).map((p) => p.timeMs),
      [estOpen, est1430, est152955, est153000, est155455],
    );
    assert.deepEqual(
      filterSkewbotDisplaySeries(estSeries, { closeTrimMinutes: 30 }).map((p) => p.timeMs),
      [estOpen, est1430, est152955],
    );
    // timespanMs (1h) applies AFTER close-trim 30m, anchored to 15:29:55 ET -> covers 14:30:00..15:29:55
    assert.deepEqual(
      filterSkewbotDisplaySeries(estSeries, { closeTrimMinutes: 30, timespanMs: 3_600_000 }).map((p) => p.timeMs),
      [est1430, est152955],
    );
    assert.deepEqual(estSeries.map((p) => p.timeMs), snapshotBefore);

    // EDT date: 2026-07-15 (UTC-4 -> 09:30 ET = 13:30 UTC, 16:00 ET = 20:00 UTC)
    const edt152955 = Date.UTC(2026, 6, 15, 19, 29, 55);
    const edt153000 = Date.UTC(2026, 6, 15, 19, 30, 0);
    const edt155455 = Date.UTC(2026, 6, 15, 19, 54, 55);
    const edt155500 = Date.UTC(2026, 6, 15, 19, 55, 0);
    const edtClose = Date.UTC(2026, 6, 15, 20, 0, 0);
    const edtSeries = [edt152955, edt153000, edt155455, edt155500, edtClose].map(mkAt);

    assert.deepEqual(
      filterSkewbotDisplaySeries(edtSeries, { closeTrimMinutes: 5 }).map((p) => p.timeMs),
      [edt152955, edt153000, edt155455],
    );
    assert.deepEqual(
      filterSkewbotDisplaySeries(edtSeries, { closeTrimMinutes: 30 }).map((p) => p.timeMs),
      [edt152955],
    );
  });

  it('computes causal 30m +2s QuoteCallFlex top-picking signals with Tilt filter, 15m cooldown, and 1m bucket consistency', () => {
    const mkPt = (
      timeMs: number,
      callFlex: number,
      callTilt: number,
      netGexUsd = -2_000_000,
    ): SkewbotSeriesPoint => ({
      timeMs,
      spot: 7500,
      impliedForward: 7500,
      atmStraddleIv: 0.14,
      netGexUsd,
      fdvRaw: { P10: null, P20: null, P25: null, P30: null, P40: null, ATM: 0.14, C40: null, C30: null, C25: null, C20: null, C10: null },
      fdvSmoothed: { P10: null, P20: null, P25: null, P30: null, P40: null, ATM: 0.14, C40: null, C30: null, C25: null, C20: null, C10: null },
      tilt: { callDealer: callTilt, putDealer: -0.3, callPaper: null, putPaper: null, callRichness: null, putRichness: null },
      flex: { callDealer: callFlex, putDealer: 2.0, fullDealer: callFlex, callPaper: null, putPaper: null, fullPaper: null },
      shear: { upsideDealer: 0.01, downsideDealer: 0.01, fullDealer: 0.01 },
      liquidity: { otmCalls: 1.0, otmPuts: 1.0, itmCalls: 1.0, itmPuts: 1.0 },
    });

    // EST 2026-11-03 13:00 ET = 18:00 UTC (DST ended 2026-11-01)
    const t0 = Date.UTC(2026, 10, 3, 18, 0, 0);
    const baseSeries: SkewbotSeriesPoint[] = [];
    for (let m = 0; m < 20; m++) {
      baseSeries.push(mkPt(t0 + m * 60_000, 2.0 + (m % 2 === 0 ? 0.1 : -0.1), -0.10, -2_000_000));
    }
    // Index 20 (13:20 ET): spike without Tilt filter (callDealer <= avgA) -> blocked
    baseSeries.push(mkPt(t0 + 20 * 60_000, 2.9, -0.12, -2_000_000));
    // Index 21 (13:21 ET): spike with callDealer > avgA and negative GEX -> rawTriggered & episodeStart
    baseSeries.push(mkPt(t0 + 21 * 60_000, 3.2, -0.02, -2_000_000));
    // Index 22 (13:22 ET): still spiked inside 15m cooldown -> rawTriggered true, episodeStart false
    baseSeries.push(mkPt(t0 + 22 * 60_000, 3.4, -0.01, -2_000_000));
    // Index 23 (13:37 ET, >=15m later): positive GEX spike -> episodeStart & isPositiveGex
    baseSeries.push(mkPt(t0 + 37 * 60_000, 4.1, 0.05, 5_000_000));
    // Index 24 (15:35 ET, late close): extreme spike > 15:30 ET -> suppressed
    const lateCloseMs = Date.UTC(2026, 10, 3, 20, 35, 0);
    baseSeries.push(mkPt(lateCloseMs, 6.0, 0.25, -2_000_000));

    const sigs = computeCausalCallFlexTopSignals(baseSeries);
    assert.equal(sigs[10]!.upper2s, null); // < 15 prior completed minutes
    assert.equal(sigs[20]!.zScore! >= 2.0, true);
    assert.equal(sigs[20]!.tiltAligned, false);
    assert.equal(sigs[20]!.rawTriggered, false);

    assert.equal(sigs[21]!.tiltAligned, true);
    assert.equal(sigs[21]!.rawTriggered, true);
    assert.equal(sigs[21]!.episodeStart, true);
    assert.equal(sigs[21]!.isPositiveGex, false);

    assert.equal(sigs[22]!.rawTriggered, true);
    assert.equal(sigs[22]!.episodeStart, false);

    assert.equal(sigs[23]!.rawTriggered, true);
    assert.equal(sigs[23]!.episodeStart, true);
    assert.equal(sigs[23]!.isPositiveGex, true);

    assert.equal(sigs[24]!.rawTriggered, false);

    // Strict causality: appending a massive future spike at t+39m leaves indices 0..22 bit-identical
    const prefixSigs = computeCausalCallFlexTopSignals(baseSeries.slice(0, 23));
    for (let i = 0; i < 23; i++) {
      assert.deepEqual(sigs[i], prefixSigs[i]);
    }

    // 5-second cadence stability: earlier intra-minute ticks inside [t, t+60s) preserve exact 1m bucket count & upper2s
    const dense5s = [
      ...baseSeries.slice(0, 20).flatMap((p) => [
        mkPt(p.timeMs + 5_000, 9.9, 9.9), // intra-minute earlier tick overridden by minute close (+55s)
        mkPt(p.timeMs + 55_000, p.flex.callDealer!, p.tilt.callDealer!, p.netGexUsd),
      ]),
      { ...baseSeries[20]!, timeMs: baseSeries[20]!.timeMs + 55_000 },
      { ...baseSeries[21]!, timeMs: baseSeries[21]!.timeMs + 55_000 },
    ];
    const denseSigs = computeCausalCallFlexTopSignals(dense5s);
    const sigAt21Dense = denseSigs[denseSigs.length - 1]!;
    assert.ok(Math.abs(sigAt21Dense.upper2s! - sigs[21]!.upper2s!) < 1e-9);
    assert.ok(Math.abs(sigAt21Dense.zScore! - sigs[21]!.zScore!) < 1e-9);
  });

  it('suppresses isolated 5s quote-bounce spikes while confirming sustained 20s breakouts consistently', () => {
    const mkPt = (
      timeMs: number,
      callFlex: number,
      callTilt: number,
      netGexUsd = -2_000_000,
    ): SkewbotSeriesPoint => ({
      timeMs,
      spot: 7500,
      impliedForward: 7500,
      atmStraddleIv: 0.14,
      netGexUsd,
      fdvRaw: { P10: null, P20: null, P25: null, P30: null, P40: null, ATM: 0.14, C40: null, C30: null, C25: null, C20: null, C10: null },
      fdvSmoothed: { P10: null, P20: null, P25: null, P30: null, P40: null, ATM: 0.14, C40: null, C30: null, C25: null, C20: null, C10: null },
      tilt: { callDealer: callTilt, putDealer: -0.3, callPaper: null, putPaper: null, callRichness: null, putRichness: null },
      flex: { callDealer: callFlex, putDealer: 2.0, fullDealer: callFlex, callPaper: null, putPaper: null, fullPaper: null },
      shear: { upsideDealer: 0.01, downsideDealer: 0.01, fullDealer: 0.01 },
      liquidity: { otmCalls: 1.0, otmPuts: 1.0, itmCalls: 1.0, itmPuts: 1.0 },
    });

    const t0 = Date.UTC(2026, 10, 3, 18, 0, 0); // 13:00 EST
    const stream5s: SkewbotSeriesPoint[] = [];
    for (let m = 0; m < 20; m++) {
      const flexVal = 2.0 + (m % 2 === 0 ? 0.1 : -0.1);
      for (let sec = 0; sec < 60; sec += 5) {
        stream5s.push(mkPt(t0 + m * 60_000 + sec * 1000, flexVal, -0.10));
      }
    }

    const m20Base = t0 + 20 * 60_000;
    // Three baseline ticks at :00, :05, :10, then an isolated 1-tick spike at :15, then normal :20..:35
    stream5s.push(mkPt(m20Base + 0, 2.0, -0.10));
    stream5s.push(mkPt(m20Base + 5_000, 2.0, -0.10));
    stream5s.push(mkPt(m20Base + 10_000, 2.0, -0.10));
    const singleSpikeIdx = stream5s.length;
    stream5s.push(mkPt(m20Base + 15_000, 4.5, 0.10)); // isolated 5s quote bounce (> +3σ raw)
    stream5s.push(mkPt(m20Base + 20_000, 2.0, -0.10));
    stream5s.push(mkPt(m20Base + 25_000, 2.0, -0.10));
    stream5s.push(mkPt(m20Base + 30_000, 2.0, -0.10));
    stream5s.push(mkPt(m20Base + 35_000, 2.0, -0.10));

    // Sustained breakout across 3 consecutive 5s ticks (:40, :45, :50) above upper2s (~2.205)
    stream5s.push(mkPt(m20Base + 40_000, 2.3, 0.05));
    stream5s.push(mkPt(m20Base + 45_000, 2.3, 0.05));
    const sustainedIdx = stream5s.length;
    stream5s.push(mkPt(m20Base + 50_000, 2.3, 0.05));

    const sigs = computeCausalCallFlexTopSignals(stream5s);
    const stabFlex = stabilizeCausalSeriesValues(stream5s, (p) => p.flex.callDealer);

    // Isolated 1-tick bounce must be suppressed by 20s causal median
    const bounceSig = sigs[singleSpikeIdx]!;
    assert.equal(bounceSig.flexCall, stabFlex[singleSpikeIdx]);
    assert.ok(bounceSig.flexCall! < bounceSig.upper2s!);
    assert.ok(bounceSig.zScore! < 2.0);
    assert.equal(bounceSig.rawTriggered, false);
    assert.equal(bounceSig.episodeStart, false);

    // Sustained 20s breakout must align bit-for-bit with stabilized curve and trigger cleanly
    const susSig = sigs[sustainedIdx]!;
    assert.equal(susSig.flexCall, stabFlex[sustainedIdx]);
    assert.ok(susSig.flexCall! >= susSig.upper2s!);
    assert.ok(susSig.zScore! >= 2.0);
    assert.equal(susSig.rawTriggered, true);
    assert.equal(susSig.episodeStart, true);

    // Strict causality: truncating right after the isolated bounce produces bit-identical output
    const prefixSigs = computeCausalCallFlexTopSignals(stream5s.slice(0, singleSpikeIdx + 1));
    assert.deepEqual(prefixSigs[singleSpikeIdx], sigs[singleSpikeIdx]);
  });

  it('supports extended GTH Night/Morning + Curb filtering while keeping default display and 30m +2s signals strictly RTH', () => {
    const expiry = '2026-12-08';
    const baseMs = Date.UTC(2026, 11, 8, 15, 0, 0);
    const snap: SkewbotSpxSnapshotResponse = {
      ok: true,
      provider: 'yehangshe',
      quotaUsed: 0,
      timestampMs: baseMs,
      recvTimestampMs: baseMs + 50,
      spot: 6050,
      prevClose: 6050,
      frontExpiry: expiry,
      chains: { [expiry]: buildSyntheticChain(6050, 6050, expiry, baseMs) },
    };
    const template = computeSkewbotFrame(snap, createEmptySessionState(expiry, expiry), null).latestPoint;
    const mkAt = (timeMs: number): SkewbotSeriesPoint => ({ ...template, timeMs });

    // 2026-12-07 Mon 20:15 ET (GTH Night), 2026-12-08 Tue 03:30 ET (GTH Morning), 10:00 ET (RTH),
    // 16:30 ET (Curb), 18:00 ET (quiet gap), Sat 14:00 ET (closed)
    const gthNightMs = Date.UTC(2026, 11, 8, 1, 15, 0); // Mon 20:15 EST
    const gthMorningMs = Date.UTC(2026, 11, 8, 8, 30, 0); // Tue 03:30 EST
    const rthMs = Date.UTC(2026, 11, 8, 15, 0, 0); // Tue 10:00 EST
    const curbMs = Date.UTC(2026, 11, 8, 21, 30, 0); // Tue 16:30 EST
    const quietGapMs = Date.UTC(2026, 11, 8, 23, 0, 0); // Tue 18:00 EST (between Curb 17:02 & Night 20:13)
    const satMs = Date.UTC(2026, 11, 12, 19, 0, 0); // Sat 14:00 EST
    const sunGthMs = Date.UTC(2026, 11, 14, 1, 15, 0); // Sun 20:15 EST

    assert.equal(isSpxExtendedOptionEtTimestamp(gthNightMs), true);
    assert.equal(isSpxExtendedOptionEtTimestamp(gthMorningMs), true);
    assert.equal(isSpxExtendedOptionEtTimestamp(rthMs), true);
    assert.equal(isSpxExtendedOptionEtTimestamp(curbMs), true);
    assert.equal(isSpxExtendedOptionEtTimestamp(quietGapMs), false);
    assert.equal(isSpxExtendedOptionEtTimestamp(satMs), false);
    assert.equal(isSpxExtendedOptionEtTimestamp(sunGthMs), true);

    const series = [gthNightMs, gthMorningMs, rthMs, curbMs, quietGapMs, satMs].map(mkAt);
    assert.deepEqual(
      filterSkewbotDisplaySeries(series).map((p) => p.timeMs),
      [rthMs],
      'default view must keep strictly RTH points',
    );
    assert.deepEqual(
      filterSkewbotDisplaySeries(series, { includeExtended: true }).map((p) => p.timeMs),
      [gthNightMs, gthMorningMs, rthMs, curbMs],
      'includeExtended=true must retain GTH Night/Morning, RTH, and Curb while excluding quiet gap and Saturday',
    );
  });
});

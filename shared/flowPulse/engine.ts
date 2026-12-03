import { FLOW_PULSE_CALIBRATION, type FlowNormalizationProfile } from './constants.ts';
import type {
  FlowBidTelemetry,
  FlowDirection,
  FlowGateScores,
  FlowGeneration,
  FlowOtmTelemetry,
  FlowPulseAnalytics,
  FlowPulseResult,
  FlowPulseState,
  FlowStrikeRecord,
  ResonanceTier,
} from './types.ts';

const C = FLOW_PULSE_CALIBRATION;

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function getContractKey(r: FlowStrikeRecord): string {
  return r.contractId ?? `${r.strike}_${r.right}`;
}

function buildStrikeMap(strikes: readonly FlowStrikeRecord[]): Map<string, FlowStrikeRecord> {
  const map = new Map<string, FlowStrikeRecord>();
  for (const s of strikes) {
    map.set(getContractKey(s), s);
  }
  return map;
}

/**
 * 剔除开盘首帧前收价（prevClose）污染的现货帧，避免 anchor_spot 与 5m 极值失真。
 */
function sanitizeCausalGenerations(generations: readonly FlowGeneration[]): FlowGeneration[] {
  if (generations.length <= 1) return [...generations];
  const g0 = generations[0]!;
  const g1 = generations[1]!;
  const explicitContam = g0.isPrevCloseContaminated === true;
  const implicitContam =
    g0.prevClose != null &&
    Number.isFinite(g0.prevClose) &&
    Math.abs(g0.spot - g0.prevClose) <= C.OPENING_PREV_CLOSE_TOLERANCE_PT &&
    Math.abs(g1.spot - g0.spot) >= C.OPENING_PREV_CLOSE_JUMP_PT;
  if (explicitContam || implicitContam) {
    return generations.slice(1);
  }
  return [...generations];
}

/**
 * 在不跨越 endIdx 的因果切片中查找最接近 targetTsMs 的基准帧（容差内优先取 <= targetTsMs）。
 */
function findCausalAnchorFrame(
  frames: readonly FlowGeneration[],
  endIdx: number,
  windowMs: number,
  toleranceMs: number,
): { frame: FlowGeneration; idx: number; spanMs: number } {
  const endFrame = frames[endIdx]!;
  const targetTs = endFrame.tsMs - windowMs;
  const minTs = targetTs - toleranceMs;

  let bestBeforeIdx = -1;
  let bestBeforeDiff = Infinity;
  let bestAfterIdx = -1;
  let bestAfterDiff = Infinity;

  for (let i = endIdx - 1; i >= 0; i--) {
    const f = frames[i]!;
    if (f.tsMs <= targetTs) {
      if (f.tsMs >= minTs) {
        const diff = targetTs - f.tsMs;
        if (diff < bestBeforeDiff) {
          bestBeforeDiff = diff;
          bestBeforeIdx = i;
        }
      }
      break;
    }
    const diff = f.tsMs - targetTs;
    if (diff < bestAfterDiff) {
      bestAfterDiff = diff;
      bestAfterIdx = i;
    }
  }

  let chosenIdx = bestBeforeIdx;
  if (chosenIdx < 0 && bestAfterIdx >= 0 && bestAfterDiff <= toleranceMs) {
    chosenIdx = bestAfterIdx;
  }
  if (chosenIdx < 0) {
    chosenIdx = 0;
  }
  const frame = frames[chosenIdx]!;
  return { frame, idx: chosenIdx, spanMs: Math.max(1_000, endFrame.tsMs - frame.tsMs) };
}

interface BandFlowDelta {
  callBuyUsd: number;
  callSellUsd: number;
  putBuyUsd: number;
  putSellUsd: number;
  callBuyVol: number;
  callSellVol: number;
  putBuyVol: number;
  putSellVol: number;
}

function computeBandFlowDelta(
  baseFrame: FlowGeneration,
  endFrame: FlowGeneration,
  bandPct: number | null,
): BandFlowDelta {
  const baseMap = buildStrikeMap(baseFrame.strikes);
  const spot = endFrame.spot;
  let callBuyUsd = 0;
  let callSellUsd = 0;
  let putBuyUsd = 0;
  let putSellUsd = 0;
  let callBuyVol = 0;
  let callSellVol = 0;
  let putBuyVol = 0;
  let putSellVol = 0;

  for (const s of endFrame.strikes) {
    if (bandPct !== null && spot > 0 && Math.abs(s.strike - spot) / spot > bandPct) {
      continue;
    }
    const prev = baseMap.get(getContractKey(s));
    const dBuyUsd = Math.max(0, s.cumBuyUsd - (prev?.cumBuyUsd ?? 0));
    const dSellUsd = Math.max(0, s.cumSellUsd - (prev?.cumSellUsd ?? 0));
    const dBuyVol = Math.max(0, s.cumBuyVol - (prev?.cumBuyVol ?? 0));
    const dSellVol = Math.max(0, s.cumSellVol - (prev?.cumSellVol ?? 0));

    if (s.right === 'C') {
      callBuyUsd += dBuyUsd;
      callSellUsd += dSellUsd;
      callBuyVol += dBuyVol;
      callSellVol += dSellVol;
    } else {
      putBuyUsd += dBuyUsd;
      putSellUsd += dSellUsd;
      putBuyVol += dBuyVol;
      putSellVol += dSellVol;
    }
  }
  return {
    callBuyUsd,
    callSellUsd,
    putBuyUsd,
    putSellUsd,
    callBuyVol,
    callSellVol,
    putBuyVol,
    putSellVol,
  };
}

function scoreUsdTier(usd: number): number {
  if (usd <= 0) return 0;
  for (const tier of C.G1_DOLLAR_TIERS) {
    if ('strictGt' in tier && tier.strictGt) {
      if (usd > tier.minUsd) return tier.score;
    } else if (usd >= tier.minUsd) {
      return tier.score;
    }
  }
  return 0;
}

function scoreAccelTier(accel: number): number {
  for (const tier of C.G1_ACCEL_TIERS) {
    if (accel >= tier.minAccel) return tier.score;
  }
  return 0;
}

function scoreSweepTier(strikesCount: number): number {
  for (const tier of C.G4_SWEEP_TIERS) {
    if (strikesCount >= tier.minStrikes) return tier.score;
  }
  return 0;
}

function getEtMinutesOfDay(tsMs: number, analytics?: FlowPulseAnalytics): number {
  if (analytics?.etMinutesOfDay != null && Number.isFinite(analytics.etMinutesOfDay)) {
    return analytics.etMinutesOfDay;
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    hour12: false,
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(new Date(tsMs));
  let h = 0;
  let m = 0;
  for (const p of parts) {
    if (p.type === 'hour') h = Number(p.value) % 24;
    if (p.type === 'minute') m = Number(p.value);
  }
  return h * 60 + m;
}

function compute5mRatioAtIndex(frames: readonly FlowGeneration[], idx: number): number {
  const end = frames[idx]!;
  const base = findCausalAnchorFrame(frames, idx, C.G2_WINDOW_MS, C.G2_WINDOW_MS).frame;
  const d = computeBandFlowDelta(base, end, C.G2_BAND_PCT);
  const net = d.callBuyUsd + d.putSellUsd - (d.putBuyUsd + d.callSellUsd);
  const total = d.callBuyUsd + d.callSellUsd + d.putBuyUsd + d.putSellUsd;
  return total > 0 ? net / total : 0;
}

function extractTopGexNodes(endFrame: FlowGeneration, analytics?: FlowPulseAnalytics): number[] {
  if (analytics?.topGexNodes && analytics.topGexNodes.length > 0) {
    return [...analytics.topGexNodes];
  }
  const byStrike = new Map<number, number>();
  for (const s of endFrame.strikes) {
    if (s.gexUsd != null && Number.isFinite(s.gexUsd)) {
      byStrike.set(s.strike, (byStrike.get(s.strike) ?? 0) + Math.abs(s.gexUsd));
    }
  }
  return [...byStrike.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([strike]) => strike);
}

function isNearWallOrNode(
  spot: number,
  topNodes: readonly number[],
  analytics?: FlowPulseAnalytics,
): { nearNodePct: boolean; nearWallOrNode: boolean } {
  let nearNodePct = false;
  let nearWallOrNode = false;
  for (const n of topNodes) {
    const distPt = Math.abs(spot - n);
    const distPct = spot > 0 ? distPt / spot : Infinity;
    if (distPct <= C.G4_NEAR_NODE_PCT) nearNodePct = true;
    if (distPct <= C.G4_NEAR_NODE_PCT || distPt <= C.G4_NEAR_NODE_PT) nearWallOrNode = true;
  }
  const walls = [analytics?.callWallStrike, analytics?.putWallStrike];
  for (const w of walls) {
    if (w != null && Number.isFinite(w)) {
      const distPt = Math.abs(spot - w);
      const distPct = spot > 0 ? distPt / spot : Infinity;
      if (distPct <= C.G4_NEAR_NODE_PCT || distPt <= C.G4_NEAR_NODE_PT) nearWallOrNode = true;
    }
  }
  return { nearNodePct, nearWallOrNode };
}

function computeOtmWingTelemetry(
  frames: readonly FlowGeneration[],
  endIdx: number,
  shortGamma: boolean,
): FlowOtmTelemetry {
  const endFrame = frames[endIdx]!;
  const spot = endFrame.spot;
  const baseCurr = findCausalAnchorFrame(frames, endIdx, C.OTM_WINDOW_MS, C.OTM_WINDOW_MS);
  const basePrev = findCausalAnchorFrame(
    frames,
    baseCurr.idx,
    C.OTM_WINDOW_MS,
    C.OTM_WINDOW_MS,
  );

  // 检测新进入 (baseCurr, endIdx] 窗口且首帧即 >= $25k 的合约（防轮换伪脉冲）
  const baseKeys = new Set(baseCurr.frame.strikes.map(getContractKey));
  const seenKeys = new Set<string>(baseKeys);
  const skippedNewKeys = new Set<string>();

  for (let i = baseCurr.idx + 1; i <= endIdx; i++) {
    for (const s of frames[i]!.strikes) {
      const k = getContractKey(s);
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        if (s.cumBuyUsd >= C.OTM_NEW_CONTRACT_SKIP_USD) {
          skippedNewKeys.add(k);
        }
      }
    }
  }

  const aggWing = (fromFrame: FlowGeneration, toFrame: FlowGeneration, applySkip: boolean) => {
    const fMap = buildStrikeMap(fromFrame.strikes);
    const refSpot = toFrame.spot;
    let midCallBuy = 0;
    let midCallNet = 0;
    let midPutBuy = 0;
    let midPutNet = 0;
    let farCallBuy = 0;
    let farPutBuy = 0;

    for (const s of toFrame.strikes) {
      if (refSpot <= 0) continue;
      if (applySkip && skippedNewKeys.has(getContractKey(s))) continue;
      const distPct =
        s.right === 'C' ? (s.strike - refSpot) / refSpot : (refSpot - s.strike) / refSpot;
      if (distPct < C.OTM_MID_MIN_PCT) continue;

      const prev = fMap.get(getContractKey(s));
      const dBuy = Math.max(0, s.cumBuyUsd - (prev?.cumBuyUsd ?? 0));
      const dSell = Math.max(0, s.cumSellUsd - (prev?.cumSellUsd ?? 0));

      if (distPct <= C.OTM_MID_MAX_PCT) {
        if (s.right === 'C') {
          midCallBuy += dBuy;
          midCallNet += dBuy - dSell;
        } else {
          midPutBuy += dBuy;
          midPutNet += dBuy - dSell;
        }
      } else if (distPct > C.OTM_FAR_MIN_PCT) {
        if (s.right === 'C') farCallBuy += dBuy;
        else farPutBuy += dBuy;
      }
    }
    return { midCallBuy, midCallNet, midPutBuy, midPutNet, farCallBuy, farPutBuy };
  };

  const curr = aggWing(baseCurr.frame, endFrame, true);
  const prev =
    basePrev.idx < baseCurr.idx
      ? aggWing(basePrev.frame, baseCurr.frame, false)
      : { midCallBuy: 0, midCallNet: 0, midPutBuy: 0, midPutNet: 0, farCallBuy: 0, farPutBuy: 0 };

  const ratioMult = (cVal: number, pVal: number) =>
    pVal > 0 ? cVal / pVal : cVal >= C.OTM_MID_MIN_USD ? C.OTM_MULT_MIN : 0;

  const midCallMult = ratioMult(curr.midCallBuy, prev.midCallBuy);
  const midPutMult = ratioMult(curr.midPutBuy, prev.midPutBuy);
  const farCallMult = ratioMult(curr.farCallBuy, prev.farCallBuy);
  const farPutMult = ratioMult(curr.farPutBuy, prev.farPutBuy);

  const midCallActive =
    curr.midCallBuy >= C.OTM_MID_MIN_USD && curr.midCallNet > 0 && midCallMult >= C.OTM_MULT_MIN;
  const midPutActive =
    curr.midPutBuy >= C.OTM_MID_MIN_USD && curr.midPutNet > 0 && midPutMult >= C.OTM_MULT_MIN;
  const farCallActive = curr.farCallBuy > 0 && farCallMult >= C.OTM_MULT_MIN;
  const farPutActive = curr.farPutBuy > 0 && farPutMult >= C.OTM_MULT_MIN;

  const spot5mDelta = endFrame.spot - baseCurr.frame.spot;
  return {
    midCallDeltaUsd: curr.midCallBuy,
    midPutDeltaUsd: curr.midPutBuy,
    farCallDeltaUsd: curr.farCallBuy,
    farPutDeltaUsd: curr.farPutBuy,
    midCallMult,
    midPutMult,
    farCallMult,
    farPutMult,
    rallyOtmConfirm: midCallActive && (spot5mDelta > 0 || farCallActive),
    selloffNegGex: shortGamma && midPutActive && spot5mDelta < 0,
    bottomMidOtmAccum: midCallActive && spot5mDelta <= 0,
    putPanicWarning: midPutActive && farPutActive,
    skippedNewContractCount: skippedNewKeys.size,
  };
}

function makeWarmingResult(
  tsMs: number,
  spot: number,
  fullTapeActive: boolean,
  shortGamma: boolean,
): FlowPulseResult {
  return {
    tsMs,
    state: 'WARMING',
    direction: null,
    scoreCall: 0,
    scorePut: 0,
    leadScore: 0,
    margin: 0,
    alignedGates: 0,
    gates: { g1Call: 0, g1Put: 0, g2Call: 0, g2Put: 0, g3Call: 0, g3Put: 0, g4Call: 0, g4Put: 0 },
    resonanceTier: null,
    reasons: ['warming_up'],
    spot,
    anchorSpot: spot,
    spotMoveWindow: 0,
    bouncePts: 0,
    fastNet60sUsd: 0,
    fastRatio: 0,
    volAccel: 0,
    ratio5m: 0,
    signedRatioDelta3m: 0,
    bandImb10m: 0,
    callSweeps: 0,
    putSweeps: 0,
    shortGamma,
    tailSession: false,
    fullTapeActive,
    counterTrend: false,
    trendAligned: false,
    inflecting: false,
    freshReversal: false,
    fastPivotReversal: false,
    nearTopGexNode: false,
    bidTelemetry: {
      d3CallBuyUsd: 0,
      d3CallSellUsd: 0,
      d3PutBuyUsd: 0,
      d3PutSellUsd: 0,
      callBidSweepStrikes: 0,
      putBidSweepStrikes: 0,
      bearBidAskConfirm: false,
      bullBidSafe: false,
    },
    otmTelemetry: {
      midCallDeltaUsd: 0,
      midPutDeltaUsd: 0,
      farCallDeltaUsd: 0,
      farPutDeltaUsd: 0,
      midCallMult: 0,
      midPutMult: 0,
      farCallMult: 0,
      farPutMult: 0,
      rallyOtmConfirm: false,
      selloffNegGex: false,
      bottomMidOtmAccum: false,
      putPanicWarning: false,
      skippedNewContractCount: 0,
    },
    calibrationNote: C.calibrationNote,
  };
}

function evaluateResonanceTier(
  state: FlowPulseState,
  direction: FlowDirection,
  tsMs: number,
  etMin: number,
  tailSession: boolean,
  spotMoveWindow: number,
  analytics?: FlowPulseAnalytics,
): ResonanceTier | null {
  if (state !== 'TREND_IGNITION' && state !== 'REVERSAL_CONFIRMED') return null;

  const micro = analytics?.microstructure;
  const pivots = micro?.pivots ?? [];
  const cutoffTs = tsMs - C.MICRO_CONFLICT_LOOKBACK_MS;
  const recentVerifiedPivots = pivots.filter((p) => p.verified && p.tsMs >= cutoffTs && p.tsMs <= tsMs);

  const hasOppositeMicroPivot = recentVerifiedPivots.some((p) => p.direction !== direction);
  const hasAlignedMicroPivot = recentVerifiedPivots.some((p) => p.direction === direction);
  const earlyReversal = state === 'REVERSAL_CONFIRMED' && etMin < C.EARLY_SESSION_CUTOFF_ET_MIN;
  const tailFlexCrowding =
    state === 'TREND_IGNITION' && tailSession && micro?.flexCrowdedDirection === direction;
  const callExtendedCaution =
    state === 'TREND_IGNITION' &&
    direction === 'C' &&
    spotMoveWindow >= C.CALL_IGNITION_CAUTION_MOVE_PT;

  if (hasOppositeMicroPivot || earlyReversal || tailFlexCrowding || callExtendedCaution) {
    return 'CAUTION_CONFLICT';
  }
  if (state === 'REVERSAL_CONFIRMED' && hasAlignedMicroPivot) {
    return 'REV_MICRO_CONFIRMED';
  }
  return 'STANDARD';
}

/**
 * 因果四门「反转 / 点火」脉冲核心纯函数（严禁使用未来帧，只读观察）。
 */
export function calculate_flow_pulse(
  generations: readonly FlowGeneration[],
  analytics?: FlowPulseAnalytics,
): FlowPulseResult {
  const fullTapeActive = analytics?.fullTapeActive !== false;
  const shortGamma =
    analytics?.shortGamma ??
    (analytics?.netGexUsd != null && Number.isFinite(analytics.netGexUsd)
      ? analytics.netGexUsd < 0
      : false);

  if (generations.length < C.WARMUP_MIN_FRAMES) {
    const last = generations[generations.length - 1];
    return makeWarmingResult(last?.tsMs ?? 0, last?.spot ?? 0, fullTapeActive, shortGamma);
  }

  const rawFirst = generations[0]!;
  const rawLast = generations[generations.length - 1]!;
  if (rawLast.tsMs - rawFirst.tsMs < C.WARMUP_MIN_SPAN_MS) {
    return makeWarmingResult(rawLast.tsMs, rawLast.spot, fullTapeActive, shortGamma);
  }

  const frames = sanitizeCausalGenerations(generations);
  if (frames.length < C.WARMUP_MIN_FRAMES) {
    return makeWarmingResult(rawLast.tsMs, rawLast.spot, fullTapeActive, shortGamma);
  }

  const endIdx = frames.length - 1;
  const endFrame = frames[endIdx]!;
  const spot = endFrame.spot;
  const profile: FlowNormalizationProfile = fullTapeActive
    ? C.PROFILES.FULL_TAPE
    : C.PROFILES.SAMPLED_SNAPSHOT;

  const etMin = getEtMinutesOfDay(endFrame.tsMs, analytics);
  const minutesToClose =
    analytics?.minutesToClose != null && Number.isFinite(analytics.minutesToClose)
      ? analytics.minutesToClose
      : C.REGULAR_CLOSE_ET_MIN - etMin;
  const tailSession = minutesToClose >= 0 && minutesToClose <= C.G2_TAIL_SESSION_MIN_TO_CLOSE;

  // ── Gate 1: fast_30s 快流加速度（满分 30） ──
  const g1Anchor = findCausalAnchorFrame(frames, endIdx, C.G1_WINDOW_MS, C.G1_TOLERANCE_MS);
  const g1Delta = computeBandFlowDelta(g1Anchor.frame, endFrame, C.G1_BAND_PCT);
  const rawFastNet =
    g1Delta.callBuyUsd + g1Delta.putSellUsd - (g1Delta.putBuyUsd + g1Delta.callSellUsd);
  const fastClassified =
    g1Delta.callBuyUsd + g1Delta.callSellUsd + g1Delta.putBuyUsd + g1Delta.putSellUsd;
  const fastRatio = fastClassified > 0 ? rawFastNet / fastClassified : 0;
  const g1Scale = g1Anchor.spanMs > C.G1_SCALE_THRESHOLD_MS ? C.G1_WINDOW_MS / g1Anchor.spanMs : 1;
  const fastNet60sUsd = rawFastNet * g1Scale;
  const fastVol60s =
    (g1Delta.callBuyVol + g1Delta.callSellVol + g1Delta.putBuyVol + g1Delta.putSellVol) *
    (C.G1_WINDOW_MS / g1Anchor.spanMs);

  const g2Anchor = findCausalAnchorFrame(frames, endIdx, C.G2_WINDOW_MS, C.G2_WINDOW_MS);
  const g2Delta = computeBandFlowDelta(g2Anchor.frame, endFrame, C.G2_BAND_PCT);
  const g2VolDelta = computeBandFlowDelta(g2Anchor.frame, endFrame, C.G1_BAND_PCT);
  const vol5mTotal =
    g2VolDelta.callBuyVol + g2VolDelta.callSellVol + g2VolDelta.putBuyVol + g2VolDelta.putSellVol;
  const avgVolPerMin5m = vol5mTotal / Math.max(1, g2Anchor.spanMs / 60_000);
  const volAccel = avgVolPerMin5m > 0 ? fastVol60s / avgVolPerMin5m : fastVol60s > 0 ? 1.5 : 0;

  const g1Call =
    fastNet60sUsd > 0
      ? Math.min(
          C.G1_RATIO_SCORE_CAP,
          Math.round((Math.min(Math.max(0, fastRatio), profile.g1RatioFull) / profile.g1RatioFull) * C.G1_RATIO_SCORE_CAP),
        ) +
        scoreUsdTier(fastNet60sUsd) +
        scoreAccelTier(volAccel)
      : 0;
  const g1Put =
    fastNet60sUsd < 0
      ? Math.min(
          C.G1_RATIO_SCORE_CAP,
          Math.round((Math.min(Math.max(0, -fastRatio), profile.g1RatioFull) / profile.g1RatioFull) * C.G1_RATIO_SCORE_CAP),
        ) +
        scoreUsdTier(-fastNet60sUsd) +
        scoreAccelTier(volAccel)
      : 0;

  // ── Gate 2: atm_5m ATM 5m 净流与 3m 拐点（满分 25） ──
  const net5m =
    g2Delta.callBuyUsd + g2Delta.putSellUsd - (g2Delta.putBuyUsd + g2Delta.callSellUsd);
  const total5m =
    g2Delta.callBuyUsd + g2Delta.callSellUsd + g2Delta.putBuyUsd + g2Delta.putSellUsd;
  const ratio5m = total5m > 0 ? net5m / total5m : 0;
  const past3mAnchor = findCausalAnchorFrame(
    frames,
    endIdx,
    C.G2_INFLECT_LOOKBACK_MS,
    C.G2_INFLECT_TOLERANCE_MS,
  );
  const ratio5m3mAgo =
    past3mAnchor.idx < endIdx ? compute5mRatioAtIndex(frames, past3mAnchor.idx) : 0;
  const signedRatioDelta3m = ratio5m - ratio5m3mAgo;
  const staticCap = tailSession ? C.G2_STATIC_CAP_TAIL : C.G2_STATIC_CAP_REGULAR;

  const scoreGate2 = (alignedRatio5m: number, alignedDelta3m: number): number => {
    const sPart = Math.min(
      staticCap,
      Math.round((Math.max(0, alignedRatio5m) / profile.g2RatioFull) * staticCap),
    );
    const dPart = Math.min(
      C.G2_INFLECT_CAP,
      Math.round((Math.max(0, alignedDelta3m) / profile.g2D3mFull) * C.G2_INFLECT_CAP),
    );
    return Math.min(C.G2_MAX_SCORE, sPart + dPart);
  };
  const g2Call = scoreGate2(ratio5m, signedRatioDelta3m);
  const g2Put = scoreGate2(-ratio5m, -signedRatioDelta3m);

  // ── Gate 3: band_10m 10m 宽带方向流（满分 25） ──
  const g3Anchor = findCausalAnchorFrame(frames, endIdx, C.G3_WINDOW_MS, C.G3_WINDOW_MS);
  const g3Delta = computeBandFlowDelta(g3Anchor.frame, endFrame, C.G3_BAND_PCT);
  const bull10m = g3Delta.callBuyVol + g3Delta.putSellVol;
  const bear10m = g3Delta.putBuyVol + g3Delta.callSellVol;
  const total10mVol = bull10m + bear10m;
  const bandImb10m = total10mVol >= C.G3_MIN_TOTAL_CONTRACTS ? (bull10m - bear10m) / total10mVol : 0;

  const g3Call =
    bandImb10m > 0
      ? Math.min(C.G3_MAX_SCORE, Math.round((bandImb10m / profile.g3BandFull) * C.G3_MAX_SCORE))
      : 0;
  const g3Put =
    bandImb10m < 0
      ? Math.min(C.G3_MAX_SCORE, Math.round((-bandImb10m / profile.g3BandFull) * C.G3_MAX_SCORE))
      : 0;

  // ── 窗口价格位移与 5m 极值真实反弹幅度 ──
  const anchorSpot =
    analytics?.anchorSpot != null && Number.isFinite(analytics.anchorSpot)
      ? analytics.anchorSpot
      : g3Anchor.frame.spot;
  const spotMoveWindow = spot - anchorSpot;

  let minSpot5m = spot;
  let maxSpot5m = spot;
  for (let i = g2Anchor.idx; i <= endIdx; i++) {
    const s = frames[i]!.spot;
    if (s < minSpot5m) minSpot5m = s;
    if (s > maxSpot5m) maxSpot5m = s;
  }
  const bounceUp = spot - minSpot5m;
  const bounceDown = maxSpot5m - spot;

  // ── Gate 4: structure_sweep 多 Strike 扫单 / 非对称 Bid / Gamma 与关键位（满分 20） ──
  const sweepCutoffTs = endFrame.tsMs - C.G4_SWEEP_WINDOW_MS;
  const callSweepStrikes = new Set<number>();
  const putSweepStrikes = new Set<number>();
  const callBidSweepSet = new Set<number>();
  const putBidSweepSet = new Set<number>();

  for (let i = endIdx; i >= 0; i--) {
    const f = frames[i]!;
    if (f.tsMs < sweepCutoffTs) break;
    for (const s of f.strikes) {
      if (s.askSweep) {
        if (s.right === 'C') callSweepStrikes.add(s.strike);
        else putSweepStrikes.add(s.strike);
      }
      if (f.tsMs >= endFrame.tsMs - C.G4_BID_WINDOW_MS && s.bidSweep) {
        if (s.right === 'C') callBidSweepSet.add(s.strike);
        else putBidSweepSet.add(s.strike);
      }
    }
  }

  const callSweeps = callSweepStrikes.size;
  const putSweeps = putSweepStrikes.size;
  const bidAnchor = findCausalAnchorFrame(frames, endIdx, C.G4_BID_WINDOW_MS, C.G4_BID_WINDOW_MS);
  const bidDelta = computeBandFlowDelta(bidAnchor.frame, endFrame, C.G3_BAND_PCT);

  const topNodes = extractTopGexNodes(endFrame, analytics);
  const { nearNodePct, nearWallOrNode } = isNearWallOrNode(spot, topNodes, analytics);
  const nearTopGexNode = nearNodePct && Math.abs(fastRatio) >= profile.g4NearNodeRatio;

  const callBidStrikesReq = nearWallOrNode
    ? C.G4_BID_SWEEP_NEAR_NODE_MIN_STRIKES
    : C.G4_BID_SWEEP_MIN_STRIKES;
  const putBidStrikesReq = nearWallOrNode
    ? C.G4_BID_SWEEP_NEAR_NODE_MIN_STRIKES
    : C.G4_BID_SWEEP_MIN_STRIKES;

  const callSellAsym =
    (bidDelta.callSellUsd > C.G4_BID_SELL_BUY_RATIO * bidDelta.callBuyUsd &&
      bidDelta.callSellUsd - bidDelta.callBuyUsd >= C.G4_BID_DIFF_MIN_USD) ||
    callBidSweepSet.size >= callBidStrikesReq;
  const putSellAsym =
    (bidDelta.putSellUsd > C.G4_BID_SELL_BUY_RATIO * bidDelta.putBuyUsd &&
      bidDelta.putSellUsd - bidDelta.putBuyUsd >= C.G4_BID_DIFF_MIN_USD) ||
    putBidSweepSet.size >= putBidStrikesReq;

  const putActiveBuy = bidDelta.putBuyUsd > 0 || putSweeps > 0;
  const callActiveBuy = bidDelta.callBuyUsd > 0 || callSweeps > 0;

  const bearBidAskConfirm = callSellAsym && (putActiveBuy || fastNet60sUsd < 0);
  const bullBidSafe =
    putSellAsym &&
    callActiveBuy &&
    fastNet60sUsd > 0 &&
    (!shortGamma || bounceUp >= C.G4_BULL_BID_NEG_GAMMA_MIN_BOUNCE_PT);

  const bidTelemetry: FlowBidTelemetry = {
    d3CallBuyUsd: bidDelta.callBuyUsd,
    d3CallSellUsd: bidDelta.callSellUsd,
    d3PutBuyUsd: bidDelta.putBuyUsd,
    d3PutSellUsd: bidDelta.putSellUsd,
    callBidSweepStrikes: callBidSweepSet.size,
    putBidSweepStrikes: putBidSweepSet.size,
    bearBidAskConfirm,
    bullBidSafe,
  };

  const g4Call = clamp(
    scoreSweepTier(callSweeps) +
      (fastNet60sUsd > 0
        ? (bullBidSafe ? C.G4_BULL_BID_BONUS : 0) +
          (shortGamma ? C.G4_SHORT_GAMMA_BONUS : 0) +
          (nearTopGexNode ? C.G4_NEAR_NODE_BONUS : 0)
        : 0),
    0,
    C.G4_MAX_SCORE,
  );
  const g4Put = clamp(
    scoreSweepTier(putSweeps) +
      (fastNet60sUsd < 0
        ? (bearBidAskConfirm ? C.G4_BEAR_BID_BONUS : 0) +
          (shortGamma ? C.G4_SHORT_GAMMA_BONUS : 0) +
          (nearTopGexNode ? C.G4_NEAR_NODE_BONUS : 0)
        : 0),
    0,
    C.G4_MAX_SCORE,
  );

  // ── 汇总得分与状态机 ──
  const gates: FlowGateScores = { g1Call, g1Put, g2Call, g2Put, g3Call, g3Put, g4Call, g4Put };
  const scoreCall = g1Call + g2Call + g3Call + g4Call;
  const scorePut = g1Put + g2Put + g3Put + g4Put;

  let leadSide: FlowDirection = scoreCall >= scorePut ? 'C' : 'P';
  if (scoreCall === scorePut && fastNet60sUsd < 0) {
    leadSide = 'P';
  }
  const leadScore = leadSide === 'C' ? scoreCall : scorePut;
  const oppScore = leadSide === 'C' ? scorePut : scoreCall;
  const margin = Math.abs(scoreCall - scorePut);

  const g1Lead = leadSide === 'C' ? g1Call : g1Put;
  const g1Opp = leadSide === 'C' ? g1Put : g1Call;
  const g2Lead = leadSide === 'C' ? g2Call : g2Put;
  const g2Opp = leadSide === 'C' ? g2Put : g2Call;
  const g3Lead = leadSide === 'C' ? g3Call : g3Put;
  const g3Opp = leadSide === 'C' ? g3Put : g3Call;
  const g4Lead = leadSide === 'C' ? g4Call : g4Put;
  const g4Opp = leadSide === 'C' ? g4Put : g4Call;

  const alignedGates =
    (g1Lead >= C.G1_MAX_SCORE * C.ALIGNED_GATE_RATIO && g1Lead > g1Opp ? 1 : 0) +
    (g2Lead >= C.G2_MAX_SCORE * C.ALIGNED_GATE_RATIO && g2Lead > g2Opp ? 1 : 0) +
    (g3Lead >= C.G3_MAX_SCORE * C.ALIGNED_GATE_RATIO && g3Lead > g3Opp ? 1 : 0) +
    (g4Lead >= C.G4_MAX_SCORE * C.ALIGNED_GATE_RATIO && g4Lead > g4Opp ? 1 : 0);

  const bouncePts = leadSide === 'C' ? bounceUp : bounceDown;
  const counterTrend =
    (leadSide === 'C' && spotMoveWindow <= -C.COUNTER_TREND_MOVE_PT) ||
    (leadSide === 'P' && spotMoveWindow >= C.COUNTER_TREND_MOVE_PT);
  const trendAligned =
    (leadSide === 'C' && spotMoveWindow >= C.TREND_ALIGNED_MOVE_PT) ||
    (leadSide === 'P' && spotMoveWindow <= -C.TREND_ALIGNED_MOVE_PT);
  const leadDelta3m = leadSide === 'C' ? signedRatioDelta3m : -signedRatioDelta3m;
  const inflecting = leadDelta3m >= profile.inflectMin;
  const fastAgrees = leadSide === 'C' ? fastNet60sUsd > 0 : fastNet60sUsd < 0;
  const leadSweeps = leadSide === 'C' ? callSweeps : putSweeps;

  const reasons: string[] = [];
  let state: FlowPulseState = 'NEUTRAL';
  let freshReversal = false;
  let fastPivotReversal = false;

  if (counterTrend) {
    // 分支 A: 反转路径
    freshReversal =
      g3Opp > g3Lead ||
      g3Lead <= C.REVERSAL_FRESH_G3_LEAD_MAX ||
      Math.abs(signedRatioDelta3m) >= C.REVERSAL_FRESH_DELTA_3M_ABS_MIN;

    const leadBidConfirm = leadSide === 'P' ? bearBidAskConfirm : bullBidSafe;
    const bidRevBonus = leadSide === 'P'
      ? (bearBidAskConfirm ? C.FAST_REV_BEAR_BID_BONUS : 0)
      : (bullBidSafe ? C.FAST_REV_BULL_BID_BONUS : 0);
    const fastRevLead = g1Lead + g2Lead + g4Lead + bidRevBonus;
    const fastRevOpp = g1Opp + g2Opp + g4Opp;
    const fastRevMargin = fastRevLead - fastRevOpp;
    const hasStructSupport = leadBidConfirm || leadSweeps >= 1 || nearWallOrNode;

    const fastRevConfirmed =
      g3Opp > g3Lead &&
      fastRevLead >= C.FAST_REV_CONFIRMED_LEAD &&
      fastRevMargin >= C.FAST_REV_CONFIRMED_MARGIN &&
      g1Lead >= C.FAST_REV_CONFIRMED_G1_MIN &&
      hasStructSupport;
    const fastRevWatch =
      g3Opp > g3Lead &&
      fastRevLead >= C.FAST_REV_WATCH_LEAD &&
      fastRevMargin >= C.FAST_REV_WATCH_MARGIN &&
      g1Lead >= C.FAST_REV_WATCH_G1_MIN;

    if (
      fastAgrees &&
      inflecting &&
      bouncePts >= C.REVERSAL_MIN_BOUNCE_PT &&
      freshReversal &&
      ((leadScore >= C.REVERSAL_CONFIRMED_SCORE && margin >= C.REVERSAL_CONFIRMED_MARGIN) ||
        fastRevConfirmed)
    ) {
      state = 'REVERSAL_CONFIRMED';
      if (fastRevConfirmed && !(leadScore >= C.REVERSAL_CONFIRMED_SCORE && margin >= C.REVERSAL_CONFIRMED_MARGIN)) {
        fastPivotReversal = true;
        reasons.push('fast_pivot_reversal');
      } else {
        if (fastRevConfirmed) fastPivotReversal = true;
        reasons.push('reversal_confirmed');
      }
    } else if (
      fastAgrees &&
      ((leadScore >= C.REVERSAL_WATCH_SCORE && margin >= C.REVERSAL_WATCH_MARGIN) || fastRevWatch)
    ) {
      state = 'REVERSAL_WATCH';
      if (!freshReversal) {
        reasons.push('late_reversal_10m_saturated');
      } else {
        reasons.push('reversal_watch');
      }
    } else {
      reasons.push('counter_trend_neutral');
    }
  } else {
    // 分支 B: 顺势点火路径
    const overextendedCallChase =
      leadSide === 'C' &&
      (spotMoveWindow >= C.OVEREXTENDED_CALL_HARD_PT ||
        (spotMoveWindow >= C.OVEREXTENDED_CALL_SOFT_PT && (!shortGamma || tailSession)));
    const putBreakdownOk =
      leadSide !== 'P' || shortGamma || spotMoveWindow <= C.POS_GAMMA_PUT_BREAKDOWN_PT;
    const ignitionMomentumOk =
      trendAligned ||
      (shortGamma &&
        volAccel >= C.TREND_IGNITION_SHORT_GAMMA_ACCEL &&
        leadSweeps >= C.TREND_IGNITION_SHORT_GAMMA_SWEEPS);

    if (
      leadScore >= C.TREND_IGNITION_SCORE &&
      margin >= C.TREND_IGNITION_MARGIN &&
      alignedGates >= C.TREND_IGNITION_ALIGNED_GATES &&
      !overextendedCallChase &&
      putBreakdownOk &&
      ignitionMomentumOk
    ) {
      state = 'TREND_IGNITION';
      reasons.push('trend_ignition');
    } else if (
      leadScore >= C.TREND_WATCH_SCORE &&
      margin >= C.TREND_WATCH_MARGIN &&
      alignedGates >= C.TREND_WATCH_ALIGNED_GATES
    ) {
      state = 'TREND_WATCH';
      if (overextendedCallChase) reasons.push('overextended_call_chase_suppressed');
      if (!putBreakdownOk) reasons.push('put_breakdown_pos_gamma_suppressed');
      if (reasons.length === 0) reasons.push('trend_watch');
    } else {
      if (overextendedCallChase) reasons.push('overextended_call_chase_suppressed');
      if (!putBreakdownOk) reasons.push('put_breakdown_pos_gamma_suppressed');
      if (reasons.length === 0) reasons.push('neutral');
    }
  }

  const direction: FlowDirection | null =
    state === 'NEUTRAL' && oppScore === leadScore ? null : leadSide;
  const resonanceTier =
    direction !== null
      ? evaluateResonanceTier(state, direction, endFrame.tsMs, etMin, tailSession, spotMoveWindow, analytics)
      : null;

  const otmTelemetry = computeOtmWingTelemetry(frames, endIdx, shortGamma);

  return {
    tsMs: endFrame.tsMs,
    state,
    direction,
    scoreCall,
    scorePut,
    leadScore,
    margin,
    alignedGates,
    gates,
    resonanceTier,
    reasons,
    spot,
    anchorSpot,
    spotMoveWindow,
    bouncePts,
    fastNet60sUsd,
    fastRatio,
    volAccel,
    ratio5m,
    signedRatioDelta3m,
    bandImb10m,
    callSweeps,
    putSweeps,
    shortGamma,
    tailSession,
    fullTapeActive,
    counterTrend,
    trendAligned,
    inflecting,
    freshReversal,
    fastPivotReversal,
    nearTopGexNode,
    bidTelemetry,
    otmTelemetry,
    calibrationNote: C.calibrationNote,
  };
}

export const calculateFlowPulse = calculate_flow_pulse;

import type { SkewbotOptionContract, SkewbotSpxSnapshotResponse } from './types.ts';

export const RISK_FREE_RATE = 0.043;
export const FDV_KEYS = [
  'P10',
  'P20',
  'P25',
  'P30',
  'P40',
  'ATM',
  'C40',
  'C30',
  'C25',
  'C20',
  'C10',
] as const;
export type FdvKey = (typeof FDV_KEYS)[number];
export type FdvMap = Record<FdvKey, number | null>;

export interface EnrichedOptionContract extends SkewbotOptionContract {
  tYears: number;
  dealerIv: number | null;
  bidIv: number | null;
  askIv: number | null;
  paperIv: number | null;
  delta: number | null;
  gamma: number | null;
  isOtm: boolean;
}

export interface CurveErrorStat {
  minIv: number;
  maxIv: number;
  sumIv: number;
  count: number;
}

export interface TermExpiryNode {
  expiry: string;
  dteDays: number;
  deltas: FdvMap;
}

export interface CompactCurveNode {
  k: number;
  r: 'C' | 'P';
  o: 0 | 1;
  d: number | null;
  p: number | null;
  b: number | null;
  a: number | null;
}

export interface SkewbotFlowStrikeSample {
  strike: number;
  right: 'CALL' | 'PUT';
  buyUsd: number;
  sellUsd: number;
  /** Weighted transaction IV in decimal form (e.g. 0.165 for 16.5%) */
  txnIv: number | null;
}

export interface SkewbotFlowWindowInput {
  windowSec: number;
  callBuyUsd: number;
  callSellUsd: number;
  putBuyUsd: number;
  putSellUsd: number;
  tradeCount: number;
  byStrike?: readonly SkewbotFlowStrikeSample[];
}

export interface SkewbotSeriesPoint {
  timeMs: number;
  /** Underlying event/quote timestamp (epoch ms) */
  eventTimeMs?: number;
  /** Server/DO receipt timestamp (epoch ms) */
  recvTimeMs?: number;
  spot: number;
  /** Put-Call parity implied forward price F */
  impliedForward?: number;
  atmStraddleIv: number | null;
  netGexUsd: number;
  fdvRaw: FdvMap;
  fdvSmoothed: FdvMap;
  tilt: {
    callDealer: number | null;
    putDealer: number | null;
    callPaper: number | null;
    putPaper: number | null;
    callRichness: number | null;
    putRichness: number | null;
  };
  flex: {
    callDealer: number | null;
    putDealer: number | null;
    fullDealer: number | null;
    callPaper: number | null;
    putPaper: number | null;
    fullPaper: number | null;
  };
  shear: {
    upsideDealer: number | null;
    downsideDealer: number | null;
    fullDealer: number | null;
    upsidePaper: number | null;
    downsidePaper: number | null;
    fullPaper: number | null;
  };
  liquidity: {
    otmCalls: number | null;
    otmPuts: number | null;
    itmCalls: number | null;
    itmPuts: number | null;
  };
  repricingImpulse?: {
    call: number;
    put: number;
    total: number;
  };
  flow?: {
    windowSec: number;
    callBuyUsd: number;
    callSellUsd: number;
    putBuyUsd: number;
    putSellUsd: number;
    netCallUsd: number;
    netPutUsd: number;
    tradeCount: number;
  };
  flexPeak: boolean;
  shearPeak: boolean;
  curveSnapshot?: CompactCurveNode[];
  termSnapshot?: TermExpiryNode[];
}

export interface SkewbotSessionState {
  sessionDate: string;
  frontExpiry: string;
  series: SkewbotSeriesPoint[];
  errorStats: Record<string, CurveErrorStat>;
  straddleSum: number;
  straddleCount: number;
}

export type TermState = 'Contango' | 'Backwardation' | 'Flat' | 'Unknown';
export type SurfaceRegime =
  | 'Wide & Smooth'
  | 'Flat & Dislocated'
  | 'Stressed & Dislocated'
  | 'Quiescent & Linear';

export interface SkewbotComputedFrame {
  timestampMs: number;
  recvTimestampMs?: number;
  spot: number;
  impliedForward: number;
  prevClose: number;
  frontExpiry: string;
  atmStraddleIv: number | null;
  sessionAvgStraddleIv: number | null;
  netGexUsd: number;
  termState: TermState;
  surfaceRegime: SurfaceRegime;
  curvesByExpiry: Record<string, EnrichedOptionContract[]>;
  termNodes: TermExpiryNode[];
  latestPoint: SkewbotSeriesPoint;
}

export function createEmptySessionState(
  sessionDate: string,
  frontExpiry: string,
): SkewbotSessionState {
  return { sessionDate, frontExpiry, series: [], errorStats: {}, straddleSum: 0, straddleCount: 0 };
}

function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

function normCdf(x: number): number {
  const a1 = 0.254829592;
  const a2 = -0.284496736;
  const a3 = 1.421413741;
  const a4 = -1.453152027;
  const a5 = 1.061405429;
  const p = 0.3275911;
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + p * ax);
  const y = 1 - (((((a5 * t + a4) * t + a3) * t + a2) * t + a1) * t) * Math.exp(-ax * ax);
  return 0.5 * (1 + sign * y);
}

const etCloseHourFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  hour12: false,
});

export function dteToYears(dteDays: number): number {
  return Math.max(dteDays > 0 ? dteDays : 0.25, 0.05) / 365;
}

/**
 * Exact remaining time to 16:00 ET expiration in years.
 * Uses a 45-second floor (instead of 300s) so 15:55-16:00 ET ATM IV does not collapse artificially.
 */
export function expiryToYears(expiry: string, nowMs: number, fallbackDteDays: number): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
  if (!m) return dteToYears(fallbackDteDays);
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // Probe 20:00 UTC (EDT 16:00) vs 21:00 UTC (EST 16:00)
  const edt = Date.UTC(y, mo - 1, d, 20, 0, 0);
  const est = Date.UTC(y, mo - 1, d, 21, 0, 0);
  const closeMs = etCloseHourFmt.format(new Date(edt)) === '16' ? edt : est;
  const remSec = Math.max(45, Math.floor((closeMs - nowMs) / 1000));
  return remSec / (365 * 86_400);
}

export function bsPrice(
  spot: number,
  strike: number,
  tYears: number,
  vol: number,
  right: 'CALL' | 'PUT',
  r = RISK_FREE_RATE,
): number {
  if (spot <= 0 || strike <= 0 || tYears <= 0 || vol <= 0) return 0;
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
  const d2 = d1 - vol * sqrtT;
  const disc = Math.exp(-r * tYears);
  if (right === 'CALL') {
    return spot * normCdf(d1) - strike * disc * normCdf(d2);
  }
  return strike * disc * normCdf(-d2) - spot * normCdf(-d1);
}

export function bsDelta(
  spot: number,
  strike: number,
  tYears: number,
  vol: number,
  right: 'CALL' | 'PUT',
  r = RISK_FREE_RATE,
): number {
  if (spot <= 0 || strike <= 0 || tYears <= 0 || vol <= 0) return 0;
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
  return right === 'CALL' ? normCdf(d1) : normCdf(d1) - 1;
}

export function bsGamma(
  spot: number,
  strike: number,
  tYears: number,
  vol: number,
  r = RISK_FREE_RATE,
): number {
  if (spot <= 0 || strike <= 0 || tYears <= 0 || vol <= 0) return 0;
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
  return normPdf(d1) / (spot * vol * sqrtT);
}

export function solveImpliedVol(
  targetPrice: number,
  spot: number,
  strike: number,
  tYears: number,
  right: 'CALL' | 'PUT',
  r = RISK_FREE_RATE,
): number | null {
  if (!(targetPrice > 0) || !(spot > 0) || !(strike > 0) || !(tYears > 0)) return null;
  const disc = Math.exp(-r * tYears);
  const intrinsic =
    right === 'CALL' ? Math.max(0, spot - strike * disc) : Math.max(0, strike * disc - spot);
  if (targetPrice <= intrinsic + 1e-4) return null;

  let lo = 0.01;
  let hi = 3.0;
  let vol = 0.2;
  const sqrtT = Math.sqrt(tYears);
  for (let i = 0; i < 24; i++) {
    const px = bsPrice(spot, strike, tYears, vol, right, r);
    const diff = px - targetPrice;
    if (Math.abs(diff) < 1e-4) return vol;
    if (diff > 0) hi = vol;
    else lo = vol;
    const d1 = (Math.log(spot / strike) + (r + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
    const vega = spot * normPdf(d1) * sqrtT;
    if (vega > 1e-6) {
      const next = vol - diff / vega;
      vol = next > lo && next < hi ? next : 0.5 * (lo + hi);
    } else {
      vol = 0.5 * (lo + hi);
    }
  }
  return vol > 0.01 && vol < 2.99 ? vol : null;
}

/**
 * Solves Put-Call Parity implied forward F = K + (C_mid - P_mid) * exp(r*T)
 * across the 3 nearest two-sided ATM strikes to prevent lagging cash-index skew distortions.
 */
export function computeImpliedForward(
  contracts: readonly SkewbotOptionContract[],
  spot: number,
  tYears: number,
  r = RISK_FREE_RATE,
): number {
  if (!(spot > 0) || !(tYears > 0) || contracts.length === 0) return spot;
  const maxDist = Math.max(25, spot * 0.006);
  const pairs = new Map<number, { callMid?: number; putMid?: number }>();

  for (const c of contracts) {
    if (Math.abs(c.strike - spot) > maxDist) continue;
    if (!(c.bidPrice > 0) || !(c.askPrice > 0) || c.askPrice < c.bidPrice) continue;
    const mid = 0.5 * (c.bidPrice + c.askPrice);
    let slot = pairs.get(c.strike);
    if (!slot) {
      slot = {};
      pairs.set(c.strike, slot);
    }
    if (c.right === 'CALL') slot.callMid = mid;
    else slot.putMid = mid;
  }

  const candidates: Array<{ dist: number; fwd: number }> = [];
  const erT = Math.exp(r * tYears);
  for (const [k, pair] of pairs.entries()) {
    if (pair.callMid !== undefined && pair.putMid !== undefined) {
      const fwd = k + (pair.callMid - pair.putMid) * erT;
      if (Number.isFinite(fwd) && Math.abs(fwd - spot) <= Math.max(25, spot * 0.008)) {
        candidates.push({ dist: Math.abs(k - spot), fwd });
      }
    }
  }
  if (candidates.length === 0) return spot;
  candidates.sort((a, b) => a.dist - b.dist);
  const top = candidates.slice(0, 3).map((x) => x.fwd).sort((a, b) => a - b);
  const midIdx = Math.floor(top.length / 2);
  return top.length % 2 === 1 ? top[midIdx]! : 0.5 * (top[midIdx - 1]! + top[midIdx]!);
}

export function enrichContracts(
  contracts: SkewbotOptionContract[],
  spot: number,
  nowMs = Date.now(),
  txnOverride?: ReadonlyMap<string, number>,
): { contracts: EnrichedOptionContract[]; impliedForward: number } {
  if (contracts.length === 0) {
    return { contracts: [], impliedForward: spot };
  }
  const tFront = expiryToYears(contracts[0]!.expiry, nowMs, contracts[0]!.dteDays);
  const impliedForward = computeImpliedForward(contracts, spot, tFront, RISK_FREE_RATE);
  // Black-76 consistency: setting discounted spot = F * exp(-r*T) makes ln(S_eff / K) + r*T == ln(F / K)
  const effSpot = impliedForward > 0 ? impliedForward * Math.exp(-RISK_FREE_RATE * tFront) : spot;

  const enriched = contracts.map((c) => {
    const tYears = expiryToYears(c.expiry, nowMs, c.dteDays);
    const hasTwoSided = c.bidPrice > 0 && c.askPrice > 0 && c.askPrice >= c.bidPrice;
    const mid = hasTwoSided ? 0.5 * (c.bidPrice + c.askPrice) : 0;
    // Dealer IV strictly uses genuine two-sided mid quotes; zero-bid far OTM wings stay null
    const dealerIv = mid > 0 ? solveImpliedVol(mid, effSpot, c.strike, tYears, c.right) : null;
    const bidIv = c.bidPrice > 0 ? solveImpliedVol(c.bidPrice, effSpot, c.strike, tYears, c.right) : null;
    const askIv = hasTwoSided ? solveImpliedVol(c.askPrice, effSpot, c.strike, tYears, c.right) : null;
    const flowKey = `${c.strike}|${c.right}`;
    const flowIv = txnOverride?.get(flowKey) ?? null;
    const paperIv =
      flowIv !== null && Number.isFinite(flowIv) && flowIv > 0
        ? flowIv
        : c.lastPrice > 0 && (c.bidPrice > 0 || c.lastPrice > 0.1)
          ? solveImpliedVol(c.lastPrice, effSpot, c.strike, tYears, c.right)
          : null;
    // Always compute Greeks from our consistent live IV model when available
    const delta =
      dealerIv !== null
        ? bsDelta(effSpot, c.strike, tYears, dealerIv, c.right)
        : c.futuDelta !== null && Number.isFinite(c.futuDelta)
          ? c.futuDelta
          : null;
    const gamma =
      dealerIv !== null
        ? bsGamma(effSpot, c.strike, tYears, dealerIv)
        : c.futuGamma !== null && Number.isFinite(c.futuGamma)
          ? c.futuGamma
          : null;
    const isOtm = c.right === 'CALL' ? c.strike >= impliedForward : c.strike <= impliedForward;
    return { ...c, tYears, dealerIv, bidIv, askIv, paperIv, delta, gamma, isOtm };
  });

  return { contracts: enriched, impliedForward };
}

/**
 * Linearly interpolates ATM IV at exact strike = impliedForward (eliminates 5-pt integer strike step jumps).
 */
function computeAtmStraddleIv(contracts: EnrichedOptionContract[], refPrice: number): number | null {
  const byStrike = new Map<number, number[]>();
  for (const c of contracts) {
    if (c.dealerIv === null || !Number.isFinite(c.dealerIv) || c.dealerIv <= 0) continue;
    let arr = byStrike.get(c.strike);
    if (!arr) {
      arr = [];
      byStrike.set(c.strike, arr);
    }
    arr.push(c.dealerIv);
  }
  if (byStrike.size === 0) return null;

  const strikeAvg = Array.from(byStrike.entries())
    .map(([strike, ivs]) => ({ strike, iv: ivs.reduce((a, b) => a + b, 0) / ivs.length }))
    .sort((a, b) => a.strike - b.strike);

  if (strikeAvg.length === 1 || refPrice <= strikeAvg[0]!.strike) {
    return strikeAvg[0]!.iv;
  }
  if (refPrice >= strikeAvg[strikeAvg.length - 1]!.strike) {
    return strikeAvg[strikeAvg.length - 1]!.iv;
  }
  for (let i = 0; i < strikeAvg.length - 1; i++) {
    const a = strikeAvg[i]!;
    const b = strikeAvg[i + 1]!;
    if (refPrice >= a.strike && refPrice <= b.strike) {
      const span = b.strike - a.strike;
      if (span <= 1e-9) return a.iv;
      return a.iv + ((refPrice - a.strike) / span) * (b.iv - a.iv);
    }
  }
  return null;
}

function emptyFdvMap(): FdvMap {
  return {
    P10: null,
    P20: null,
    P25: null,
    P30: null,
    P40: null,
    ATM: null,
    C40: null,
    C30: null,
    C25: null,
    C20: null,
    C10: null,
  };
}

function interpByDelta(
  pts: Array<{ delta: number; iv: number }>,
  target: number,
): number | null {
  if (pts.length === 0) return null;
  const sorted = [...pts].sort((a, b) => a.delta - b.delta);
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  // Avoid bogus flat extrapolation when far OTM wings have gone zero-bid near expiry
  if (target < first.delta - 0.03 || target > last.delta + 0.03) return null;
  if (target <= first.delta) return first.iv;
  if (target >= last.delta) return last.iv;
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    if (target >= a.delta && target <= b.delta) {
      const span = b.delta - a.delta;
      if (span <= 1e-9) return a.iv;
      return a.iv + ((target - a.delta) / span) * (b.iv - a.iv);
    }
  }
  return null;
}

export function computeFixedDeltaNodes(
  contracts: EnrichedOptionContract[],
  atmIv: number | null,
): FdvMap {
  const puts: Array<{ delta: number; iv: number }> = [];
  const calls: Array<{ delta: number; iv: number }> = [];
  for (const c of contracts) {
    if (c.dealerIv === null || c.delta === null) continue;
    if (c.right === 'PUT' && c.delta <= -0.04 && c.delta >= -0.65) {
      puts.push({ delta: Math.abs(c.delta), iv: c.dealerIv });
    } else if (c.right === 'CALL' && c.delta >= 0.04 && c.delta <= 0.65) {
      calls.push({ delta: c.delta, iv: c.dealerIv });
    }
  }
  const res = emptyFdvMap();
  res.P10 = interpByDelta(puts, 0.1);
  res.P20 = interpByDelta(puts, 0.2);
  res.P25 = interpByDelta(puts, 0.25);
  res.P30 = interpByDelta(puts, 0.3);
  res.P40 = interpByDelta(puts, 0.4);
  res.C40 = interpByDelta(calls, 0.4);
  res.C30 = interpByDelta(calls, 0.3);
  res.C25 = interpByDelta(calls, 0.25);
  res.C20 = interpByDelta(calls, 0.2);
  res.C10 = interpByDelta(calls, 0.1);
  const c50 = interpByDelta(calls, 0.5);
  const p50 = interpByDelta(puts, 0.5);
  res.ATM =
    atmIv ??
    (c50 !== null && p50 !== null ? 0.5 * (c50 + p50) : c50 ?? p50);
  return res;
}

/**
 * Computes institutional 25-delta relative skew ("0d Tilt"):
 *   Call Tilt = (IV_25dC - IV_ATM) / IV_ATM
 *   Put  Tilt = -(IV_25dP - IV_ATM) / IV_ATM   (negative when put IV > ATM IV)
 * Falls back smoothly to anchored near-ATM slope over z in [0, 1.0] when 25-delta disappears near close.
 */
function computeWingTilt(
  contracts: EnrichedOptionContract[],
  refPrice: number,
  atmIv: number,
  right: 'CALL' | 'PUT',
  source: 'dealer' | 'paper',
  fdv?: FdvMap,
): number | null {
  if (!(atmIv > 0) || !(refPrice > 0)) return null;

  if (source === 'dealer' && fdv) {
    const targetNode = right === 'CALL' ? fdv.C25 : fdv.P25;
    if (targetNode !== null && targetNode > 0) {
      const rel = (targetNode - atmIv) / atmIv;
      return right === 'CALL' ? rel : -rel;
    }
  }

  // Fallback / Paper source: anchored regression (y - 1) = slope * z over near-ATM wing
  let num = 0;
  let den = 0;
  let count = 0;
  for (const c of contracts) {
    if (c.right !== right) continue;
    const iv = source === 'dealer' ? c.dealerIv : c.paperIv;
    if (iv === null || iv <= 0) continue;
    const z = Math.log(c.strike / refPrice) / (atmIv * Math.sqrt(c.tYears));
    if (right === 'CALL' && z >= 0.05 && z <= 1.25) {
      num += z * (iv / atmIv - 1.0);
      den += z * z;
      count += 1;
    } else if (right === 'PUT' && z <= -0.05 && z >= -1.25) {
      num += z * (iv / atmIv - 1.0);
      den += z * z;
      count += 1;
    }
  }
  if (count === 0 || den < 1e-6) return null;
  // Scale slope to z(25d) ~ 0.6745 so fallback scale matches 25d relative skew seamlessly
  const relApprox = (num / den) * 0.6745;
  return Number.isFinite(relApprox) ? relApprox : null;
}

function solveLinear3x3(A: number[][], b: number[]): [number, number, number] | null {
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < 3; col++) {
    let piv = col;
    for (let r = col + 1; r < 3; r++) {
      if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    }
    if (Math.abs(M[piv]![col]!) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv]!, M[col]!];
    const div = M[col]![col]!;
    for (let j = col; j < 4; j++) M[col]![j]! /= div;
    for (let r = 0; r < 3; r++) {
      if (r === col) continue;
      const factor = M[r]![col]!;
      for (let j = col; j < 4; j++) M[r]![j]! -= factor * M[col]![j]!;
    }
  }
  return [M[0]![3]!, M[1]![3]!, M[2]![3]!];
}

function fitQuadratic(pts: Array<{ x: number; y: number }>): {
  a: number;
  b: number;
  c: number;
  maxResidual: number;
} | null {
  if (pts.length < 4) return null;
  const s0 = pts.length;
  let s1 = 0, s2 = 0, s3 = 0, s4 = 0;
  let sy = 0, sxy = 0, sx2y = 0;
  for (const { x, y } of pts) {
    const x2 = x * x;
    s1 += x;
    s2 += x2;
    s3 += x2 * x;
    s4 += x2 * x2;
    sy += y;
    sxy += x * y;
    sx2y += x2 * y;
  }
  const coef = solveLinear3x3(
    [
      [s0, s1, s2],
      [s1, s2, s3],
      [s2, s3, s4],
    ],
    [sy, sxy, sx2y],
  );
  if (!coef) return null;
  const [a, b, c] = coef;
  let maxResidual = 0;
  for (const { x, y } of pts) {
    const pred = a + b * x + c * x * x;
    const err = Math.abs(y - pred);
    if (err > maxResidual) maxResidual = err;
  }
  return { a, b, c, maxResidual };
}

function collectNormalizedWingPoints(
  contracts: EnrichedOptionContract[],
  refPrice: number,
  atmIv: number,
  side: 'CALL' | 'PUT' | 'FULL',
  source: 'dealer' | 'paper',
): Array<{ x: number; y: number }> {
  if (!(atmIv > 0) || !(refPrice > 0)) return [];
  const pts: Array<{ x: number; y: number }> = [];
  for (const c of contracts) {
    const iv = source === 'dealer' ? c.dealerIv : c.paperIv;
    if (iv === null || iv <= 0) continue;
    const z = Math.log(c.strike / refPrice) / (atmIv * Math.sqrt(c.tYears));
    if (side === 'CALL' && c.right === 'CALL' && z >= -0.25 && z <= 2.5) {
      pts.push({ x: z, y: iv / atmIv });
    } else if (side === 'PUT' && c.right === 'PUT' && z <= 0.25 && z >= -2.5) {
      pts.push({ x: z, y: iv / atmIv });
    } else if (side === 'FULL' && c.isOtm && z >= -2.5 && z <= 2.5) {
      pts.push({ x: z, y: iv / atmIv });
    }
  }
  return pts;
}

/**
 * Zero-based dimensionless anchored outer-wing flex (>= 0, typical 0.3..3.5).
 * Eliminates the quadratic collinearity bug where `1 + quad_c` inverted sign when wings steepened.
 */
function computeAnchoredWingFlex(
  contracts: EnrichedOptionContract[],
  refPrice: number,
  atmIv: number,
  side: 'CALL' | 'PUT',
  source: 'dealer' | 'paper',
): number | null {
  if (!(atmIv > 0) || !(refPrice > 0)) return null;
  let num = 0;
  let den = 0;
  let count = 0;
  for (const c of contracts) {
    if (c.right !== side) continue;
    const iv = source === 'dealer' ? c.dealerIv : c.paperIv;
    if (iv === null || iv <= 0) continue;
    const z = Math.log(c.strike / refPrice) / (atmIv * Math.sqrt(c.tYears));
    if (side === 'CALL' && z >= 0.25 && z <= 2.2) {
      num += z * (iv / atmIv - 1.0);
      den += z * z;
      count += 1;
    } else if (side === 'PUT' && z <= -0.25 && z >= -2.2) {
      num += z * (iv / atmIv - 1.0);
      den += z * z;
      count += 1;
    }
  }
  if (count === 0 || den < 1e-6) return null;
  const val = Math.abs(num / den) * 10;
  return Number.isFinite(val) ? Math.max(0, Math.min(6, val)) : null;
}

function computeFlexMetric(
  contracts: EnrichedOptionContract[],
  refPrice: number,
  atmIv: number,
  side: 'CALL' | 'PUT' | 'FULL',
  source: 'dealer' | 'paper',
  fdv?: FdvMap,
): number | null {
  if (side === 'CALL' || side === 'PUT') {
    return computeAnchoredWingFlex(contracts, refPrice, atmIv, side, source);
  }
  // FULL: dimensionless 20-delta butterfly convexity if available, else average of Call + Put wing flex
  if (source === 'dealer' && fdv && fdv.P20 !== null && fdv.C20 !== null && fdv.ATM !== null && fdv.ATM > 0) {
    const conv = Math.max(0, (0.5 * (fdv.P20 + fdv.C20) / fdv.ATM - 1.0) * 10);
    if (Number.isFinite(conv)) return Math.max(0, Math.min(6, conv));
  }
  const cFlex = computeAnchoredWingFlex(contracts, refPrice, atmIv, 'CALL', source);
  const pFlex = computeAnchoredWingFlex(contracts, refPrice, atmIv, 'PUT', source);
  if (cFlex !== null && pFlex !== null) return 0.5 * (cFlex + pFlex);
  return cFlex ?? pFlex;
}

function computeShearMetric(
  contracts: EnrichedOptionContract[],
  refPrice: number,
  atmIv: number,
  side: 'CALL' | 'PUT' | 'FULL',
  source: 'dealer' | 'paper',
): number | null {
  const fit = fitQuadratic(collectNormalizedWingPoints(contracts, refPrice, atmIv, side, source));
  if (!fit || !Number.isFinite(fit.maxResidual)) return null;
  return fit.maxResidual * 100;
}

function computeLiquidityBuckets(contracts: EnrichedOptionContract[]): {
  otmCalls: number | null;
  otmPuts: number | null;
  itmCalls: number | null;
  itmPuts: number | null;
} {
  const buckets = {
    otmCalls: [] as number[],
    otmPuts: [] as number[],
    itmCalls: [] as number[],
    itmPuts: [] as number[],
  };
  for (const c of contracts) {
    if (!(c.bidPrice > 0) || !(c.askPrice > 0) || c.askPrice < c.bidPrice) continue;
    const mid = 0.5 * (c.bidPrice + c.askPrice);
    if (mid <= 0) continue;
    const relSpreadPct = ((c.askPrice - c.bidPrice) / mid) * 100;
    const avgSize = 0.5 * (Math.max(0, c.bidVol) + Math.max(0, c.askVol));
    if (!(avgSize > 0)) continue;
    const score = relSpreadPct / Math.sqrt(avgSize);
    if (!Number.isFinite(score)) continue;
    if (c.right === 'CALL') {
      (c.isOtm ? buckets.otmCalls : buckets.itmCalls).push(score);
    } else {
      (c.isOtm ? buckets.otmPuts : buckets.itmPuts).push(score);
    }
  }
  const mean = (arr: number[]): number | null =>
    arr.length > 0 ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  return {
    otmCalls: mean(buckets.otmCalls),
    otmPuts: mean(buckets.otmPuts),
    itmCalls: mean(buckets.itmCalls),
    itmPuts: mean(buckets.itmPuts),
  };
}

function computeFrontGex(contracts: EnrichedOptionContract[], spot: number): number {
  let net = 0;
  for (const c of contracts) {
    const gamma = c.gamma ?? c.futuGamma;
    if (gamma === null || !(c.openInterest > 0)) continue;
    const sign = c.right === 'CALL' ? 1 : -1;
    net += sign * gamma * c.openInterest * 100 * spot * spot * 0.01;
  }
  return Number.isFinite(net) ? net : 0;
}

function computeMedian(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : 0.5 * (sorted[mid - 1]! + sorted[mid]!);
}

/**
 * Causal dynamic Flex alarm line (~2.5x rolling median over previous <= 30 points).
 */
export function computeCausalFlexAlarmThreshold(
  pts: readonly SkewbotSeriesPoint[],
  upToIdx?: number,
): number {
  const end = upToIdx !== undefined ? Math.min(pts.length - 1, upToIdx) : pts.length - 1;
  const vals: number[] = [];
  for (let i = Math.max(0, end - 30); i <= end; i++) {
    const v = pts[i]?.flex.fullDealer;
    if (v !== null && v !== undefined && Number.isFinite(v)) vals.push(v);
  }
  const med = computeMedian(vals);
  if (med === null) return 1.8;
  // Detect legacy 1.0-based vs upgraded 0-based scale smoothly
  if (vals.length >= 6 && med > 0.75 && med < 1.35 && vals.every((v) => v >= 0.45 && v <= 1.6)) {
    return Math.max(1.25, med * 1.15);
  }
  return Math.max(1.8, 2.5 * med);
}

function isCausalPeakPoint(
  history: number[],
  current: number | null,
  kind: 'flex' | 'shear',
  lastPeakMs: number,
  nowMs: number,
): boolean {
  if (current === null || !Number.isFinite(current) || history.length < 10) return false;
  if (nowMs - lastPeakMs < 120_000) return false;
  const recent = history.slice(-30);
  const median = computeMedian(recent) ?? 0;
  const devs = recent.map((x) => Math.abs(x - median)).sort((a, b) => a - b);
  const mid = Math.floor(devs.length / 2);
  const mad = devs.length % 2 ? devs[mid]! : 0.5 * (devs[mid - 1]! + devs[mid]!);
  const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const std = Math.sqrt(recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length);
  const scale = Math.max(1.4826 * mad, std * 0.75, Math.abs(median) * 0.06);
  const prev = recent[recent.length - 1]!;
  if (kind === 'flex') {
    const dynGate = Math.max(1.8, 2.5 * median);
    return current >= dynGate && current > median + 2.4 * scale && current > prev * 1.05;
  }
  return current >= Math.max(4.0, median * 1.35) && current > median + 2.8 * scale && current > prev * 1.12;
}

export function detectCausalPeakSeries(pts: SkewbotSeriesPoint[], kind: 'flex' | 'shear'): boolean[] {
  const out: boolean[] = new Array(pts.length).fill(false);
  const hist: number[] = [];
  let lastPeakMs = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const v = kind === 'flex' ? p.flex.fullDealer : p.shear.fullDealer;
    if (isCausalPeakPoint(hist, v, kind, lastPeakMs, p.timeMs)) {
      out[i] = true;
      lastPeakMs = p.timeMs;
    }
    if (v !== null && Number.isFinite(v)) hist.push(v);
  }
  return out;
}

function classifyTermState(termNodes: TermExpiryNode[]): TermState {
  const withAtm = termNodes.filter((n) => n.deltas.ATM !== null);
  if (withAtm.length < 2) return 'Unknown';
  const front = withAtm[0]!.deltas.ATM!;
  const back = withAtm[withAtm.length - 1]!.deltas.ATM!;
  const diff = back - front;
  if (diff > 0.006) return 'Contango';
  if (diff < -0.006) return 'Backwardation';
  return 'Flat';
}

function classifySurfaceRegime(flex: number | null, shear: number | null): SurfaceRegime {
  const highFlex = (flex ?? 0) >= 1.6;
  const highShear = (shear ?? 0) >= 2.5;
  if (highFlex && !highShear) return 'Wide & Smooth';
  if (!highFlex && highShear) return 'Flat & Dislocated';
  if (highFlex && highShear) return 'Stressed & Dislocated';
  return 'Quiescent & Linear';
}

export function computeSkewbotFrame(
  snapshot: SkewbotSpxSnapshotResponse,
  session: SkewbotSessionState,
  flowWindow?: SkewbotFlowWindowInput | null,
): SkewbotComputedFrame {
  const txnOverride = new Map<string, number>();
  if (flowWindow?.byStrike) {
    for (const s of flowWindow.byStrike) {
      if (s.txnIv !== null && Number.isFinite(s.txnIv) && s.txnIv > 0) {
        txnOverride.set(`${s.strike}|${s.right}`, s.txnIv);
      }
    }
  }

  const curvesByExpiry: Record<string, EnrichedOptionContract[]> = {};
  const termNodes: TermExpiryNode[] = [];
  let frontForward = snapshot.spot;

  for (const [exp, rawList] of Object.entries(snapshot.chains)) {
    const { contracts: enriched, impliedForward } = enrichContracts(
      rawList,
      snapshot.spot,
      snapshot.timestampMs,
      exp === snapshot.frontExpiry ? txnOverride : undefined,
    );
    curvesByExpiry[exp] = enriched;
    if (exp === snapshot.frontExpiry) {
      frontForward = impliedForward;
    }
    const atm = computeAtmStraddleIv(enriched, impliedForward);
    const dteDays = enriched[0]?.dteDays ?? 0;
    termNodes.push({ expiry: exp, dteDays, deltas: computeFixedDeltaNodes(enriched, atm) });
  }
  termNodes.sort((a, b) => a.expiry.localeCompare(b.expiry));

  const frontContracts = curvesByExpiry[snapshot.frontExpiry] ?? [];
  const atmStraddleIv = computeAtmStraddleIv(frontContracts, frontForward);
  if (atmStraddleIv !== null) {
    session.straddleSum += atmStraddleIv;
    session.straddleCount += 1;
  }
  for (const c of frontContracts) {
    if (c.dealerIv === null) continue;
    const key = `${c.strike}|${c.right}`;
    const prev = session.errorStats[key];
    session.errorStats[key] = prev
      ? {
          minIv: Math.min(prev.minIv, c.dealerIv),
          maxIv: Math.max(prev.maxIv, c.dealerIv),
          sumIv: prev.sumIv + c.dealerIv,
          count: prev.count + 1,
        }
      : { minIv: c.dealerIv, maxIv: c.dealerIv, sumIv: c.dealerIv, count: 1 };
  }

  const atmBase = atmStraddleIv ?? 0.15;
  const fdvRaw = termNodes.find((t) => t.expiry === snapshot.frontExpiry)?.deltas ?? emptyFdvMap();
  const windowPts = session.series.filter((p) => snapshot.timestampMs - p.timeMs <= 30_000);
  const fdvSmoothed = emptyFdvMap();
  for (const k of FDV_KEYS) {
    const vals = windowPts.map((p) => p.fdvRaw[k] ?? null).filter((v): v is number => v !== null);
    if (fdvRaw[k] !== null) vals.push(fdvRaw[k]!);
    fdvSmoothed[k] = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }

  const callD = computeWingTilt(frontContracts, frontForward, atmBase, 'CALL', 'dealer', fdvRaw);
  const putD = computeWingTilt(frontContracts, frontForward, atmBase, 'PUT', 'dealer', fdvRaw);
  const callP = computeWingTilt(frontContracts, frontForward, atmBase, 'CALL', 'paper');
  const putP = computeWingTilt(frontContracts, frontForward, atmBase, 'PUT', 'paper');
  const callFlexD = computeFlexMetric(frontContracts, frontForward, atmBase, 'CALL', 'dealer', fdvRaw);
  const putFlexD = computeFlexMetric(frontContracts, frontForward, atmBase, 'PUT', 'dealer', fdvRaw);
  const fullFlexD = computeFlexMetric(frontContracts, frontForward, atmBase, 'FULL', 'dealer', fdvRaw);
  const callFlexP = computeFlexMetric(frontContracts, frontForward, atmBase, 'CALL', 'paper');
  const putFlexP = computeFlexMetric(frontContracts, frontForward, atmBase, 'PUT', 'paper');
  const fullFlexP = computeFlexMetric(frontContracts, frontForward, atmBase, 'FULL', 'paper');
  const fullShearD = computeShearMetric(frontContracts, frontForward, atmBase, 'FULL', 'dealer');

  const prevPoint = session.series[session.series.length - 1];
  const prevCallFlex = prevPoint?.flex.callDealer ?? callFlexD ?? 0;
  const prevPutFlex = prevPoint?.flex.putDealer ?? putFlexD ?? 0;
  const impulseCall =
    callFlexD !== null ? Math.max(0, callFlexD - prevCallFlex) + 0.35 * callFlexD : 0;
  const impulsePut =
    putFlexD !== null ? Math.max(0, putFlexD - prevPutFlex) + 0.35 * putFlexD : 0;

  const r4 = (v: number | null) => (v !== null && Number.isFinite(v) ? Math.round(v * 1e4) / 1e4 : null);
  let lastFlexPeakMs = -Infinity;
  let lastShearPeakMs = -Infinity;
  let lastSnapMs = -Infinity;
  for (let i = session.series.length - 1; i >= 0; i--) {
    const sp = session.series[i]!;
    if (sp.flexPeak && lastFlexPeakMs < 0) lastFlexPeakMs = sp.timeMs;
    if (sp.shearPeak && lastShearPeakMs < 0) lastShearPeakMs = sp.timeMs;
    if (sp.curveSnapshot && lastSnapMs < 0) lastSnapMs = sp.timeMs;
    if (lastFlexPeakMs >= 0 && lastShearPeakMs >= 0 && lastSnapMs >= 0) break;
  }
  const needSnap = snapshot.timestampMs - lastSnapMs >= 15_000;
  const recvTimeMs = snapshot.recvTimestampMs ?? Date.now();
  const latestPoint: SkewbotSeriesPoint = {
    timeMs: snapshot.timestampMs,
    eventTimeMs: snapshot.timestampMs,
    recvTimeMs,
    spot: snapshot.spot,
    impliedForward: Math.round(frontForward * 100) / 100,
    atmStraddleIv,
    netGexUsd: computeFrontGex(frontContracts, frontForward),
    fdvRaw,
    fdvSmoothed,
    tilt: {
      callDealer: callD,
      putDealer: putD,
      callPaper: callP,
      putPaper: putP,
      callRichness: callP !== null && callD !== null ? callP - callD : null,
      putRichness: putD !== null && putP !== null ? putD - putP : null,
    },
    flex: {
      callDealer: callFlexD,
      putDealer: putFlexD,
      fullDealer: fullFlexD,
      callPaper: callFlexP,
      putPaper: putFlexP,
      fullPaper: fullFlexP,
    },
    shear: {
      upsideDealer: computeShearMetric(frontContracts, frontForward, atmBase, 'CALL', 'dealer'),
      downsideDealer: computeShearMetric(frontContracts, frontForward, atmBase, 'PUT', 'dealer'),
      fullDealer: fullShearD,
      upsidePaper: computeShearMetric(frontContracts, frontForward, atmBase, 'CALL', 'paper'),
      downsidePaper: computeShearMetric(frontContracts, frontForward, atmBase, 'PUT', 'paper'),
      fullPaper: computeShearMetric(frontContracts, frontForward, atmBase, 'FULL', 'paper'),
    },
    liquidity: computeLiquidityBuckets(frontContracts),
    repricingImpulse: {
      call: Math.round(impulseCall * 1000) / 1000,
      put: Math.round(impulsePut * 1000) / 1000,
      total: Math.round((impulseCall + impulsePut) * 1000) / 1000,
    },
    ...(flowWindow && flowWindow.tradeCount > 0
      ? {
          flow: {
            windowSec: flowWindow.windowSec,
            callBuyUsd: Math.round(flowWindow.callBuyUsd),
            callSellUsd: Math.round(flowWindow.callSellUsd),
            putBuyUsd: Math.round(flowWindow.putBuyUsd),
            putSellUsd: Math.round(flowWindow.putSellUsd),
            netCallUsd: Math.round(flowWindow.callBuyUsd - flowWindow.callSellUsd),
            netPutUsd: Math.round(flowWindow.putBuyUsd - flowWindow.putSellUsd),
            tradeCount: flowWindow.tradeCount,
          },
        }
      : {}),
    flexPeak: isCausalPeakPoint(
      session.series.map((s) => s.flex.fullDealer).filter((v): v is number => v !== null),
      fullFlexD,
      'flex',
      lastFlexPeakMs,
      snapshot.timestampMs,
    ),
    shearPeak: isCausalPeakPoint(
      session.series.map((s) => s.shear.fullDealer).filter((v): v is number => v !== null),
      fullShearD,
      'shear',
      lastShearPeakMs,
      snapshot.timestampMs,
    ),
    ...(needSnap
      ? {
          curveSnapshot: frontContracts
            .filter((c) => c.dealerIv !== null || c.paperIv !== null)
            .map((c) => ({
              k: c.strike,
              r: c.right === 'CALL' ? 'C' : 'P',
              o: c.isOtm ? 1 : 0,
              d: r4(c.dealerIv),
              p: r4(c.paperIv),
              b: r4(c.bidIv),
              a: r4(c.askIv),
            })),
          termSnapshot: termNodes,
        }
      : {}),
  };

  session.series.push(latestPoint);
  if (session.series.length > 2400) session.series.shift();

  return {
    timestampMs: snapshot.timestampMs,
    recvTimestampMs: recvTimeMs,
    spot: snapshot.spot,
    impliedForward: latestPoint.impliedForward ?? snapshot.spot,
    prevClose: snapshot.prevClose,
    frontExpiry: snapshot.frontExpiry,
    atmStraddleIv,
    sessionAvgStraddleIv:
      session.straddleCount > 0 ? session.straddleSum / session.straddleCount : null,
    netGexUsd: latestPoint.netGexUsd,
    termState: classifyTermState(termNodes),
    surfaceRegime: classifySurfaceRegime(fullFlexD, fullShearD),
    curvesByExpiry,
    termNodes,
    latestPoint,
  };
}

const FDV_REPLAY_NODES: ReadonlyArray<{ key: FdvKey; z: number; right: 'CALL' | 'PUT'; delta: number }> = [
  { key: 'P10', z: -1.2816, right: 'PUT', delta: -0.1 },
  { key: 'P20', z: -0.8416, right: 'PUT', delta: -0.2 },
  { key: 'P25', z: -0.6745, right: 'PUT', delta: -0.25 },
  { key: 'P30', z: -0.5244, right: 'PUT', delta: -0.3 },
  { key: 'P40', z: -0.2533, right: 'PUT', delta: -0.4 },
  { key: 'ATM', z: 0, right: 'CALL', delta: 0.5 },
  { key: 'C40', z: 0.2533, right: 'CALL', delta: 0.4 },
  { key: 'C30', z: 0.5244, right: 'CALL', delta: 0.3 },
  { key: 'C25', z: 0.6745, right: 'CALL', delta: 0.25 },
  { key: 'C20', z: 0.8416, right: 'CALL', delta: 0.2 },
  { key: 'C10', z: 1.2816, right: 'CALL', delta: 0.1 },
];

export function reconstructReplayFrame(
  pts: SkewbotSeriesPoint[],
  activeIdx: number,
  liveFrame: SkewbotComputedFrame | null,
  frontExpiry: string,
): { frame: SkewbotComputedFrame | null; curveMode: string; termMode: string } {
  const pt = pts[activeIdx];
  if (!pt) return { frame: null, curveMode: '--', termMode: '--' };
  const exp = frontExpiry || liveFrame?.frontExpiry || '0DTE';
  let curveSnapPt: SkewbotSeriesPoint | null = null;
  let termSnapPt: SkewbotSeriesPoint | null = null;
  for (let i = activeIdx; i >= 0; i--) {
    const p = pts[i]!;
    if (!curveSnapPt && p.curveSnapshot?.length) curveSnapPt = p;
    if (!termSnapPt && p.termSnapshot?.length) termSnapPt = p;
    if (curveSnapPt && termSnapPt) break;
  }
  const tYears = expiryToYears(exp, pt.timeMs, 0);
  const mkBase = (
    strike: number,
    right: 'CALL' | 'PUT',
    isOtm: boolean,
    d: number | null,
    p: number | null,
    b: number | null,
    a: number | null,
    delta: number | null,
  ): EnrichedOptionContract => ({
    code: `${exp}-${strike}-${right[0]}`,
    expiry: exp,
    strike,
    right,
    dteDays: 0,
    tYears,
    lastPrice: 0,
    bidPrice: 0,
    askPrice: 0,
    bidVol: 0,
    askVol: 0,
    volume: 0,
    openInterest: 0,
    futuIv: d,
    futuDelta: delta,
    futuGamma: null,
    futuVega: null,
    futuTheta: null,
    updateTimeMs: pt.timeMs,
    dealerIv: d,
    paperIv: p,
    bidIv: b,
    askIv: a,
    delta,
    gamma: null,
    isOtm,
  });
  let frontContracts: EnrichedOptionContract[];
  let curveMode: string;
  if (curveSnapPt?.curveSnapshot) {
    curveMode = '历史快照';
    frontContracts = curveSnapPt.curveSnapshot.map((n) =>
      mkBase(n.k, n.r === 'C' ? 'CALL' : 'PUT', n.o === 1, n.d, n.p, n.b, n.a, null),
    );
  } else {
    curveMode = 'FDV历史还原';
    const sqrtT = Math.max(Math.sqrt(Math.max(1e-5, tYears)), 0.012);
    const refPx = pt.impliedForward ?? pt.spot;
    frontContracts = FDV_REPLAY_NODES.flatMap((n) => {
      const iv = pt.fdvRaw[n.key] ?? pt.fdvSmoothed[n.key] ?? null;
      if (iv === null || !(iv > 0)) return [];
      const k = Math.round(refPx * Math.exp(n.z * iv * sqrtT) * 10) / 10;
      if (n.key === 'ATM') {
        return [
          mkBase(k, 'PUT', true, iv, null, null, null, -0.5),
          mkBase(k, 'CALL', true, iv, null, null, null, 0.5),
        ];
      }
      return [mkBase(k, n.right, true, iv, null, null, null, n.delta)];
    });
  }
  const termNodes: TermExpiryNode[] = termSnapPt?.termSnapshot
    ? termSnapPt.termSnapshot
    : liveFrame?.termNodes.length
      ? liveFrame.termNodes.map((n, idx) => (n.expiry === exp || idx === 0 ? { ...n, deltas: pt.fdvRaw } : n))
      : [{ expiry: exp, dteDays: 0, deltas: pt.fdvRaw }];
  const termMode = termSnapPt?.termSnapshot
    ? '历史快照'
    : liveFrame?.termNodes.length
      ? '0DTE联动(旧数据无历史多期限)'
      : '仅0DTE历史';
  const ivs = pts.slice(0, activeIdx + 1).map((x) => x.atmStraddleIv).filter((v): v is number => v !== null);
  return {
    curveMode,
    termMode,
    frame: {
      timestampMs: pt.timeMs,
      recvTimestampMs: pt.recvTimeMs,
      spot: pt.spot,
      impliedForward: pt.impliedForward ?? pt.spot,
      prevClose: liveFrame?.prevClose ?? 0,
      frontExpiry: exp,
      atmStraddleIv: pt.atmStraddleIv,
      sessionAvgStraddleIv: ivs.length ? ivs.reduce((a, b) => a + b, 0) / ivs.length : pt.atmStraddleIv,
      netGexUsd: pt.netGexUsd,
      termState: classifyTermState(termNodes),
      surfaceRegime: classifySurfaceRegime(pt.flex.fullDealer, pt.shear.fullDealer),
      curvesByExpiry: { [exp]: frontContracts },
      termNodes,
      latestPoint: pt,
    },
  };
}

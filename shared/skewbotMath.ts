import type { SkewbotOptionContract, SkewbotSpxSnapshotResponse } from './types.ts';

export const RISK_FREE_RATE = 0.043;
export const FDV_KEYS = ['P10', 'P20', 'P30', 'P40', 'ATM', 'C40', 'C30', 'C20', 'C10'] as const;
export type FdvKey = (typeof FDV_KEYS)[number];
export type FdvMap = Record<FdvKey, number | null>;

export interface EnrichedOptionContract extends SkewbotOptionContract {
  tYears: number;
  dealerIv: number | null;
  bidIv: number | null;
  askIv: number | null;
  paperIv: number | null;
  delta: number | null;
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

export interface SkewbotSeriesPoint {
  timeMs: number;
  spot: number;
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
  flexPeak: boolean;
  shearPeak: boolean;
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
  spot: number;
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
  const remSec = Math.max(300, Math.floor((closeMs - nowMs) / 1000));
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

export function enrichContracts(
  contracts: SkewbotOptionContract[],
  spot: number,
  nowMs = Date.now(),
): EnrichedOptionContract[] {
  return contracts.map((c) => {
    const tYears = expiryToYears(c.expiry, nowMs, c.dteDays);
    const hasTwoSided = c.bidPrice > 0 && c.askPrice > 0 && c.askPrice >= c.bidPrice;
    const mid = hasTwoSided ? 0.5 * (c.bidPrice + c.askPrice) : 0;
    // Dealer IV strictly uses genuine two-sided mid quotes; zero-bid far OTM wings stay null to prevent IV cliffs
    const dealerIv = mid > 0 ? solveImpliedVol(mid, spot, c.strike, tYears, c.right) : null;
    const bidIv = c.bidPrice > 0 ? solveImpliedVol(c.bidPrice, spot, c.strike, tYears, c.right) : null;
    const askIv = hasTwoSided ? solveImpliedVol(c.askPrice, spot, c.strike, tYears, c.right) : null;
    const paperIv =
      c.lastPrice > 0 && (c.bidPrice > 0 || c.lastPrice > 0.1)
        ? solveImpliedVol(c.lastPrice, spot, c.strike, tYears, c.right)
        : null;
    const delta =
      c.futuDelta !== null && Number.isFinite(c.futuDelta)
        ? c.futuDelta
        : dealerIv !== null
          ? bsDelta(spot, c.strike, tYears, dealerIv, c.right)
          : null;
    const isOtm = c.right === 'CALL' ? c.strike >= spot : c.strike <= spot;
    return { ...c, tYears, dealerIv, bidIv, askIv, paperIv, delta, isOtm };
  });
}

function computeAtmStraddleIv(contracts: EnrichedOptionContract[], spot: number): number | null {
  let bestStrike = -1;
  let bestDist = Infinity;
  for (const c of contracts) {
    if (c.dealerIv === null) continue;
    const dist = Math.abs(c.strike - spot);
    if (dist < bestDist) {
      bestDist = dist;
      bestStrike = c.strike;
    }
  }
  if (bestStrike < 0) return null;
  const ivs = contracts
    .filter((c) => c.strike === bestStrike && c.dealerIv !== null)
    .map((c) => c.dealerIv as number);
  if (ivs.length === 0) return null;
  return ivs.reduce((a, b) => a + b, 0) / ivs.length;
}

function emptyFdvMap(): FdvMap {
  return { P10: null, P20: null, P30: null, P40: null, ATM: null, C40: null, C30: null, C20: null, C10: null };
}

function interpByDelta(
  pts: Array<{ delta: number; iv: number }>,
  target: number,
): number | null {
  if (pts.length === 0) return null;
  const sorted = [...pts].sort((a, b) => a.delta - b.delta);
  if (target <= sorted[0]!.delta) return sorted[0]!.iv;
  if (target >= sorted[sorted.length - 1]!.delta) return sorted[sorted.length - 1]!.iv;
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
  res.P30 = interpByDelta(puts, 0.3);
  res.P40 = interpByDelta(puts, 0.4);
  res.C40 = interpByDelta(calls, 0.4);
  res.C30 = interpByDelta(calls, 0.3);
  res.C20 = interpByDelta(calls, 0.2);
  res.C10 = interpByDelta(calls, 0.1);
  const c50 = interpByDelta(calls, 0.5);
  const p50 = interpByDelta(puts, 0.5);
  res.ATM =
    atmIv ??
    (c50 !== null && p50 !== null ? 0.5 * (c50 + p50) : c50 ?? p50);
  return res;
}

function linearSlope(pts: Array<{ x: number; y: number }>): number | null {
  if (pts.length < 2) return null;
  let sx = 0, sy = 0, sxx = 0, sxy = 0;
  for (const p of pts) {
    sx += p.x;
    sy += p.y;
    sxx += p.x * p.x;
    sxy += p.x * p.y;
  }
  const n = pts.length;
  const denom = n * sxx - sx * sx;
  if (Math.abs(denom) < 1e-12) return null;
  return (n * sxy - sx * sy) / denom;
}

function computeWingTilt(
  contracts: EnrichedOptionContract[],
  spot: number,
  atmIv: number,
  right: 'CALL' | 'PUT',
  source: 'dealer' | 'paper',
): number | null {
  if (!(atmIv > 0) || !(spot > 0)) return null;
  const pts: Array<{ x: number; y: number }> = [];
  for (const c of contracts) {
    if (c.right !== right) continue;
    const iv = source === 'dealer' ? c.dealerIv : c.paperIv;
    if (iv === null || iv <= 0) continue;
    const z = Math.log(c.strike / spot) / (atmIv * Math.sqrt(c.tYears));
    if (right === 'CALL' && z >= -0.1 && z <= 2.5) {
      pts.push({ x: z, y: iv / atmIv });
    } else if (right === 'PUT' && z <= 0.1 && z >= -2.5) {
      pts.push({ x: z, y: iv / atmIv });
    }
  }
  const slope = linearSlope(pts);
  if (slope === null || !Number.isFinite(slope)) return null;
  // Equity put skew has negative d(IV)/dK, so raw slope is already negative below zero;
  // steeper put wing -> more negative descending line.
  return slope;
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
  let s0 = pts.length, s1 = 0, s2 = 0, s3 = 0, s4 = 0;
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
  spot: number,
  atmIv: number,
  side: 'CALL' | 'PUT' | 'FULL',
  source: 'dealer' | 'paper',
): Array<{ x: number; y: number }> {
  if (!(atmIv > 0) || !(spot > 0)) return [];
  const pts: Array<{ x: number; y: number }> = [];
  for (const c of contracts) {
    const iv = source === 'dealer' ? c.dealerIv : c.paperIv;
    if (iv === null || iv <= 0) continue;
    const z = Math.log(c.strike / spot) / (atmIv * Math.sqrt(c.tYears));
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

function computeFlexMetric(
  contracts: EnrichedOptionContract[],
  spot: number,
  atmIv: number,
  side: 'CALL' | 'PUT' | 'FULL',
  source: 'dealer' | 'paper',
): number | null {
  const fit = fitQuadratic(collectNormalizedWingPoints(contracts, spot, atmIv, side, source));
  if (!fit || !Number.isFinite(fit.c)) return null;
  // Baseline 1.0: positive curvature bows upward above 1.0
  return Math.max(0.5, Math.min(3.5, 1.0 + fit.c));
}

function computeShearMetric(
  contracts: EnrichedOptionContract[],
  spot: number,
  atmIv: number,
  side: 'CALL' | 'PUT' | 'FULL',
  source: 'dealer' | 'paper',
): number | null {
  const fit = fitQuadratic(collectNormalizedWingPoints(contracts, spot, atmIv, side, source));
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
    const score = relSpreadPct / (Math.sqrt(avgSize) + 1e-6);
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
    if (c.futuGamma === null || !(c.openInterest > 0)) continue;
    const sign = c.right === 'CALL' ? 1 : -1;
    net += sign * c.futuGamma * c.openInterest * 100 * spot * spot * 0.01;
  }
  return Number.isFinite(net) ? net : 0;
}

function detectCausalPeak(history: number[], current: number | null, lookback = 8): boolean {
  if (current === null || !Number.isFinite(current) || history.length < 4) return false;
  const recent = history.slice(-lookback);
  const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const variance = recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length;
  const std = Math.sqrt(variance);
  const prev = recent[recent.length - 1]!;
  return current > mean + Math.max(std * 1.5, Math.abs(mean) * 0.08) && current > prev * 1.02;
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
  const highFlex = (flex ?? 1.0) >= 1.15;
  const highShear = (shear ?? 0) >= 2.5;
  if (highFlex && !highShear) return 'Wide & Smooth';
  if (!highFlex && highShear) return 'Flat & Dislocated';
  if (highFlex && highShear) return 'Stressed & Dislocated';
  return 'Quiescent & Linear';
}

export function computeSkewbotFrame(
  snapshot: SkewbotSpxSnapshotResponse,
  session: SkewbotSessionState,
): SkewbotComputedFrame {
  const curvesByExpiry: Record<string, EnrichedOptionContract[]> = {};
  const termNodes: TermExpiryNode[] = [];
  for (const [exp, rawList] of Object.entries(snapshot.chains)) {
    const enriched = enrichContracts(rawList, snapshot.spot, snapshot.timestampMs);
    curvesByExpiry[exp] = enriched;
    const atm = computeAtmStraddleIv(enriched, snapshot.spot);
    const dteDays = enriched[0]?.dteDays ?? 0;
    termNodes.push({ expiry: exp, dteDays, deltas: computeFixedDeltaNodes(enriched, atm) });
  }
  termNodes.sort((a, b) => a.expiry.localeCompare(b.expiry));

  const frontContracts = curvesByExpiry[snapshot.frontExpiry] ?? [];
  const atmStraddleIv = computeAtmStraddleIv(frontContracts, snapshot.spot);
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
    const vals = windowPts.map((p) => p.fdvRaw[k]).filter((v): v is number => v !== null);
    if (fdvRaw[k] !== null) vals.push(fdvRaw[k]!);
    fdvSmoothed[k] = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }

  const callD = computeWingTilt(frontContracts, snapshot.spot, atmBase, 'CALL', 'dealer');
  const putD = computeWingTilt(frontContracts, snapshot.spot, atmBase, 'PUT', 'dealer');
  const callP = computeWingTilt(frontContracts, snapshot.spot, atmBase, 'CALL', 'paper');
  const putP = computeWingTilt(frontContracts, snapshot.spot, atmBase, 'PUT', 'paper');
  const fullFlexD = computeFlexMetric(frontContracts, snapshot.spot, atmBase, 'FULL', 'dealer');
  const fullShearD = computeShearMetric(frontContracts, snapshot.spot, atmBase, 'FULL', 'dealer');

  const latestPoint: SkewbotSeriesPoint = {
    timeMs: snapshot.timestampMs,
    spot: snapshot.spot,
    atmStraddleIv,
    netGexUsd: computeFrontGex(frontContracts, snapshot.spot),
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
      callDealer: computeFlexMetric(frontContracts, snapshot.spot, atmBase, 'CALL', 'dealer'),
      putDealer: computeFlexMetric(frontContracts, snapshot.spot, atmBase, 'PUT', 'dealer'),
      fullDealer: fullFlexD,
      callPaper: computeFlexMetric(frontContracts, snapshot.spot, atmBase, 'CALL', 'paper'),
      putPaper: computeFlexMetric(frontContracts, snapshot.spot, atmBase, 'PUT', 'paper'),
      fullPaper: computeFlexMetric(frontContracts, snapshot.spot, atmBase, 'FULL', 'paper'),
    },
    shear: {
      upsideDealer: computeShearMetric(frontContracts, snapshot.spot, atmBase, 'CALL', 'dealer'),
      downsideDealer: computeShearMetric(frontContracts, snapshot.spot, atmBase, 'PUT', 'dealer'),
      fullDealer: fullShearD,
      upsidePaper: computeShearMetric(frontContracts, snapshot.spot, atmBase, 'CALL', 'paper'),
      downsidePaper: computeShearMetric(frontContracts, snapshot.spot, atmBase, 'PUT', 'paper'),
      fullPaper: computeShearMetric(frontContracts, snapshot.spot, atmBase, 'FULL', 'paper'),
    },
    liquidity: computeLiquidityBuckets(frontContracts),
    flexPeak: detectCausalPeak(
      session.series.map((s) => s.flex.fullDealer).filter((v): v is number => v !== null),
      fullFlexD,
    ),
    shearPeak: detectCausalPeak(
      session.series.map((s) => s.shear.fullDealer).filter((v): v is number => v !== null),
      fullShearD,
    ),
  };

  session.series.push(latestPoint);
  if (session.series.length > 2400) session.series.shift();

  return {
    timestampMs: snapshot.timestampMs,
    spot: snapshot.spot,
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

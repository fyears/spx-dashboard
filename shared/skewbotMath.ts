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
/** Official Skewbot 9 delta coordinates displayed in FDV and Term views. */
export const FDV_DISPLAY_KEYS: readonly FdvKey[] = [
  'P10',
  'P20',
  'P30',
  'P40',
  'ATM',
  'C40',
  'C30',
  'C20',
  'C10',
];
export type FdvMap = Record<FdvKey, number | null>;

export interface EnrichedOptionContract extends SkewbotOptionContract {
  tYears: number;
  dealerIv: number | null;
  bidIv: number | null;
  askIv: number | null;
  paperIv: number | null;
  delta: number | null;
  gamma: number | null;
  vega: number | null;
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

export interface SkewbotFlowTradeSample {
  strike: number;
  right: 'CALL' | 'PUT';
  size: number;
  txnIv: number;
  tsMs: number;
}

export interface SkewbotFlowWindowInput {
  windowSec: number;
  callBuyUsd: number;
  callSellUsd: number;
  putBuyUsd: number;
  putSellUsd: number;
  tradeCount: number;
  byStrike?: readonly SkewbotFlowStrikeSample[];
  trades?: readonly SkewbotFlowTradeSample[];
}

export interface PaperEdgeStateEntry {
  w: number;
  s: number;
  lastTsMs: number;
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
  paperEdgeState?: Record<string, PaperEdgeStateEntry>;
  lastFlowIngestedTsMs?: number;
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
  /** Spot price at the exact curveSnapshot frame during replay (falls back to spot). */
  curveSpot?: number;
  /** Timestamp of the exact curveSnapshot frame during replay (falls back to timestampMs). */
  curveTimestampMs?: number;
}

export function createEmptySessionState(
  sessionDate: string,
  frontExpiry: string,
): SkewbotSessionState {
  return {
    sessionDate,
    frontExpiry,
    series: [],
    errorStats: {},
    straddleSum: 0,
    straddleCount: 0,
    paperEdgeState: {},
    lastFlowIngestedTsMs: 0,
  };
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

const etDateOnlyFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const etClockPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const RTH_OPEN_SEC = 9 * 3600 + 30 * 60; // 34200
const RTH_CLOSE_SEC = 16 * 3600; // 57600

export const SKEWBOT_CLOSE_TRIM_OPTIONS = [0, 5, 30] as const;
export type SkewbotCloseTrimMinutes = (typeof SKEWBOT_CLOSE_TRIM_OPTIONS)[number];

/** Returns ET weekday/day-of-week status and seconds since midnight ET (`0..86399`). */
export function getEtClockSec(ms: number): { isWeekday: boolean; weekday: string; secOfDay: number } {
  let wd = '';
  let h = 0;
  let m = 0;
  let s = 0;
  for (const p of etClockPartsFmt.formatToParts(ms)) {
    if (p.type === 'weekday') wd = p.value;
    else if (p.type === 'hour') {
      const hr = Number(p.value);
      h = hr === 24 ? 0 : hr;
    } else if (p.type === 'minute') m = Number(p.value);
    else if (p.type === 'second') s = Number(p.value);
  }
  return {
    isWeekday: wd !== 'Sat' && wd !== 'Sun',
    weekday: wd,
    secOfDay: h * 3600 + m * 60 + s,
  };
}

/** Returns true when `ms` falls within regular US equity/option hours (`09:30:00–16:00:00 ET`, Mon–Fri). */
export function isRthEtTimestamp(ms: number): boolean {
  const { isWeekday, secOfDay } = getEtClockSec(ms);
  return isWeekday && secOfDay >= RTH_OPEN_SEC && secOfDay <= RTH_CLOSE_SEC;
}

const GTH_NIGHT_START_SEC = 20 * 3600 + 13 * 60;
const CURB_END_SEC = 17 * 3600 + 2 * 60;

/**
 * Returns true when `ms` falls inside extended SPXW option trading hours
 * (`Mon-Fri 00:00-17:02 ET` covering Morning GTH + RTH + Curb, plus `Sun-Thu 20:13-23:59 ET` Night GTH).
 */
export function isSpxExtendedOptionEtTimestamp(ms: number): boolean {
  const { weekday, secOfDay } = getEtClockSec(ms);
  if (weekday === 'Sat') return false;
  if (weekday === 'Sun') return secOfDay >= GTH_NIGHT_START_SEC;
  if (weekday === 'Fri') return secOfDay <= CURB_END_SEC;
  return secOfDay <= CURB_END_SEC || secOfDay >= GTH_NIGHT_START_SEC;
}

/** Returns true when `ms` is inside the pre-close trim window (`[16:00 - closeTrimMinutes, 16:00] ET`, Mon–Fri). */
export function isInCloseTrimWindow(ms: number, closeTrimMinutes: number): boolean {
  if (!(closeTrimMinutes > 0)) return false;
  const { isWeekday, secOfDay } = getEtClockSec(ms);
  const cutoffSec = RTH_CLOSE_SEC - closeTrimMinutes * 60;
  return isWeekday && secOfDay >= cutoffSec && secOfDay <= RTH_CLOSE_SEC;
}

/**
 * Filters a Skewbot series for RTH-only (`includeExtended = false`, default) or full GTH+RTH+Curb
 * (`includeExtended = true`) plotting, optional pre-close trim, and trailing display timespan.
 */
export function filterSkewbotDisplaySeries(
  series: readonly SkewbotSeriesPoint[],
  opts?: { closeTrimMinutes?: number; timespanMs?: number; includeExtended?: boolean },
): SkewbotSeriesPoint[] {
  const trimMin = Math.max(0, Number(opts?.closeTrimMinutes ?? 0));
  const cutoffSec = RTH_CLOSE_SEC - trimMin * 60;
  const includeExtended = Boolean(opts?.includeExtended);
  const filtered = series.filter((p) => {
    const { isWeekday, secOfDay } = getEtClockSec(p.timeMs);
    if (!includeExtended) {
      if (!isWeekday || secOfDay < RTH_OPEN_SEC) return false;
      return trimMin > 0 ? secOfDay < cutoffSec : secOfDay <= RTH_CLOSE_SEC;
    }
    if (!isSpxExtendedOptionEtTimestamp(p.timeMs)) return false;
    if (trimMin > 0 && isWeekday && secOfDay >= cutoffSec && secOfDay <= CURB_END_SEC) {
      return false;
    }
    return true;
  });
  const spanMs = Number(opts?.timespanMs ?? 0);
  if (!(spanMs > 0) || filtered.length === 0) return filtered;
  const cutoffMs = filtered[filtered.length - 1]!.timeMs - spanMs;
  return filtered.filter((p) => p.timeMs >= cutoffMs);
}

export function dteToYears(dteDays: number): number {
  return Math.max(dteDays > 0 ? dteDays : 0.25, 0.05) / 365;
}

function expiryToCloseMs(expiry: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  // Probe 20:00 UTC (EDT 16:00) vs 21:00 UTC (EST 16:00)
  const edt = Date.UTC(y, mo - 1, d, 20, 0, 0);
  const est = Date.UTC(y, mo - 1, d, 21, 0, 0);
  return etCloseHourFmt.format(new Date(edt)) === '16' ? edt : est;
}

/**
 * Exact calendar days (in America/New_York) from `nowMs` until `expiry`.
 */
export function expiryToDteDays(expiry: string, nowMs: number, fallbackDteDays = 0): number {
  const expMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiry);
  if (!expMatch) return Math.max(0, fallbackDteDays);
  const nowEt = etDateOnlyFmt.format(new Date(nowMs));
  const nowMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(nowEt);
  if (!nowMatch) return Math.max(0, fallbackDteDays);
  const d0 = Date.UTC(Number(nowMatch[1]), Number(nowMatch[2]) - 1, Number(nowMatch[3]));
  const d1 = Date.UTC(Number(expMatch[1]), Number(expMatch[2]) - 1, Number(expMatch[3]));
  return Math.max(0, Math.round((d1 - d0) / 86_400_000));
}

/**
 * Exact remaining time to 16:00 ET expiration in years.
 * Uses a 60-second floor to prevent late-session BSM divergence near 16:00 ET.
 */
export function expiryToYears(expiry: string, nowMs: number, fallbackDteDays: number): number {
  const closeMs = expiryToCloseMs(expiry);
  if (closeMs === null) return dteToYears(fallbackDteDays);
  const remSec = Math.max(60, Math.floor((closeMs - nowMs) / 1000));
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

export function bsVega(
  spot: number,
  strike: number,
  tYears: number,
  vol: number,
  r = RISK_FREE_RATE,
): number {
  if (spot <= 0 || strike <= 0 || tYears <= 0 || vol <= 0) return 0;
  const sqrtT = Math.sqrt(tYears);
  const d1 = (Math.log(spot / strike) + (r + 0.5 * vol * vol) * tYears) / (vol * sqrtT);
  return spot * normPdf(d1) * sqrtT;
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
  for (let i = 0; i < 28; i++) {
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
 * across the 3 tightest ATM Call/Put pairs (min |C_mid - P_mid|) to avoid stale cash skew.
 */
export function computeImpliedForward(
  contracts: readonly SkewbotOptionContract[],
  spot: number,
  tYears: number,
  r = RISK_FREE_RATE,
): number {
  if (!(spot > 0) || !(tYears > 0) || contracts.length === 0) return spot;
  const maxDist = Math.max(30, spot * 0.008);
  const pairs = new Map<number, { callMid?: number; putMid?: number }>();

  for (const c of contracts) {
    if (Math.abs(c.strike - spot) > maxDist) continue;
    if (!(c.bidPrice > 0) || !(c.askPrice > c.bidPrice)) continue;
    const mid = 0.5 * (c.bidPrice + c.askPrice);
    let slot = pairs.get(c.strike);
    if (!slot) {
      slot = {};
      pairs.set(c.strike, slot);
    }
    if (c.right === 'CALL') slot.callMid = mid;
    else slot.putMid = mid;
  }

  const candidates: Array<{ atmDiff: number; dist: number; fwd: number }> = [];
  const erT = Math.exp(r * tYears);
  for (const [k, pair] of pairs.entries()) {
    if (pair.callMid !== undefined && pair.putMid !== undefined) {
      const fwd = k + (pair.callMid - pair.putMid) * erT;
      if (Number.isFinite(fwd) && Math.abs(fwd - spot) <= Math.max(30, spot * 0.01)) {
        candidates.push({
          atmDiff: Math.abs(pair.callMid - pair.putMid),
          dist: Math.abs(k - spot),
          fwd,
        });
      }
    }
  }
  if (candidates.length === 0) return spot;
  candidates.sort((a, b) => a.atmDiff - b.atmDiff || a.dist - b.dist);
  const top = candidates.slice(0, 3).map((x) => x.fwd).sort((a, b) => a - b);
  const midIdx = Math.floor(top.length / 2);
  return top.length % 2 === 1 ? top[midIdx]! : 0.5 * (top[midIdx - 1]! + top[midIdx]!);
}

const PAPER_EDGE_HALF_LIFE_SEC = 60;
const PAPER_EDGE_LAMBDA = Math.LN2 / PAPER_EDGE_HALF_LIFE_SEC;
const PAPER_EDGE_PRIOR_WEIGHT = 8;

export function updatePaperEdgeState(
  state: Record<string, PaperEdgeStateEntry>,
  dealerByKey: ReadonlyMap<string, number>,
  flowWindow: SkewbotFlowWindowInput | null | undefined,
  nowMs: number,
  lastIngestedTsMs = 0,
): { totalActiveWeight: number; newestTsMs: number } {
  // Exponentially decay all tracked contract states to nowMs
  for (const [k, entry] of Object.entries(state)) {
    const dtSec = Math.max(0, (nowMs - entry.lastTsMs) / 1000);
    const decay = Math.exp(-PAPER_EDGE_LAMBDA * dtSec);
    entry.w *= decay;
    entry.s *= decay;
    entry.lastTsMs = nowMs;
    if (!(entry.w >= 1e-4) || !Number.isFinite(entry.s)) {
      delete state[k];
    }
  }

  let newestTsMs = lastIngestedTsMs;
  if (flowWindow?.trades && flowWindow.trades.length > 0) {
    for (const tr of flowWindow.trades) {
      if (!(tr.tsMs > lastIngestedTsMs)) continue;
      if (tr.tsMs > newestTsMs) newestTsMs = tr.tsMs;
      if (!(tr.txnIv > 0.01 && tr.txnIv < 3.0) || !(tr.size > 0)) continue;
      const key = `${tr.strike}|${tr.right}`;
      const dealerIv = dealerByKey.get(key);
      if (dealerIv === undefined || !(dealerIv > 0)) continue;
      const edge0 = Math.max(-0.5, Math.min(0.5, tr.txnIv - dealerIv));
      const tradeDecay = Math.exp(-PAPER_EDGE_LAMBDA * Math.max(0, (nowMs - tr.tsMs) / 1000));
      const wAdd = tr.size * tradeDecay;
      const cur = state[key] ?? { w: 0, s: 0, lastTsMs: nowMs };
      cur.w += wAdd;
      cur.s += wAdd * edge0;
      cur.lastTsMs = nowMs;
      state[key] = cur;
    }
  } else if (flowWindow?.byStrike && flowWindow.byStrike.length > 0) {
    for (const st of flowWindow.byStrike) {
      if (st.txnIv === null || !(st.txnIv > 0.01 && st.txnIv < 3.0)) continue;
      const key = `${st.strike}|${st.right}`;
      const dealerIv = dealerByKey.get(key);
      if (dealerIv === undefined || !(dealerIv > 0)) continue;
      const totUsd = Math.max(0, st.buyUsd) + Math.max(0, st.sellUsd);
      if (!(totUsd > 0)) continue;
      const size = Math.max(1, totUsd / 1000);
      const edge0 = Math.max(-0.5, Math.min(0.5, st.txnIv - dealerIv));
      const cur = state[key] ?? { w: 0, s: 0, lastTsMs: nowMs };
      cur.w += size;
      cur.s += size * edge0;
      cur.lastTsMs = nowMs;
      state[key] = cur;
    }
  }

  let totalActiveWeight = 0;
  for (const entry of Object.values(state)) {
    totalActiveWeight += entry.w;
  }
  return { totalActiveWeight, newestTsMs };
}

export function enrichContracts(
  contracts: SkewbotOptionContract[],
  spot: number,
  nowMs = Date.now(),
  txnOverride?: ReadonlyMap<string, number>,
  paperState?: {
    edgeState: Record<string, PaperEdgeStateEntry>;
    active: boolean;
  },
): { contracts: EnrichedOptionContract[]; impliedForward: number; effSpot: number; tFront: number } {
  if (contracts.length === 0) {
    return { contracts: [], impliedForward: spot, effSpot: spot, tFront: 0.001 };
  }
  const tFront = expiryToYears(contracts[0]!.expiry, nowMs, contracts[0]!.dteDays);
  const impliedForward = computeImpliedForward(contracts, spot, tFront, RISK_FREE_RATE);
  // Black-76 consistency: setting discounted spot = F * exp(-r*T) makes ln(S_eff / K) + r*T == ln(F / K)
  const effSpot = impliedForward > 0 ? impliedForward * Math.exp(-RISK_FREE_RATE * tFront) : spot;

  const enriched = contracts.map((c) => {
    const tYears = expiryToYears(c.expiry, nowMs, c.dteDays);
    // Spec 1.1: strictly reject ask <= 0 and locked/inverted bid >= ask
    const hasTwoSided = c.bidPrice > 0 && c.askPrice > 0 && c.askPrice > c.bidPrice;
    const mid = hasTwoSided ? 0.5 * (c.bidPrice + c.askPrice) : 0;
    const dealerIv = mid > 0 ? solveImpliedVol(mid, effSpot, c.strike, tYears, c.right) : null;
    const bidIv = hasTwoSided ? solveImpliedVol(c.bidPrice, effSpot, c.strike, tYears, c.right) : null;
    const askIv = hasTwoSided ? solveImpliedVol(c.askPrice, effSpot, c.strike, tYears, c.right) : null;

    let paperIv: number | null = null;
    if (dealerIv !== null && paperState?.active) {
      const flowKey = `${c.strike}|${c.right}`;
      const e = paperState.edgeState[flowKey];
      const ewmaEdge = e && e.w > 0 ? e.s / (e.w + PAPER_EDGE_PRIOR_WEIGHT) : 0;
      paperIv = Math.max(0.01, Math.min(3.0, dealerIv + ewmaEdge));
    } else if (txnOverride) {
      const flowKey = `${c.strike}|${c.right}`;
      const direct = txnOverride.get(flowKey) ?? null;
      if (direct !== null && Number.isFinite(direct) && direct > 0) paperIv = direct;
    }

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
    const vega = dealerIv !== null ? bsVega(effSpot, c.strike, tYears, dealerIv) : null;
    const isOtm = c.right === 'CALL' ? c.strike >= impliedForward : c.strike <= impliedForward;
    return { ...c, tYears, dealerIv, bidIv, askIv, paperIv, delta, gamma, vega, isOtm };
  });

  return { contracts: enriched, impliedForward, effSpot, tFront };
}

interface CleanSmileNode {
  strike: number;
  k: number;
  z: number;
  iv: number;
  normIv: number;
  w: number;
  delta: number | null;
  right: 'CALL' | 'PUT';
  contract: EnrichedOptionContract;
}

/**
 * Cboe VIX far-wing truncation: walk outward from ATM, halt after 2 consecutive zero-bid/invalid strikes.
 */
function truncateWingVix(sortedOutward: EnrichedOptionContract[]): EnrichedOptionContract[] {
  const kept: EnrichedOptionContract[] = [];
  let consecInvalid = 0;
  for (const c of sortedOutward) {
    if (!(c.bidPrice > 0 && c.askPrice > c.bidPrice && c.dealerIv !== null && c.dealerIv > 0)) {
      consecInvalid += 1;
      if (consecInvalid >= 2) break;
      continue;
    }
    consecInvalid = 0;
    kept.push(c);
  }
  return kept;
}

/**
 * 3-strike smoothed ATM IV around impliedForward (`0.5 * iv[K_atm] + 0.25 * iv[K_atm-1] + 0.25 * iv[K_atm+1]`).
 * Prefers OTM quotes away from forward (`|K - refPrice| > 2.5`) to keep wide ITM quotes from polluting ATM IV.
 */
function computeAtmStraddleIv(contracts: EnrichedOptionContract[], refPrice: number): number | null {
  const byStrike = new Map<number, { call?: number; put?: number }>();
  for (const c of contracts) {
    if (c.dealerIv === null || !Number.isFinite(c.dealerIv) || c.dealerIv <= 0) continue;
    let slot = byStrike.get(c.strike);
    if (!slot) {
      slot = {};
      byStrike.set(c.strike, slot);
    }
    if (c.right === 'CALL') slot.call = c.dealerIv;
    else slot.put = c.dealerIv;
  }
  if (byStrike.size === 0) return null;

  const strikeAvg: Array<{ strike: number; iv: number }> = [];
  for (const [strike, slot] of byStrike.entries()) {
    let iv: number | undefined;
    if (strike < refPrice - 2.5) {
      iv = slot.put ?? slot.call;
    } else if (strike > refPrice + 2.5) {
      iv = slot.call ?? slot.put;
    } else if (slot.call !== undefined && slot.put !== undefined) {
      iv = 0.5 * (slot.call + slot.put);
    } else {
      iv = slot.call ?? slot.put;
    }
    if (iv !== undefined) strikeAvg.push({ strike, iv });
  }
  strikeAvg.sort((a, b) => a.strike - b.strike);
  if (strikeAvg.length === 0) return null;

  if (strikeAvg.length === 1 || refPrice <= strikeAvg[0]!.strike) {
    return strikeAvg[0]!.iv;
  }
  if (refPrice >= strikeAvg[strikeAvg.length - 1]!.strike) {
    return strikeAvg[strikeAvg.length - 1]!.iv;
  }

  let atmIdx = 0;
  let minDist = Infinity;
  for (let i = 0; i < strikeAvg.length; i++) {
    const d = Math.abs(strikeAvg[i]!.strike - refPrice);
    if (d < minDist) {
      minDist = d;
      atmIdx = i;
    }
  }
  if (atmIdx > 0 && atmIdx < strikeAvg.length - 1) {
    const span = strikeAvg[atmIdx + 1]!.strike - strikeAvg[atmIdx - 1]!.strike;
    if (span <= Math.max(50, refPrice * 0.02)) {
      return (
        0.5 * strikeAvg[atmIdx]!.iv +
        0.25 * strikeAvg[atmIdx - 1]!.iv +
        0.25 * strikeAvg[atmIdx + 1]!.iv
      );
    }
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

function buildCleanOtmSmile(
  contracts: EnrichedOptionContract[],
  impliedForward: number,
  atmIv: number,
  tYears: number,
  ivSelector: (c: EnrichedOptionContract) => number | null,
): { nodes: CleanSmileNode[]; callCount: number; putCount: number } {
  if (!(atmIv > 0) || !(impliedForward > 0) || !(tYears > 0)) {
    return { nodes: [], callCount: 0, putCount: 0 };
  }
  const putWing = contracts
    .filter((c) => c.right === 'PUT' && c.strike <= impliedForward)
    .sort((a, b) => b.strike - a.strike);
  const callWing = contracts
    .filter((c) => c.right === 'CALL' && c.strike >= impliedForward)
    .sort((a, b) => a.strike - b.strike);

  const truncPuts = truncateWingVix(putWing);
  const truncCalls = truncateWingVix(callWing);
  const sigSqrtT = atmIv * Math.sqrt(tYears);
  const nodes: CleanSmileNode[] = [];
  let callCount = 0;
  let putCount = 0;

  for (const c of [...truncPuts, ...truncCalls]) {
    const iv = ivSelector(c);
    if (iv === null || !Number.isFinite(iv) || !(iv > 0)) continue;
    const k = Math.log(c.strike / impliedForward);
    const z = k / sigSqrtT;
    const vegaNorm = normPdf(z);
    // Filter deep-wing ultra-low vega noise
    if (vegaNorm < 0.02) continue;
    const mid = 0.5 * (c.bidPrice + c.askPrice);
    const relSpread = mid > 0 ? Math.max(0.01, (c.askPrice - c.bidPrice) / mid) : 0.05;
    const w = vegaNorm / relSpread;
    if (z >= 0) callCount += 1;
    else putCount += 1;
    nodes.push({
      strike: c.strike,
      k,
      z,
      iv,
      normIv: iv / atmIv,
      w,
      delta: c.delta,
      right: c.right,
      contract: c,
    });
  }
  nodes.sort((a, b) => a.k - b.k);
  return { nodes, callCount, putCount };
}

interface HuberSviFit {
  a: number;
  b: number;
  rho: number;
  m: number;
  s: number;
  evalVariance(k: number): number;
  evalIv(k: number): number;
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

/**
 * Fits 5-parameter Raw SVI in total variance space `w(k) = a + b*(rho*(k-m) + sqrt((k-m)^2 + s^2))`
 * using quasi-explicit (m, s) search + inner Huber-IRLS (delta_h = 0.015 on relative IV residuals)
 * with strict no-arbitrage bounds. Requires >= 10 contracts and >= 5 per wing.
 */
export function fitHuberSvi(
  pts: ReadonlyArray<{ k: number; iv: number; w: number }>,
  tYears: number,
  sigmaAtm: number,
): HuberSviFit | null {
  if (pts.length < 10 || !(tYears > 0) || !(sigmaAtm > 0)) return null;
  let nCall = 0;
  let nPut = 0;
  for (const p of pts) {
    if (p.k >= 0) nCall += 1;
    else nPut += 1;
  }
  if (nCall < 5 || nPut < 5) return null;

  const sigSqrtT = Math.max(1e-4, sigmaAtm * Math.sqrt(tYears));
  const wAtm = Math.max(1e-12, sigmaAtm * sigmaAtm * tYears);
  const wFloor = 1e-4 * wAtm;
  const deltaH = 0.015;
  const uArr = pts.map((p) => p.k / sigSqrtT);
  const vArr = pts.map((p) => {
    const r = p.iv / sigmaAtm;
    return r * r;
  });
  const ivNorm = pts.map((p) => p.iv / sigmaAtm);
  let meanW = 0;
  for (const v of pts) meanW += v.w;
  const wScale = meanW > 0 ? pts.length / meanW : 1;
  const baseW = pts.map((p) => Math.max(1e-3, p.w * wScale));

  const evalInner = (mU: number, sU: number) => {
    const du = uArr.map((u) => u - mU);
    const ru = du.map((d) => Math.sqrt(d * d + sU * sU));
    const irlsW = [...baseW];
    let aU = 1.0;
    let bU = 0;
    let rho = 0;

    for (let iter = 0; iter < 8; iter++) {
      let a00 = 1e-9, a01 = 0, a02 = 0, a11 = 1e-9, a12 = 0, a22 = 1e-9;
      let r0 = 0, r1 = 0, r2 = 0;
      for (let i = 0; i < pts.length; i++) {
        const wi = irlsW[i]!;
        const d = du[i]!;
        const r = ru[i]!;
        const y = vArr[i]!;
        a00 += wi;
        a01 += wi * d;
        a02 += wi * r;
        a11 += wi * d * d;
        a12 += wi * d * r;
        a22 += wi * r * r;
        r0 += wi * y;
        r1 += wi * d * y;
        r2 += wi * r * y;
      }
      const sol = solveLinear3x3(
        [
          [a00, a01, a02],
          [a01, a11, a12],
          [a02, a12, a22],
        ],
        [r0, r1, r2],
      );
      if (!sol) return null;
      let [candA, c1, c2] = sol;
      if (!(c2 >= 0)) {
        // Fallback flat level inside non-convex candidate
        c2 = 0;
        c1 = 0;
        candA = r0 / Math.max(1e-9, a00);
      }
      const nextRho = c2 > 1e-12 ? Math.max(-0.989, Math.min(0.989, c1 / c2)) : 0;
      const vMin = candA + c2 * sU * Math.sqrt(Math.max(0, 1 - nextRho * nextRho));
      if (vMin < 1e-4) {
        candA += 1e-4 - vMin;
      }
      aU = candA;
      bU = c2;
      rho = nextRho;

      for (let i = 0; i < pts.length; i++) {
        const vPred = Math.max(1e-4, aU + bU * (rho * du[i]! + ru[i]!));
        const relRes = Math.abs(Math.sqrt(vPred) - ivNorm[i]!);
        irlsW[i] = relRes <= deltaH ? baseW[i]! : baseW[i]! * (deltaH / relRes);
      }
    }

    let huberLoss = 0;
    for (let i = 0; i < pts.length; i++) {
      const vPred = Math.max(1e-4, aU + bU * (rho * du[i]! + ru[i]!));
      const r = Math.abs(Math.sqrt(vPred) - ivNorm[i]!);
      const loss = r <= deltaH ? 0.5 * r * r : deltaH * (r - 0.5 * deltaH);
      huberLoss += baseW[i]! * loss;
    }
    return { aU, bU, rho, mU, sU, huberLoss };
  };

  let best: ReturnType<typeof evalInner> | null = null;
  for (const mU of [-1.5, -0.5, 0, 0.5, 1.5, 3.0]) {
    for (const sU of [0.3, 0.8, 2.0, 5.0]) {
      const res = evalInner(mU, sU);
      if (res && Number.isFinite(res.huberLoss) && (!best || res.huberLoss < best.huberLoss)) {
        best = res;
      }
    }
  }
  if (!best) return null;

  // Two-stage local refinement in dimensionless (mU, sU) coordinates
  for (const step of [0.5, 0.15]) {
    const bestM0 = best.mU;
    const bestS0 = best.sU;
    for (const dm of [-step, 0, step]) {
      for (const sMul of [0.7, 1, 1.4]) {
        if (dm === 0 && sMul === 1) continue;
        const sU = Math.max(0.05, bestS0 * sMul);
        const res = evalInner(bestM0 + dm, sU);
        if (res && Number.isFinite(res.huberLoss) && res.huberLoss < best.huberLoss) {
          best = res;
        }
      }
    }
  }

  const a = best.aU * wAtm;
  const b = (best.bU * wAtm) / sigSqrtT;
  const rho = best.rho;
  const m = best.mU * sigSqrtT;
  const s = best.sU * sigSqrtT;
  const evalVariance = (k: number): number =>
    Math.max(wFloor, a + b * (rho * (k - m) + Math.sqrt((k - m) * (k - m) + s * s)));
  const evalIv = (k: number): number => Math.sqrt(evalVariance(k) / tYears);
  return { a, b, rho, m, s, evalVariance, evalIv };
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

function sampleSviFixedDelta(
  targetAbsDelta: number,
  right: 'CALL' | 'PUT',
  pts: Array<{ delta: number; iv: number; strike: number }>,
  svi: HuberSviFit | null | undefined,
  effSpot?: number,
  impliedForward?: number,
  tYears?: number,
): number | null {
  if (pts.length === 0) return null;
  const sortedD = [...pts].sort((a, b) => a.delta - b.delta);
  const minD = sortedD[0]!.delta;
  const maxD = sortedD[sortedD.length - 1]!.delta;
  if (targetAbsDelta < minD - 0.03 || targetAbsDelta > maxD + 0.03) return null;

  if (svi && effSpot && effSpot > 0 && impliedForward && impliedForward > 0 && tYears && tYears > 0) {
    let loK = Infinity;
    let hiK = -Infinity;
    for (const p of pts) {
      if (p.strike < loK) loK = p.strike;
      if (p.strike > hiK) hiK = p.strike;
    }
    loK *= 0.99;
    hiK *= 1.01;
    const f = (k: number) => {
      const iv = svi.evalIv(Math.log(k / impliedForward));
      return Math.abs(bsDelta(effSpot, k, tYears, iv, right)) - targetAbsDelta;
    };
    const fLo = f(loK);
    const fHi = f(hiK);
    if (fLo * fHi <= 0) {
      let lo = loK;
      let hi = hiK;
      for (let i = 0; i < 20; i++) {
        const mid = 0.5 * (lo + hi);
        const fMid = f(mid);
        if (Math.abs(fMid) < 1e-4) {
          return svi.evalIv(Math.log(mid / impliedForward));
        }
        if ((fMid > 0) === (fLo > 0)) lo = mid;
        else hi = mid;
      }
      const kStar = 0.5 * (lo + hi);
      const ivStar = svi.evalIv(Math.log(kStar / impliedForward));
      if (Number.isFinite(ivStar) && ivStar > 0) return ivStar;
    }
  }

  return interpByDelta(sortedD, targetAbsDelta);
}

export function computeFixedDeltaNodes(
  contracts: EnrichedOptionContract[],
  atmIv: number | null,
  svi?: HuberSviFit | null,
  effSpot?: number,
  impliedForward?: number,
  tYears?: number,
): FdvMap {
  const puts: Array<{ delta: number; iv: number; strike: number }> = [];
  const calls: Array<{ delta: number; iv: number; strike: number }> = [];
  for (const c of contracts) {
    if (c.dealerIv === null || c.delta === null) continue;
    if (c.right === 'PUT' && c.delta <= -0.04 && c.delta >= -0.62) {
      puts.push({ delta: Math.abs(c.delta), iv: c.dealerIv, strike: c.strike });
    } else if (c.right === 'CALL' && c.delta >= 0.04 && c.delta <= 0.62) {
      calls.push({ delta: c.delta, iv: c.dealerIv, strike: c.strike });
    }
  }
  const c50 = interpByDelta(calls, 0.5);
  const p50 = interpByDelta(puts, 0.5);
  const resolvedAtm =
    atmIv ??
    (c50 !== null && p50 !== null ? 0.5 * (c50 + p50) : c50 ?? p50);
  const anchorStrike = impliedForward && impliedForward > 0 ? impliedForward : effSpot ?? 0;
  if (resolvedAtm !== null && resolvedAtm > 0 && anchorStrike > 0) {
    if (!puts.some((p) => Math.abs(p.delta - 0.5) < 0.02)) {
      puts.push({ delta: 0.5, iv: resolvedAtm, strike: anchorStrike });
    }
    if (!calls.some((p) => Math.abs(p.delta - 0.5) < 0.02)) {
      calls.push({ delta: 0.5, iv: resolvedAtm, strike: anchorStrike });
    }
  }
  const res = emptyFdvMap();
  res.P10 = sampleSviFixedDelta(0.1, 'PUT', puts, svi, effSpot, impliedForward, tYears);
  res.P20 = sampleSviFixedDelta(0.2, 'PUT', puts, svi, effSpot, impliedForward, tYears);
  res.P25 = sampleSviFixedDelta(0.25, 'PUT', puts, svi, effSpot, impliedForward, tYears);
  res.P30 = sampleSviFixedDelta(0.3, 'PUT', puts, svi, effSpot, impliedForward, tYears);
  res.P40 = sampleSviFixedDelta(0.4, 'PUT', puts, svi, effSpot, impliedForward, tYears);
  res.C40 = sampleSviFixedDelta(0.4, 'CALL', calls, svi, effSpot, impliedForward, tYears);
  res.C30 = sampleSviFixedDelta(0.3, 'CALL', calls, svi, effSpot, impliedForward, tYears);
  res.C25 = sampleSviFixedDelta(0.25, 'CALL', calls, svi, effSpot, impliedForward, tYears);
  res.C20 = sampleSviFixedDelta(0.2, 'CALL', calls, svi, effSpot, impliedForward, tYears);
  res.C10 = sampleSviFixedDelta(0.1, 'CALL', calls, svi, effSpot, impliedForward, tYears);
  res.ATM = resolvedAtm;
  return res;
}

export interface SmileSlopeInput {
  z: number;
  normIv: number;
  w: number;
  delta: number | null;
  right: 'CALL' | 'PUT';
}

/**
 * Spec 2.4 Tilt: anchored robust Huber-IRLS slope `d(IV/ATM)/dz` over `0.10 <= |delta| <= 0.45`,
/**
 * Official Skewbot Tilt: anchored slope `d(IV/ATM - 1)/d(0.50 - |delta|)` over `0.03 <= |delta| <= 0.48`.
 * - Call Tilt > 0 when OTM calls price higher than ATM as strike increases
 * - Put  Tilt < 0 when OTM puts price higher than ATM as strike decreases (downside wing steeper)
 */
export function computeTiltFromSmile(
  nodes: readonly SmileSlopeInput[],
  right: 'CALL' | 'PUT',
  robust = true,
): number | null {
  const core: Array<{ x: number; y: number; absDelta: number; rawW: number }> = [];
  const fallback: Array<{ x: number; y: number; absDelta: number; rawW: number }> = [];
  for (const n of nodes) {
    if (!Number.isFinite(n.z) || !Number.isFinite(n.normIv) || !(n.w > 0)) continue;
    const isRightSide = right === 'CALL' ? n.z > 0.02 : n.z < -0.02;
    if (!isRightSide) continue;
    const absDelta =
      n.delta !== null && Number.isFinite(n.delta) ? Math.abs(n.delta) : normCdf(-Math.abs(n.z));
    if (absDelta < 0.02 || absDelta > 0.49) continue;
    const item = {
      x: 0.5 - absDelta,
      y: n.normIv - 1.0,
      absDelta,
      rawW: Math.max(1e-4, n.w),
    };
    fallback.push(item);
    if (absDelta >= 0.03 && absDelta <= 0.48) core.push(item);
  }
  const sample = core.length >= 2 ? core : fallback;
  if (sample.length === 0) return null;

  const medW = computeMedian(sample.map((s) => s.rawW)) ?? 1;
  const baseW = sample.map((s) => {
    const spreadFactor = Math.min(s.rawW, medW * 2.0) / Math.max(1e-9, medW);
    return Math.sqrt(Math.max(0.03, s.absDelta)) * Math.max(0.4, spreadFactor);
  });
  const sign = right === 'CALL' ? 1 : -1;

  if (!robust || sample.length < 3) {
    let num = 0;
    let den = 0;
    for (let i = 0; i < sample.length; i++) {
      const s = sample[i]!;
      const wi = baseW[i]!;
      num += wi * s.x * s.y;
      den += wi * s.x * s.x;
    }
    if (!(den > 1e-9)) return null;
    const val = sign * (num / den);
    return Number.isFinite(val) ? Math.max(-4.0, Math.min(4.0, val)) : null;
  }

  const slopes = sample.map((s) => s.y / s.x);
  let slope = computeMedian(slopes) ?? 0;
  const deltaH = 0.035;
  let irlsW = baseW.map((bw, i) => {
    const s = sample[i]!;
    const resid = Math.abs(s.y - slope * s.x);
    return resid <= deltaH ? bw : bw * (deltaH / resid);
  });

  for (let iter = 0; iter < 8; iter++) {
    let num = 0;
    let den = 0;
    for (let i = 0; i < sample.length; i++) {
      const s = sample[i]!;
      const wi = irlsW[i]!;
      num += wi * s.x * s.y;
      den += wi * s.x * s.x;
    }
    if (!(den > 1e-9)) return null;
    slope = num / den;
    for (let i = 0; i < sample.length; i++) {
      const s = sample[i]!;
      const resid = Math.abs(s.y - slope * s.x);
      irlsW[i] = resid <= deltaH ? baseW[i]! : baseW[i]! * (deltaH / resid);
    }
  }
  const signed = sign * slope;
  return Number.isFinite(signed) ? Math.max(-4.0, Math.min(4.0, signed)) : null;
}

/**
 * Redescending Tukey-biweight IRLS (for Dealer quotes) or capped-weight Huber (for sparse Paper flow)
 * anchored quadratic fit `y = b1 * x + b2 * x^2` where `y = norm_iv - 1.0` and `x = 0.50 - |delta|`.
 */
function fitHuberAnchoredQuadratic(
  pts: ReadonlyArray<{ z: number; y: number; w: number }>,
  ridge = 0.0001,
  deltaH = 0.02,
  robustTukey = true,
): { b1: number; b2: number } | null {
  if (pts.length < 3) return null;
  const rawW = pts.map((p) => Math.max(1e-4, p.w));
  const medW = computeMedian(rawW) ?? 1;
  const cappedW = rawW.map((w) => Math.min(w, medW * 2.5));
  let wSum = 0;
  for (const w of cappedW) wSum += w;
  const scaleW = wSum > 0 ? pts.length / wSum : 1;
  const baseW = cappedW.map((w) => w * scaleW);

  const slopes = pts.filter((p) => Math.abs(p.z) >= 0.04).map((p) => p.y / p.z);
  let b1 = computeMedian(slopes) ?? 0;
  let b2 = 0;

  const buildWeights = (resids: number[], cut: number): number[] => {
    if (robustTukey) {
      const tukey = resids.map((r, i) => {
        const u = r / cut;
        return u < 1 ? baseW[i]! * (1 - u * u) ** 2 : 0;
      });
      if (tukey.filter((wi) => wi > 1e-6).length >= 3) return tukey;
    }
    return resids.map((r, i) => (r <= deltaH ? baseW[i]! : baseW[i]! * (deltaH / r)));
  };

  const initResids = pts.map((p) => Math.abs(p.y - b1 * p.z));
  const initMad = computeMedian(initResids) ?? 0.01;
  let cCut = Math.max(0.045, 4.685 * Math.max(1.4826 * initMad, 0.012));
  let w = robustTukey ? buildWeights(initResids, cCut) : [...baseW];

  for (let iter = 0; iter < (robustTukey ? 15 : 8); iter++) {
    let a11 = 1e-9;
    let a12 = 0;
    let a22 = 1e-9 + ridge;
    let r1 = 0;
    let r2 = 0;
    for (let i = 0; i < pts.length; i++) {
      const { z, y } = pts[i]!;
      const wi = w[i]!;
      if (!(wi > 0)) continue;
      const z2 = z * z;
      a11 += wi * z2;
      a12 += wi * z2 * z;
      a22 += wi * z2 * z2;
      r1 += wi * z * y;
      r2 += wi * z2 * y;
    }
    const det = a11 * a22 - a12 * a12;
    if (Math.abs(det) < 1e-12) return null;
    b1 = (a22 * r1 - a12 * r2) / det;
    b2 = (a11 * r2 - a12 * r1) / det;

    const resids = pts.map((p) => Math.abs(p.y - (b1 * p.z + b2 * p.z * p.z)));
    const mad = computeMedian(resids) ?? 0.01;
    cCut = Math.max(0.045, 4.685 * Math.max(1.4826 * mad, 0.012));
    w = buildWeights(resids, cCut);
  }
  return Number.isFinite(b1) && Number.isFinite(b2) ? { b1, b2 } : null;
}

/**
 * Official Skewbot Flex: second-derivative smile curvature `1.0 + 2.0 * b2` in Delta coordinate
 * `x = 0.50 - |delta|` over `0.02 <= |delta| <= 0.49` (1.0 neutral linear baseline, orthogonal to Tilt).
 * Freezes to null when either wing collapses below 3 strikes near 0DTE close.
 */
export function computeFlexFromSmile(
  nodes: ReadonlyArray<{ z: number; normIv: number; w: number; delta?: number | null }>,
  robust = true,
): { callFlex: number | null; putFlex: number | null; fullFlex: number | null } {
  const callPts: Array<{ z: number; y: number; w: number }> = [];
  const putPts: Array<{ z: number; y: number; w: number }> = [];
  for (const n of nodes) {
    if (!Number.isFinite(n.z) || !Number.isFinite(n.normIv)) continue;
    const absDelta =
      n.delta !== null && n.delta !== undefined && Number.isFinite(n.delta)
        ? Math.abs(n.delta)
        : normCdf(-Math.abs(n.z));
    if (absDelta < 0.02 || absDelta > 0.49) continue;
    const x = 0.5 - absDelta;
    const w = Math.sqrt(Math.max(0.02, absDelta)) * Math.max(1e-4, n.w);
    if (n.z >= 0.04) {
      callPts.push({ z: x, y: n.normIv - 1.0, w });
    } else if (n.z <= -0.04) {
      putPts.push({ z: x, y: n.normIv - 1.0, w });
    }
  }
  const minWing = Math.min(callPts.length, putPts.length);
  if (minWing < 3) {
    return { callFlex: null, putFlex: null, fullFlex: null };
  }
  const ridge = minWing <= 4 ? 0.0015 : 0.0001;
  const deltaH = robust ? 0.02 : 0.06;
  const cFit = fitHuberAnchoredQuadratic(callPts, ridge, deltaH, robust);
  const pFit = fitHuberAnchoredQuadratic(putPts, ridge, deltaH, robust);
  const clampFlex = (b2: number) => Math.max(0.25, Math.min(45.0, 1.0 + 2.0 * b2));
  const callFlex = cFit ? clampFlex(cFit.b2) : null;
  const putFlex = pFit ? clampFlex(pFit.b2) : null;
  const fullFlex =
    cFit && pFit ? clampFlex(0.5 * (cFit.b2 + pFit.b2)) : callFlex ?? putFlex;
  return { callFlex, putFlex, fullFlex };
}

/**
 * Spec 2.7 Shear (fractional L_inf dislocation from Huber-SVI, or O(N) Local Kink fallback).
 * Evaluated on the core tradeable smile (`|z| <= 1.85` when available) to avoid deep-wing strike-range boundary jumps.
 * Freezes to null when either wing collapses below 3 strikes near 0DTE close.
 */
export function computeShearFromSmile(
  sortedOtm: ReadonlyArray<{ k: number; z?: number; iv: number }>,
  sigmaAtm: number,
  svi: HuberSviFit | null,
  minWingCount: number,
): { upside: number | null; downside: number | null; full: number | null } {
  if (minWingCount < 3 || sortedOtm.length < 4 || !(sigmaAtm > 0)) {
    return { upside: null, downside: null, full: null };
  }
  const hasZ = sortedOtm.some((p) => typeof p.z === 'number' && Number.isFinite(p.z));
  const core = hasZ
    ? sortedOtm.filter((p) => typeof p.z === 'number' && Math.abs(p.z) <= 1.85)
    : sortedOtm;
  const evalPts = core.length >= 4 ? core : sortedOtm;

  let upMax = 0;
  let dnMax = 0;
  let fullMax = 0;
  let hasUp = false;
  let hasDn = false;
  let hasAny = false;

  if (svi) {
    for (const p of evalPts) {
      const modelIv = svi.evalIv(p.k);
      const r = Math.abs(p.iv - modelIv) / sigmaAtm;
      if (!Number.isFinite(r)) continue;
      hasAny = true;
      if (r > fullMax) fullMax = r;
      if (p.k > 0.0005) {
        hasUp = true;
        if (r > upMax) upMax = r;
      } else if (p.k < -0.0005) {
        hasDn = true;
        if (r > dnMax) dnMax = r;
      }
    }
  } else {
    // O(N) Local Kink fallback when 3 <= minWing <= 4
    const sorted = [...evalPts].sort((a, b) => a.k - b.k);
    for (let i = 1; i < sorted.length - 1; i++) {
      const prev = sorted[i - 1]!;
      const cur = sorted[i]!;
      const next = sorted[i + 1]!;
      const dk = next.k - prev.k;
      if (!(dk > 1e-9)) continue;
      const wl = (next.k - cur.k) / dk;
      const ivLin = wl * prev.iv + (1 - wl) * next.iv;
      const d = Math.abs(cur.iv - ivLin) / sigmaAtm;
      if (!Number.isFinite(d)) continue;
      hasAny = true;
      if (d > fullMax) fullMax = d;
      if (cur.k > 0.0005) {
        hasUp = true;
        if (d > upMax) upMax = d;
      } else if (cur.k < -0.0005) {
        hasDn = true;
        if (d > dnMax) dnMax = d;
      }
    }
  }

  return {
    upside: hasUp ? upMax : null,
    downside: hasDn ? dnMax : null,
    full: hasAny ? Math.max(fullMax, upMax, dnMax) : null,
  };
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
    // Guardrails: bid >= 0.10, ask > bid, valid dealerIv & delta, bounded OTM/ITM delta, bounded spread, avgSize > 0
    if (!(c.bidPrice >= 0.1) || !(c.askPrice > c.bidPrice)) continue;
    if (c.dealerIv === null || !Number.isFinite(c.dealerIv) || c.delta === null || !Number.isFinite(c.delta)) {
      continue;
    }
    const absDelta = Math.abs(c.delta);
    if (c.isOtm) {
      if (absDelta < 0.05 || absDelta > 0.55) continue;
    } else {
      if (absDelta < 0.45 || absDelta > 0.92) continue;
    }
    const mid = 0.5 * (c.bidPrice + c.askPrice);
    if (mid <= 0) continue;
    const relSpreadPct = ((c.askPrice - c.bidPrice) / mid) * 100;
    if (!(relSpreadPct <= 100)) continue;
    const avgSize = 0.5 * (Math.max(0, c.bidVol) + Math.max(0, c.askVol));
    if (!(avgSize > 0)) continue;
    const score = relSpreadPct / (Math.sqrt(avgSize) + 0.5);
    if (!Number.isFinite(score)) continue;
    if (c.right === 'CALL') {
      (c.isOtm ? buckets.otmCalls : buckets.itmCalls).push(score);
    } else {
      (c.isOtm ? buckets.otmPuts : buckets.itmPuts).push(score);
    }
  }
  return {
    otmCalls: computeMedian(buckets.otmCalls),
    otmPuts: computeMedian(buckets.otmPuts),
    itmCalls: computeMedian(buckets.itmCalls),
    itmPuts: computeMedian(buckets.itmPuts),
  };
}

/**
 * Strictly causal trailing median stabilizer for Liquidity buckets (`j <= i`, `<= windowMs`, up to `maxSamples`).
 * Eliminates 1-2 frame MOC/closing quote blinks without look-ahead bias or altering 60s-sampled sessions.
 */
export function stabilizeCausalLiquidity(
  pts: readonly SkewbotSeriesPoint[],
  windowMs = 30_000,
  maxSamples = 5,
): Array<SkewbotSeriesPoint['liquidity']> {
  const keys = ['otmCalls', 'otmPuts', 'itmCalls', 'itmPuts'] as const;
  return pts.map((pt, i) => {
    const out: SkewbotSeriesPoint['liquidity'] = {
      otmCalls: null,
      otmPuts: null,
      itmCalls: null,
      itmPuts: null,
    };
    for (const k of keys) {
      const cur = pt.liquidity[k];
      if (cur === null || !Number.isFinite(cur)) continue;
      const win: number[] = [cur];
      for (let j = i - 1; j >= 0 && win.length < maxSamples; j--) {
        const prev = pts[j]!;
        if (pt.timeMs - prev.timeMs > windowMs) break;
        const pv = prev.liquidity[k];
        if (pv !== null && Number.isFinite(pv)) win.push(pv);
      }
      out[k] = computeMedian(win);
    }
    return out;
  });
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

function buildCausalHistoryValues(
  pts: readonly SkewbotSeriesPoint[],
  upToIdx: number,
  getValue: (p: SkewbotSeriesPoint) => number | null | undefined,
  windowMs = 30 * 60_000,
  minSpacingMs = 25_000,
  maxPoints = 30,
): number[] {
  if (upToIdx < 0 || pts.length === 0) return [];
  const end = Math.min(pts.length - 1, upToIdx);
  const anchorMs = pts[end]!.timeMs;

  const pickedRev: number[] = [];
  let lastPickedMs = Infinity;
  for (let i = end; i >= 0 && pickedRev.length < maxPoints; i--) {
    const p = pts[i]!;
    if (anchorMs - p.timeMs > windowMs) break;
    const v = getValue(p);
    if (v === null || v === undefined || !Number.isFinite(v)) continue;
    // Always preserve immediate latest value as `prev`, then downsample dense 5s points to >=25s
    if (pickedRev.length === 0 || lastPickedMs - p.timeMs >= minSpacingMs) {
      pickedRev.push(v);
      lastPickedMs = p.timeMs;
    }
  }
  if (pickedRev.length < 12) {
    const rawRev: number[] = [];
    for (let i = end; i >= 0 && rawRev.length < maxPoints; i--) {
      const p = pts[i]!;
      if (anchorMs - p.timeMs > windowMs && rawRev.length >= 12) break;
      const v = getValue(p);
      if (v !== null && v !== undefined && Number.isFinite(v)) rawRev.push(v);
    }
    if (rawRev.length > pickedRev.length) return rawRev.reverse();
  }
  return pickedRev.reverse();
}

function findImpulseBaselinePoint(
  history: readonly SkewbotSeriesPoint[],
  nowMs: number,
): SkewbotSeriesPoint | undefined {
  if (history.length === 0) return undefined;
  for (let i = history.length - 1; i >= 0; i--) {
    const p = history[i]!;
    if (nowMs - p.timeMs >= 30_000) {
      return nowMs - p.timeMs <= 180_000 ? p : history[history.length - 1];
    }
  }
  return history[history.length - 1];
}

/**
 * Causal dynamic Flex alarm line (~1.0 + max(2.5, 2.2 * median(flex - 1.0))) over a 15-30m causal baseline.
 */
export function computeCausalFlexAlarmThreshold(
  pts: readonly SkewbotSeriesPoint[],
  upToIdx?: number,
): number {
  const end = upToIdx !== undefined ? Math.min(pts.length - 1, upToIdx) : pts.length - 1;
  const vals = buildCausalHistoryValues(pts, end, (p) => p.flex.fullDealer);
  const med = computeMedian(vals);
  if (med === null) return 3.5;
  const medExcess = Math.max(0, med - 1.0);
  return 1.0 + Math.max(2.5, 2.2 * medExcess);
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
  const median = computeMedian(recent) ?? (kind === 'flex' ? 1.0 : 0);
  const devs = recent.map((x) => Math.abs(x - median)).sort((a, b) => a - b);
  const mid = Math.floor(devs.length / 2);
  const mad = devs.length % 2 ? devs[mid]! : 0.5 * (devs[mid - 1]! + devs[mid]!);
  const mean = recent.reduce((a, b) => a + b, 0) / recent.length;
  const std = Math.sqrt(recent.reduce((a, b) => a + (b - mean) ** 2, 0) / recent.length);
  const scale =
    kind === 'flex'
      ? Math.max(1.4826 * mad, std * 0.75, Math.abs(median - 1.0) * 0.12, 0.25)
      : Math.max(1.4826 * mad, std * 0.75, Math.abs(median) * 0.06, 0.003);
  const prev = recent[recent.length - 1]!;
  if (kind === 'flex') {
    const medExcess = Math.max(0, median - 1.0);
    const dynGate = 1.0 + Math.max(2.5, 2.2 * medExcess);
    const curEx = Math.max(0, current - 1.0);
    const prevEx = Math.max(0, prev - 1.0);
    return current >= dynGate && current > median + 2.2 * scale && curEx > prevEx * 1.1;
  }
  return current >= Math.max(0.035, median * 1.6) && current > median + 2.8 * scale && current > prev * 1.15;
}

/**
 * Strictly causal trailing stabilizer for high-frequency 5s series (`j <= i`, `<= windowMs`, up to `maxSamples`).
 * Exact identity on >= 30s / 60s series while suppressing 1-tick quote flicker on 5s live streams.
 */
export function stabilizeCausalSeriesValues(
  pts: readonly SkewbotSeriesPoint[],
  getValue: (p: SkewbotSeriesPoint) => number | null,
  windowMs = 20_000,
  maxSamples = 4,
): Array<number | null> {
  return pts.map((pt, i) => {
    const cur = getValue(pt);
    if (cur === null || !Number.isFinite(cur)) return null;
    const win: number[] = [cur];
    for (let j = i - 1; j >= 0 && win.length < maxSamples; j--) {
      const prev = pts[j]!;
      if (pt.timeMs - prev.timeMs > windowMs) break;
      const pv = getValue(prev);
      if (pv !== null && Number.isFinite(pv)) win.push(pv);
    }
    if (win.length <= 2) {
      return win.reduce((a, b) => a + b, 0) / win.length;
    }
    return computeMedian(win);
  });
}

export interface RichStrikeNode {
  strike: number;
  right: 'CALL' | 'PUT';
  dealerIv: number;
  paperIv: number;
  edgeIv: number;
}

/**
 * Identifies OTM Call and Put strikes where transacted Paper IV exceeds posted Dealer IV
 * beyond bid-ask noise (`edge >= max(0.0045, 0.30 * spreadIv)`).
 */
export function findRichStrikes(
  contracts: readonly EnrichedOptionContract[],
  maxPerSide = 3,
): { calls: RichStrikeNode[]; puts: RichStrikeNode[] } {
  const calls: RichStrikeNode[] = [];
  const puts: RichStrikeNode[] = [];
  for (const c of contracts) {
    if (!c.isOtm || c.dealerIv === null || c.paperIv === null) continue;
    const edgeIv = c.paperIv - c.dealerIv;
    const spreadIv =
      c.bidIv !== null && c.askIv !== null && c.askIv > c.bidIv ? c.askIv - c.bidIv : 0.01;
    const minEdge = Math.max(0.0045, 0.3 * Math.min(0.06, spreadIv));
    if (!(edgeIv >= minEdge)) continue;
    const item: RichStrikeNode = {
      strike: c.strike,
      right: c.right,
      dealerIv: c.dealerIv,
      paperIv: c.paperIv,
      edgeIv,
    };
    if (c.right === 'CALL') calls.push(item);
    else puts.push(item);
  }
  calls.sort((a, b) => b.edgeIv - a.edgeIv);
  puts.sort((a, b) => b.edgeIv - a.edgeIv);
  return {
    calls: calls.slice(0, maxPerSide),
    puts: puts.slice(0, maxPerSide),
  };
}

/**
 * Strictly causal detector for discrete Richness arrow markers on Tilt (`callRichness` / `putRichness`).
 * Marks timestamps where aggressive transactions overpay relative to Dealer skew (`richness > 0`)
 * with a causal threshold and 4-minute cooldown so arrows cleanly indicate rich episodes instead of a separate curve.
 */
export function detectCausalRichnessArrows(
  pts: readonly SkewbotSeriesPoint[],
  side: 'call' | 'put',
  cooldownMs = 240_000,
): boolean[] {
  const out: boolean[] = new Array(pts.length).fill(false);
  const getVal = (p: SkewbotSeriesPoint) =>
    side === 'call' ? p.tilt.callRichness : p.tilt.putRichness;
  let lastArrowMs = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const v = getVal(p);
    if (v === null || !Number.isFinite(v) || v < 0.045) continue;
    if (p.timeMs - lastArrowMs < cooldownMs) continue;
    const hist = buildCausalHistoryValues(pts, i - 1, getVal, 45 * 60_000, 30_000, 35);
    const prev = i > 0 ? getVal(pts[i - 1]!) : null;
    if (hist.length < 4) {
      if (v >= 0.07 && (prev === null || v >= prev)) {
        out[i] = true;
        lastArrowMs = p.timeMs;
      }
      continue;
    }
    const med = computeMedian(hist) ?? 0;
    const devs = hist.map((x) => Math.abs(x - med));
    const mad = computeMedian(devs) ?? 0.015;
    const scale = Math.max(1.4826 * mad, 0.02);
    const thr = Math.max(0.05, med + 1.15 * scale);
    if (v >= thr && (prev === null || v >= prev - 1e-4)) {
      out[i] = true;
      lastArrowMs = p.timeMs;
    }
  }
  return out;
}

export function detectCausalPeakSeries(pts: SkewbotSeriesPoint[], kind: 'flex' | 'shear'): boolean[] {
  const out: boolean[] = new Array(pts.length).fill(false);
  const getVal = (p: SkewbotSeriesPoint) => (kind === 'flex' ? p.flex.fullDealer : p.shear.fullDealer);
  let lastPeakMs = -Infinity;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const v = getVal(p);
    const hist = buildCausalHistoryValues(pts, i - 1, getVal);
    if (isCausalPeakPoint(hist, v, kind, lastPeakMs, p.timeMs)) {
      out[i] = true;
      lastPeakMs = p.timeMs;
    }
  }
  return out;
}

export interface CausalCallFlexTopPoint {
  timeMs: number;
  flexCall: number | null;
  callDealerTilt: number | null;
  mean30m: number | null;
  upper2s: number | null;
  zScore: number | null;
  callDealerAvg: number | null;
  tiltAligned: boolean;
  rawTriggered: boolean;
  episodeStart: boolean;
  isPositiveGex: boolean;
}

/**
 * Strictly causal 1m-bucketed detector for the validated top-picking exhaustion setup:
 * applies causal 20s median smoothing (`stabilizeCausalSeriesValues`, up to 4 samples; identity on
 * `>= 60s` history) consistently to both `flex.callDealer` and `tilt.callDealer` before 1m bucketing,
 * then checks `flexCall` exceeding trailing 30m `mean + 2*std` while `callDealerTilt > causal intraday avg`
 * (pre-15:30 ET only, 15m cooldown between `episodeStart` markers).
 */
export function computeCausalCallFlexTopSignals(
  pts: readonly SkewbotSeriesPoint[],
): CausalCallFlexTopPoint[] {
  const out: CausalCallFlexTopPoint[] = [];
  const stabFlex = stabilizeCausalSeriesValues(pts, (p) => p.flex.callDealer);
  const stabTilt = stabilizeCausalSeriesValues(pts, (p) => p.tilt.callDealer);
  const completedMins: Array<{ minuteKey: number; flexCall: number | null; callDealer: number | null }> = [];
  let activeMinKey: number | null = null;
  let activeFlexCall: number | null = null;
  let activeCallDealer: number | null = null;
  let completedCdSum = 0;
  let completedCdCount = 0;
  let lastEpisodeMs = -Infinity;
  const lateCloseCutoffSec = RTH_CLOSE_SEC - 30 * 60;

  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const curMin = Math.floor(p.timeMs / 60_000);
    if (activeMinKey !== null && curMin !== activeMinKey) {
      completedMins.push({
        minuteKey: activeMinKey,
        flexCall: activeFlexCall,
        callDealer: activeCallDealer,
      });
      if (activeCallDealer !== null && Number.isFinite(activeCallDealer)) {
        completedCdSum += activeCallDealer;
        completedCdCount += 1;
      }
      activeFlexCall = null;
      activeCallDealer = null;
    }

    const rawStabFlex = stabFlex[i] ?? null;
    const curFlex = rawStabFlex !== null && Number.isFinite(rawStabFlex) ? rawStabFlex : null;
    const rawStabCd = stabTilt[i] ?? null;
    const curCd = rawStabCd !== null && Number.isFinite(rawStabCd) ? rawStabCd : null;

    const minWinStart = curMin - 30;
    const flexHist: number[] = [];
    for (let j = completedMins.length - 1; j >= 0; j--) {
      const b = completedMins[j]!;
      if (b.minuteKey < minWinStart) break;
      if (b.flexCall !== null && Number.isFinite(b.flexCall)) {
        flexHist.push(b.flexCall);
      }
    }

    let mean30m: number | null = null;
    let upper2s: number | null = null;
    let zScore: number | null = null;
    if (flexHist.length > 0) {
      let sum = 0;
      for (const v of flexHist) sum += v;
      mean30m = sum / flexHist.length;
      if (flexHist.length >= 15) {
        let sq = 0;
        for (const v of flexHist) {
          const d = v - mean30m;
          sq += d * d;
        }
        const sd = Math.sqrt(sq / (flexHist.length - 1));
        if (sd > 1e-9) {
          upper2s = mean30m + 2.0 * sd;
          if (curFlex !== null) {
            zScore = (curFlex - mean30m) / sd;
          }
        }
      }
    }

    const totalCdCount = completedCdCount + (curCd !== null ? 1 : 0);
    const totalCdSum = completedCdSum + (curCd !== null ? curCd : 0);
    const callDealerAvg = totalCdCount >= 15 ? totalCdSum / totalCdCount : null;
    const tiltAligned = curCd !== null && callDealerAvg !== null && curCd > callDealerAvg;

    const { isWeekday, secOfDay } = getEtClockSec(p.timeMs);
    const isLateClose = isWeekday && secOfDay > lateCloseCutoffSec;
    const rawTriggered = zScore !== null && zScore >= 2.0 && tiltAligned && !isLateClose;
    const episodeStart = rawTriggered && p.timeMs - lastEpisodeMs >= 15 * 60_000;
    if (episodeStart) lastEpisodeMs = p.timeMs;

    out.push({
      timeMs: p.timeMs,
      flexCall: curFlex,
      callDealerTilt: curCd,
      mean30m,
      upper2s,
      zScore,
      callDealerAvg,
      tiltAligned,
      rawTriggered,
      episodeStart,
      isPositiveGex: p.netGexUsd > 1e-6,
    });

    activeMinKey = curMin;
    if (curFlex !== null) activeFlexCall = curFlex;
    if (curCd !== null) activeCallDealer = curCd;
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

export function classifySurfaceRegime(flex: number | null, shear: number | null): SurfaceRegime {
  const highFlex = (flex ?? 1.0) >= 3.5;
  const highShear = (shear ?? 0) >= 0.04;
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
  session.paperEdgeState ??= {};
  session.lastFlowIngestedTsMs ??= 0;

  const curvesByExpiry: Record<string, EnrichedOptionContract[]> = {};
  const termNodes: TermExpiryNode[] = [];
  let frontForward = snapshot.spot;
  let frontTYears = expiryToYears(snapshot.frontExpiry, snapshot.timestampMs, 0);
  let frontSvi: HuberSviFit | null = null;
  let frontAtm: number | null = null;
  let frontDealerSmile: ReturnType<typeof buildCleanOtmSmile> = { nodes: [], callCount: 0, putCount: 0 };

  // First process front expiry (to derive Dealer quotes + update real-time Paper EWMA state)
  const frontRaw = snapshot.chains[snapshot.frontExpiry] ?? [];
  const frontEnrichedRes = enrichContracts(frontRaw, snapshot.spot, snapshot.timestampMs);
  frontForward = frontEnrichedRes.impliedForward;
  frontTYears = frontEnrichedRes.tFront;

  const frontDealerMap = new Map<string, number>();
  for (const c of frontEnrichedRes.contracts) {
    if (c.dealerIv !== null && c.dealerIv > 0) {
      frontDealerMap.set(`${c.strike}|${c.right}`, c.dealerIv);
    }
  }

  const paperUpdate = updatePaperEdgeState(
    session.paperEdgeState,
    frontDealerMap,
    flowWindow,
    snapshot.timestampMs,
    session.lastFlowIngestedTsMs,
  );
  session.lastFlowIngestedTsMs = paperUpdate.newestTsMs;
  const paperActive = paperUpdate.totalActiveWeight >= 0.05;

  if (paperActive) {
    for (const c of frontEnrichedRes.contracts) {
      if (c.dealerIv !== null && c.dealerIv > 0) {
        const entry = session.paperEdgeState[`${c.strike}|${c.right}`];
        const edge = entry && entry.w > 0 ? entry.s / (entry.w + PAPER_EDGE_PRIOR_WEIGHT) : 0;
        c.paperIv = Math.max(0.01, Math.min(3.0, c.dealerIv + edge));
      }
    }
  }

  // Fit Huber-SVI and FDV across all expiries cleanly
  for (const [exp, rawList] of Object.entries(snapshot.chains)) {
    const res =
      exp === snapshot.frontExpiry
        ? frontEnrichedRes
        : enrichContracts(rawList, snapshot.spot, snapshot.timestampMs);
    const enriched = res.contracts;
    curvesByExpiry[exp] = enriched;
    const atm = computeAtmStraddleIv(enriched, res.impliedForward);
    const dteDays = expiryToDteDays(exp, snapshot.timestampMs, enriched[0]?.dteDays ?? 0);
    let expSvi: HuberSviFit | null = null;
    const expSmile = atm !== null ? buildCleanOtmSmile(enriched, res.impliedForward, atm, res.tFront, (c) => c.dealerIv) : { nodes: [], callCount: 0, putCount: 0 };
    if (atm !== null && expSmile.nodes.length >= 10 && Math.min(expSmile.callCount, expSmile.putCount) >= 5) {
      expSvi = fitHuberSvi(expSmile.nodes, res.tFront, atm);
    }
    if (exp === snapshot.frontExpiry) {
      frontAtm = atm;
      frontSvi = expSvi;
      frontDealerSmile = expSmile;
    }
    termNodes.push({
      expiry: exp,
      dteDays,
      deltas: computeFixedDeltaNodes(enriched, atm, expSvi, res.effSpot, res.impliedForward, res.tFront),
    });
  }
  termNodes.sort((a, b) => a.expiry.localeCompare(b.expiry));

  const frontContracts = curvesByExpiry[snapshot.frontExpiry] ?? [];
  const atmStraddleIv = frontAtm;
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

  const minWingD = Math.min(frontDealerSmile.callCount, frontDealerSmile.putCount);
  const callD = computeTiltFromSmile(frontDealerSmile.nodes, 'CALL');
  const putD = computeTiltFromSmile(frontDealerSmile.nodes, 'PUT');
  const flexDealer = computeFlexFromSmile(frontDealerSmile.nodes);
  const shearDealer = computeShearFromSmile(frontDealerSmile.nodes, atmBase, frontSvi, minWingD);

  let callP: number | null = null;
  let putP: number | null = null;
  let flexPaper: { callFlex: number | null; putFlex: number | null; fullFlex: number | null } = {
    callFlex: null,
    putFlex: null,
    fullFlex: null,
  };
  let shearPaper: { upside: number | null; downside: number | null; full: number | null } = {
    upside: null,
    downside: null,
    full: null,
  };

  if (paperActive && atmStraddleIv !== null) {
    const paperSmile = buildCleanOtmSmile(frontContracts, frontForward, atmStraddleIv, frontTYears, (c) => c.paperIv);
    const minWingP = Math.min(paperSmile.callCount, paperSmile.putCount);
    const paperSvi =
      paperSmile.nodes.length >= 10 && minWingP >= 5
        ? fitHuberSvi(paperSmile.nodes, frontTYears, atmStraddleIv)
        : null;
    callP = computeTiltFromSmile(paperSmile.nodes, 'CALL', false);
    putP = computeTiltFromSmile(paperSmile.nodes, 'PUT', false);
    flexPaper = computeFlexFromSmile(paperSmile.nodes, false);
    shearPaper = computeShearFromSmile(paperSmile.nodes, atmStraddleIv, paperSvi, minWingP);
  }

  const prevPoint = findImpulseBaselinePoint(session.series, snapshot.timestampMs);
  const prevCallFlex = prevPoint?.flex.callDealer ?? flexDealer.callFlex ?? 1.0;
  const prevPutFlex = prevPoint?.flex.putDealer ?? flexDealer.putFlex ?? 1.0;
  const impulseCall =
    flexDealer.callFlex !== null
      ? Math.max(0, flexDealer.callFlex - prevCallFlex) + 0.35 * Math.max(0, flexDealer.callFlex - 1.0)
      : 0;
  const impulsePut =
    flexDealer.putFlex !== null
      ? Math.max(0, flexDealer.putFlex - prevPutFlex) + 0.35 * Math.max(0, flexDealer.putFlex - 1.0)
      : 0;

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
      callDealer: flexDealer.callFlex,
      putDealer: flexDealer.putFlex,
      fullDealer: flexDealer.fullFlex,
      callPaper: flexPaper.callFlex,
      putPaper: flexPaper.putFlex,
      fullPaper: flexPaper.fullFlex,
    },
    shear: {
      upsideDealer: shearDealer.upside,
      downsideDealer: shearDealer.downside,
      fullDealer: shearDealer.full,
      upsidePaper: shearPaper.upside,
      downsidePaper: shearPaper.downside,
      fullPaper: shearPaper.full,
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
      buildCausalHistoryValues(session.series, session.series.length - 1, (s) => s.flex.fullDealer),
      flexDealer.fullFlex,
      'flex',
      lastFlexPeakMs,
      snapshot.timestampMs,
    ),
    shearPeak: isCausalPeakPoint(
      buildCausalHistoryValues(session.series, session.series.length - 1, (s) => s.shear.fullDealer),
      shearDealer.full,
      'shear',
      lastShearPeakMs,
      snapshot.timestampMs,
    ),
    ...(needSnap
      ? {
          curveSnapshot: frontContracts
            .filter(
              (c) =>
                (c.isOtm && (c.dealerIv !== null || c.paperIv !== null)) ||
                (!c.isOtm &&
                  ((c.dealerIv !== null && c.dealerIv <= 1.5) ||
                    (c.paperIv !== null && c.paperIv <= 1.5))),
            )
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
    surfaceRegime: classifySurfaceRegime(flexDealer.fullFlex, shearDealer.full),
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

/**
 * Recomputes upgraded Tilt/Flex/Shear/Impulse/Peak fields on legacy stored FDV sessions (e.g. 2026-12-03)
 * without fabricating paper trades, deduplicating clamped outer-wing repeats cleanly.
 */
export function recomputeSkewbotPointFromFdv(
  pt: SkewbotSeriesPoint,
  history: readonly SkewbotSeriesPoint[],
  lastFlexPeakMs: number,
  lastShearPeakMs: number,
): SkewbotSeriesPoint {
  const atm = pt.atmStraddleIv ?? pt.fdvRaw.ATM ?? null;
  if (!(atm && atm > 0)) return pt;

  const nodes: Array<SmileSlopeInput & { k: number; iv: number }> = [];
  const pushSide = (keys: readonly FdvKey[]) => {
    let prevIv: number | null = null;
    for (const key of keys) {
      const meta = FDV_REPLAY_NODES.find((m) => m.key === key)!;
      const iv = pt.fdvRaw[key] ?? null;
      if (iv === null || !(iv > 0)) continue;
      if (prevIv !== null && Math.abs(iv - prevIv) < 1e-7) continue; // skip flat-clamped repeats
      prevIv = iv;
      const k = meta.z * atm;
      nodes.push({
        k,
        z: meta.z,
        iv,
        normIv: iv / atm,
        w: Math.max(0.02, normPdf(meta.z)),
        delta: meta.delta,
        right: meta.right,
      });
    }
  };
  pushSide(['P40', 'P30', 'P25', 'P20', 'P10']);
  pushSide(['C40', 'C30', 'C25', 'C20', 'C10']);
  nodes.push({
    k: 0,
    z: 0,
    iv: atm,
    normIv: 1,
    w: normPdf(0),
    delta: 0.5,
    right: 'CALL',
  });
  nodes.sort((a, b) => a.k - b.k);

  const nC = nodes.filter((n) => n.z > 0.05).length;
  const nP = nodes.filter((n) => n.z < -0.05).length;
  const minWing = Math.min(nC, nP);
  const callDealer = computeTiltFromSmile(nodes, 'CALL');
  const putDealer = computeTiltFromSmile(nodes, 'PUT');
  const flexD = computeFlexFromSmile(nodes);
  const shearD = computeShearFromSmile(nodes, atm, null, minWing);

  const prev = findImpulseBaselinePoint(history, pt.timeMs);
  const prevC = prev?.flex.callDealer ?? flexD.callFlex ?? 1.0;
  const prevP = prev?.flex.putDealer ?? flexD.putFlex ?? 1.0;
  const impulseCall =
    flexD.callFlex !== null
      ? Math.max(0, flexD.callFlex - prevC) + 0.35 * Math.max(0, flexD.callFlex - 1.0)
      : 0;
  const impulsePut =
    flexD.putFlex !== null
      ? Math.max(0, flexD.putFlex - prevP) + 0.35 * Math.max(0, flexD.putFlex - 1.0)
      : 0;

  return {
    ...pt,
    tilt: {
      callDealer,
      putDealer,
      callPaper: null,
      putPaper: null,
      callRichness: null,
      putRichness: null,
    },
    flex: {
      callDealer: flexD.callFlex,
      putDealer: flexD.putFlex,
      fullDealer: flexD.fullFlex,
      callPaper: null,
      putPaper: null,
      fullPaper: null,
    },
    shear: {
      upsideDealer: shearD.upside,
      downsideDealer: shearD.downside,
      fullDealer: shearD.full,
      upsidePaper: null,
      downsidePaper: null,
      fullPaper: null,
    },
    repricingImpulse: {
      call: Math.round(impulseCall * 1000) / 1000,
      put: Math.round(impulsePut * 1000) / 1000,
      total: Math.round((impulseCall + impulsePut) * 1000) / 1000,
    },
    flexPeak: isCausalPeakPoint(
      buildCausalHistoryValues(history, history.length - 1, (s) => s.flex.fullDealer),
      flexD.fullFlex,
      'flex',
      lastFlexPeakMs,
      pt.timeMs,
    ),
    shearPeak: isCausalPeakPoint(
      buildCausalHistoryValues(history, history.length - 1, (s) => s.shear.fullDealer),
      shearD.full,
      'shear',
      lastShearPeakMs,
      pt.timeMs,
    ),
  };
}

/**
 * Recomputes ATM IV, FDV, Tilt, Flex, Shear, Impulse, and Causal Peaks deterministically
 * from a point's stored `curveSnapshot` using the current robust math pipeline.
 */
export function recomputeSkewbotPointFromCurveSnapshot(
  pt: SkewbotSeriesPoint,
  frontExpiry: string,
  history: readonly SkewbotSeriesPoint[],
  lastFlexPeakMs: number,
  lastShearPeakMs: number,
): SkewbotSeriesPoint {
  if (!pt.curveSnapshot || pt.curveSnapshot.length === 0) return pt;
  const fwd = pt.impliedForward && pt.impliedForward > 0 ? pt.impliedForward : pt.spot;
  const tYears = expiryToYears(frontExpiry, pt.timeMs, 0);
  const effSpot = fwd * Math.exp(-RISK_FREE_RATE * tYears);

  const contracts: EnrichedOptionContract[] = pt.curveSnapshot.map((n) => {
    const right: 'CALL' | 'PUT' = n.r === 'C' ? 'CALL' : 'PUT';
    const isOtm = right === 'CALL' ? n.k >= fwd : n.k <= fwd;
    let bidPrice = 0;
    let askPrice = 0;
    let lastPrice = 0;
    if (n.d !== null && n.d > 0) {
      lastPrice = bsPrice(effSpot, n.k, tYears, n.d, right);
      if (n.b !== null && n.a !== null && n.a > n.b && n.b > 0) {
        bidPrice = Math.max(0.01, bsPrice(effSpot, n.k, tYears, n.b, right));
        askPrice = Math.max(bidPrice + 0.01, bsPrice(effSpot, n.k, tYears, n.a, right));
      } else {
        const mid = Math.max(0.05, lastPrice);
        bidPrice = mid * 0.975;
        askPrice = mid * 1.025;
      }
    }
    const delta = n.d !== null && n.d > 0 ? bsDelta(effSpot, n.k, tYears, n.d, right) : null;
    const gamma = n.d !== null && n.d > 0 ? bsGamma(effSpot, n.k, tYears, n.d) : null;
    const vega = n.d !== null && n.d > 0 ? bsVega(effSpot, n.k, tYears, n.d) : null;
    return {
      code: `${frontExpiry}-${n.k}-${n.r}`,
      expiry: frontExpiry,
      strike: n.k,
      right,
      dteDays: 0,
      tYears,
      lastPrice,
      bidPrice,
      askPrice,
      bidVol: 0,
      askVol: 0,
      volume: 0,
      openInterest: 0,
      futuIv: n.d,
      futuDelta: delta,
      futuGamma: gamma,
      futuVega: vega,
      futuTheta: null,
      updateTimeMs: pt.timeMs,
      dealerIv: n.d,
      bidIv: n.b,
      askIv: n.a,
      paperIv: n.p,
      delta,
      gamma,
      vega,
      isOtm,
    };
  });

  const atmStraddleIv = computeAtmStraddleIv(contracts, fwd);
  if (atmStraddleIv === null || !(atmStraddleIv > 0)) return pt;

  const dealerSmile = buildCleanOtmSmile(contracts, fwd, atmStraddleIv, tYears, (c) => c.dealerIv);
  const minWingD = Math.min(dealerSmile.callCount, dealerSmile.putCount);
  const sviD =
    dealerSmile.nodes.length >= 10 && minWingD >= 5
      ? fitHuberSvi(dealerSmile.nodes, tYears, atmStraddleIv)
      : null;

  const fdvRaw = computeFixedDeltaNodes(contracts, atmStraddleIv, sviD, effSpot, fwd, tYears);
  const windowPts = history.filter((p) => pt.timeMs - p.timeMs <= 30_000);
  const fdvSmoothed = emptyFdvMap();
  for (const k of FDV_KEYS) {
    const vals = windowPts.map((p) => p.fdvRaw[k] ?? null).filter((v): v is number => v !== null);
    if (fdvRaw[k] !== null) vals.push(fdvRaw[k]!);
    fdvSmoothed[k] = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
  }

  const callDealer = computeTiltFromSmile(dealerSmile.nodes, 'CALL');
  const putDealer = computeTiltFromSmile(dealerSmile.nodes, 'PUT');
  const flexD = computeFlexFromSmile(dealerSmile.nodes);
  const shearD = computeShearFromSmile(dealerSmile.nodes, atmStraddleIv, sviD, minWingD);

  let callPaper: number | null = pt.tilt.callPaper;
  let putPaper: number | null = pt.tilt.putPaper;
  let flexP: { callFlex: number | null; putFlex: number | null; fullFlex: number | null } = {
    callFlex: pt.flex.callPaper,
    putFlex: pt.flex.putPaper,
    fullFlex: pt.flex.fullPaper,
  };
  let shearP: { upside: number | null; downside: number | null; full: number | null } = {
    upside: pt.shear.upsidePaper,
    downside: pt.shear.downsidePaper,
    full: pt.shear.fullPaper,
  };
  if (contracts.some((c) => c.paperIv !== null && c.paperIv > 0)) {
    const paperSmile = buildCleanOtmSmile(contracts, fwd, atmStraddleIv, tYears, (c) => c.paperIv);
    const minWingP = Math.min(paperSmile.callCount, paperSmile.putCount);
    const sviP =
      paperSmile.nodes.length >= 10 && minWingP >= 5
        ? fitHuberSvi(paperSmile.nodes, tYears, atmStraddleIv)
        : null;
    callPaper = computeTiltFromSmile(paperSmile.nodes, 'CALL', false);
    putPaper = computeTiltFromSmile(paperSmile.nodes, 'PUT', false);
    flexP = computeFlexFromSmile(paperSmile.nodes, false);
    shearP = computeShearFromSmile(paperSmile.nodes, atmStraddleIv, sviP, minWingP);
  }

  const prev = findImpulseBaselinePoint(history, pt.timeMs);
  const prevC = prev?.flex.callDealer ?? flexD.callFlex ?? 1.0;
  const prevP = prev?.flex.putDealer ?? flexD.putFlex ?? 1.0;
  const impulseCall =
    flexD.callFlex !== null
      ? Math.max(0, flexD.callFlex - prevC) + 0.35 * Math.max(0, flexD.callFlex - 1.0)
      : 0;
  const impulsePut =
    flexD.putFlex !== null
      ? Math.max(0, flexD.putFlex - prevP) + 0.35 * Math.max(0, flexD.putFlex - 1.0)
      : 0;

  return {
    ...pt,
    atmStraddleIv,
    fdvRaw,
    fdvSmoothed,
    tilt: {
      callDealer,
      putDealer,
      callPaper,
      putPaper,
      callRichness: callPaper !== null && callDealer !== null ? callPaper - callDealer : null,
      putRichness: putDealer !== null && putPaper !== null ? putDealer - putPaper : null,
    },
    flex: {
      callDealer: flexD.callFlex,
      putDealer: flexD.putFlex,
      fullDealer: flexD.fullFlex,
      callPaper: flexP.callFlex,
      putPaper: flexP.putFlex,
      fullPaper: flexP.fullFlex,
    },
    shear: {
      upsideDealer: shearD.upside,
      downsideDealer: shearD.downside,
      fullDealer: shearD.full,
      upsidePaper: shearP.upside,
      downsidePaper: shearP.downside,
      fullPaper: shearP.full,
    },
    repricingImpulse: {
      call: Math.round(impulseCall * 1000) / 1000,
      put: Math.round(impulsePut * 1000) / 1000,
      total: Math.round((impulseCall + impulsePut) * 1000) / 1000,
    },
    flexPeak: isCausalPeakPoint(
      buildCausalHistoryValues(history, history.length - 1, (s) => s.flex.fullDealer),
      flexD.fullFlex,
      'flex',
      lastFlexPeakMs,
      pt.timeMs,
    ),
    shearPeak: isCausalPeakPoint(
      buildCausalHistoryValues(history, history.length - 1, (s) => s.shear.fullDealer),
      shearD.full,
      'shear',
      lastShearPeakMs,
      pt.timeMs,
    ),
    ...(pt.termSnapshot?.length === 1
      ? {
          termSnapshot: [{ ...pt.termSnapshot[0]!, deltas: fdvRaw }],
        }
      : {}),
  };
}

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
    vega: null,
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
  const canMergeLiveBackTerms =
    Boolean(liveFrame && liveFrame.frontExpiry === exp && liveFrame.termNodes.some((n) => n.expiry > exp));
  let termNodes: TermExpiryNode[];
  let termMode: string;
  if (termSnapPt?.termSnapshot && termSnapPt.termSnapshot.length > 1) {
    termNodes = termSnapPt.termSnapshot;
    termMode = '历史多期限';
  } else if (termSnapPt?.termSnapshot && termSnapPt.termSnapshot.length === 1) {
    if (canMergeLiveBackTerms && liveFrame) {
      termNodes = [termSnapPt.termSnapshot[0]!, ...liveFrame.termNodes.filter((n) => n.expiry > exp)];
      termMode = '0DTE历史+实时远期';
    } else {
      termNodes = termSnapPt.termSnapshot;
      termMode = '仅0DTE历史';
    }
  } else if (canMergeLiveBackTerms && liveFrame) {
    termNodes = [
      { expiry: exp, dteDays: 0, deltas: pt.fdvRaw },
      ...liveFrame.termNodes.filter((n) => n.expiry > exp),
    ];
    termMode = '0DTE历史+实时远期';
  } else {
    termNodes = [{ expiry: exp, dteDays: 0, deltas: pt.fdvRaw }];
    termMode = '仅0DTE历史';
  }
  termNodes = termNodes
    .map((n) => ({
      ...n,
      dteDays: expiryToDteDays(n.expiry, pt.timeMs, n.dteDays),
    }))
    .sort((a, b) => a.expiry.localeCompare(b.expiry));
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
      curveSpot: curveSnapPt ? curveSnapPt.spot : pt.spot,
      curveTimestampMs: curveSnapPt ? curveSnapPt.timeMs : pt.timeMs,
    },
  };
}

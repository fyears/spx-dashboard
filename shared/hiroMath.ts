/**
 * Strict-Causal HIRO (Hedging Impact of Real-Time Options) Math Engine & Accumulator.
 * Pure Web-Standards module with zero Node/server dependencies — safe in Worker, DO, Node, and Browser.
 */

import {
  RISK_FREE_RATE,
  bsDelta,
  expiryToYears,
  getEtClockSec,
  isInCloseTrimWindow,
  isRthEtTimestamp,
  solveImpliedVol,
  type SkewbotCloseTrimMinutes,
} from './skewbotMath.ts';

export interface ParsedHiroOcc {
  root: string;
  expiry: string;
  right: 'CALL' | 'PUT';
  strike: number;
}

const OCC_CONTRACT_RE = /^(?:O:)?([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/;

/** Parses an OCC option symbol (with or without `O:` prefix) into root, YYYY-MM-DD expiry, right, and strike. */
export function parseHiroOccContract(raw: string | null | undefined): ParsedHiroOcc | null {
  const clean = (raw ?? '').trim().toUpperCase();
  if (!clean) return null;
  const m = OCC_CONTRACT_RE.exec(clean);
  if (!m) return null;
  const root = m[1]!;
  const yy = Number(m[2]!);
  const mm = Number(m[3]!);
  const dd = Number(m[4]!);
  const rightChar = m[5]!;
  const strikeMilli = Number(m[6]!);
  if (!Number.isFinite(yy) || mm < 1 || mm > 12 || dd < 1 || dd > 31 || !(strikeMilli > 0)) {
    return null;
  }
  const expiry = `20${String(yy).padStart(2, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
  return {
    root,
    expiry,
    right: rightChar === 'C' ? 'CALL' : 'PUT',
    strike: strikeMilli / 1000,
  };
}

export interface HiroNbboSample {
  bid: number;
  ask: number;
  mid?: number;
}

export type HiroNbboLookup = (occNoPrefix: string, eventTsMs: number) => HiroNbboSample | null;

export interface HiroSeriesPoint {
  timeMs: number;
  eventTimeMs: number;
  spot: number;
  impliedForward: number | null;
  atmIv: number | null;
  netGexUsd: number | null;
  hiroAll: number;
  hiroAllCall: number;
  hiroAllPut: number;
  hiro0dte: number;
  hiro0dteCall: number;
  hiro0dtePut: number;
  hiroRest: number;
  hiroRestCall: number;
  hiroRestPut: number;
  d1mAll: number;
  d5mAll: number;
  d15mAll: number;
  d5m0dte: number;
  cumContractsAll: number;
  cumContracts0dte: number;
  cumTradesAll: number;
  cumPackageContracts: number;
  cumPackagePremiumUsd: number;
  cumSingleLegPremiumUsd: number;
  cumSweepHiroUsd: number;
  nbboFallbackCount: number;
}

export interface HiroDirectionInput {
  side?: string | null;
  avgFillUsd?: number | null;
  bidUsd?: number | null;
  askUsd?: number | null;
  prevFillUsd?: number | null;
}

/**
 * Infers continuous customer aggressive trade direction in [-1, +1] (+1 = customer buys at ask,
 * -1 = customer sells at bid) using Quote Rule continuous interpolation and causal Lee-Ready mid tick rule.
 */
export function inferCustomerTradeDirection(input: HiroDirectionInput): number {
  const side = String(input.side ?? '').trim().toLowerCase();
  if (side === 'above_ask') return 1;
  if (side === 'below_bid') return -1;

  const fill = typeof input.avgFillUsd === 'number' && Number.isFinite(input.avgFillUsd) ? input.avgFillUsd : 0;
  const bid = typeof input.bidUsd === 'number' && Number.isFinite(input.bidUsd) ? input.bidUsd : 0;
  const ask = typeof input.askUsd === 'number' && Number.isFinite(input.askUsd) ? input.askUsd : 0;
  const prev = typeof input.prevFillUsd === 'number' && Number.isFinite(input.prevFillUsd) ? input.prevFillUsd : 0;

  if (bid > 0 && ask > bid && fill > 0) {
    const mid = 0.5 * (bid + ask);
    const halfSpread = 0.5 * (ask - bid);
    const raw = Math.max(-1, Math.min(1, (fill - mid) / halfSpread));
    if (Math.abs(raw) >= 0.05) {
      return raw;
    }
    if (prev > 0) {
      if (fill > prev) return 0.5;
      if (fill < prev) return -0.5;
    }
    return 0;
  }

  if (side === 'at_ask') return 1;
  if (side === 'at_bid') return -1;
  if (side === 'above_mid') return 0.5;
  if (side === 'below_mid') return -0.5;
  if (side === 'mid' && fill > 0 && prev > 0) {
    if (fill > prev) return 0.5;
    if (fill < prev) return -0.5;
  }
  return 0;
}

const MIN_VALID_IV = 0.03;
const MAX_VALID_IV = 2.5;
const DEFAULT_FALLBACK_IV = 0.16;

function normalizeVolInput(raw: unknown): number | null {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  // Upstream Yehangshe flow `min_iv_pct`/`max_iv_pct` is decimal IV (e.g. 0.18); reject degenerate spikes like 11.34.
  return num >= MIN_VALID_IV && num <= MAX_VALID_IV ? num : null;
}

export interface HiroIngestContext {
  spot: number;
  impliedForward?: number | null;
  atmIv?: number | null;
  eventTsMs: number;
  nbboLookup?: HiroNbboLookup;
}

interface HiroFlowDeltaContribution {
  contractKey: string;
  right: 'CALL' | 'PUT';
  is0dte: boolean;
  hiroUsd: number;
  contracts: number;
  premiumUsd: number;
  sweepHiroUsd: number;
  usedNbboFallback: boolean;
  printCount: number;
  eventTsMs: number;
}

interface HiroSnapshotSummary {
  tsMs: number;
  hiroAll: number;
  hiro0dte: number;
}

const AGG_DEDUPE_TTL_MS = 5 * 60_000;
const AGG_DEDUPE_MAX_ENTRIES = 25_000;
const RING_RETENTION_MS = 20 * 60_000;

/**
 * Resolves option implied volatility with strict clamping against degenerate deep-ITM spikes,
 * falling back to BS IV inversion from NBBO/fill price and finally session ATM IV.
 */
export function resolveTradeVolatility(opts: {
  minIvPct?: unknown;
  maxIvPct?: unknown;
  fillPrice: number;
  bid: number;
  ask: number;
  effSpot: number;
  strike: number;
  tYears: number;
  right: 'CALL' | 'PUT';
  atmIv?: number | null;
}): number {
  const ivMin = normalizeVolInput(opts.minIvPct);
  const ivMax = normalizeVolInput(opts.maxIvPct);
  if (ivMin !== null && ivMax !== null) return 0.5 * (ivMin + ivMax);
  if (ivMin !== null) return ivMin;
  if (ivMax !== null) return ivMax;

  const targetPrice =
    opts.bid > 0 && opts.ask > opts.bid ? 0.5 * (opts.bid + opts.ask) : opts.fillPrice;
  if (targetPrice > 0 && opts.effSpot > 0 && opts.strike > 0 && opts.tYears > 0) {
    const solved = solveImpliedVol(targetPrice, opts.effSpot, opts.strike, opts.tYears, opts.right, RISK_FREE_RATE);
    if (solved !== null && solved >= MIN_VALID_IV && solved <= MAX_VALID_IV) {
      return solved;
    }
  }

  const atm = typeof opts.atmIv === 'number' && Number.isFinite(opts.atmIv) ? opts.atmIv : null;
  if (atm !== null && atm >= 0.05 && atm <= 1.5) return atm;
  return DEFAULT_FALLBACK_IV;
}

/**
 * Computes Black-Scholes signed Delta with deep-moneyness guard (> 4 sigma asymptote).
 */
export function computeSafeOptionDelta(opts: {
  effSpot: number;
  strike: number;
  tYears: number;
  vol: number;
  right: 'CALL' | 'PUT';
}): number {
  const { effSpot, strike, tYears, vol, right } = opts;
  if (!(effSpot > 0) || !(strike > 0) || !(tYears > 0) || !(vol > 0)) return 0;
  const sigmaRootT = vol * Math.sqrt(tYears);
  const logMoneyness = Math.abs(Math.log(effSpot / strike));
  if (logMoneyness > 4 * sigmaRootT) {
    if (right === 'CALL') return effSpot > strike ? 1 : 0;
    return effSpot < strike ? -1 : 0;
  }
  return bsDelta(effSpot, strike, tYears, vol, right, RISK_FREE_RATE);
}

/**
 * Stateful strict-causal daily HIRO accumulator for one underlying ticker & ET session date.
 */
export class HiroAccumulator {
  readonly ticker: string;
  readonly sessionDate: string;

  private hiroAll = 0;
  private hiroAllCall = 0;
  private hiroAllPut = 0;
  private hiro0dte = 0;
  private hiro0dteCall = 0;
  private hiro0dtePut = 0;
  private hiroRest = 0;
  private hiroRestCall = 0;
  private hiroRestPut = 0;

  private cumContractsAll = 0;
  private cumContracts0dte = 0;
  private cumTradesAll = 0;
  private cumPackageContracts = 0;
  private cumPackagePremiumUsd = 0;
  private cumSingleLegPremiumUsd = 0;
  private cumSweepHiroUsd = 0;
  private nbboFallbackCount = 0;

  private lastEventTimeMs = 0;
  private readonly lastFillByContract = new Map<string, number>();
  private readonly seenByAggId = new Map<string, HiroFlowDeltaContribution>();
  private readonly seenPackageAggIds = new Map<string, { contracts: number; premiumUsd: number; tsMs: number }>();
  private readonly historyRing: HiroSnapshotSummary[] = [];

  constructor(ticker: string, sessionDate: string) {
    this.ticker = ticker.toUpperCase();
    this.sessionDate = sessionDate;
  }

  hasEvents(): boolean {
    return this.cumTradesAll > 0 || this.cumPackageContracts > 0 || this.hiroAll !== 0;
  }

  /** Restores cumulative counters from a persisted point (used after DO restart). */
  hydrateFromPoint(pt: HiroSeriesPoint): void {
    this.hiroAll = Number(pt.hiroAll) || 0;
    this.hiroAllCall = Number(pt.hiroAllCall) || 0;
    this.hiroAllPut = Number(pt.hiroAllPut) || 0;
    this.hiro0dte = Number(pt.hiro0dte) || 0;
    this.hiro0dteCall = Number(pt.hiro0dteCall) || 0;
    this.hiro0dtePut = Number(pt.hiro0dtePut) || 0;
    this.hiroRest = Number(pt.hiroRest) || 0;
    this.hiroRestCall = Number(pt.hiroRestCall) || 0;
    this.hiroRestPut = Number(pt.hiroRestPut) || 0;
    this.cumContractsAll = Number(pt.cumContractsAll) || 0;
    this.cumContracts0dte = Number(pt.cumContracts0dte) || 0;
    this.cumTradesAll = Number(pt.cumTradesAll) || 0;
    this.cumPackageContracts = Number(pt.cumPackageContracts) || 0;
    this.cumPackagePremiumUsd = Number(pt.cumPackagePremiumUsd) || 0;
    this.cumSingleLegPremiumUsd = Number(pt.cumSingleLegPremiumUsd) || 0;
    this.cumSweepHiroUsd = Number(pt.cumSweepHiroUsd) || 0;
    this.nbboFallbackCount = Number(pt.nbboFallbackCount) || 0;
    this.lastEventTimeMs = Number(pt.eventTimeMs || pt.timeMs) || 0;
    this.historyRing.push({
      tsMs: pt.timeMs,
      hiroAll: this.hiroAll,
      hiro0dte: this.hiro0dte,
    });
  }

  private pruneDedupeCaches(nowMs: number): void {
    const cutoff = nowMs - AGG_DEDUPE_TTL_MS;
    if (this.seenByAggId.size > 0) {
      for (const [id, entry] of this.seenByAggId.entries()) {
        if (entry.eventTsMs < cutoff || this.seenByAggId.size > AGG_DEDUPE_MAX_ENTRIES) {
          this.seenByAggId.delete(id);
        } else {
          break;
        }
      }
    }
    if (this.seenPackageAggIds.size > 0) {
      for (const [id, entry] of this.seenPackageAggIds.entries()) {
        if (entry.tsMs < cutoff || this.seenPackageAggIds.size > AGG_DEDUPE_MAX_ENTRIES) {
          this.seenPackageAggIds.delete(id);
        } else {
          break;
        }
      }
    }
  }

  /**
   * Ingests one raw Yehangshe `flow_v3` order or package row (strictly causal at `ctx.eventTsMs`).
   */
  ingestFlowRow(row: Record<string, unknown>, ctx: HiroIngestContext): boolean {
    if (!(ctx.spot > 0) || !Number.isFinite(ctx.spot)) return false;
    const prem = Number(row.premium_usd ?? 0);
    if (!Number.isFinite(prem) || prem <= 0) return false;

    const eventTsMs = Number.isFinite(ctx.eventTsMs) ? ctx.eventTsMs : Date.now();
    const rawAggId = typeof row.aggregate_id === 'string' ? row.aggregate_id.trim() : '';
    const aggId = rawAggId.length > 0 ? rawAggId : null;
    const contracts = Math.max(0, Number(row.contracts ?? 0) || 0);
    const printCountRaw = Number(row.print_count ?? 0);
    const printCount = Number.isFinite(printCountRaw) && printCountRaw > 0 ? Math.floor(printCountRaw) : 0;

    const kindLower = String(row.kind ?? '').trim().toLowerCase();
    const stratLower = String(row.strategy ?? '').trim().toLowerCase();
    const isPackage =
      kindLower === 'package' ||
      Number(row.leg_count ?? 0) > 1 ||
      (stratLower !== '' && stratLower !== 'single') ||
      Boolean(row.contains_stock_leg);

    if (isPackage) {
      if (aggId) {
        const prevPkg = this.seenPackageAggIds.get(aggId);
        if (prevPkg) {
          this.cumPackageContracts = Math.max(0, this.cumPackageContracts - prevPkg.contracts);
          this.cumPackagePremiumUsd = Math.max(0, this.cumPackagePremiumUsd - prevPkg.premiumUsd);
          this.seenPackageAggIds.delete(aggId);
        }
        this.seenPackageAggIds.set(aggId, { contracts, premiumUsd: prem, tsMs: eventTsMs });
      }
      this.cumPackageContracts += contracts;
      this.cumPackagePremiumUsd += prem;
      this.pruneDedupeCaches(eventTsMs);
      return false;
    }

    if (!(contracts > 0)) return false;

    const contractSym = String(row.contract_symbol ?? '').trim().toUpperCase();
    const occParsed = contractSym ? parseHiroOccContract(contractSym) : null;
    const occNoPrefix = contractSym.startsWith('O:') ? contractSym.slice(2) : contractSym;

    const rightRaw = String(row.right ?? '').trim().toUpperCase();
    const right: 'CALL' | 'PUT' | null =
      rightRaw === 'C' || rightRaw === 'CALL'
        ? 'CALL'
        : rightRaw === 'P' || rightRaw === 'PUT'
          ? 'PUT'
          : occParsed?.right ?? null;
    if (!right) return false;

    let strike = Number(row.max_strike_usd ?? row.min_strike_usd ?? 0);
    if (!(strike > 0) && occParsed) strike = occParsed.strike;
    if (!Number.isFinite(strike) || strike <= 0) return false;

    const rawExp = String(row.expiration ?? '').trim();
    const explicitExp = /^\d{4}-\d{2}-\d{2}$/.test(rawExp) ? rawExp : occParsed?.expiry ?? '';
    const hasExplicitExpiry = /^\d{4}-\d{2}-\d{2}$/.test(explicitExp);
    const expiration = explicitExp || this.sessionDate;
    const rawDte = row.max_dte ?? row.min_dte;
    const hasNumericDte =
      rawDte !== null && rawDte !== undefined && rawDte !== '' && Number.isFinite(Number(rawDte));
    const is0dte = hasExplicitExpiry
      ? expiration === this.sessionDate
      : hasNumericDte && Number(rawDte) === 0;

    let bid = Number(row.nbbo_bid_usd ?? 0);
    let ask = Number(row.nbbo_ask_usd ?? 0);
    let usedNbboFallback = false;
    if (!(bid > 0 && ask > bid) && ctx.nbboLookup && occNoPrefix) {
      const fb = ctx.nbboLookup(occNoPrefix, eventTsMs);
      if (fb && fb.bid > 0 && fb.ask > fb.bid) {
        bid = fb.bid;
        ask = fb.ask;
        usedNbboFallback = true;
      }
    }

    const avgFillRaw = Number(row.avg_fill_usd ?? row.last_fill_usd ?? 0);
    const fillPrice =
      Number.isFinite(avgFillRaw) && avgFillRaw > 0
        ? avgFillRaw
        : prem / (contracts * 100);

    const contractKey = occNoPrefix || `${expiration}_${strike}_${right}`;
    const prevFillUsd = this.lastFillByContract.get(contractKey) ?? 0;

    const dir = inferCustomerTradeDirection({
      side: typeof row.side === 'string' ? row.side : null,
      avgFillUsd: fillPrice,
      bidUsd: bid,
      askUsd: ask,
      prevFillUsd,
    });

    if (fillPrice > 0) {
      this.lastFillByContract.set(contractKey, fillPrice);
    }

    const dteHint = hasNumericDte ? Number(rawDte) : is0dte ? 0 : 7;
    const tYears = expiryToYears(expiration, eventTsMs, dteHint);
    const fwd = ctx.impliedForward;
    const effSpot =
      typeof fwd === 'number' &&
      Number.isFinite(fwd) &&
      fwd > 0 &&
      Math.abs(fwd - ctx.spot) / ctx.spot <= 0.015
        ? fwd * Math.exp(-RISK_FREE_RATE * tYears)
        : ctx.spot;

    const vol = resolveTradeVolatility({
      minIvPct: row.min_iv_pct,
      maxIvPct: row.max_iv_pct,
      fillPrice,
      bid,
      ask,
      effSpot,
      strike,
      tYears,
      right,
      atmIv: ctx.atmIv,
    });

    const delta = computeSafeOptionDelta({ effSpot, strike, tYears, vol, right });
    const hiroUsd = dir * delta * contracts * 100 * ctx.spot;
    const sweepHiroUsd = row.has_sweep ? hiroUsd : 0;

    // Handle cumulative replacement snapshots for the same aggregate_id without double counting
    if (aggId) {
      const prev = this.seenByAggId.get(aggId);
      if (prev) {
        if (
          (printCount > 0 && prev.printCount > 0 && printCount < prev.printCount) ||
          (printCount === prev.printCount && contracts < prev.contracts)
        ) {
          return false;
        }
        this.applyContributionDirect(prev, -1);
        this.seenByAggId.delete(aggId);
      } else {
        this.cumTradesAll += 1;
      }
    } else {
      this.cumTradesAll += 1;
    }

    const contrib: HiroFlowDeltaContribution = {
      contractKey,
      right,
      is0dte,
      hiroUsd,
      contracts,
      premiumUsd: prem,
      sweepHiroUsd,
      usedNbboFallback,
      printCount,
      eventTsMs,
    };

    this.applyContributionDirect(contrib, 1);
    if (aggId) {
      this.seenByAggId.set(aggId, contrib);
    }
    if (eventTsMs > this.lastEventTimeMs) {
      this.lastEventTimeMs = eventTsMs;
    }
    this.pruneDedupeCaches(eventTsMs);
    return true;
  }

  private applyContributionDirect(c: HiroFlowDeltaContribution, mult: 1 | -1): void {
    this.hiroAll += mult * c.hiroUsd;
    if (c.right === 'CALL') {
      this.hiroAllCall += mult * c.hiroUsd;
    } else {
      this.hiroAllPut += mult * c.hiroUsd;
    }
    if (c.is0dte) {
      this.hiro0dte += mult * c.hiroUsd;
      if (c.right === 'CALL') {
        this.hiro0dteCall += mult * c.hiroUsd;
      } else {
        this.hiro0dtePut += mult * c.hiroUsd;
      }
    } else {
      this.hiroRest += mult * c.hiroUsd;
      if (c.right === 'CALL') {
        this.hiroRestCall += mult * c.hiroUsd;
      } else {
        this.hiroRestPut += mult * c.hiroUsd;
      }
    }
    this.cumContractsAll = Math.max(0, this.cumContractsAll + mult * c.contracts);
    if (c.is0dte) {
      this.cumContracts0dte = Math.max(0, this.cumContracts0dte + mult * c.contracts);
    }
    this.cumSingleLegPremiumUsd = Math.max(0, this.cumSingleLegPremiumUsd + mult * c.premiumUsd);
    this.cumSweepHiroUsd += mult * c.sweepHiroUsd;
    if (c.usedNbboFallback && mult === 1) {
      this.nbboFallbackCount += 1;
    }
  }

  private lookupBaseline(targetTsMs: number): HiroSnapshotSummary | null {
    if (this.historyRing.length === 0) return null;
    let best: HiroSnapshotSummary | null = null;
    for (let i = this.historyRing.length - 1; i >= 0; i--) {
      const item = this.historyRing[i]!;
      if (item.tsMs <= targetTsMs) {
        best = item;
        break;
      }
    }
    return best ?? this.historyRing[0]!;
  }

  /**
   * Emits a causal snapshot at `nowMs` and updates rolling 1m / 5m / 15m deltas.
   */
  snapshot(
    nowMs: number,
    ctx: {
      spot: number;
      impliedForward?: number | null;
      atmIv?: number | null;
      netGexUsd?: number | null;
      eventTimeMs?: number | null;
    },
  ): HiroSeriesPoint {
    const b1 = this.lookupBaseline(nowMs - 60_000);
    const b5 = this.lookupBaseline(nowMs - 300_000);
    const b15 = this.lookupBaseline(nowMs - 900_000);

    const d1mAll = b1 && nowMs - b1.tsMs >= 20_000 ? this.hiroAll - b1.hiroAll : 0;
    const d5mAll = b5 && nowMs - b5.tsMs >= 60_000 ? this.hiroAll - b5.hiroAll : 0;
    const d15mAll = b15 && nowMs - b15.tsMs >= 180_000 ? this.hiroAll - b15.hiroAll : 0;
    const d5m0dte = b5 && nowMs - b5.tsMs >= 60_000 ? this.hiro0dte - b5.hiro0dte : 0;

    this.historyRing.push({ tsMs: nowMs, hiroAll: this.hiroAll, hiro0dte: this.hiro0dte });
    const ringCutoff = nowMs - RING_RETENTION_MS;
    while (this.historyRing.length > 0 && this.historyRing[0]!.tsMs < ringCutoff) {
      this.historyRing.shift();
    }

    return {
      timeMs: nowMs,
      eventTimeMs:
        typeof ctx.eventTimeMs === 'number' && Number.isFinite(ctx.eventTimeMs) && ctx.eventTimeMs > 0
          ? ctx.eventTimeMs
          : this.lastEventTimeMs || nowMs,
      spot: ctx.spot,
      impliedForward:
        typeof ctx.impliedForward === 'number' && Number.isFinite(ctx.impliedForward)
          ? ctx.impliedForward
          : null,
      atmIv: typeof ctx.atmIv === 'number' && Number.isFinite(ctx.atmIv) ? ctx.atmIv : null,
      netGexUsd:
        typeof ctx.netGexUsd === 'number' && Number.isFinite(ctx.netGexUsd) ? ctx.netGexUsd : null,
      hiroAll: this.hiroAll,
      hiroAllCall: this.hiroAllCall,
      hiroAllPut: this.hiroAllPut,
      hiro0dte: this.hiro0dte,
      hiro0dteCall: this.hiro0dteCall,
      hiro0dtePut: this.hiro0dtePut,
      hiroRest: this.hiroRest,
      hiroRestCall: this.hiroRestCall,
      hiroRestPut: this.hiroRestPut,
      d1mAll,
      d5mAll,
      d15mAll,
      d5m0dte,
      cumContractsAll: this.cumContractsAll,
      cumContracts0dte: this.cumContracts0dte,
      cumTradesAll: this.cumTradesAll,
      cumPackageContracts: this.cumPackageContracts,
      cumPackagePremiumUsd: this.cumPackagePremiumUsd,
      cumSingleLegPremiumUsd: this.cumSingleLegPremiumUsd,
      cumSweepHiroUsd: this.cumSweepHiroUsd,
      nbboFallbackCount: this.nbboFallbackCount,
    };
  }
}

const SPX_FLOW_OPEN_SEC = 9 * 3600 + 30 * 60;
const SPX_FLOW_CLOSE_RTH_SEC = 16 * 3600;
const SPX_FLOW_CLOSE_CURB_SEC = 17 * 3600;

/**
 * Returns true when `ms` falls within SPX options flow trading hours (`09:30:00–17:00:00 ET`, Mon–Fri),
 * spanning RTH (`09:30–16:00 ET`) and Cboe Curb (`16:00–17:00 ET`).
 */
export function isSpxFlowSessionEtTimestamp(ms: number): boolean {
  const { isWeekday, secOfDay } = getEtClockSec(ms);
  return isWeekday && secOfDay >= SPX_FLOW_OPEN_SEC && secOfDay <= SPX_FLOW_CLOSE_CURB_SEC;
}

/**
 * Filters a HIRO series to RTH (`09:30–16:00 ET`, default) or RTH + Cboe Curb (`09:30–17:00 ET` when
 * `opts.includeCurb` is true and `closeTrimMinutes === 0`), and optionally trims trailing minutes before close.
 */
export function filterHiroDisplaySeries<T extends { timeMs: number }>(
  series: readonly T[],
  closeTrimMinutes: SkewbotCloseTrimMinutes,
  opts?: { includeCurb?: boolean },
): T[] {
  const includeCurb = Boolean(opts?.includeCurb) && closeTrimMinutes === 0;
  const maxSec = includeCurb ? SPX_FLOW_CLOSE_CURB_SEC : SPX_FLOW_CLOSE_RTH_SEC;
  const out: T[] = [];
  for (const pt of series) {
    if (!includeCurb && !isRthEtTimestamp(pt.timeMs)) continue;
    const { isWeekday, secOfDay } = getEtClockSec(pt.timeMs);
    if (!isWeekday || secOfDay < SPX_FLOW_OPEN_SEC || secOfDay > maxSec) continue;
    if (isInCloseTrimWindow(pt.timeMs, closeTrimMinutes)) continue;
    out.push(pt);
  }
  return out;
}

export interface CausalHiroSignalPoint {
  timeMs: number;
  z5m: number | null;
  upper2SigmaUsd: number | null;
  lower2SigmaUsd: number | null;
  surgeDirection: 'BULL' | 'BEAR' | null;
  divergence: 'BULL_DIV' | 'BEAR_DIV' | null;
}

const CAUSAL_Z_WINDOW_MS = 30 * 60_000;
const CAUSAL_DIV_WINDOW_MS = 15 * 60_000;
const CAUSAL_COOLDOWN_MS = 5 * 60_000;

/**
 * Computes strictly causal 30m +/-2 sigma velocity bands (`d5mAll`) and 15m Price-vs-HIRO divergence markers.
 * Never looks ahead (`j < i` only).
 */
export function computeCausalHiroSignals(points: readonly HiroSeriesPoint[]): CausalHiroSignalPoint[] {
  const out: CausalHiroSignalPoint[] = [];
  let winStart = 0;
  let divStart = 0;
  let lastDivMs = -Infinity;

  for (let i = 0; i < points.length; i++) {
    const cur = points[i]!;
    while (winStart < i && cur.timeMs - points[winStart]!.timeMs > CAUSAL_Z_WINDOW_MS) {
      winStart += 1;
    }
    while (divStart < i && cur.timeMs - points[divStart]!.timeMs > CAUSAL_DIV_WINDOW_MS) {
      divStart += 1;
    }

    const sampleCount = i - winStart;
    let z5m: number | null = null;
    let upper2SigmaUsd: number | null = null;
    let lower2SigmaUsd: number | null = null;
    let surgeDirection: 'BULL' | 'BEAR' | null = null;

    if (sampleCount >= 15) {
      let sum = 0;
      for (let j = winStart; j < i; j++) {
        sum += points[j]!.d5mAll;
      }
      const mean = sum / sampleCount;
      let varSum = 0;
      for (let j = winStart; j < i; j++) {
        const diff = points[j]!.d5mAll - mean;
        varSum += diff * diff;
      }
      const std = Math.sqrt(varSum / sampleCount);
      if (std > 1e-3) {
        z5m = (cur.d5mAll - mean) / std;
        upper2SigmaUsd = mean + 2 * std;
        lower2SigmaUsd = mean - 2 * std;
        if (z5m >= 2.0) surgeDirection = 'BULL';
        else if (z5m <= -2.0) surgeDirection = 'BEAR';
      }
    }

    let divergence: 'BULL_DIV' | 'BEAR_DIV' | null = null;
    const base = points[divStart];
    if (base && cur.timeMs - base.timeMs >= 300_000 && cur.timeMs - lastDivMs >= CAUSAL_COOLDOWN_MS) {
      const spotDelta = cur.spot - base.spot;
      if (spotDelta >= 4 && cur.d15mAll < 0 && cur.d5mAll < 0) {
        divergence = 'BEAR_DIV';
        lastDivMs = cur.timeMs;
      } else if (spotDelta <= -4 && cur.d15mAll > 0 && cur.d5mAll > 0) {
        divergence = 'BULL_DIV';
        lastDivMs = cur.timeMs;
      }
    }

    out.push({
      timeMs: cur.timeMs,
      z5m,
      upper2SigmaUsd,
      lower2SigmaUsd,
      surgeDirection,
      divergence,
    });
  }

  return out;
}

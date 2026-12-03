/**
 * Flow Pulse shared types (causal four-gate signal engine + event tracker).
 * Read-only observation only — no trading or execution types.
 */

export type FlowDirection = 'C' | 'P';

export type FlowPulseState =
  | 'WARMING'
  | 'NEUTRAL'
  | 'TREND_WATCH'
  | 'TREND_IGNITION'
  | 'REVERSAL_WATCH'
  | 'REVERSAL_CONFIRMED';

export type ResonanceTier = 'REV_MICRO_CONFIRMED' | 'STANDARD' | 'CAUTION_CONFLICT';

export interface FlowStrikeRecord {
  /** Strike price in underlying index points (e.g., 6050 for SPX) */
  strike: number;
  /** Option right: 'C' or 'P' */
  right: FlowDirection;
  /** Contract identifier (optional; defaults to `${strike}_${right}` for rotation filtering) */
  contractId?: string;
  /** Cumulative ask-side (aggressive buy) notional USD in the day/session up to this frame */
  cumBuyUsd: number;
  /** Cumulative bid-side (aggressive sell) notional USD in the day/session up to this frame */
  cumSellUsd: number;
  /** Cumulative ask-side contracts */
  cumBuyVol: number;
  /** Cumulative bid-side contracts */
  cumSellVol: number;
  /** True if aggressive ask sweep occurred at this strike in this snapshot/tick */
  askSweep?: boolean;
  /** True if aggressive bid sweep occurred at this strike in this snapshot/tick */
  bidSweep?: boolean;
  /** Optional cumulative GEX at this strike (for fallback top-3 GEX node lookup) */
  gexUsd?: number | null;
}

export interface FlowGeneration {
  /** Frame timestamp in epoch milliseconds (monotonically non-decreasing) */
  tsMs: number;
  /** Underlying spot price */
  spot: number;
  /** Optional previous session close price to detect opening first-frame prevClose contamination */
  prevClose?: number | null;
  /** Explicit flag indicating opening first-frame spot is contaminated by prevClose */
  isPrevCloseContaminated?: boolean;
  /** Per-strike cumulative (or delta-capable) flow snapshot at tsMs */
  strikes: readonly FlowStrikeRecord[];
}

export interface FlowMicrostructurePivot {
  tsMs: number;
  direction: FlowDirection;
  verified: boolean;
  label?: string;
}

export interface FlowMicrostructureContext {
  /** Verified or active microstructure pivot signals (Liq/Flex) */
  pivots?: readonly FlowMicrostructurePivot[];
  /** True when Flex crowding aligns with the signal direction (used in tail-session caution check) */
  flexCrowdedDirection?: FlowDirection | null;
}

export interface FlowPulseAnalytics {
  /** True for real trade-level / OPRA active side; false for sampled snapshot feeds (e.g. IBKR) */
  fullTapeActive?: boolean;
  /** Current net GEX in USD (< 0 indicates short/negative gamma) */
  netGexUsd?: number | null;
  /** Explicit short gamma override; if omitted, derived from netGexUsd < 0 */
  shortGamma?: boolean;
  /** Top-3 GEX node strikes (and optional walls) for proximity checks */
  topGexNodes?: readonly number[];
  callWallStrike?: number | null;
  putWallStrike?: number | null;
  /** Optional override for ET minutes since midnight (0..1439) for deterministic tests */
  etMinutesOfDay?: number;
  /** Optional override for minutes remaining until 16:00 ET close */
  minutesToClose?: number;
  /** Optional anchor spot override (otherwise derived causally from sanitized window generations) */
  anchorSpot?: number;
  /** Optional Liq/Flex microstructure context for Branch C resonance tiering */
  microstructure?: FlowMicrostructureContext;
}

export interface FlowGateScores {
  g1Call: number;
  g1Put: number;
  g2Call: number;
  g2Put: number;
  g3Call: number;
  g3Put: number;
  g4Call: number;
  g4Put: number;
}

export interface FlowBidTelemetry {
  d3CallBuyUsd: number;
  d3CallSellUsd: number;
  d3PutBuyUsd: number;
  d3PutSellUsd: number;
  callBidSweepStrikes: number;
  putBidSweepStrikes: number;
  bearBidAskConfirm: boolean;
  bullBidSafe: boolean;
}

export interface FlowOtmTelemetry {
  midCallDeltaUsd: number;
  midPutDeltaUsd: number;
  farCallDeltaUsd: number;
  farPutDeltaUsd: number;
  midCallMult: number;
  midPutMult: number;
  farCallMult: number;
  farPutMult: number;
  rallyOtmConfirm: boolean;
  selloffNegGex: boolean;
  bottomMidOtmAccum: boolean;
  putPanicWarning: boolean;
  skippedNewContractCount: number;
}

export interface FlowPulseResult {
  tsMs: number;
  state: FlowPulseState;
  direction: FlowDirection | null;
  scoreCall: number;
  scorePut: number;
  leadScore: number;
  margin: number;
  alignedGates: number;
  gates: FlowGateScores;
  resonanceTier: ResonanceTier | null;
  reasons: string[];

  // Diagnostic metrics
  spot: number;
  anchorSpot: number;
  spotMoveWindow: number;
  bouncePts: number;
  fastNet60sUsd: number;
  fastRatio: number;
  volAccel: number;
  ratio5m: number;
  signedRatioDelta3m: number;
  bandImb10m: number;
  callSweeps: number;
  putSweeps: number;
  shortGamma: boolean;
  tailSession: boolean;
  fullTapeActive: boolean;
  counterTrend: boolean;
  trendAligned: boolean;
  inflecting: boolean;
  freshReversal: boolean;
  fastPivotReversal: boolean;
  nearTopGexNode: boolean;
  bidTelemetry: FlowBidTelemetry;
  otmTelemetry: FlowOtmTelemetry;
  calibrationNote: string;
}

export interface FlowPulseEvent {
  id: string;
  bucketId: number;
  tsMs: number;
  timeSec: number;
  state: 'TREND_IGNITION' | 'REVERSAL_CONFIRMED';
  direction: FlowDirection;
  leadScore: number;
  margin: number;
  spot: number;
  resonanceTier: ResonanceTier;
  gates: FlowGateScores;
  reasons: string[];
  fastPivotReversal: boolean;
  otmFlags: string[];
}

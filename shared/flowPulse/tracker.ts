import { FLOW_PULSE_CALIBRATION } from './constants.ts';
import type { FlowPulseEvent, FlowPulseResult } from './types.ts';

function collectOtmFlags(res: FlowPulseResult): string[] {
  const flags: string[] = [];
  if (res.otmTelemetry.rallyOtmConfirm) flags.push('rally_otm_confirm');
  if (res.otmTelemetry.selloffNegGex) flags.push('selloff_neg_gex');
  if (res.otmTelemetry.bottomMidOtmAccum) flags.push('bottom_mid_otm_accum');
  if (res.otmTelemetry.putPanicWarning) flags.push('put_panic_warning');
  return flags;
}

/**
 * 后端/前端通用因果脉冲事件追踪器：
 * 对 TREND_IGNITION 与 REVERSAL_CONFIRMED 按 5 分钟分桶 (PULSE_BUCKET_MS = 300_000) + (state, direction) 去重，
 * 维护最近 50 条日志与 400 条图表标记。只读观察，不接交易接口。
 */
export class FlowEventTracker {
  private readonly bucketMs: number;
  private readonly maxLogs: number;
  private readonly maxMarkers: number;
  private readonly seenKeys = new Set<string>();
  private logs: FlowPulseEvent[] = [];
  private markers: FlowPulseEvent[] = [];
  private latestResult: FlowPulseResult | null = null;

  constructor(options?: { bucketMs?: number; maxLogs?: number; maxMarkers?: number }) {
    this.bucketMs = options?.bucketMs ?? FLOW_PULSE_CALIBRATION.PULSE_BUCKET_MS;
    this.maxLogs = options?.maxLogs ?? FLOW_PULSE_CALIBRATION.MAX_EVENT_LOGS;
    this.maxMarkers = options?.maxMarkers ?? FLOW_PULSE_CALIBRATION.MAX_CHART_MARKERS;
  }

  ingest(result: FlowPulseResult): FlowPulseEvent | null {
    this.latestResult = result;
    if (
      (result.state !== 'TREND_IGNITION' && result.state !== 'REVERSAL_CONFIRMED') ||
      result.direction === null
    ) {
      return null;
    }

    const bucketId = Math.floor(result.tsMs / this.bucketMs);
    const dedupKey = `${bucketId}:${result.state}:${result.direction}`;
    if (this.seenKeys.has(dedupKey)) {
      return null;
    }
    this.seenKeys.add(dedupKey);

    const event: FlowPulseEvent = {
      id: dedupKey,
      bucketId,
      tsMs: result.tsMs,
      timeSec: Math.floor(result.tsMs / 1000),
      state: result.state,
      direction: result.direction,
      leadScore: result.leadScore,
      margin: result.margin,
      spot: result.spot,
      resonanceTier: result.resonanceTier ?? 'STANDARD',
      gates: { ...result.gates },
      reasons: [...result.reasons],
      fastPivotReversal: result.fastPivotReversal,
      otmFlags: collectOtmFlags(result),
    };

    this.logs.push(event);
    if (this.logs.length > this.maxLogs) {
      this.logs = this.logs.slice(this.logs.length - this.maxLogs);
    }
    this.markers.push(event);
    if (this.markers.length > this.maxMarkers) {
      this.markers = this.markers.slice(this.markers.length - this.maxMarkers);
    }
    return event;
  }

  getLogs(): readonly FlowPulseEvent[] {
    return this.logs;
  }

  getMarkers(): readonly FlowPulseEvent[] {
    return this.markers;
  }

  getLatest(): FlowPulseResult | null {
    return this.latestResult;
  }

  reset(): void {
    this.seenKeys.clear();
    this.logs = [];
    this.markers = [];
    this.latestResult = null;
  }
}

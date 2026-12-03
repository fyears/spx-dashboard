import {
  calculate_flow_pulse,
  type FlowGeneration,
  type FlowPulseAnalytics,
  type FlowPulseResult,
  type FlowStrikeRecord,
} from '../../shared/flowPulse/index.ts';
import type { CandleBar } from '../../shared/types.ts';

function makeStrikes(
  spot: number,
  cBuy: number,
  cSell: number,
  pBuy: number,
  pSell: number,
  cSweep: boolean,
  pSweep: boolean,
  pBidSweep = false,
): FlowStrikeRecord[] {
  const base = Math.round(spot / 5) * 5;
  const list: FlowStrikeRecord[] = [];
  for (let i = -2; i <= 2; i++) {
    const k = base + i * 5;
    list.push({
      strike: k,
      right: 'C',
      cumBuyUsd: cBuy / 5,
      cumSellUsd: cSell / 5,
      cumBuyVol: Math.round(cBuy / 500),
      cumSellVol: Math.round(cSell / 500),
      askSweep: cSweep && i >= 0,
      gexUsd: i === 0 ? -50_000_000 : -10_000_000,
    });
    list.push({
      strike: k,
      right: 'P',
      cumBuyUsd: pBuy / 5,
      cumSellUsd: pSell / 5,
      cumBuyVol: Math.round(pBuy / 500),
      cumSellVol: Math.round(pSell / 500),
      askSweep: pSweep && i <= 0,
      bidSweep: pBidSweep && i <= 0,
      gexUsd: i === 0 ? -40_000_000 : -10_000_000,
    });
  }
  return list;
}

export interface DemoReplayStep {
  result: FlowPulseResult;
}

/**
 * 基于当前图表最新 K 线时间窗口，生成一段严格因果的 SPX 0DTE 假行情回放序列，
 * 演示 WARMING -> 顺势点火 (⚡) -> 15m 同向折叠脉冲 -> 快速拐点反转确认 (↺★)。
 */
export function runFlowPulseDemoReplay(bars: readonly CandleBar[]): DemoReplayStep[] {
  const nowSec =
    bars.length >= 25
      ? bars[bars.length - 1]!.time
      : Math.floor(Date.now() / 1000);
  const baseBar =
    bars.length >= 25
      ? bars[Math.max(0, bars.length - 25)]!
      : { time: nowSec - 1500, open: 6000, high: 6002, low: 5998, close: 6000, volume: 1000 };
  const baseSpot = baseBar.close || 6000;

  const endMs = nowSec * 1000;
  const t0 = endMs - 22 * 60_000;
  const gens: FlowGeneration[] = [];
  const steps: DemoReplayStep[] = [];

  const pushFrame = (
    offsetMin: number,
    spot: number,
    cBuy: number,
    cSell: number,
    pBuy: number,
    pSell: number,
    cSweep: boolean,
    pSweep: boolean,
    pBidSweep: boolean,
    analytics: FlowPulseAnalytics,
  ) => {
    const tsMs = t0 + offsetMin * 60_000;
    gens.push({
      tsMs,
      spot,
      strikes: makeStrikes(spot, cBuy, cSell, pBuy, pSell, cSweep, pSweep, pBidSweep),
    });
    steps.push({ result: calculate_flow_pulse(gens, analytics) });
  };

  const baseAnalytics: FlowPulseAnalytics = {
    fullTapeActive: true,
    netGexUsd: -120_000_000,
    topGexNodes: [Math.round(baseSpot / 5) * 5],
    etMinutesOfDay: 11 * 60 + 15,
    minutesToClose: 285,
  };

  // Phase 1: Warmup (< 60s)
  pushFrame(0, baseSpot, 40_000, 35_000, 40_000, 35_000, false, false, false, baseAnalytics);

  // Phase 2: 10m bearish baseline build-up (t+2m .. t+10m)
  for (let m = 2; m <= 10; m += 2) {
    pushFrame(
      m,
      baseSpot - m * 0.4,
      60_000 + m * 5_000,
      70_000 + m * 10_000,
      120_000 + m * 60_000,
      40_000,
      false,
      m >= 8,
      false,
      baseAnalytics,
    );
  }

  // Phase 3: Put TREND_IGNITION at t+11m (⚡ P)
  pushFrame(
    11,
    baseSpot - 4.8,
    120_000,
    240_000,
    980_000,
    50_000,
    false,
    true,
    false,
    baseAnalytics,
  );

  // Phase 4: Second Put ignition in next 5m bucket at t+17m (for 15m collapse preview)
  pushFrame(
    17,
    baseSpot - 6.2,
    130_000,
    280_000,
    1_420_000,
    60_000,
    false,
    true,
    false,
    baseAnalytics,
  );

  // Phase 5: Bottoming & fast_pivot_reversal Call REVERSAL_CONFIRMED at t+22m (↺★ C)
  const pivotTs = t0 + 21 * 60_000;
  pushFrame(20, baseSpot - 6.0, 260_000, 285_000, 1_450_000, 180_000, false, false, true, baseAnalytics);
  pushFrame(
    22,
    baseSpot - 3.8, // bounceUp = 2.4pt >= 1.5pt, counterTrend <= -4.0pt vs t+10/11
    720_000,
    290_000,
    1_460_000,
    460_000,
    true,
    false,
    true,
    {
      ...baseAnalytics,
      anchorSpot: baseSpot + 0.5,
      microstructure: {
        pivots: [{ tsMs: pivotTs, direction: 'C', verified: true, label: 'LiqSweep' }],
      },
    },
  );

  return steps;
}

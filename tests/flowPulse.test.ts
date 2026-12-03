import test from 'node:test';
import assert from 'node:assert/strict';
import {
  FLOW_PULSE_CALIBRATION,
  FlowEventTracker,
  calculate_flow_pulse,
  type FlowGeneration,
  type FlowPulseAnalytics,
  type FlowStrikeRecord,
} from '../shared/flowPulse/index.ts';

const T0 = Date.UTC(2026, 10, 10, 16, 0, 0); // 11:00 ET

function makeSymmetricStrikes(
  spot: number,
  cBuy: number,
  cSell: number,
  pBuy: number,
  pSell: number,
  opts?: {
    cSweeps?: number;
    pSweeps?: number;
    cBidSweeps?: number;
    pBidSweeps?: number;
    cVolMult?: number;
    pVolMult?: number;
  },
): FlowStrikeRecord[] {
  const atm = Math.round(spot / 5) * 5;
  const strikes: FlowStrikeRecord[] = [];
  const cSw = opts?.cSweeps ?? 0;
  const pSw = opts?.pSweeps ?? 0;
  const cBid = opts?.cBidSweeps ?? 0;
  const pBid = opts?.pBidSweeps ?? 0;
  const cVm = opts?.cVolMult ?? 0.01;
  const pVm = opts?.pVolMult ?? 0.01;

  for (let i = 0; i < 4; i++) {
    const k = atm + (i - 1) * 5;
    strikes.push({
      strike: k,
      right: 'C',
      cumBuyUsd: cBuy / 4,
      cumSellUsd: cSell / 4,
      cumBuyVol: Math.round((cBuy / 4) * cVm),
      cumSellVol: Math.round((cSell / 4) * cVm),
      askSweep: i < cSw,
      bidSweep: i < cBid,
      gexUsd: i === 1 ? 50_000_000 : 10_000_000,
    });
    strikes.push({
      strike: k,
      right: 'P',
      cumBuyUsd: pBuy / 4,
      cumSellUsd: pSell / 4,
      cumBuyVol: Math.round((pBuy / 4) * pVm),
      cumSellVol: Math.round((pSell / 4) * pVm),
      askSweep: i < pSw,
      bidSweep: i < pBid,
      gexUsd: i === 1 ? 50_000_000 : 10_000_000,
    });
  }
  return strikes;
}

const BASE_ANALYTICS: FlowPulseAnalytics = {
  fullTapeActive: true,
  netGexUsd: 100_000_000,
  topGexNodes: [6000],
  etMinutesOfDay: 11 * 60,
  minutesToClose: 300,
};

test('1) 热身不足 60s 或不足 2 帧返回 WARMING', () => {
  const g1: FlowGeneration = {
    tsMs: T0,
    spot: 6000,
    strikes: makeSymmetricStrikes(6000, 100_000, 20_000, 20_000, 20_000),
  };
  assert.equal(calculate_flow_pulse([g1], BASE_ANALYTICS).state, 'WARMING');

  const g2: FlowGeneration = {
    tsMs: T0 + 45_000, // 仅 45s < 60s
    spot: 6002,
    strikes: makeSymmetricStrikes(6002, 400_000, 20_000, 20_000, 20_000, { cSweeps: 3 }),
  };
  assert.equal(calculate_flow_pulse([g1, g2], BASE_ANALYTICS).state, 'WARMING');
});

test('2) 正 Gamma 下现货已涨 +10pt 时 CALL 点火被降级为 TREND_WATCH (overextended_call_chase_suppressed)', () => {
  const gens: FlowGeneration[] = [
    {
      tsMs: T0,
      spot: 6000,
      strikes: makeSymmetricStrikes(6000, 100_000, 50_000, 100_000, 50_000),
    },
    {
      tsMs: T0 + 5 * 60_000,
      spot: 6004,
      strikes: makeSymmetricStrikes(6004, 180_000, 60_000, 120_000, 60_000),
    },
    {
      tsMs: T0 + 9 * 60_000,
      spot: 6007,
      strikes: makeSymmetricStrikes(6007, 450_000, 70_000, 130_000, 80_000, { cSweeps: 2 }),
    },
    {
      tsMs: T0 + 10 * 60_000,
      spot: 6010.5, // +10.5pt >= 10.0pt
      strikes: makeSymmetricStrikes(6010.5, 950_000, 75_000, 135_000, 120_000, { cSweeps: 3 }),
    },
  ];

  const suppressed = calculate_flow_pulse(gens, { ...BASE_ANALYTICS, netGexUsd: 120_000_000 });
  assert.equal(suppressed.direction, 'C');
  assert.equal(suppressed.state, 'TREND_WATCH');
  assert.ok(suppressed.reasons.includes('overextended_call_chase_suppressed'));

  // 对照：未过伸 (+4pt) 时同等资金流应触发 TREND_IGNITION
  const normalGens = gens.map((g, i) => ({
    ...g,
    spot: i === 3 ? 6004.0 : i === 2 ? 6003.0 : i === 1 ? 6001.5 : 6000,
  }));
  const ignited = calculate_flow_pulse(normalGens, { ...BASE_ANALYTICS, netGexUsd: 120_000_000 });
  assert.equal(ignited.state, 'TREND_IGNITION');
});

test('3) 正 Gamma 下浅跌 -3pt 时 PUT 点火被拦截，切负 Gamma 后放行', () => {
  const gens: FlowGeneration[] = [
    {
      tsMs: T0,
      spot: 6000,
      strikes: makeSymmetricStrikes(6000, 100_000, 50_000, 100_000, 50_000),
    },
    {
      tsMs: T0 + 5 * 60_000,
      spot: 5998.5,
      strikes: makeSymmetricStrikes(5998.5, 110_000, 70_000, 220_000, 55_000),
    },
    {
      tsMs: T0 + 9 * 60_000,
      spot: 5997.8,
      strikes: makeSymmetricStrikes(5997.8, 120_000, 90_000, 480_000, 60_000, { pSweeps: 2 }),
    },
    {
      tsMs: T0 + 10 * 60_000,
      spot: 5997.0, // -3.0pt (正 Gamma 要求 <= -6.0pt)
      strikes: makeSymmetricStrikes(5997.0, 125_000, 120_000, 980_000, 65_000, { pSweeps: 3 }),
    },
  ];

  const posGamma = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    netGexUsd: 150_000_000,
    topGexNodes: [5997],
  });
  assert.equal(posGamma.direction, 'P');
  assert.notEqual(posGamma.state, 'TREND_IGNITION');
  assert.ok(posGamma.reasons.includes('put_breakdown_pos_gamma_suppressed'));

  const negGamma = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    netGexUsd: -150_000_000,
    topGexNodes: [5997],
  });
  assert.equal(negGamma.direction, 'P');
  assert.equal(negGamma.state, 'TREND_IGNITION');
});

test('4) 10m 宽带仍偏空但快流/5m/Bid 托底满足 fast_pivot_reversal 触发 REVERSAL_CONFIRMED；饱和反转降级 WATCH', () => {
  // 前 10m 积累大量看空量 (10m 宽带仍然偏空 g3Put > g3Call)，但最近 3m/1m 快速翻多 + Put Bid 托底 + 反弹 >= 1.5pt
  const gens: FlowGeneration[] = [
    {
      tsMs: T0,
      spot: 6005,
      strikes: makeSymmetricStrikes(6005, 50_000, 50_000, 50_000, 50_000),
    },
    {
      tsMs: T0 + 5 * 60_000,
      spot: 6001,
      strikes: makeSymmetricStrikes(6001, 60_000, 120_000, 800_000, 60_000),
    },
    {
      tsMs: T0 + 7 * 60_000, // t - 3m 节点: 5m 净流偏空
      spot: 5998.5,
      strikes: makeSymmetricStrikes(5998.5, 65_000, 150_000, 1_100_000, 70_000),
    },
    {
      tsMs: T0 + 9 * 60_000,
      spot: 5997.5, // 5m 极值低点
      strikes: makeSymmetricStrikes(5997.5, 160_000, 155_000, 1_120_000, 120_000, { pBidSweeps: 2 }),
    },
    {
      tsMs: T0 + 10 * 60_000,
      spot: 5999.8, // 自 5997.5 反弹 +2.3pt >= 1.5pt, 相对 6005 仍为 -5.2pt <= -4.0pt (counterTrend)
      strikes: makeSymmetricStrikes(5999.8, 520_000, 160_000, 1_125_000, 340_000, {
        cSweeps: 3,
        pBidSweeps: 2,
      }),
    },
  ];

  const fastRev = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    netGexUsd: -90_000_000,
    topGexNodes: [6000],
  });
  assert.equal(fastRev.direction, 'C');
  assert.ok(fastRev.gates.g3Put > fastRev.gates.g3Call, '10m band should still favor Put');
  assert.equal(fastRev.state, 'REVERSAL_CONFIRMED');
  assert.equal(fastRev.fastPivotReversal, true);
  assert.equal(fastRev.bidTelemetry.bullBidSafe, true);

  // 对照：若 10m 宽带已经完全饱和翻多 (g3Call > 8) 且 3m 拐点幅度 < 0.40 -> 降级 REVERSAL_WATCH (late_reversal_10m_saturated)
  const saturatedGens: FlowGeneration[] = [
    {
      tsMs: T0,
      spot: 6005,
      strikes: makeSymmetricStrikes(6005, 50_000, 50_000, 50_000, 50_000),
    },
    {
      tsMs: T0 + 7 * 60_000,
      spot: 5998.0,
      strikes: makeSymmetricStrikes(5998.0, 260_000, 60_000, 80_000, 140_000),
    },
    {
      tsMs: T0 + 9 * 60_000,
      spot: 5997.5,
      strikes: makeSymmetricStrikes(5997.5, 420_000, 65_000, 85_000, 190_000),
    },
    {
      tsMs: T0 + 10 * 60_000,
      spot: 5999.8,
      strikes: makeSymmetricStrikes(5999.8, 720_000, 70_000, 90_000, 250_000, { cSweeps: 3 }),
    },
  ];
  const satRev = calculate_flow_pulse(saturatedGens, { ...BASE_ANALYTICS, netGexUsd: -90_000_000 });
  assert.equal(satRev.state, 'REVERSAL_WATCH');
  assert.ok(satRev.reasons.includes('late_reversal_10m_saturated'));
});

test('5) 5 分钟同桶去重与微结构 REV_MICRO_CONFIRMED / CAUTION_CONFLICT 分层正确', () => {
  const gens: FlowGeneration[] = [
    {
      tsMs: T0,
      spot: 6005,
      strikes: makeSymmetricStrikes(6005, 50_000, 50_000, 50_000, 50_000),
    },
    {
      tsMs: T0 + 5 * 60_000,
      spot: 6001,
      strikes: makeSymmetricStrikes(6001, 60_000, 120_000, 800_000, 60_000),
    },
    {
      tsMs: T0 + 7 * 60_000,
      spot: 5998.5,
      strikes: makeSymmetricStrikes(5998.5, 65_000, 150_000, 1_100_000, 70_000),
    },
    {
      tsMs: T0 + 9 * 60_000,
      spot: 5997.5,
      strikes: makeSymmetricStrikes(5997.5, 160_000, 155_000, 1_120_000, 120_000, { pBidSweeps: 2 }),
    },
    {
      tsMs: T0 + 10 * 60_000,
      spot: 5999.8,
      strikes: makeSymmetricStrikes(5999.8, 520_000, 160_000, 1_125_000, 340_000, {
        cSweeps: 3,
        pBidSweeps: 2,
      }),
    },
  ];

  // 同向微结构拐点 -> REV_MICRO_CONFIRMED
  const microConfirmed = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    netGexUsd: -90_000_000,
    topGexNodes: [6000],
    microstructure: {
      pivots: [{ tsMs: T0 + 9 * 60_000, direction: 'C', verified: true }],
    },
  });
  assert.equal(microConfirmed.state, 'REVERSAL_CONFIRMED');
  assert.equal(microConfirmed.resonanceTier, 'REV_MICRO_CONFIRMED');

  // 反向微结构拐点 -> CAUTION_CONFLICT
  const conflict = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    netGexUsd: -90_000_000,
    topGexNodes: [6000],
    microstructure: {
      pivots: [{ tsMs: T0 + 9 * 60_000, direction: 'P', verified: true }],
    },
  });
  assert.equal(conflict.state, 'REVERSAL_CONFIRMED');
  assert.equal(conflict.resonanceTier, 'CAUTION_CONFLICT');

  // 早盘 < 10:30 ET 反转 -> CAUTION_CONFLICT
  const earlyCaution = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    netGexUsd: -90_000_000,
    topGexNodes: [6000],
    etMinutesOfDay: 10 * 60 + 15,
    minutesToClose: 345,
  });
  assert.equal(earlyCaution.resonanceTier, 'CAUTION_CONFLICT');

  // FlowEventTracker 5 分钟桶去重
  const tracker = new FlowEventTracker();
  const ev1 = tracker.ingest(microConfirmed);
  assert.ok(ev1 !== null);
  assert.equal(ev1.bucketId, Math.floor(microConfirmed.tsMs / FLOW_PULSE_CALIBRATION.PULSE_BUCKET_MS));

  // 同一 5 分钟桶内重复脉冲被去重
  const sameBucketRes = { ...microConfirmed, tsMs: microConfirmed.tsMs + 30_000 };
  assert.equal(tracker.ingest(sameBucketRes), null);
  assert.equal(tracker.getLogs().length, 1);

  // 下一个 5 分钟桶内允许记录新脉冲
  const nextBucketRes = { ...microConfirmed, tsMs: microConfirmed.tsMs + 300_000 };
  assert.ok(tracker.ingest(nextBucketRes) !== null);
  assert.equal(tracker.getLogs().length, 2);
});

test('6) 附加防污染与尾盘/OTM 轮换防伪脉冲护栏', () => {
  // 开盘首帧 prevClose 污染剔除 + OTM 翼部新进合约 >= $25k 首帧跳过
  const gens: FlowGeneration[] = [
    {
      tsMs: T0,
      spot: 5980.0, // prevClose 污染首帧
      prevClose: 5980.0,
      strikes: makeSymmetricStrikes(6000, 10_000, 10_000, 10_000, 10_000),
    },
    {
      tsMs: T0 + 1 * 60_000,
      spot: 6000.0, // 真实开盘首帧
      strikes: makeSymmetricStrikes(6000, 50_000, 40_000, 50_000, 40_000),
    },
    {
      tsMs: T0 + 6 * 60_000,
      spot: 6001.0,
      strikes: [
        ...makeSymmetricStrikes(6001, 200_000, 50_000, 50_000, 40_000),
        // 新轮换进窗口且首帧即 $40k >= $25k 的中虚值合约 (6001 * 1.007 ≈ 6045)
        {
          contractId: 'ROTATED_6045C',
          strike: 6045,
          right: 'C',
          cumBuyUsd: 40_000,
          cumSellUsd: 0,
          cumBuyVol: 100,
          cumSellVol: 0,
        },
      ],
    },
  ];

  const regular = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    etMinutesOfDay: 11 * 60,
    minutesToClose: 300,
  });
  assert.equal(regular.anchorSpot, 6000.0, 'prevClose-contaminated frame should be stripped');
  assert.equal(regular.otmTelemetry.skippedNewContractCount, 1);
  assert.equal(regular.otmTelemetry.midCallDeltaUsd, 0);

  // 尾盘 (<= 60m) 静态 5m 净流上限从 11 降为 5
  const tail = calculate_flow_pulse(gens, {
    ...BASE_ANALYTICS,
    etMinutesOfDay: 15 * 60 + 15,
    minutesToClose: 45,
  });
  assert.equal(tail.tailSession, true);
  assert.ok(tail.gates.g2Call <= regular.gates.g2Call);
});

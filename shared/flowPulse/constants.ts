/**
 * Flow Pulse 全天因果四门「反转 / 点火」脉冲提示模块常量配置
 *
 * 【标定声明】基于 SPX 0DTE 标定，换标的/换券商须重新观察
 * （Read-only observation only — never connects to any trading/order interface.）
 */

export interface FlowNormalizationProfile {
  readonly g1RatioFull: number;
  readonly g2RatioFull: number;
  readonly g2D3mFull: number;
  readonly inflectMin: number;
  readonly g3BandFull: number;
  readonly g4NearNodeRatio: number;
}

export const FLOW_PULSE_CALIBRATION_NOTE = '基于 SPX 0DTE 标定，换标的/换券商须重新观察';

export const FLOW_PULSE_CALIBRATION = {
  calibrationNote: FLOW_PULSE_CALIBRATION_NOTE,

  // ── 热身与数据清洗 ──
  WARMUP_MIN_SPAN_MS: 60_000,
  WARMUP_MIN_FRAMES: 2,
  OPENING_PREV_CLOSE_TOLERANCE_PT: 1e-6,
  OPENING_PREV_CLOSE_JUMP_PT: 0.5,

  // ── 双源满额归一化参数（基于 SPX 0DTE 标定，换标的/换券商须重新观察） ──
  PROFILES: {
    FULL_TAPE: {
      g1RatioFull: 0.30,
      g2RatioFull: 0.17,
      g2D3mFull: 0.17,
      inflectMin: 0.07,
      g3BandFull: 0.22,
      g4NearNodeRatio: 0.10,
    },
    SAMPLED_SNAPSHOT: {
      g1RatioFull: 0.45,
      g2RatioFull: 0.25,
      g2D3mFull: 0.25,
      inflectMin: 0.10,
      g3BandFull: 0.35,
      g4NearNodeRatio: 0.15,
    },
  } satisfies Record<'FULL_TAPE' | 'SAMPLED_SNAPSHOT', FlowNormalizationProfile>,

  // ── Gate 1: fast_30s 快流加速度（满分 30） ──
  G1_MAX_SCORE: 30,
  G1_BAND_PCT: 0.006, // spot ± 0.6%
  G1_WINDOW_MS: 60_000,
  G1_TOLERANCE_MS: 35_000,
  G1_SCALE_THRESHOLD_MS: 90_000,
  G1_VOL_BASELINE_WINDOW_MS: 300_000,
  G1_RATIO_SCORE_CAP: 16,
  G1_DOLLAR_TIERS: [
    { minUsd: 150_000, score: 8 },
    { minUsd: 60_000, score: 5 },
    { minUsd: 20_000, score: 3 },
    { minUsd: 0, score: 1, strictGt: true },
  ] as const,
  G1_ACCEL_TIERS: [
    { minAccel: 1.50, score: 6 },
    { minAccel: 1.15, score: 4 },
    { minAccel: 0.90, score: 2 },
  ] as const,

  // ── Gate 2: atm_5m ATM 5m 净流与 3m 拐点（满分 25） ──
  G2_MAX_SCORE: 25,
  G2_BAND_PCT: 0.004, // spot ± 0.4%
  G2_WINDOW_MS: 300_000,
  G2_INFLECT_LOOKBACK_MS: 180_000,
  G2_INFLECT_TOLERANCE_MS: 45_000,
  G2_TAIL_SESSION_MIN_TO_CLOSE: 60, // 美东 15:00 起（距 16:00 收盘 <= 60m）
  G2_STATIC_CAP_REGULAR: 11,
  G2_STATIC_CAP_TAIL: 5,
  G2_INFLECT_CAP: 14,

  // ── Gate 3: band_10m 10m 宽带方向流（满分 25） ──
  G3_MAX_SCORE: 25,
  G3_BAND_PCT: 0.01, // spot ± 1.0%
  G3_WINDOW_MS: 600_000,
  G3_MIN_TOTAL_CONTRACTS: 20,

  // ── Gate 4: structure_sweep 多 Strike 扫单 / 非对称 Bid / Gamma 与关键位（满分 20） ──
  G4_MAX_SCORE: 20,
  G4_SWEEP_WINDOW_MS: 240_000,
  G4_SWEEP_TIERS: [
    { minStrikes: 3, score: 10 },
    { minStrikes: 2, score: 7 },
    { minStrikes: 1, score: 3 },
  ] as const,
  G4_BID_WINDOW_MS: 180_000,
  G4_BID_SELL_BUY_RATIO: 1.2,
  G4_BID_DIFF_MIN_USD: 120_000,
  G4_BID_SWEEP_MIN_STRIKES: 2,
  G4_BID_SWEEP_NEAR_NODE_MIN_STRIKES: 1,
  G4_BULL_BID_NEG_GAMMA_MIN_BOUNCE_PT: 1.5,
  G4_BEAR_BID_BONUS: 7,
  G4_BULL_BID_BONUS: 6,
  G4_SHORT_GAMMA_BONUS: 5,
  G4_NEAR_NODE_PCT: 0.0020, // <= 0.20%
  G4_NEAR_NODE_PT: 5.0,
  G4_NEAR_NODE_BONUS: 5,

  // ── 状态机与核心反追高/防滞后护栏 ──
  ALIGNED_GATE_RATIO: 0.40, // 单门得分 >= 40% 满分且高于对侧
  COUNTER_TREND_MOVE_PT: 4.0,
  TREND_ALIGNED_MOVE_PT: 2.5,
  REVERSAL_MIN_BOUNCE_PT: 1.5,
  REVERSAL_FRESH_G3_LEAD_MAX: 8,
  REVERSAL_FRESH_DELTA_3M_ABS_MIN: 0.40,

  // 分支 A: 反转阈值与 fast_pivot_reversal
  REVERSAL_CONFIRMED_SCORE: 60,
  REVERSAL_CONFIRMED_MARGIN: 18,
  REVERSAL_WATCH_SCORE: 46,
  REVERSAL_WATCH_MARGIN: 12,
  FAST_REV_BEAR_BID_BONUS: 8,
  FAST_REV_BULL_BID_BONUS: 6,
  FAST_REV_CONFIRMED_LEAD: 46,
  FAST_REV_CONFIRMED_MARGIN: 16,
  FAST_REV_CONFIRMED_G1_MIN: 18,
  FAST_REV_WATCH_LEAD: 36,
  FAST_REV_WATCH_MARGIN: 10,
  FAST_REV_WATCH_G1_MIN: 12,

  // 分支 B: 顺势点火阈值与追高/破位护栏
  OVEREXTENDED_CALL_HARD_PT: 10.0,
  OVEREXTENDED_CALL_SOFT_PT: 9.0,
  POS_GAMMA_PUT_BREAKDOWN_PT: -6.0,
  TREND_IGNITION_SCORE: 65,
  TREND_IGNITION_MARGIN: 20,
  TREND_IGNITION_ALIGNED_GATES: 3,
  TREND_IGNITION_SHORT_GAMMA_ACCEL: 1.15,
  TREND_IGNITION_SHORT_GAMMA_SWEEPS: 2,
  TREND_WATCH_SCORE: 50,
  TREND_WATCH_MARGIN: 14,
  TREND_WATCH_ALIGNED_GATES: 2,

  // 分支 C: Liq/Flex 微结构共振分层
  MICRO_CONFLICT_LOOKBACK_MS: 600_000,
  EARLY_SESSION_CUTOFF_ET_MIN: 10 * 60 + 30, // 美东 10:30
  REGULAR_CLOSE_ET_MIN: 16 * 60, // 美东 16:00
  CALL_IGNITION_CAUTION_MOVE_PT: 7.0,

  // 附加只读遥测: OTM 翼部点火
  OTM_MID_MIN_PCT: 0.0045, // 0.45%
  OTM_MID_MAX_PCT: 0.0110, // 1.10%
  OTM_FAR_MIN_PCT: 0.0110, // > 1.10%
  OTM_WINDOW_MS: 300_000,
  OTM_MULT_MIN: 2.0,
  OTM_MID_MIN_USD: 35_000,
  OTM_NEW_CONTRACT_SKIP_USD: 25_000, // 新进入窗口且首帧即 >= $25k 跳过防轮换伪脉冲

  // 事件去重与前端标绘
  PULSE_BUCKET_MS: 300_000, // 5 分钟分桶
  MAX_EVENT_LOGS: 50,
  MAX_CHART_MARKERS: 400,
  SAME_DIR_COLLAPSE_WINDOW_MS: 900_000, // 15 分钟内同向连续脉冲只高亮最新
} as const;

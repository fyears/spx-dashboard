# 05. Flow Pulse 模块：期权成交流脉冲与状态机

> **核心代码定位**：[shared/flowPulse/constants.ts](../shared/flowPulse/constants.ts) · [shared/flowPulse/types.ts](../shared/flowPulse/types.ts) · [shared/flowPulse/engine.ts](../shared/flowPulse/engine.ts) · [shared/flowPulse/tracker.ts](../shared/flowPulse/tracker.ts) · [server/collectorDo.ts](../server/collectorDo.ts) · [src/flowPulse/index.ts](../src/flowPulse/index.ts)

Flow Pulse 是专用于 SPX 0DTE 盘中主动买盘/卖盘脉冲检测与趋势/反转预警的纯只读观察模块（`FLOW_PULSE_CALIBRATION_NOTE = '基于 SPX 0DTE 标定，换标的/换券商须重新观察'`）。所有门控评分与状态转移均为**严格因果计算**，仅依赖历史至当前时刻的累计成交帧（`FlowGeneration`）。

---

## 1. 数据流、预热与双校准配置（Calibration Profiles）

```mermaid
flowchart LR
  STREAM["YHS /v1/flow/stream\nfilter.tickers 全到期/单多腿入 R2\nDO 过滤 SPXW 0DTE 单腿"] --> AGG["DO onFast5sTick（每 5s）\n生成 FlowGeneration 帧\n滚动保留 16m / 最多 180 帧"]
  AGG --> SAN["sanitizeCausalGenerations\n剔除昨收价污染首帧\n+ 预热门限校验"]
  SAN --> GATES["四门评分引擎 calculate_flow_pulse\nG1(30) + G2(25) + G3(25) + G4(20)"]
  GATES --> SM["三分支状态机\nBranch A（逆势反转）\nBranch B（顺势点火）\nBranch C（微结构共振评级）"]
  GATES --> OTM["OTM Wing Telemetry\nMid/Far OTM 突发买盘遥测"]
  SM --> TRK["FlowEventTracker & WS ['flow'] 广播\n-> Panel UI / 图表 Primitive / 声音提醒\n-> 上游逐笔 flow/ 直写 R2 永久归档"]
```

### 1.1 预热与首帧污染清洗
- **预热要求**：`WARMUP_MIN_FRAMES = 2` 且时间跨度 `WARMUP_MIN_SPAN_MS = 60_000`（60 秒），不足时处于预热态、不发射信号。
- **昨收价污染清洗（`sanitizeCausalGenerations`）**：若首帧 `g0` 标记为 `isPrevCloseContaminated`，或满足 `|g0.spot - prevClose| <= 1e-6 && |g1.spot - g0.spot| >= 0.5`（刚开盘首个 snapshot 误带昨日收盘点位导致跳空失真），直接丢弃 `g0`，保证后续 `spotMoveWindow` 基准点纯净。

### 1.2 两套阈值档案（Full Tape vs Sampled Snapshot）

| 阈值参数 | `FULL_TAPE`（DO 流式全量盘带） | `SAMPLED_SNAPSHOT`（轮询采样降级） | 说明 |
| :--- | :--- | :--- | :--- |
| `g1RatioFull` | `0.30` | `0.45` | Gate 1（60s）净比率满分基准 |
| `g2RatioFull` | `0.17` | `0.25` | Gate 2（5m）净比率满分基准 |
| `g2D3mFull` | `0.17` | `0.25` | Gate 2（3m）比率斜率变化满分基准 |
| `inflectMin` | `0.07` | `0.10` | 判定 3m 拐头（Inflection）最小斜率变化 |
| `g3BandFull` | `0.22` | `0.35` | Gate 3（10m）张数不平衡满分基准 |
| `g4NearNodeRatio` | `0.10` | `0.15` | Gate 4 触发近 GEX 节点加分所需最小快流比率 |

---

## 2. 四门（G1–G4）100 分制量化评分体系

引擎分别独立计算看多（Call / `C`）与看空（Put / `P`）方向得分，单边满分 **100 分**；单个门控满足 `score >= 0.40 * gateMax && score > oppScore` 时记为该方向的**对齐门（Aligned Gate）**。

| 门控 | 满分 | 行权价带 & 时间窗 | 核心计算与分档得分公式 |
| :--- | :---: | :--- | :--- |
| **Gate 1：短时流速度与量能加速** | **30** | Spot `±0.6%`<br>**60s**（`±35s` 容差；跨度 `>90s` 线性缩放） | `fastRatio = (callBuy + putSell - putBuy - callSell) / total`<br>1. **比率分（上限 16）**：按 `\|fastRatio\| / g1RatioFull` 缩放。<br>2. **金额分（上限 8）**：净美元额 `>= $150k -> 8`，`>= $60k -> 5`，`>= $20k -> 3`，`> $0 -> 1`。<br>3. **量能加速分（上限 6）**：相对过去 5m 每分钟均量倍速 `>= 1.50 -> 6`，`>= 1.15 -> 4`，`>= 0.90 -> 2`（若 5m 均量为 0 且 `fastVol > 0` 按 `1.5x` 处理）。 |
| **Gate 2：中频累计与 3m 拐头斜率** | **25** | Spot `±0.4%`<br>**5m** 累计 + **3m** 变化（`±45s` 容差） | 1. **静态比率分**：常规时段上限 **`11`**；尾盘时段（`minutesToClose <= 60`，即 `15:00 ET` 后）压低至上限 **`5`**，抑制尾盘存量噪音干扰。<br>2. **3m 拐头斜率分（上限 14）**：度量 3 分钟比率差值（超过 `inflectMin` 计分）。 |
| **Gate 3：宽带合约张数不平衡** | **25** | Spot `±1.0%`<br>**10m** 张数累计 | 要求区间总成交至少 **`>= 20` 张**；按 `(bull10m - bear10m) / total10mVol` 结合 `g3BandFull` 归一化得分。 |
| **Gate 4：主动扫单、护盘吸收与结构共振** | **20** | Ask **240s** + Bid **180s** | 1. **Ask 扫单分（上限 10）**：240s 内 Ask 主动扫单次数 `>=3 -> 10`，`>=2 -> 7`，`>=1 -> 3`。<br>2. **Bid 不对称吸收确认分**：180s 内满足 `sell > 1.2 * buy && sell - buy >= $120k`，或 `bidSweepStrikes >= 2`，或在核心节点/Wall `0.20%` / `5.0pt` 内 `>= 1` 次：`bearBidAskConfirm` **`+7`**（要求 `fastNet60sUsd < 0` 且 `putActiveBuy \|\| fastNet < 0`）；`bullBidSafe` **`+6`**（要求 `fastNet60sUsd > 0 && callActiveBuy && (!shortGamma \|\| bounceUp >= 1.5)`）。<br>3. **Gamma 环境与节点共振**：`shortGamma`（`netGexUsd < 0`）**`+5`**；位于 Top GEX 节点 `distPct <= 0.20%` 且 `\|fastRatio\| >= g4NearNodeRatio` **`+5`**（门控总和封顶 `20`）。 |

---

## 3. 三分支信号状态机（State Machine）与防护规则

系统先判断主导方向属于**逆势抄底/摸顶（Branch A）**还是**顺势突破点火（Branch B）**，再经过 **Branch C 微结构共振评级**后输出最终事件。

### Branch A：逆势反转检测（`counterTrend`）
- **触发判定**：当看多信号 `C` 面对窗口跌幅 `spotMoveWindow <= -4.0pt`，或看空信号 `P` 面对窗口涨幅 `spotMoveWindow >= +4.0pt` 时进入 Branch A。
- **反转新鲜度门限**：`freshReversal = g3Opp > g3Lead || g3Lead <= 8 || |signedRatioDelta3m| >= 0.40`（防止旧趋势遗留分遮蔽拐点）。
- **`REVERSAL_CONFIRMED`（确认反转）**：
  - 公共前置条件：`fastAgrees && inflecting && bouncePts >= 1.5 && freshReversal`
  - 满足以下任一组合即确认：
    1. **标准确认**：总分 `>= 60` 且领先优势 `margin >= 18`；
    2. **快速枢轴反转（`fast_pivot_reversal`）**：在 `g3Opp > g3Lead` 仍受旧趋势拖累时，若 `(g1 + g2 + g4 + bidRevBonus) >= 46`（其中 `bidRevBonus` 为 Put `+8` / Call `+6`），且 `margin >= 16`、`g1Lead >= 18` 且存在结构支撑 `hasStructSupport`，直接越过 G3 滞后触发确认。
- **`REVERSAL_WATCH`（反转观察）**：`score >= 46 && margin >= 12`，或满足 `fastRevWatch`（`>= 36 && margin >= 10 && g1 >= 12`）。

### Branch B：顺势点火与防追高护栏（non-`counterTrend`）
- **追高与正 Gamma 硬/软护栏**：
  - **Call 硬阻断**：窗口涨幅 **`spotMoveWindow >= +10.0pt`** 时彻底禁止触发 Call `TREND_IGNITION`。
  - **Call 软阻断**：窗口涨幅 **`spotMoveWindow >= +9.0pt`** 且处于**正 Gamma（`!shortGamma`）或尾盘时段（`tailSession`）**时阻断，防止在多头动能衰竭区间追多。
  - **Put 环境护栏**：要求满足 `shortGamma || spotMoveWindow <= -6.0pt`（避免正 Gamma 阴跌误报崩盘点火）。
- **点火动量校验（`ignitionMomentumOk`）**：满足 `move aligned >= 2.5pt` 或 `(shortGamma && volAccel >= 1.15 && leadSweeps >= 2)`。
- **`TREND_IGNITION`（趋势点火）**：总分 `>= 65`、`margin >= 20`、至少 **`3` 个对齐门**且通过护栏与 `ignitionMomentumOk`。
- **`TREND_WATCH`（趋势观察）**：总分 `>= 50`、`margin >= 14`、至少 **`2` 个对齐门**。

### Branch C：微结构共振分级（`ResonanceTier`）

| 共振评级 | 触发条件 | 解读建议 |
| :--- | :--- | :--- |
| **`CAUTION_CONFLICT`** | 满足任一风险条件：<br>1. 过去 `600s` 内出现过**反向**已验证 Pivot<br>2. `REVERSAL_CONFIRMED` 发生在美东 **`10:30 ET`** 之前（早盘高噪洗盘区）<br>3. 尾盘时段 `TREND_IGNITION` 与 Skewbot `flexCrowdedDirection === direction` 同向拥挤<br>4. `Call TREND_IGNITION` 触发时 `spotMoveWindow >= 7.0pt` | 高冲突/高拥挤信号，谨防假突破或早盘反向扫损 |
| **`REV_MICRO_CONFIRMED`** | `REVERSAL_CONFIRMED` 触发时，过去 `600s` 内恰好伴随**同向**已验证 Pivot | 资金流与微结构价位双重共振，反转可信度高 |
| **`STANDARD`** | 无上述冲突或同向 Pivot 加强条件 | 标准按信号状态与得分强度参考 |

---

## 4. OTM 翅膀资金遥测与前端/持久化架构

### 4.1 OTM Wing Telemetry
为捕捉大资金提前押注远端尾部的异动，引擎独立跟踪虚值翼合约净买盘：
- **Mid OTM（距离 Spot `0.45%` ~ `1.10%`）**：满足累计净买额 `>= $35k`、`net > 0` 且相较前 5 分钟流速放大 `>= 2x` 时上报。
- **Far OTM（距离 Spot `> 1.10%`）**：相较前 5 分钟放大 `>= 2x` 时上报。
- **新进合约噪声过滤**：首次观测到新出现合约时，要求 `cumBuyUsd >= $25k` 才纳入异动列表。

### 4.2 追踪器、UI 组件与回放（[shared/flowPulse/tracker.ts](../shared/flowPulse/tracker.ts) & `src/flowPulse/*`）
- **`FlowEventTracker` 与分发持久化机制**：
  - `server/collectorDo.ts` 在 **`07:28–17:02 ET`**（覆盖 ETF/个股盘前、RTH 及 Curb 盘后）通过 `/v1/flow/stream` `filter.tickers` 订阅 `SPX/SPXW/SPXO/VIX/VIXW/SPY/QQQ` 与 `spotWatchlist` 全到期日及单/多腿订单流归档至 **`ARCHIVE_R2` `flow/` 前缀**（保留完整上游原始字段用于离线重演）；进入 Flow Pulse 内存状态前经 `classifyYehangsheFlowRow` 严格筛选当前主到期日单腿 `SPXW` 成交并仅在 **`win.isRth`（`09:28–16:02 ET`）** 运行 `calculate_flow_pulse`（保证 `minutesToClose` 与日内 G1–G4 基线不受 Curb 扰动），经 `seenSpx0dteFlowByAggId`（5 分钟 TTL）增量差额去重后每 5s 通过 WS `'flow'` 通道广播 `{ type: 'flow_pulse', result, eventTsMs, recvTsMs }`（信号结果不单独写 D1）。
  - `FlowEventTracker` 在内存与前端视图侧维护信号状态切换生命周期、5 分钟同桶去重与实时事件列表。
- **前端可视化与交互**：
  - [src/flowPulse/panelUi.ts](../src/flowPulse/panelUi.ts)：左侧/侧边 Flow Pulse 实时仪表盘与 G1–G4 评分明细卡片。
  - [src/flowPulse/primitive.ts](../src/flowPulse/primitive.ts)：基于 Lightweight Charts Custom Series/Primitive 在主 K 线图上直接绘制信号标记。
  - [src/flowPulse/sound.ts](../src/flowPulse/sound.ts)：`TREND_IGNITION` / `REVERSAL_CONFIRMED` 等级提醒音效（Web Audio API）。
  - [src/flowPulse/demoReplay.ts](../src/flowPulse/demoReplay.ts)：离线演示回放器，支持复现样本日全天 Flow Pulse 脉冲演化。

---

## 5. 已知架构缺口：DO 服务端上下文传参尚未全量打通

> [!WARNING]
> **给后续开发与 AI Agent 的重要提示**
> 在当前版本 [server/collectorDo.ts](../server/collectorDo.ts) 中，DO 每 5 秒调用 `calculate_flow_pulse` 时仅传入了：
> `{ fullTapeActive: true, netGexUsd, etMinutesOfDay, minutesToClose }`。
> **尚未从 DO 侧传入以下上下文参数**：`topGexNodes`、`callWallStrike`、`putWallStrike` 以及 `microstructure`（已验证 Pivot 历史）。
>
> 这意味着在仅依赖 DO 服务端计算结果的通道中：
> - Gate 4 中的 `nearTopGexNode`（`+5` 分）与基于节点/Wall `0.20%` / `5.0pt` 邻近度加权的 Bid absorption 规则默认处于休眠；
> - Branch C 的 `REV_MICRO_CONFIRMED` 以及 `CAUTION_CONFLICT` 中的反向 Pivot 检查条件默认不触发。
> 若后续需要激活服务端全量微结构共振，必须先在 DO 内存态对齐 5m Heatmap 节点（`topGexNodes`, `callWallStrike`, `putWallStrike`）与 K 线微结构 Pivot 缓存后一并透传，并在回测对照确认后更新本文档。

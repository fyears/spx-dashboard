# 04. Skewbot 模块：期权隐波曲面与结构量化

> **核心代码定位**：[shared/skewbotMath.ts](../shared/skewbotMath.ts) · [server/collectorDo.ts](../server/collectorDo.ts) · [server/apiCore.ts](../server/apiCore.ts) · [server/engine.ts](../server/engine.ts) · [src/skewbot.ts](../src/skewbot.ts) · [skewbot.html](../skewbot.html)

Skewbot 是系统的 0DTE（及多到期日）SPX 期权隐含波动率曲面（IV Surface）与微结构监控引擎。它的核心设计原则是**将“双边做市商真实报价曲面（Dealer IV）”与“实际成交价反推曲面（Paper IV）”剥离**，并全部采用**严格因果（Strict Causal）**算法实时计算，杜绝前瞻偏差（Look-ahead Bias）与回测漂移。

---

## 1. 数据源双路径与降级机制

Skewbot 的输入数据取决于账户所属券商凭证（`yehangshe` vs `futu`）、当前是否处于美股 RTH 时段以及是否观测 0DTE：

| 运行模式 | 主数据源 | 采集触发周期 | 消费额度 | 期限结构（Term Structure） | 状态判定 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DO Streaming 主路径（YHS + 0DTE + RTH）** | `MarketCollectorDO` 内存状态（YHS `/v1/nbbo/stream` 26 合约盘口 + `/v1/flow/stream` 60s 成交加权 IV） | DO `onFast5sTick` 每 **5s** 计算并广播 `['skewbot']` WS 通道 | **0 额外积分**（复用流式订阅） | 仅 0DTE 实时曲面的话前端补充或依赖 snapshot 期限节点 | 首选生产路径 |
| **Futu / 非 0DTE / 非 RTH 降级路径** | Worker/Node `/api/skewbot/spx/snapshot` 调 `MarketEngine` 拉取富途（Futu）多到期日期权链与快照 | 前端 [src/skewbot.ts](../src/skewbot.ts) 定时轮询快照接口 | 消耗富途快照/期权链配额 | 完整支持 Front + Back 多到期日（用于 `TermState`） | 自动 Fallback |

```mermaid
flowchart LR
  subgraph YHS["Yehangshe 流式输入（DO 内存 / 0 积分）"]
    NBBO["YHS /v1/nbbo/stream\n26 个 SPXW 0DTE 合约\nnbboBook 实时双边盘口"]
    FLOW["YHS /v1/flow/stream\n60s 按美元加权成交\ntxnIv（按 strike|right 聚合）"]
  end

  subgraph FUTU["Futu 降级输入（多到期日 / 非 RTH）"]
    CHAIN["MarketEngine 期权链快照\nbid / ask / last / futuDelta / futuGamma / OI"]
  end

  subgraph MATH["shared/skewbotMath.ts 统一计算核心"]
    T["expiryToYears\n精确到 16:00 ET 秒级剩余年化"]
    FWD["computeImpliedForward\nPut-Call Parity + Black-76 effSpot"]
    SOLVE["solveImpliedVol & enrichContracts\ndealerIv / bidIv / askIv / paperIv"]
    FDV["computeAtmStraddleIv & computeFixedDeltaNodes\nP10..ATM..C10 固定 Delta 曲线"]
    SHAPE["形态指标\n0d Tilt / Richness / Flex / Shear / Liquidity / Impulse"]
    CAUSAL["严格因果检测\nAlarm 阈值 / MAD+STD 峰值 / SurfaceRegime"]
  end

  subgraph OUT["输出与持久化"]
    WS["DO WS 广播（5s）\n-> skewbot.html 实时图表"]
    D1["D1 skewbot_points 表（批量写入）"]
    R2["R2 ARCHIVE_R2\nskewbot/ 流式增量归档"]
  end

  NBBO --> T
  FLOW --> SOLVE
  CHAIN --> T
  T --> FWD --> SOLVE --> FDV --> SHAPE --> CAUSAL
  CAUSAL --> WS
  CAUSAL --> D1 --> R2
```

---

## 2. 核心量化计算流水线（`shared/skewbotMath.ts`）

### 2.1 常数与基础时间折现：`expiryToYears`

- **无风险利率常数**：`RISK_FREE_RATE = 0.043`（年化 4.3%）。
- **固定 Delta 节点键值**：`FDV_KEYS = ['P10', 'P20', 'P25', 'P30', 'P40', 'ATM', 'C40', 'C30', 'C25', 'C20', 'C10']`。
- **`expiryToYears(expiry, nowMs, fallbackDteDays)`**：
  - 按 `expiry` 对应交易日的 **`16:00 ET`** 作为精准到期收盘时刻（自动探测 `20:00 UTC` 夏令时 vs `21:00 UTC` 冬令时，兼容 DST 切换日）。
  - 剩余时间下限钳位为 **45 秒**，防止临近收盘归零引发 BS 模型除零异常：
    $$T = \frac{\max\left(45,\ \lfloor (t_{\text{close}} - t_{\text{now}}) / 1000 \rfloor\right)}{365 \times 86400}$$
  - 若 `expiry` 缺失或解析失败，回退为 `Math.max(dteDays > 0 ? dteDays : 0.25, 0.05) / 365`。

### 2.2 隐含远期价与 Black-76 一致性：`computeImpliedForward`

为避免现货指数点数与期货/期权折溢价的微弱基差干扰 Put/Call 对称性，Skewbot 使用 Put-Call Parity 从实时双边盘口反推**隐含远期价 $F$**：

1. **筛选候选行权价**：选取满足 `bidPrice > 0 && askPrice >= bidPrice`（有效双边报价）且距离 `spot` 在 `maxDist = Math.max(25, spot * 0.006)` 以内的同 Strike Call/Put 对。
2. **平价推算**：
   $$F_K = K + (C_{\text{mid}} - P_{\text{mid}}) \cdot e^{rT}$$
3. **异常过滤与稳健取中位**：剔除 `|F_K - spot| > Math.max(25, spot * 0.008)` 的异常样本；取**距离 `spot` 最近的 3 个 ATM Strike 对**的 $F_K$ **中位数**作为 `impliedForward`（若有效配对不足，回退为 `spot`）。
4. **Black-76 等价现货换算**：后续所有 BS 价格、IV 求解及希腊字母均传入贴现后的有效标的价格：
   $$\text{effSpot} = F \cdot e^{-rT}$$

### 2.3 混合隐波求解器：`solveImpliedVol` 与 `enrichContracts`

- **求解算法（`solveImpliedVol`）**：采用 **Newton-Raphson + 二分法（Bisection）混合迭代**（最多 `24` 次迭代）：
  - 搜索边界：`[lo = 0.01, hi = 3.0]`（即 1% ~ 300% IV），初值 `vol = 0.20`，收敛容差 `1e-4`。
  - 内在价值校验：若目标权利金 `targetPrice <= intrinsic + 1e-4`，直接跳过（视为无有效时间价值）。
  - 单步若牛顿切线步长越出 `[lo, hi]` 或 Vega 过小，自动切换为区间二分，保证单调收敛且不会发散。
- **合约三轨 IV 拆解（`enrichContracts`）**：
  1. **`dealerIv`（做市商中间价 IV）**：**严格要求双边报价**（`bidPrice > 0 && askPrice >= bidPrice`），取 `(bid + ask) / 2` 反解；深度虚值零买价（Zero-Bid）合约一律记为 `null`，绝不污染曲面。
  2. **`bidIv` / `askIv`**：分别按 `bidPrice`（> 0 时）和 `askPrice` 反解买卖边界 IV。
  3. **`paperIv`（真实成交流 IV）**：优先读取 DO 60s Flow 流按 `${strike}|${right}` 聚合的 **USD 成交额加权平均 IV（`txnIv`）**；若过去 60s 无该合约成交流，则在 `bidPrice > 0 || lastPrice > 0.1` 条件下以 `lastPrice` 反解。
  4. **希腊字母**：基于 `dealerIv` 与 `effSpot` 调用 `bsDelta` / `bsGamma` 计算模型 Delta 与 Gamma（无 `dealerIv` 时回退至 `futuDelta` / `futuGamma`）。

---

## 3. 曲面结构、倾斜度与微结构指标

### 3.1 ATM Straddle IV 与固定 Delta 曲线（FDV）

- **`computeAtmStraddleIv`**：先计算各双边有效 Strike 的平均 `dealerIv`，再在精确的 **`impliedForward` 处做线性插值**，得到不随整数行权价跳跃的连续 `ATM IV`。
- **`computeFixedDeltaNodes`**：
  - Call 筛选 `delta in [0.04, 0.65]`，Put 筛选 `delta in [-0.65, -0.04]`（取 `|delta|`）。
  - 使用 `interpByDelta` 线性插值出 `P10, P20, P25, P30, P40, C40, C30, C25, C20, C10`；严格禁止越界外推（超出样本范围 `±0.03` 返回 `null`）。
  - `ATM` 优先取 `atmIv`，缺省取 `(C50 + P50) / 2`。
  - **`fdvSmoothed`**：在前端/流式状态中对过去 **`30_000 ms`（30s）** 滚动窗口内的 FDV 节点取算术均值，用于抑制盘口 5s 闪烁噪音。

### 3.2 四大形态与定价偏离指标

| 指标 | 核心函数 | 数学定义与区间 | 业务含义 |
| :--- | :--- | :--- | :--- |
| **0d Tilt（倾斜度）** | `computeWingTilt` | **Dealer 口径**：Call 取 `(C25 - ATM) / ATM`，Put 取 `-(P25 - ATM) / ATM`。<br>**Paper / 降级口径**：在标准化偏度 $z = \frac{\ln(K/F)}{\text{ATM}\cdot\sqrt{T}}$ 区间 `[0.05, 1.25]`（Call）或 `[-1.25, -0.05]`（Put）内，拟合过原点 OLS 斜率并乘以 $0.6745$（25D 正态分位折算）：$\frac{\sum z(y - 1)}{\sum z^2} \times 0.6745$（其中 $y = \text{IV}/\text{ATM}$）。 | 衡量左右两翼相对 ATM 的陡峭程度；正值表示尾部翼比 ATM 更贵（通常 Put Tilt 显著为正）。 |
| **Richness（成交溢价）** | `enrichContracts` / Tilt 差 | `callRichness = callPaper - callDealer`<br>`putRichness = putDealer - putPaper`（按各端口径差定义） | 刻画主动成交流（Paper）相对做市商中间价（Dealer）的拥挤溢价方向。 |
| **Flex（翅膀凸度，0 基准）** | `computeFlexMetric` / `computeAnchoredWingFlex` | 范围钳位 **`[0, 6]`**。<br>• **单翼**：在 $|z| \in [0.25, 2.2]$ 上计算 `clamp(abs(sum(z*(y-1)) / sum(z^2)) * 10, 0, 6)`。<br>• **`FULL` 整体**：优先采用 **20D 蝶式凸度** `clamp(max(0, (0.5*(P20 + C20)/ATM - 1) * 10), 0, 6)`；若缺节点则取 Call 与 Put 单翼 Flex 均值。 | 衡量尾部翅膀整体隆起/外扩强度（Smile Curvature）；突发尾部扫单或恐慌买入会急剧推高 Flex。 |
| **Shear（曲面错位/剪切度）** | `computeShearMetric` | 在指定 $z$ 区间（Call `[-0.25, 2.5]`、Put `[-2.5, 0.25]`、Full 为 OTM 且 `|z| <= 2.5`）上拟合**二次多项式** $y = a + bx + cx^2$（`fitQuadratic`，至少需 4 个点），返回最大残差乘 100：`maxResidual * 100`。 | 捕捉特定单个 Strike 出现局部流动性断层、钉扎（Pinning）或异常报价跳变（正常平滑曲面 Shear 较低，局部错位时飙升）。 |

### 3.3 流动性摩擦、重定价冲量与 Front GEX

1. **流动性桶（`computeLiquidityBuckets`）**：
   - 将合约按 `(CALL | PUT) × (OTM | ITM)` 分成 4 桶。
   - 单个合约流动性摩擦系数公式：
     $$\text{Friction} = \frac{\text{relSpreadPct}}{\sqrt{\text{avgSize}}}, \quad \text{relSpreadPct} = \frac{\text{ask} - \text{bid}}{\text{mid}} \times 100, \quad \text{avgSize} = \frac{\text{bidVol} + \text{askVol}}{2}$$
   - 若 `avgSize === 0` 则该合约计为 `null`。数值越小代表盘口越厚、价差越窄。
2. **重定价冲量（`repricingImpulse`）**：
   - 度量两翼 Flex 的边际加速扩张：
     $$\text{CallImpulse} = \max(0, \text{callFlex}_D - \text{callFlex}_{D, t-1}) + 0.35 \cdot \text{callFlex}_D$$
   - Put 同理计算，`total = call + put`。
3. **Front GEX 优先级（`computeFrontGex` & DO 回填）**：
   - 基于期权链按合约计算：
     $$\text{GEX}_{\text{front}} = \sum \text{sign} \cdot \gamma \cdot \text{OI} \cdot 100 \cdot \text{spot}^2 \cdot 0.01 \quad (\text{Call 为 }+1,\ \text{Put 为 }-1)$$
   - 若 DO 流式采集阶段由于部分合约缺少实时 `OI` 导致算得 `0`，[server/collectorDo.ts](../server/collectorDo.ts) 会依次用 **5 分钟 Heatmap 0DTE `latestSpxNetGexUsd`** 或 **`opening_dealer_gex`（09:30/昨日收盘总 GEX）** 覆盖补齐，确保下游状态判断可靠。

---

## 4. 严格因果报警、状态机与历史回放重建

### 4.1 严格因果报警阈值与峰值判定

Skewbot 所有突刺报警和图上峰值标注均**仅回望当前时刻及以前窗口**（零未来函数）：

- **Flex 报警阈值（`computeCausalFlexAlarmThreshold`）**：
  - 取最近 **30 个**有效样本的中位数 `median_30`，阈值 = `max(1.8, 2.5 * median_30)`（同时兼容旧版 `[0.45..1.6]` 量纲输入）。
- **峰值触发条件（`isCausalPeakPoint`）**：
  - 基础约束：有效历史序列长度 `history.length >= 10`，且距离上一个同向峰值满足 **`120_000 ms`（2 分钟）冷却期**。
  - 稳健离散尺度：
    $$\text{scale} = \max\left(1.4826 \cdot \text{MAD},\ 0.75 \cdot \sigma,\ 0.06 \cdot |\text{median}|\right)$$
  - **Flex 峰值门控**：当前值同时满足 $\ge \max(1.8, 2.5 \cdot \text{median})$，且 $> \text{median} + 2.4 \cdot \text{scale}$，且 $> \text{prev} \times 1.05$。
  - **Shear 峰值门控**：当前值同时满足 $\ge \max(4.0, 1.35 \cdot \text{median})$，且 $> \text{median} + 2.8 \cdot \text{scale}$，且 $> \text{prev} \times 1.12$。

### 4.2 期限结构与曲面 Regime 分类

- **期限形态（`classifyTermState`）**：要求至少 2 个到期节点；比较 `back ATM - front ATM`：
  - `> +0.006` -> **`Contango`**（正向远期升水，常态平稳结构）
  - `< -0.006` -> **`Backwardation`**（近月/0DTE 倒挂，短期事件/恐慌主导）
  - 介于 `[-0.006, +0.006]` -> **`Flat`**；节点不足 `< 2` -> **`Unknown`**。
- **曲面二维象限 Regime（`classifySurfaceRegime`）**：以 `highFlex = (flex ?? 0) >= 1.6` 与 `highShear = (shear ?? 0) >= 2.5` 划分 4 种市场结构：

| | `Shear < 2.5`（连续平滑） | `Shear >= 2.5`（局部错位/断层） |
| :--- | :--- | :--- |
| **`Flex >= 1.6`（高翅膀凸度）** | **`Wide & Smooth`**（高波动翼展开、定价一致） | **`Stressed & Dislocated`**（高压剧烈错位/流动性断裂） |
| **`Flex < 1.6`（平缓翅膀）** | **`Quiescent & Linear`**（平静线性、常态均衡） | **`Flat & Dislocated`**（整体平静但个别 Strike 畸变） |

### 4.3 存储裁剪与历史回放重建（`reconstructReplayFrame`）

- **前端会话缓存（[src/skewbot.ts](../src/skewbot.ts)）**：
  - 使用 `STORAGE_PREFIX = 'spx-skewbot.session.v2.'` 按日期持久化到浏览器 `localStorage`，仅在 RTH（`09:30–16:00 ET`）记录，单日 `session.series` 上限 **`2400` 点**（按 5s/点约覆盖全天 RTH 4.6 小时完整点位有余，超限滚动裁剪）。
  - **15 秒快照降采样嵌入**：每隔 **`15_000 ms`** 在点位中嵌入完整 `curveSnapshot`（`CompactCurveNode[]`：`{k, r, o, d, p, b, a}`，分别压缩记录 Strike、Right、OTM 标记、dealerIv、paperIv、bidIv、askIv）以及 `termSnapshot`。
  - **回放重建函数（`reconstructReplayFrame`）**：拖动回放时间轴至索引 `activeIdx` 时，优先向前回溯 `<= activeIdx` 的最近一条 `curveSnapshot` 恢复完整散点曲面；若该段缺失原始 `curveSnapshot`，则退化为读取该点保存的 **`FDV_REPLAY_NODES`（11 个固定 Delta 节点）**，利用反推公式
    $$K = \text{refPx} \cdot \exp\left(z \cdot \text{iv} \cdot \max(\sqrt{T},\ 0.012)\right)$$
    在横轴重建近似微笑曲线。
- **服务端数仓落盘（[server/store/schema.sql](../server/store/schema.sql) & [server/r2Archive.ts](../server/r2Archive.ts)）**：
  - DO 批量写入主 D1 表 **`skewbot_points`**（复合主键 `(session_date, front_expiry, time_sec)`），并在 DO 侧同步经流式归档通道写入 **`ARCHIVE_R2` 的 `skewbot/` 前缀 Gzip NDJSON** 永久留存（由流式管道全量持久化，不经每小时 `:15` Cron D1 导出器重复导出），供跨日复盘与离线定量回测。

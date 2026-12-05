# 04. Skewbot 模块：期权隐波曲面与结构量化

> **核心代码定位**：[shared/skewbotMath.ts](../shared/skewbotMath.ts) · [server/collectorDo.ts](../server/collectorDo.ts) · [server/apiCore.ts](../server/apiCore.ts) · [server/engine.ts](../server/engine.ts) · [src/skewbot.ts](../src/skewbot.ts) · [skewbot.html](../skewbot.html)

Skewbot 是系统的 0DTE（及多到期日）SPX 期权隐含波动率曲面（IV Surface）与微结构监控引擎。它的核心设计原则是**将“双边做市商真实报价曲面（Dealer IV）”与“实际成交价反推曲面（Paper IV）”剥离**，并全部采用**严格因果（Strict Causal）**算法实时计算，杜绝前瞻偏差（Look-ahead Bias）与回测漂移。

---

## 1. 数据源双路径与降级机制

Skewbot 的输入数据取决于账户所属券商凭证（`yehangshe` vs `futu`）、当前是否处于美股 RTH 时段以及是否观测 0DTE：

| 运行模式 | 主数据源 | 采集触发周期 | 消费额度 | 期限结构（Term Structure） | 状态判定 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DO Streaming 主路径（YHS + 0DTE + RTH）** | `MarketCollectorDO` 内存状态（YHS `/v1/nbbo/stream` 26 合约盘口 + `/v1/flow/stream` 单腿净成交流） | DO `onFast5sTick` 每 **5s** 计算并广播 `['skewbot']` WS 通道 | **0 额外积分**（复用流式订阅） | 仅 0DTE 实时曲面的话前端补充或依赖 snapshot 期限节点 | 首选生产路径 |
| **Futu / 非 0DTE / 非 RTH 降级路径** | Worker/Node `/api/skewbot/spx/snapshot` 调 `MarketEngine` 拉取富途（Futu）多到期日期权链与快照 | 前端 [src/skewbot.ts](../src/skewbot.ts) 定时轮询快照接口 | 消耗富途快照/期权链配额 | 完整支持 Front + Back 多到期日（用于 `TermState`） | 自动 Fallback |

```mermaid
flowchart LR
  subgraph YHS["Yehangshe 流式输入（DO 内存 / 0 积分）"]
    NBBO["YHS /v1/nbbo/stream\n26 个 SPXW 0DTE 合约\nnbboBook 实时双边盘口"]
    FLOW["YHS /v1/flow/stream\n多腿过滤 + 60s 半衰期 EWMA 成交"]
  end

  subgraph FUTU["Futu 降级输入（多到期日 / 非 RTH）"]
    CHAIN["MarketEngine 期权链快照\nbid / ask / last / futuDelta / futuGamma / OI"]
  end

  subgraph MATH["shared/skewbotMath.ts 统一计算核心"]
    T["expiryToYears\n精确到 16:00 ET 秒级剩余年化"]
    FWD["computeImpliedForward\nPut-Call Parity + Black-76 effSpot"]
    SOLVE["solveImpliedVol & enrichContracts\nCboe VIX 双零买价截断 + 60s EWMA Paper 溢价"]
    FDV["3-Strike ATM 平滑 & Huber-SVI\nP10..ATM..C10 固定 Delta 曲线"]
    SHAPE["正交形态指标\nWLS Tilt / 1.0基准 Flex / Huber-SVI Shear / Liquidity"]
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
  - 剩余时间下限钳位为 **60 秒**，防止临近尾盘归零引发 BS 模型发散：
    $$T = \frac{\max\left(60,\ \lfloor (t_{\text{close}} - t_{\text{now}}) / 1000 \rfloor\right)}{365 \times 86400}$$
  - 若 `expiry` 缺失或解析失败，回退为 `Math.max(dteDays > 0 ? dteDays : 0.25, 0.05) / 365`。

### 2.2 隐含远期价与 Black-76 一致性：`computeImpliedForward`

为避免现货指数点数与期货/期权折溢价的微弱基差干扰 Put/Call 对称性，Skewbot 使用 Put-Call Parity 从实时双边盘口反推**隐含远期价 $F$**：

1. **筛选候选行权价**：选取满足 `bidPrice > 0 && askPrice > bidPrice`（非零非锁盘有效双边报价）且距离 `spot` 在 `maxDist = Math.max(25, spot * 0.008)` 以内的同 Strike Call/Put 对，优先按 `|C_mid - P_mid|` 升序挑选最接近平值平价的配对（次序按距离 `spot` 最近）。
2. **平价推算**：
   $$F_K = K + (C_{\text{mid}} - P_{\text{mid}}) \cdot e^{rT}$$
3. **异常过滤与稳健取中位**：剔除 `|F_K - spot| > Math.max(25, spot * 0.012)` 的异常样本；取**最贴近平价的 3 个 ATM Strike 对**的 $F_K$ **中位数**作为 `impliedForward`（若有效配对不足，回退为 `spot`）。
4. **Black-76 等价现货换算**：后续所有 BS 价格、IV 求解及希腊字母均传入贴现后的有效标的价格：
   $$\text{effSpot} = F \cdot e^{-rT}$$

### 2.3 混合隐波求解器、Cboe VIX 截断与实时 EWMA Paper 曲线

- **求解算法（`solveImpliedVol`）**：采用 **Newton-Raphson + 二分法（Bisection）混合迭代**（最多 `24` 次迭代）：
  - 搜索边界：`[lo = 0.01, hi = 3.0]`（即 1% ~ 300% IV），初值 `vol = 0.20`，收敛容差 `1e-4`。
  - 内在价值校验：若目标权利金 `targetPrice <= intrinsic + 1e-4`，直接跳过（视为无有效时间价值）。
  - 单步若牛顿切线步长越出 `[lo, hi]` 或 Vega 过小，自动切换为区间二分，保证单调收敛且不会发散。
- **OTM 拼接与 Cboe VIX 远翼截断（`truncateWingVix` / `buildCleanOtmSmile`）**：
  - 构造波动率微笑时采用 **OTM-only 拼接**（$K < F$ 取 Put，$K > F$ 取 Call，$K \approx F$ 取双边平值近合约）。
  - 从近平值向双翼外侧依次扫描行权价：剔除 `bidPrice <= 0` 或 `askPrice <= bidPrice` 的合约；**一旦连续遇到 2 个 `bidPrice <= 0` 的相邻行权价，立即截断其外侧全部合约**（彻底隔离尾翼废报价/孤立错价）。
  - 结合 `normPdf(z) >= 0.02` 过滤极深虚值零 Vega 噪声；每个样本点赋予流动性权重 $w_i = \frac{\text{vega}_i}{\max(0.01,\ \text{relSpread}_i)}$。
- **合约三轨 IV 拆解与 EWMA Paper 溢价状态机（`updatePaperEdgeState` & `enrichContracts`）**：
  1. **`dealerIv`（做市商中间价 IV）**：**严格要求严格双边报价**（`bidPrice > 0 && askPrice > bidPrice`），取 `(bid + ask) / 2` 反解；零买价（Zero-Bid）或倒挂/锁盘合约一律记为 `null`。
  2. **`bidIv` / `askIv`**：分别按 `bidPrice`（> 0 时）和 `askPrice`（`> bidPrice` 时）反解买卖边界 IV。
  3. **`paperIv`（严格因果单腿 EWMA 成交流 IV）**：
     - DO 入流阶段过滤 `kind === 'package'`、`leg_count > 1`、`strategy != null` 或 `contains_stock_leg` 的多腿/跨期脏成交。
     - 每笔净单腿成交到达时，用当时同步 `effSpot` 反解成交隐含波动率，计算相对报价让利溢价 $\text{edge}_0 = \sigma_{\text{txn}} - \sigma_{\text{dealer}}$，按 **半衰期 60 秒（`PAPER_HALF_LIFE_MS = 60_000`）** 衰减更新每合约账本 `(W_k, S_k)`：
       $$\text{edge}_{\text{ewma}} = \frac{S_k}{W_k + w_{\text{prior}}}, \quad w_{\text{prior}} = 8,\quad \sigma_{\text{paper}}(K,t) = \sigma_{\text{dealer}}(K,t) + \text{edge}_{\text{ewma}}(K,t)$$
     - **严禁无流回退**：若当日无有效单腿成交或账本权重衰减至可忽略（`< 1e-6`），所有 `paperIv` 与下游 `Paper Tilt` / `Richness` / `Paper Flex` 一律返回 **`null`**（绝不退化用 `lastPrice` 或 Dealer 中价伪造）。
  4. **希腊字母**：基于 `dealerIv` 与 `effSpot` 调用 `bsDelta` / `bsGamma` / `bsVega` 计算模型 Delta、Gamma 与 Vega。

---

## 3. 曲面结构、正交斜率/凸度与微结构指标

### 3.1 3-Strike ATM 平滑、Huber-SVI 光滑曲面与固定 Delta 曲线（FDV）

- **`computeAtmStraddleIv`（3-Strike ATM 平滑）**：在距离 `impliedForward` 最近的平值行权价 $K_0$ 及相邻 $K_{-1}, K_{+1}$ 上计算 `0.50 * sigma(K0) + 0.25 * sigma(K_{-1}) + 0.25 * sigma(K_{+1})`（缺邻近行权价时自动按可用权重重归一；极窄双行权价场景降级取插值/均值），抑制单一整数行权价跳跃与盘口闪烁。
- **`fitHuberSvi`（5 参数 Huber-IRLS 原始 SVI 光滑理论曲面）**：
  - 当净 OTM 有效行权价总数 **$N \ge 10$ 且看涨/看跌单翼均 $\ge 5$** 时，在总方差空间 $w_i = \sigma_i^2 T$ 拟合：
    $$w_{\text{svi}}(k) = a + b\left(\rho(k - m) + \sqrt{(k - m)^2 + s^2}\right)$$
  - 采用多初值网格 + 坐标优化 **Huber-IRLS** 迭代（相对 IV 残差阈值 $\delta_h = 0.015$）与流动性权重，强抗单点尖峰，保证光滑理论曲面不被局部异常拉偏。
- **`computeFixedDeltaNodes`**：
  - 当 `fitHuberSvi` 可用时，在观测量程内的 SVI 连续曲面上用二分法反解目标 Delta 对应行权价读取 `P10..P40, C40..C10`；样本不足或无 SVI 时平滑降级为单翼 1D 高斯核插值。严格禁止越界外推（超出观测 Delta 边界 `±0.03` 返回 `null`）。
  - `ATM` 取 3-Strike 平滑 `atmIv`。
  - **`fdvSmoothed`**：在前端/流式状态中对过去 **`30_000 ms`（30s）** 滚动窗口内的 FDV 节点取算术均值，用于抑制盘口 5s 闪烁噪音。

### 3.2 四大形态与定价偏离正交指标

| 指标 | 核心函数 | 数学定义与区间 | 业务含义 |
| :--- | :--- | :--- | :--- |
| **0d Tilt（正交斜率）** | `computeTiltFromSmile` | **过定点 $(0, 1)$ 的加权最小二乘（WLS）一阶斜率**：在核心交易翼段 `0.10 <= \|delta_i\| <= 0.45`（无 Delta 时降级 `0.20 <= \|z_i\| <= 2.0`），以 $y_i = \sigma_i / \sigma_{\text{atm}}$ 拟合：<br>$$\text{tilt} = \frac{\sum w_i z_i (y_i - 1)}{\sum w_i z_i^2}$$<br>• **符号约定**：Call 翼涨则 `callTilt > 0`（零轴上方）；Put 翼贵则 `putTilt < 0`（零轴下方）。 | 与官方及正交理论精确对齐的单翼标准化斜率（一阶矩）；仅反映斜率，不受翅膀凸度混染。 |
| **Richness（成交溢价）** | `updatePaperEdgeState` / Tilt 差 | `callRichness = callPaperTilt - callDealerTilt`<br>`putRichness = putDealerTilt - putPaperTilt`（任一侧为 `null` 时返回 `null`） | 两侧 **`> 0`** 均统一表示主动单腿成交流（Paper）在对应虚值翼支付高于做市商报价的偏度溢价。 |
| **Flex（1.0 基准正交曲率）** | `computeFlexFromSmile` | **中性基线 `1.0`**，分 Call 翼（$z > 0$）与 Put 翼（$z < 0$）各自过 $(0, 1)$ 拟合 **Huber-IRLS 正交二次模型** $y_i - 1 = \beta_1 z_i + \beta_2 z_i^2$：<br>• `callFlex = 1.0 + beta2_call`、`putFlex = 1.0 + beta2_put`、`fullFlex = 1.0 + 0.5*(beta2_call + beta2_put)`。<br>• **尾盘防发散保护**：单翼有效去重行权价 $\in [3, 4]$ 启用 L2 正则脊回归（`ridge = 0.05`）；**`< 3` 自动冻结返回 `null`**。 | 与 Tilt 严格正交的二阶微笑凸度（Curvature）；Huber 权重抗单点错价假阳性，`1.0` 之上代表翅膀展开扩张。 |
| **Shear（无量纲局部粗糙度）** | `computeShearFromSmile` | **分双模态按小数（Fraction）输出**（如 `0.015` = `1.5%` 相对偏离），单翼去重点数 **`< 3` 冻结返回 `null`**：<br>1. **主模式（$N \ge 10$ 且双翼均 $\ge 5$）**：Huber-SVI 相对残差 $L_\infty$ 范数 $\max_i \frac{\|\sigma_i - \sigma_{\text{svi}}(k_i)\|}{\sigma_{\text{atm}}}$。<br>2. **极速/降级模式**：邻近行权价局部三点割线折弯度（Local Kink）最大值 $\max \frac{\|\sigma_i - \sigma_{\text{secant},i}\|}{\sigma_{\text{atm}}}$。 | 专抓单一/局部 Strike 钉扎、流动性断层或局部错价尖峰；正常平滑宽曲面（高 Flex）下 Shear 仍保持极低，彻底解耦曲率与错位。 |

### 3.3 流动性摩擦、重定价冲量与 Front GEX

1. **流动性桶（`computeLiquidityBuckets`）**：
   - 将有效双边报价合约（过滤**深虚值噪声 `bidPrice < 0.10` 或 `|delta| < 0.05` 或 `avgSize <= 0`**）按 `(CALL | PUT) × (OTM | ITM)` 分成 4 桶。
   - 单个合约流动性摩擦系数公式（分母加入正则底数 `eps = 0.5` 防止 1 手薄盘口平方根爆炸）：
     $$\text{Friction} = \frac{\text{relSpreadPct}}{\sqrt{\text{avgSize}} + 0.5}, \quad \text{relSpreadPct} = \frac{\text{ask} - \text{bid}}{\text{mid}} \times 100, \quad \text{avgSize} = \frac{\text{bidVol} + \text{askVol}}{2}$$
   - 无有效合约（或历史 1m NBBO 无 `size` 字段 `avgSize === 0`）时整桶计为 **`null`**。数值越小代表盘口越厚、价差越窄。
2. **重定价冲量（`repricingImpulse`）**：
   - 度量两翼基于 `1.0` 中性线的边际超额曲率扩张（`excess = max(0, flex - 1.0)`）：
     $$\text{CallImpulse} = \max(0, \text{callFlex}_D - \text{callFlex}_{D, t-1}) + 0.35 \cdot \max(0, \text{callFlex}_D - 1.0)$$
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
  - 取最近 **30 个**有效样本相对 `1.0` 中性线的偏离中位数 $\text{medExcess} = \text{median}(\max(0, \text{flex}_i - 1.0))$，阈值 = `1.0 + max(0.06, 2.5 * medExcess)`。
- **峰值触发条件（`isCausalPeakPoint`）**：
  - 基础约束：有效历史序列长度 `history.length >= 10`，且距离上一个同向峰值满足 **`120_000 ms`（2 分钟）冷却期**。
  - 稳健离散尺度：
    $$\text{scale} = \max\left(1.4826 \cdot \text{MAD},\ 0.75 \cdot \sigma,\ 0.015\right)$$
  - **Flex 峰值门控**：当前值同时满足 $\ge 1.0 + \max(0.06, 2.5 \cdot \text{medExcess})$，且 $> \text{median} + 2.4 \cdot \text{scale}$，且 $> \text{prev} + 0.005$。
  - **Shear 峰值门控**：当前值同时满足 $\ge \max(0.035, 1.35 \cdot \text{median})$，且 $> \text{median} + 2.8 \cdot \text{scale}$，且 $> \text{prev} \times 1.12$。

### 4.2 期限结构与曲面 Regime 分类

- **期限形态（`classifyTermState`）**：要求至少 2 个到期节点；比较 `back ATM - front ATM`：
  - `> +0.006` -> **`Contango`**（正向远期升水，常态平稳结构）
  - `< -0.006` -> **`Backwardation`**（近月/0DTE 倒挂，短期事件/恐慌主导）
  - 介于 `[-0.006, +0.006]` -> **`Flat`**；节点不足 `< 2` -> **`Unknown`**。
- **曲面二维象限 Regime（`classifySurfaceRegime`）**：以 `highFlex = (flex ?? 1.0) >= 1.04` 与 `highShear = (shear ?? 0) >= 0.04` 划分 4 种市场结构：

| | `Shear < 0.04`（连续平滑 `< 4%`） | `Shear >= 0.04`（局部错位 `>= 4%`） |
| :--- | :--- | :--- |
| **`Flex >= 1.04`（高翅膀凸度）** | **`Wide & Smooth`**（高波动翼展开、定价一致） | **`Stressed & Dislocated`**（高压剧烈错位/流动性断裂） |
| **`Flex < 1.04`（平缓翅膀）** | **`Quiescent & Linear`**（平静线性、常态均衡） | **`Flat & Dislocated`**（整体平静但个别 Strike 畸变） |

### 4.3 存储裁剪与历史回放重建（`reconstructReplayFrame`）

- **前端会话缓存（[src/skewbot.ts](../src/skewbot.ts)）**：
  - 使用 `STORAGE_PREFIX = 'spx-skewbot.session.v2.'` 按日期持久化到浏览器 `localStorage`，仅在 RTH（`09:30–16:00 ET`）记录，单日 `session.series` 上限 **`2400` 点**（按 5s/点约覆盖全天 RTH 4.6 小时完整点位有余，超限滚动裁剪）。
  - **15 秒快照降采样嵌入**：每隔 **`15_000 ms`** 在点位中嵌入完整 `curveSnapshot`（`CompactCurveNode[]`：`{k, r, o, d, p, b, a}`，分别压缩记录 Strike、Right、OTM 标记、dealerIv、paperIv、bidIv、askIv）以及 `termSnapshot`。
  - **回放重建函数（`reconstructReplayFrame`）**：拖动回放时间轴至索引 `activeIdx` 时，优先向前回溯 `<= activeIdx` 的最近一条 `curveSnapshot` 恢复完整散点曲面；若该段缺失原始 `curveSnapshot`，则退化为读取该点保存的 **`FDV_REPLAY_NODES`（11 个固定 Delta 节点）**，利用反推公式
    $$K = \text{refPx} \cdot \exp\left(z \cdot \text{iv} \cdot \max(\sqrt{T},\ 0.012)\right)$$
    在横轴重建近似微笑曲线。
- **服务端数仓落盘（[server/store/schema.sql](../server/store/schema.sql) & [server/r2Archive.ts](../server/r2Archive.ts)）**：
  - DO 批量写入主 D1 表 **`skewbot_points`**（复合主键 `(session_date, front_expiry, time_sec)`），并在 DO 侧同步经流式归档通道写入 **`ARCHIVE_R2` 的 `skewbot/` 前缀 Gzip NDJSON** 永久留存（由流式管道全量持久化，不经每小时 `:15` Cron D1 导出器重复导出），供跨日复盘与离线定量回测。

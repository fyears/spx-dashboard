# 04. Skewbot 模块：期权隐波曲面与结构量化

> **核心代码定位**：[shared/skewbotMath.ts](../shared/skewbotMath.ts) · [server/collectorDo.ts](../server/collectorDo.ts) · [server/apiCore.ts](../server/apiCore.ts) · [server/engine.ts](../server/engine.ts) · [src/skewbot.ts](../src/skewbot.ts) · [src/skewbotCharts.ts](../src/skewbotCharts.ts) · [skewbot.html](../skewbot.html)  
> **官方交易手册与图像 OCR**：[07-skewbot-playbook.md](./07-skewbot-playbook.md)（Playbook 核心策略、7 张官网图逐字 OCR 及字段映射）

Skewbot 是系统的 0DTE（及多到期日）SPX 期权隐含波动率曲面（IV Surface）与微结构监控引擎。它的核心设计原则是**将“双边做市商真实报价曲面（Dealer IV）”与“实际成交价反推曲面（Paper IV）”剥离**，并全部采用**严格因果（Strict Causal）**算法实时计算，杜绝前瞻偏差（Look-ahead Bias）与回测漂移。

---

## 1. 数据源双路径与降级机制

Skewbot 的输入数据取决于账户所属券商凭证（`yehangshe` vs `futu`）、当前是否处于美股 RTH 时段以及是否观测 0DTE：

| 运行模式 | 主数据源 | 采集触发周期 | 消费额度 | 期限结构（Term Structure） | 状态判定 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **DO Streaming 主路径（YHS + GTH/RTH/Curb）** | `MarketCollectorDO` 内存状态（YHS `/v1/stream` 29 合约非对称盘口 + `/v1/flow/stream` 单腿净成交流；盘外用 `resolveSpxReferenceSpot`：`ES-basis`/`SPY*ratio`/PCP 解析现价） | DO `onFast5sTick` 每 **5s** 计算并广播 `['skewbot']` WS 通道（覆盖 `00:00–09:16` 早盘 GTH、`09:28–16:02` RTH、`16:03–17:02` Curb 次日合约与 `20:13–23:59` 夜盘 GTH；按 `activeSpxOptionExpiry` 自动滚动 `session_date`，非 RTH 静默无新报价时 30s 节流） | **0 额外积分**（复用流式订阅） | 仅当前主到期日实时曲面，前端在 RTH 通过 Futu `/api/skewbot/spx/snapshot` 补充并缓存远期 `termNodes`（历史回放严禁跨日混拼） | 首选生产路径 |
| **Futu / 非主到期 / 离线兜底路径** | Worker/Node `/api/skewbot/spx/snapshot` 调 `MarketEngine` 拉取富途（Futu）多到期日期权链与快照 | 前端 [src/skewbot.ts](../src/skewbot.ts) 定时轮询快照接口（非 RTH 且无 DO GTH/Curb 实时点时自动回显最近历史日） | 消耗富途快照/期权链配额 | `selectContractsForExpiry` 按波动率尺度 `±2.3σ` 采样（Front 65 档 / Back 35 档 + 7 个紧贴 ATM 行权价），保障 `P10..ATM..C10` 完整覆盖 | 自动 Fallback |

```mermaid
flowchart LR
  subgraph YHS["Yehangshe 流式输入（DO 内存 / 0 积分）"]
    NBBO["YHS /v1/stream option-quotes\n29 个 SPXW 0DTE 合约\nnbboBook 实时双边盘口 + 退订/过期逐出"]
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
- **固定 Delta 节点键值**：内部全量兼容键值 `FDV_KEYS = ['P10', 'P20', 'P25', 'P30', 'P40', 'ATM', 'C40', 'C30', 'C25', 'C20', 'C10']`；官网对标展示与 Term 轴主序列统一使用 **`FDV_DISPLAY_KEYS = ['P10', 'P20', 'P30', 'P40', 'ATM', 'C40', 'C30', 'C20', 'C10']`**（9 档）。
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
     - DO 通过 `filter: { tickers }` 订阅 `SPX/SPXW/SPXO/VIX/VIXW/SPY/QQQ` 与 `spotWatchlist` 全到期日及单/多腿（`order`+`package`）全量归档至 R2；在进入 Skewbot 消费端时通过 `classifyYehangsheFlowRow` 精确按 OCC `root === 'SPXW'` 与当日 0DTE 校验（排除月期权 `SPX`/`SPXO` 与 `SPXL`/`SPXS`/`SPXT`/`SPXU` 等杠杆 ETF 误匹配），并过滤 `kind === 'package'`、`leg_count > 1`、非 `'single'` 的 `strategy` 及 `contains_stock_leg` 多腿脏成交，同时以 `seenSpx0dteFlowByAggId`（5 分钟 TTL）按 `aggregate_id` 对上游累进重推快照做增量差额去重（忽略老版本退回），避免同一多笔聚合单被重复累加。
     - 每笔净单腿成交到达时，用当时同步 `effSpot` 反解成交隐含波动率，计算相对报价让利溢价 $\text{edge}_0 = \sigma_{\text{txn}} - \sigma_{\text{dealer}}$，按 **半衰期 60 秒（`PAPER_HALF_LIFE_MS = 60_000`）** 衰减更新每合约账本 `(W_k, S_k)`：
       $$\text{edge}_{\text{ewma}} = \frac{S_k}{W_k + w_{\text{prior}}}, \quad w_{\text{prior}} = 8,\quad \sigma_{\text{paper}}(K,t) = \sigma_{\text{dealer}}(K,t) + \text{edge}_{\text{ewma}}(K,t)$$
     - **严禁无流回退**：若当日无有效单腿成交或账本权重衰减至可忽略（`< 1e-6`），所有 `paperIv` 与下游 `Paper Tilt` / `Richness` / `Paper Flex` 一律返回 **`null`**（绝不退化用 `lastPrice` 或 Dealer 中价伪造）。
  4. **希腊字母**：基于 `dealerIv` 与 `effSpot` 调用 `bsDelta` / `bsGamma` / `bsVega` 计算模型 Delta、Gamma 与 Vega。

---

## 3. 曲面结构、正交斜率/凸度与微结构指标

### 3.1 3-Strike ATM 平滑、Huber-SVI 光滑曲面与固定 Delta 曲线（FDV）

- **`computeAtmStraddleIv`（OTM 优先 3-Strike ATM 平滑）**：在距离 `impliedForward` 最近的平值行权价 $K_0$ 及相邻 $K_{-1}, K_{+1}$ 上计算 `0.50 * sigma(K0) + 0.25 * sigma(K_{-1}) + 0.25 * sigma(K_{+1})`（`K < F - 2.5` 优先取 OTM Put，`K > F + 2.5` 优先取 OTM Call，仅 `|K - F| <= 2.5` 均值双边；缺邻近行权价时自动重归一），防止临近收盘的宽价差 ITM 合约污染 ATM IV。
- **`fitHuberSvi`（5 参数 Huber-IRLS 原始 SVI 光滑理论曲面）**：
  - 当净 OTM 有效行权价总数 **$N \ge 10$ 且看涨/看跌单翼均 $\ge 5$** 时，在总方差空间 $w_i = \sigma_i^2 T$ 拟合：
    $$w_{\text{svi}}(k) = a + b\left(\rho(k - m) + \sqrt{(k - m)^2 + s^2}\right)$$
  - 采用多初值网格 + 坐标优化 **Huber-IRLS** 迭代（相对 IV 残差阈值 $\delta_h = 0.015$）与流动性权重，强抗单点尖峰，保证光滑理论曲面不被局部异常拉偏。
- **`computeFixedDeltaNodes`**：
  - 仅采纳 OTM 侧合约（`0.04 <= |delta| <= 0.62`）并将 **`(0.50, resolvedAtmIv)` 作为平值锚点压入 `puts`/`calls` 拟合数组**，防止实盘 `|delta|=0.45` 跨过 `0.50` 时 `P40`/`C40` 悬空脱落；当 `fitHuberSvi` 可用时，在观测量程内的 SVI 连续曲面上用二分法反解目标 Delta 对应行权价读取 `P10..P40, C40..C10`；样本不足或无 SVI 时平滑降级为单翼线性插值。严格禁止越界外推（超出观测 Delta 边界 `±0.03` 返回 `null`）。
  - `ATM` 取 3-Strike 平滑 `atmIv`。
  - **`fdvSmoothed`**：在前端/流式状态中对过去 **`30_000 ms`（30s）** 滚动窗口内的 FDV 节点取算术均值，用于抑制盘口 5s 闪烁噪音；前端 FDV 视图**默认关闭 `ATM norm`**（展示真实 `%` 年化 IV 及各翼展开幅度，用户可按需一键切换 `IV / ATM` 归一模式）。

### 3.2 四大形态与定价偏离正交指标

| 指标 | 核心函数 | 数学定义与区间 | 业务含义 |
| :--- | :--- | :--- | :--- |
| **0d Tilt（Delta 坐标正交斜率）** | `computeTiltFromSmile` | **过定点 $(0, 1)$ 的 Delta 坐标加权稳健一阶斜率**：在 `0.03 <= \|delta_i\| <= 0.48` 区间，以归一化 Delta 距 $x_i = 0.50 - \|\delta_i\|$、相对波动偏离 $y_i = \sigma_i / \sigma_{\text{atm}} - 1$，按流动性 × $\sqrt{\|\delta\|}$ 权重拟合 `y = slope * x`（输出钳位 `[-4.0, +4.0]`）：<br>• **Dealer 盘口**：以 `median(y/x)` 初始化并运行 8 轮 Huber-IRLS（$\delta_h = 0.035$）抗单点坏报价。<br>• **Paper 成交流**：采用 `robust = false` WLS，保留集中于 1–2 个行权价的真实成交偏度。<br>• **符号约定**：`sign = +1`（Call）/ `-1`（Put），Put 翼高企即 `putTilt < 0`，前端支持镜像翻折或叠加 **45m/当日 `0d avg`** 虚线基线。 | 与官方 Skewbot Delta 空间刻度（`-0.85..+1.5`）一致的单翼标准化斜率（一阶矩），跨日与跨标的量纲统一。 |
| **Richness（成交溢价离散信号 + 贵价点位）** | `updatePaperEdgeState` / `detectCausalRichnessArrows` / `findRichStrikes` | 仍计算连续单翼差值 `callRichness = callPaperTilt - callDealerTilt`、`putRichness = putDealerTilt - putPaperTilt`；可视化**不再单独绘制 Rich C/P 曲线**，而是通过：<br>1. `detectCausalRichnessArrows`：仅当偏度溢价 `>= 0.045` 且突破 45m 严格因果稳健门限 `max(0.05, med + 1.15 * max(1.4826 * MAD, 0.02))`（`240s` 冷却期）时，在 Tilt 主图叠加 `▲`/`▼` **离散箭头**。<br>2. `findRichStrikes`：筛选虚值段单合约满足 `paperIv - dealerIv >= max(0.0045, 0.30 * min(0.06, spreadIv))` 的贵价 Strike 并在侧边栏与 Curve 箭头直标。 | 精确回答官网定义的“**哪个时间与哪几个具体 Strike 的 Call/Put 成交相对做市商报价明显偏贵**”，而非孤立曲线噪声。 |
| **Flex（Delta 坐标 1.0 基准二阶曲率）** | `computeFlexFromSmile` | **中性基线 `1.0`**，在 `0.02 <= \|delta_i\| <= 0.49` 上分别对 Call 翼与 Put 翼以 $x_i = 0.50 - \|\delta_i\|$、$y_i = \sigma_i / \sigma_{\text{atm}} - 1$ 过 $(0, 0)$ 拟合正交二次模型 $y_i = b_1 x_i + b_2 x_i^2$，定义 **`Flex = 1.0 + 2.0 * b2`**（钳位于 `[0.25, 45.0]`）：<br>• 权重乘以 $\sqrt{\|\delta\|}$ 并上限钳位 `2.5 × median(w)`；常规脊正则 `ridge = 0.0001`（单翼 3–4 点 `ridge = 0.0015`，`< 3` 自动冻结返回 `null`）。<br>• **Dealer 盘口**使用 **15 轮重下降 Tukey-biweight IRLS**（`cCut = max(0.045, 4.685 * max(1.4826 * MAD, 0.012))`），**Paper 流**使用 8 轮 Huber（$\delta_h = 0.06$）。 | 与官网 `FLEX (0..45)` 量纲严丝合缝对齐的二阶微笑凸度（二阶导 $f'' = 2 b_2$），彻底抗单点极窄错价。 |
| **Shear（无量纲局部粗糙度）** | `computeShearFromSmile` | **分双模态按小数（Fraction）输出**（如 `0.015` = `1.5%` 相对偏离），单翼去重点数 **`< 3` 冻结返回 `null`**；默认限定在核心可交易微笑区 **`\|z\| <= 1.85`** 评估（不足 4 点时回退全集），消除远翼边界跳变导致的跨采样密度跳升：<br>1. **主模式（$N \ge 10$ 且双翼均 $\ge 5$）**：Huber-SVI 相对残差 $L_\infty$ 范数 $\max_i \frac{\|\sigma_i - \sigma_{\text{svi}}(k_i)\|}{\sigma_{\text{atm}}}$。<br>2. **极速/降级模式**：邻近行权价局部三点割线折弯度（Local Kink）最大值 $\max \frac{\|\sigma_i - \sigma_{\text{secant},i}\|}{\sigma_{\text{atm}}}$。 | 专抓单一/局部 Strike 钉扎、流动性断层或局部错价尖峰；正常平滑宽曲面（高 Flex）下 Shear 仍保持极低，彻底解耦曲率与错位。 |

### 3.3 流动性摩擦、重定价冲量与 Front GEX

1. **流动性桶（`computeLiquidityBuckets` & `stabilizeCausalLiquidity`）**：
   - 严格过滤：**`bidPrice >= 0.10`、`askPrice > bidPrice`、`dealerIv !== null`、`delta !== null`、`relSpreadPct <= 100%`、`avgSize > 0`**；并限定 Delta 区间：**OTM `0.05 <= |delta| <= 0.55`**、**ITM `0.45 <= |delta| <= 0.92`**，剔除无 IV 深度实值合约造成的假高摩擦。
   - 单个合约流动性摩擦系数公式（分母加入正则底数 `eps = 0.5` 防止 1 手薄盘口平方根爆炸）：
     $$\text{Friction} = \frac{\text{relSpreadPct}}{\sqrt{\text{avgSize}} + 0.5}, \quad \text{relSpreadPct} = \frac{\text{ask} - \text{bid}}{\text{mid}} \times 100, \quad \text{avgSize} = \frac{\text{bidVol} + \text{askVol}}{2}$$
   - 各桶使用**稳健中位数（Median）**而非均值聚合，抗单合约 1 手极宽撤单噪声；前端与指标面板进一步通过 **`stabilizeCausalLiquidity`**（仅回望 `j <= i`、最多 5 个/`30_000 ms` 因果窗口取中位数）消除 `15:50` 类单帧盘口瞬时闪断尖峰，且对 60s 采样数据保持原值不变。
2. **重定价冲量（`repricingImpulse`）**：
   - 通过 `findImpulseBaselinePoint` 寻找距离当前至少 `30s`（至多 `180s`）前的参考帧（60s 采样即前一帧，5s 采样稳定对比 30–35s 前），度量基于 `1.0` 中性线的 Delta 空间曲率边际扩张：
     $$\text{CallImpulse} = \max(0, \text{callFlex}_D - \text{callFlex}_{D, \text{base}}) + 0.35 \cdot \max(0, \text{callFlex}_D - 1.0)$$
   - Put 同理计算，`total = call + put`。
3. **Front GEX 优先级（`computeFrontGex` & DO 回填）**：
   - 基于期权链按合约计算：
     $$\text{GEX}_{\text{front}} = \sum \text{sign} \cdot \gamma \cdot \text{OI} \cdot 100 \cdot \text{spot}^2 \cdot 0.01 \quad (\text{Call 为 }+1,\ \text{Put 为 }-1)$$
   - 若 DO 流式采集阶段由于部分合约缺少实时 `OI` 导致算得 `0`，[server/collectorDo.ts](../server/collectorDo.ts) 会依次用 **5 分钟 Heatmap 0DTE `latestSpxNetGexUsd`** 或 **`opening_dealer_gex`（09:30/昨日收盘总 GEX）** 覆盖补齐，确保下游状态判断可靠。

---

## 4. 严格因果报警、状态机与历史回放重建

### 4.1 严格因果报警阈值与峰值判定

Skewbot 所有突刺报警和图上峰值标注均**仅回望当前时刻及以前窗口**（零未来函数），并通过 `buildCausalHistoryValues` 在 **15–30 分钟**因果窗内将高密 5s 点按 `>= 25s` 间隔重采样（保留紧邻前值 `prev`，最多 30 样本，采样密度不足 12 点时回退原序列），确保 5s 流式与 60s 历史拥有一致的时间尺度：

- **Flex 报警阈值（`computeCausalFlexAlarmThreshold`）**：
  - 取因果基线窗口内有效样本相对 `1.0` 中性线的偏离中位数 $\text{medExcess} = \text{median}(\max(0, \text{flex}_i - 1.0))$，阈值 = `1.0 + max(2.5, 2.2 * medExcess)`。
- **峰值触发条件（`isCausalPeakPoint`）**：
  - 基础约束：有效历史序列长度 `history.length >= 10`，且距离上一个同向峰值满足 **`120_000 ms`（2 分钟）冷却期**。
  - 稳健离散尺度（`Flex` 下限 `0.25`，`Shear` 下限 `0.003`）：
    $$\text{scale}_{\text{flex}} = \max\left(1.4826 \cdot \text{MAD},\ 0.75 \cdot \sigma,\ 0.12 \cdot |\text{median} - 1.0|,\ 0.25\right)$$
  - **Flex 峰值门控**：当前值同时满足 $\ge 1.0 + \max(2.5, 2.2 \cdot \text{medExcess})$，且 $> \text{median} + 2.2 \cdot \text{scale}$，且超额曲率 $(\text{cur}-1) > (\text{prev}-1) \times 1.1$。
  - **Shear 峰值门控**：当前值同时满足 $\ge \max(0.035, 1.6 \cdot \text{median})$，且 $> \text{median} + 2.8 \cdot \text{scale}$，且 $> \text{prev} \times 1.15$。
- **8 日实证摸顶预警线与提示（`computeCausalCallFlexTopSignals`）**：
  - 先对 `flex.callDealer` 与 `tilt.callDealer` 执行全口径 `stabilizeCausalSeriesValues`（仅回望 `20s` 内最多 4 个样本的严格因果中值平滑，对 `>= 60s` 历史 1m 数据为严格恒等变换），消除 5s 单帧报价毛刺与分钟内多重检验偏差；再按 **1 分钟严格因果桶**（以先前已闭合分钟构建过去 30 分钟至少 15 点的平滑 `flexCall` 均值与无偏样本标准差）计算 **`30m +2σ` 橙色虚线**（`upper2s = mean30m + 2 * std`），并叠加当日累计因果均值 `callDealerAvg`（至少 15 分钟有效点）过滤，同时输出 `flexCall` 与 `callDealerTilt` 供 [src/skewbotCharts.ts](../src/skewbotCharts.ts) `renderFlexChart` 与 Hover Tooltip 同源绘制，确保 5s 实时流下曲线、圆点与触发阈值所见即所得。
  - 仅在美东 `<= 15:30:00 ET`、满足 `Z >= 2.0` 且 `callDealerTilt > callDealerAvg` 时判定 `rawTriggered = true`（15 分钟冷却期内首次标记 `episodeStart`）：在 `0d Flex` 主图右上/时间线标注 `▼ 摸顶做空`（正 GEX 时标注 `▼ 摸顶(正GEX)` 作谨空/多单止盈警示），同时在 Hover Tooltip（含实时 `Z` 值、Tilt 过滤状态与操作提示）及卡片标题徽标 `#badge-flex-top`（`▼ 摸顶做空` / 剩余 `15m` 窗口倒计时）同步提示；可通过顶部 `摸顶+2σ` 开关（`flex-top`）与系列胶囊 `30m +2σ`（`flex:top2s`）切换显隐。

### 4.2 期限结构与曲面 Regime 分类

- **期限形态（`classifyTermState`）**：要求至少 2 个到期节点；比较 `back ATM - front ATM`：
  - `> +0.006` -> **`Contango`**（正向远期升水，常态平稳结构）
  - `< -0.006` -> **`Backwardation`**（近月/0DTE 倒挂，短期事件/恐慌主导）
  - 介于 `[-0.006, +0.006]` -> **`Flat`**；节点不足 `< 2` -> **`Unknown`**。
- **曲面二维象限 Regime（`classifySurfaceRegime`）**：以 `highFlex = (flex ?? 1.0) >= 3.5` 与 `highShear = (shear ?? 0) >= 0.04` 划分 4 种市场结构：

| | `Shear < 0.04`（连续平滑 `< 4%`） | `Shear >= 0.04`（局部错位 `>= 4%`） |
| :--- | :--- | :--- |
| **`Flex >= 3.5`（高翅膀凸度）** | **`Wide & Smooth`**（高波动翼展开、定价一致） | **`Stressed & Dislocated`**（高压剧烈错位/流动性断裂） |
| **`Flex < 3.5`（平缓翅膀）** | **`Quiescent & Linear`**（平静线性、常态均衡） | **`Flat & Dislocated`**（整体平静但个别 Strike 畸变） |

### 4.3 存储裁剪、历史回放重建与前端可视化控制

- **前端会话缓存、时段开关与日期切换（[src/skewbot.ts](../src/skewbot.ts) & [src/skewbotCharts.ts](../src/skewbotCharts.ts)）**：
  - 使用 `STORAGE_PREFIX = 'spx-skewbot.session.v2.'` 按交易到期日（`sessionDate = activeSpxOptionExpiry`）持久化到浏览器 `localStorage`，合并保存并支持 `isSpxExtendedOptionEtTimestamp` 覆盖的 GTH/RTH/Curb 完整点位，单日 `session.series` 上限 **`2400` 点**。
  - **时段过滤开关（`时段`：`仅RTH` / `含GTH`，`localStorage` 键 `spx-skewbot.sessionMode.v1`）**：由 [shared/skewbotMath.ts](../shared/skewbotMath.ts) `filterSkewbotDisplaySeries(..., { includeExtended })` 统一裁剪：默认（或未显式固定且含 RTH 时）仅显示 `09:30–16:00 ET`；若当前会话仅存在 GTH/Curb 实时或已加载点（如早夜盘 GTH / Curb）则自动展示扩展时段，亦可一键切换 `含GTH` 查看完整跨夜曲面演化。**`computeCausalCallFlexTopSignals` 仍严格仅传入 RTH 点位（`includeExtended: false`），不污染日内 `30m +2σ` 统计基准**。
  - **常驻日期切换器、D1 历史拉取与加载过渡**：顶部栏在桌面与移动端均始终显示 `◀` / 日期下拉框 / `▶` 与日期状态徽标（`LIVE YYYY-MM-DD` / `最近 YYYY-MM-DD` / `回放 YYYY-MM-DD`），并同步 URL 查询参数 `?date=YYYY-MM-DD`。切换历史日期时直接查询在线热库 **`GET /api/skewbot/spx/history`**（读取 D1 / SQLite `skewbot_points` 表，**不从 R2 即时下载**；同时通过共享 `D1Store` 实例 `initDone` 幂等跳过 Worker 单请求内重复 DDL 初始化）。切换瞬间立即清空前一日期的图表、KPI、副标题、侧边栏诊断与 Curve/Term 帧并展示终端居中加载遮罩动画（`#sb-loading-overlay`），配合 `AbortController` + `historyReqSeq` 取消过期请求防止竞态覆盖，并对已完结历史日提供经服务端 `pointCount` 校验的 6 日内存 LRU 缓存（非 RTH 且当日无 GTH 实时流时自动切到最近交易日）。
  - **尾盘截断过滤绘制（`尾盘`：`全天` / `-5m` / `-30m`）**：顶部控制栏提供收盘前忽略时段选项（`localStorage` 键 `spx-skewbot.closeTrimMin.v1`），由 [shared/skewbotMath.ts](../shared/skewbotMath.ts) 的 `filterSkewbotDisplaySeries` / `isInCloseTrimWindow` 统一处理（DST 自适应：`全天` 保留 `09:30:00–16:00:00 ET` 或含扩展尾盘，`-5m` 截断 `[15:55:00, 16:00:00] ET`（含 Curb 时至 `17:02`），`-30m` 截断 `[15:30:00, 16:00:00] ET`；`窗口` 时长在尾盘截断之后应用）。该选项**仅过滤前端图表绘制、Y 轴自适应缩放、KPI/侧边栏读数、时间轴滑块与 Curve/Term 回放帧**，严禁影响原始数据录制与 SQLite/D1 持久化。
  - **图内隔离 Tooltip 与平滑交互**：7 张图表均通过 `.sb-series-bar` 注册表（`SUBCURVE_DEFS`）提供逐条子曲线的点选显示/隐藏切换（并与分组按钮双向同步）；悬停/点击对应图表时保留全屏同步时间十字准线，但**仅当前激活图表内部渲染其专属 Tooltip**（FDV 展示全部 9 档 `P10..ATM..C10`、Tilt 展示斜率与 `Rich` 箭头/点位等），严禁跨图混显无关指标；前端高频 5s Tilt/Flex/Shear 通过 `stabilizeCausalSeriesValues`（仅回望 `20s` 内最多 4 个样本的严格因果中值）去闪烁，对 60s 历史数据保持零失真；Curve 图基于核心 `|z| <= 2.5`、`<= 150%` IV 计算纵轴缩放范围（隔离极端 ITM/远翼点位挤压），Term 图以 $\sqrt{\text{DTE}}$（含最小间距保护）作为横轴刻度。
  - **15 秒快照降采样嵌入**：每隔 **`15_000 ms`** 在点位中嵌入完整 `curveSnapshot`（`CompactCurveNode[]`：`{k, r, o, d, p, b, a}`，过滤掉 `> 150%` 深度 ITM 噪声）以及 `termSnapshot`。
  - **回放重建与确定性重算（`reconstructReplayFrame` & `recomputeSkewbotPointFromCurveSnapshot`）**：
    - 拖动回放时间轴或处于历史日/非 RTH 视图时，优先向前回溯 `<= activeIdx` 的最近一条 `curveSnapshot` 恢复完整散点曲面并对齐 `curveSpot`/`curveTimestampMs`；若缺失则退化为 `FDV_REPLAY_NODES` 反推近似曲线。
    - **严禁跨日混拼 Term**：`reconstructReplayFrame` 仅在 `liveFrame.frontExpiry === exp` 时才附加实时远期节点；历史日期不再误拼接下一交易日（如 `2026-12-07`）的实时链数据。
    - `recomputeSkewbotPointFromCurveSnapshot` 支持按最新稳健管线从历史存储的 `curveSnapshot` 确定性重算指标。
- **服务端数仓落盘（[server/store/schema.sql](../server/store/schema.sql)、[server/r2Archive.ts](../server/r2Archive.ts) & [server/d1ArchiveExporter.ts](../server/d1ArchiveExporter.ts)）**：
  - DO 批量写入主 D1 表 **`skewbot_points`**（复合主键 `(session_date, front_expiry, time_sec)`）并在 DO 侧同步写原始流 **`skewbot/`**；同时在 v2 R2 Ground Truth 架构下，`d1ArchiveExporter.ts` 按日将全部 `skewbot_points`（统一覆盖 DO 路径与 `/api/skewbot/spx/points` Futu/前端写入）确定性收敛至 **`skewbot_points/SPX/{YYYY-MM-DD}/skewbot_points-SPX-{YYYYMMDD}.ndjson.gz`**（带 `sha256`、`finalized` 标记并支持 `r2Rehydrator.ts` 无损重灌），彻底消除双写分叉。

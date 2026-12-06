# 07. Skewbot Playbook 交易手册与官方图像 OCR 全记录

> **外部参考来源**：[`docs.skewbot.com/docs/playbook/`](https://docs.skewbot.com/docs/playbook/) · [`docs.skewbot.com/docs/`](https://docs.skewbot.com/docs/) · [`docs.skewbot.com/docs/glossary/`](https://docs.skewbot.com/docs/glossary/) · [`docs.skewbot.com/docs/views/tilt/`](https://docs.skewbot.com/docs/views/tilt/) · [`docs.skewbot.com/docs/views/flex/`](https://docs.skewbot.com/docs/views/flex/) · [`docs.skewbot.com/docs/views/fdv/`](https://docs.skewbot.com/docs/views/fdv/) · [`docs.skewbot.com/docs/controls/tilt/`](https://docs.skewbot.com/docs/controls/tilt/)  
> **仓库对应实现**：[docs/04-skewbot-module.md](./04-skewbot-module.md) · [shared/skewbotMath.ts](../shared/skewbotMath.ts) · [src/skewbotCharts.ts](../src/skewbotCharts.ts)

本文完整记录 Skewbot 官方 Playbook（*Trading Indices with Tilt, Flex, and ATM volatility*）的核心交易逻辑，以及官网页面上 **7 张原始示意图/实盘标注图的完整逐字 OCR（Verbatim OCR）结果**、字段映射与可检验量化假设。

---

## 1. 核心思想与理论框架

官方总览（`/docs/`）将 Skewbot 的交易哲学概括为一句话：

> *"Our experience is that price seeks liquidity. If we can model where that liquidity is, understand when it is given and taken away, we can better understand the gravity that pulls price."*

Playbook 的实盘方法论建立在两项核心处理之上：

1. **降维与归一化（Dimensionality Reduction & Normalization）**：将高维期权隐含波动率曲面（IV Surface）正交分解为 **ATM 基准波动率（水平位移）**、**Tilt（一阶偏度斜率）**、**Flex（二阶微笑曲率）** 与 **Shear（局部钉扎/错位粗糙度）**，并以 ATM IV 归一化使不同到期日、不同时段与不同指数（SPX / NDX）可直接横向比较。
2. **双市场参与者拆分与均值参照（Dealer vs Paper & Historical Avg）**：
   - **Dealer / Quote（做市商双边挂单）**：代表被动流动性提供者（Liquidity Providers）的库存风险报价。
   - **Paper / Txn（主动扫单成交）**：代表跨买卖价差成交的激进需求方（Aggressive Takers / Client Positioning）。
   - **均值基线（Average Profile）**：官方 UI 默认采用过去 **15 / 30 / 45 个交易日**按 **`09:30–16:00 ET` 划分为 13 个半小时分段**的历史均值（`quote average profile`）；本仓库当前 [src/skewbotCharts.ts](../src/skewbotCharts.ts) 的 `buildRunningCausalAvg` 则采用**严格因果当日累计均值**（随着历史积累充足后可平滑扩展为跨日半小时分段基线）。

---

## 2. 官方符号约定与本仓库字段映射表

验证官方 Playbook 时，**Put 侧正负号约定**最容易出错。经核对官网 `/docs/views/tilt/`、`/docs/controls/tilt/` 与本仓库 [shared/skewbotMath.ts](../shared/skewbotMath.ts)，二者在默认视图（官网 `invert puts` 关闭 / 本仓库 `ctrl.tiltFlip = false`）下**符号定义完全一致**：

| 官方概念 | 官网定义与图形方位 | 本仓库字段 / 函数 | 数值符号与业务含义 |
| :--- | :--- | :--- | :--- |
| **Call Tilt (`quote call` / `txn call`)** | 零轴上方（默认正区）；数值越高表示高行权价 Call 相对 ATM 越陡峭昂贵 | `tilt.callDealer` / `tilt.callPaper` (`sign = +1`) | `callTilt > avg`：上行（Upside）偏贵；`callTilt < avg`：上行（Upside）偏便宜 |
| **Put Tilt (`quote put` / `txn put`)** | 零轴下方（乘 `-1.0` 绘制）；越向下（更负）表示 Put 翼相对 ATM 越陡峭昂贵 | `tilt.putDealer` / `tilt.putPaper` (`sign = -1`) | **`putTilt < avg`（在均值线下方，更负）**：下行保护（Downside）**偏贵**；**`putTilt > avg`（在均值线上方，更接近 0 或为正）**：下行保护（Downside）**偏便宜** |
| **Richness（成交溢价）** | `Call richness = txn call Tilt − quote call Tilt`<br>`Put richness = quote put Tilt − txn put Tilt` | `tilt.callRichness` / `tilt.putRichness` / `detectCausalRichnessArrows` | 正值表示主动成交方（Paper）相对做市商挂单（Quote）在对应翼部支付了更高斜率溢价 |
| **Put / Call Flex** | 基于 `1.0` 线性基准的二阶微笑曲率；仅对前月/最近到期（Front Expiry）展示，配 `peaks` 垂直虚线报警 | `flex.{call,put,full}{Dealer,Paper}` / `detectCausalPeakSeries` | `txn put flex` 飙升 = 成交端 OTM Put 尾部凸度显著上翘；`txn call flex` 飙升 = 成交端 OTM Call 尾部凸度显著上翘；`quote flex spikes` = 做市商报价曲率突刺标定入场时机 |
| **ATM Volatility** | FDV 视图中的 `ATM` 蓝色曲线（3-Strike 平滑或平值跨式 IV） | `atmStraddleIv` / `fdvRaw.ATM` | `atm vol rising` → 动量延续（Continuation）；`atm vol dumping` → 均值回归买盘（Reversion Bid） |

---

## 3. 官方 Playbook 7 张图片完整 OCR 与逐图解析

> [!NOTE]
> 以下每节保留网页 HTML `alt` 描述、原始图片官方 URL，以及图片中**所有手写/标注/图例/坐标文本的逐字英文 OCR 记录（Verbatim OCR）**，不额外篡改原文拼写与大小写。

### 3.1 图 1：Bullish Tilt（看涨偏度）

- **官方页面标题**：`bullish tilt`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/bull-tilts.png`
- **HTML `alt`**：`Call and put tilts below their averages, with a note to look for long trades.`
- **逐字 OCR 记录**：
  ```text
  both tilts under their average:
  bullish skew, look for longs

  [图例/线标]
  call tilt average   (绿色虚线，位于上方)
  call tilt           (绿色实线，位于 call tilt average 下方)
  put tilt average    (浅红虚线，位于上方)
  put tilt            (红色实线，位于 put tilt average 下方)
  ```
- **判定条件与含义**：`callTilt < callAvg` **且** `putTilt < putAvg`。此时 Call 翼上行便宜（`upside cheap`）、Put 翼下行保护昂贵（`downside expensive`），市场处于典型的看涨偏度结构，**寻找做多机会（look for longs）**。

---

### 3.2 图 2：Bearish Tilt（看跌偏度）

- **官方页面标题**：`bearish tilt`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/bear-tilts.png`
- **HTML `alt`**：`Call and put tilts above their averages, with a note to look for short trades.`
- **逐字 OCR 记录**：
  ```text
  both tilts over their average:
  look for shorts

  [图例/线标]
  call tilt           (绿色实线，位于 call tilt average 上方)
  call tilt average   (绿色虚线，位于下方)
  put tilt            (红色实线，位于 put tilt average 上方)
  put tilt average    (浅红虚线，位于下方)
  ```
- **判定条件与含义**：`callTilt > callAvg` **且** `putTilt > putAvg`。此时 Call 翼上行昂贵（`upside expensive`）、Put 翼下行保护便宜（`downside cheap`），买盘脆弱、下方缺乏对冲支撑，**寻找做空机会（look for shorts）**。

---

### 3.3 图 3：Range-Bound Tilt（区间受限 / 黏滞盘面）

- **官方页面标题**：`range-bound tilt`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/range-tilts.png`
- **HTML `alt`**：`Call tilt above its average and put tilt below its average, with a note about a constrained market.`
- **逐字 OCR 记录**：
  ```text
  both tilts "outside" their averages:
  constrained, muddy tape. sell vol or just log off

  [图例/线标]
  call tilt           (绿色实线，位于 call tilt average 外侧/上方)
  call tilt average   (绿色虚线)
  put tilt average    (浅红虚线)
  put tilt            (红色实线，位于 put tilt average 外侧/下方)
  ```
- **判定条件与含义**：`callTilt > callAvg` **且** `putTilt < putAvg`（双翼同时向均值“外侧”张开，上下两侧翅膀皆贵）。市场被双边对冲与卖权压制，盘面受约束且黏滞泥泞（`constrained, muddy tape`），**适合卖波动率或干脆停止交易离场（sell vol or just log off）**。

---

### 3.4 图 4：Whippy Tilt（剧烈洗盘 / 局部区间剥头皮）

- **官方页面标题**：`whippy tilt`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/whippy-tilts.png`
- **HTML `alt`**：`Call tilt below its average and put tilt above its average, with a note about local price ranges.`
- **逐字 OCR 记录**：
  ```text
  both tilts "inside" their averages:
  whippy tape, look for larger local ranges to scalp

  [图例/线标]
  call tilt average   (绿色虚线，位于外侧/上方)
  call tilt           (绿色实线，位于内侧/下方)
  put tilt            (红色实线，位于内侧/上方)
  put tilt average    (浅红虚线，位于外侧/下方)
  ```
- **判定条件与含义**：`callTilt < callAvg` **且** `putTilt > putAvg`（双翼同时向零轴“内侧”收缩，上下两侧偏度皆低于常态陡度）。盘面表现为高反抽、剧烈洗盘的拉锯市（`whippy tape`），**适合在较大的局部波段区间内做高抛低吸剥头皮（look for larger local ranges to scalp）**。

---

### 3.5 图 5：ATM Volatility（平值波动率与 Tilt 联动实盘示例）

- **官方页面标题**：`ATM volatility`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/atm-vol.png`
- **HTML `alt`**：`Tilt and FDV charts with notes about ATM volatility, a reversal bid, and momentum.`
- **逐字 OCR 记录**：
  ```text
  [左图界面 UI 文本]
  NDX | Tilt | DTE: 21d, 28d, 35d (PM) | Avg: 45 market days | flip puts | reload | reset view | full day | live
  图例: txn C/P, quote C/P, richness C/P, spot
  曲线标注: 21d avg, 28d avg, 35d avg, 21d call, 28d call, 35d call, 21d put, 28d put, 35d put
  时间轴: 09:30 .. 14:00 | TILT (-1.8 .. 0.2) | SPOT (28600 .. 29900)

  [右图界面 UI 文本]
  NDX | FDV | DTE: 21d, 28d, 35d (PM) | Avg: 45 market days | ATM norm | reload | reset view | full day | live
  图例: ATM, spot
  曲线标注: 21d, 28d, 35d, 35d avg, 28d avg, 21d avg
  时间轴: 09:30 .. 14:00 | IV (0.1600 .. 0.3500) | SPOT (28600 .. 29900)

  [手写标注文本 - 绿色（右上，双箭头指向约 13:20-13:30 处 21d call/put 均跌破 21d avg）]
  call tilt under average
  put tilt under average
  --> upside cheap, downside expensive

  [手写标注文本 - 红色（左下，箭头指向 09:30-12:30 区间 21d put 高于 21d avg 的红括号）]
  put tilt over average
  -> downside cheap

  [手写标注文本 - 蓝色（中右，蓝括号标出约 13:25-13:35 处 21d/28d/35d ATM IV 急跌段）]
  atm vol dumping
  --> reversion bid

  [手写标注文本 - 红色（右下，红箭头顺着 09:45-13:20 处 ATM IV 持续抬升段）]
  atm vol rising
  --> continuation momo
  ```
- **实盘场景解析**：
  1. 早盘至 13:20 下跌波段中，左图 `21d put tilt` 持续处于 `21d avg` 上方（`downside cheap`，空头顺利延续），同时右图 `ATM IV` 从约 `0.20` 持续攀升至 `0.25`（`atm vol rising --> continuation momo`，波动率扩张确认下行趋势延续）。
  2. 在 `13:20–13:35` 局部急跌见底瞬间，左图 `call tilt` 与 `put tilt` 同步跌破各自 45 日均值（切换为 `upside cheap, downside expensive` 看涨偏度结构），同时右图多期限 `ATM IV` 迅速跳水泄压（`atm vol dumping --> reversion bid`），触发 Spot 强力反弹买盘。

---

### 3.6 图 6：Put Flex（成交端 Put 曲率抬升与做多入场）

- **官方页面标题**：`put flex`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/put-flex.png`
- **HTML `alt`**：`A put Flex chart and a price chart with marks for long entries.`
- **逐字 OCR 记录**：
  ```text
  [左上手写标注 - 绿色]
  when txn put flex is elevated
  look for longs

  [右侧图界面 UI 文本]
  NDX | Flex | full | peaks | GEX | reload | reset view | 1 Hour | live
  图例: txn C/P, quote C/P, spot
  时间轴: 10:40 .. 11:55 | FLEX (0.5 .. 8.5) | SPOT (30305 .. 30410)

  [底部手写标注 - 白色]
  look for quote flex
  spikes (vertical line marker + bell sound)
  for entries
  ```
- **图示与实战机制解析**：
  - **左侧结构草图**：白色竖线代表 ATM 轴；左侧（Put 翼）紫色虚线（`txn put wing`）相对红色虚线（`quote put wing`）大幅向上弯曲上翘（两条紫色箭头指向 ATM 方向），右侧（Call 翼）蓝色虚线与绿色虚线相对平缓。
  - **右侧 1 小时实盘图（`NDX Flex`, `10:40–11:55 ET`）**：三条紫色长箭头分别指向 `11:15`（`txn put flex ~5.9`）、`11:28`（`~4.7`）与 `11:37`（`~5.2`）的 `txn put flex` 显著高企脉冲，均对应 Spot 局部回调低点并随后拉升；图中 `10:52`、`11:06`、`11:43` 的垂直虚线标识 `quote flex` 突刺峰值（`vertical line marker + bell sound`），作为实际扣动做多扳机的入场时机信号。

---

### 3.7 图 7：Call Flex（成交端 Call 曲率抬升与做空入场）

- **官方页面标题**：`call flex`
- **图片 URL**：`https://docs.skewbot.com/images/playbook/call-flex.png`
- **HTML `alt`**：`A call Flex chart and price charts with marks for short entries.`
- **逐字 OCR 记录**：
  ```text
  [左上手写标注 - 红色]
  when txn call flex is elevated
  look for shorts

  [中左手写标注 - 白色]
  side note:
  quoted put tilt greater than its average:
  shorts are easy
  txn call tilt spiking over quote call tilt:
  longs hard

  [右侧上图 UI 文本]
  NDX | FLEX | 时间轴: 12:55 .. 14:10 | FLEX (-2 .. 34) | SPOT (30100 .. 30600)
  (两条粗蓝色箭头分别指向 13:30 txn call flex ~22 与 13:47 txn call flex ~25 峰值)

  [右侧下图 UI 文本]
  NDX | TILT | 时间轴: 12:55 .. 14:10 | TILT (-1.0 .. 1.4) | SPOT (30050 .. 30600)
  曲线标注: 0d avg (绿色虚线约 +0.25), 0d call (绿色实线), 0d put (红色实线), 0d avg (红色虚线约 -0.68)

  [底部手写标注 - 白色]
  look for quote flex
  spikes (vertical line marker + bell sound)
  for entries
  ```
- **图示与实战机制解析**：
  - **左侧结构草图**：白色竖线为 ATM 轴；右侧（Call 翼）蓝色虚线（`txn call wing`）相对绿色虚线（`quote call wing`）剧烈上翘弯曲（两条蓝色箭头指向 ATM 方向）。
  - **右侧双图实盘（`NDX FLEX` + `TILT`, `12:55–14:10 ET`）**：
    1. 上图 `txn call flex` 在 `13:30`（`~22`）与 `13:47`（`~25`）显著抬升，正对应 Spot 冲高见顶（`~30550–30600`）并随后单边回落至 `~30480`，同时垂直虚线标出 `quote flex` 突刺入场点。
    2. 下图 `TILT` 补充了两条关键辅助条件（`side note`）：① `0d put` 全程显著高于 `0d avg`（约 `-0.3..-0.5` vs `-0.68`，即 `quoted put tilt greater than its average: shorts are easy`）；② `txn call tilt`（青色）在 `13:20–13:55` 大幅上穿 `quote call tilt`（绿色）（即 `txn call tilt spiking over quote call tilt: longs hard`，对应本仓库 `callRichness > 0`），警示多头追高受阻、做空赔率占优。

---

## 4. 可检验量化假设矩阵（H1–H9）

> [!IMPORTANT]
> **历史数据回测边界**：基于 Yehangshe REST `1m NBBO`（`options.contract_quote_history`）补拉的历史日严格只用于验证 **Dealer 侧假设（`H1–H5`、`H8`、`H9a`）**；**Paper 侧假设（`H6`、`H7`、`H9b`）** 不可通过 1m/5m K 线准确重构，须以 DO RTH WebSocket 实时单腿 Flow 录制数据为准。完整论证与实测对照见 [03-data-pipeline-storage-cost.md](./03-data-pipeline-storage-cost.md) 第 5.3 节。

为便于在 `skewbot_points` 分钟级与 5 秒级 Ground Truth 数据上严格回测（零未来函数、按日拆解并做独立不重叠事件显著性检验），将 Playbook 全部交易命题凝练如下：

| 编号 | Playbook 规则 | 仓库严格因果判定表达式 | 预期对未来 Spot 的影响 |
| :--- | :--- | :--- | :--- |
| **H1** | Bullish Tilt | `tilt.callDealer < callAvg && tilt.putDealer < putAvg` | 未来收益 `ΔSpot > 0` 概率高于基准胜率 |
| **H2** | Bearish Tilt | `tilt.callDealer > callAvg && tilt.putDealer > putAvg` | 未来收益 `ΔSpot < 0` 概率高于基准胜率 |
| **H3** | Range-Bound Tilt | `tilt.callDealer > callAvg && tilt.putDealer < putAvg` | 未来局部波幅 `fwdRange` 收窄、方向效率降低 |
| **H4** | Whippy Tilt | `tilt.callDealer < callAvg && tilt.putDealer > putAvg` | 未来局部波幅 `fwdRange` 与路径折返度（chop）放大 |
| **H5a** | ATM Vol Rising | `ΔatmStraddleIv / atmStraddleIv > 0`（显著上升段） | 与前序动量同向延续：`sign(ΔSpot_fwd) == sign(ΔSpot_prev)` |
| **H5b** | ATM Vol Dumping | `ΔatmStraddleIv / atmStraddleIv < 0`（显著回落段） | 触发反转买盘：`ΔSpot_fwd > 0`（尤其在前期下跌后） |
| **H6** | Elevated Txn Put Flex | `flex.putPaper` 处于因果高分位且/或 `flex.putPaper > flex.putDealer` | 对应局部低点，未来 `ΔSpot_fwd > 0`（Look for longs） |
| **H7** | Elevated Txn Call Flex | `flex.callPaper` 处于因果高分位且/或 `flex.callPaper > flex.callDealer` | 对应局部高点，未来 `ΔSpot_fwd < 0`（Look for shorts） |
| **H8** | Quote Flex Spikes | `flexPeak` 或 `flex.{put,call,full}Dealer` 因果 Z-score 突刺 | 触发入场时点确认（配合 H6 做多 / H7 做空提升胜率） |
| **H9** | Side Notes | **H9a**：`tilt.putDealer > putAvg`；**H9b**：`tilt.callRichness` 突刺 | **H9a**：做空容易（`ΔSpot_fwd < 0` 胜率高）；**H9b**：做多艰难（`ΔSpot_fwd > 0` 胜率受压） |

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

---

## 5. 严格因果 6 日实证回测方法论与结论（2026-08 ~ 2026-12）

本节记录针对 `H1–H5`、`H8`、`H9a` 在 **6 个完整 RTH 交易日**上的严格因果实证回测方法、统计检验结果以及考虑滑点与不重叠持仓后的可执行交易结论。

### 5.1 样本范围、数据口径与无条件基准

- **样本日与行情背景**（均为完整 `09:31..16:00 ET`，每日 `390` 根 1m 截面、`0` 缺失间隔；核心检验窗口 `09:31..15:30 ET` 合计 **`n = 2,160`** 分钟，另附 `15:55 ET` 收盘前敏感性检验）：
  - **样本外 4 日（8–11 月，严格纯 `1m NBBO` + `flowWindow = null` 重算，`Paper` 泄漏 `= 0`）**：
    - `2026-08-31`（震荡微跌）：`7691.13 -> 7686.14`（`-4.99 / -0.06%`）
    - `2026-09-23`（单边下跌）：`7754.87 -> 7706.03`（`-48.84 / -0.63%`）
    - `2026-10-05`（强趋势上涨）：`7729.70 -> 7773.95`（`+44.25 / +0.57%`）
    - `2026-11-03`（温和震荡上涨）：`7552.35 -> 7568.92`（`+16.57 / +0.22%`）
  - **原 2 日（12 月基准样本）**：
    - `2026-12-03`（单边上涨）：`7354.04 -> 7405.98`（`+51.94 / +0.71%`）
    - `2026-12-04`（单边下跌）：`7350.97 -> 7297.07`（`-53.90 / -0.73%`）
- **6 日核心窗口无条件基准分布（`n = 2,160`）**：
  - `h = 5m`：`P(>0) = 51.0%`、`P(<0) = 48.8%`、`mean = -0.06pt`、`range = 4.91pt`、`eff = 0.462`
  - `h = 10m`：`P(>0) = 51.6%`、`P(<0) = 48.3%`、`mean = -0.09pt`、`range = 7.47pt`、`eff = 0.316`
  - `h = 15m`：`P(>0) = 52.0%`、`P(<0) = 47.9%`、`mean = -0.12pt`、`range = 9.36pt`、`eff = 0.250`
  - `h = 30m`：`P(>0) = 55.0%`、`P(<0) = 45.0%`、`mean = -0.05pt`、`range = 13.36pt`、`eff = 0.178`
- **研究边界说明**：4 个样本外历史日严格仅验证 **Dealer NBBO** 侧规则（`H1–H5`、`H8`、`H9a`）；涉及单腿成交流的 **Paper / Richness** 规则（`H6`、`H7`、`H9b`）待 DO 实时 WebSocket 录制积累足够多完整 RTH 样本后再作独立验证（参见 [03-data-pipeline-storage-cost.md](./03-data-pipeline-storage-cost.md) 第 5.3 节）。

### 5.2 严格因果与反过拟合检验框架（七重护栏）

1. **特征与滚动 Z-score 严格因果**：直接复用 [`shared/skewbotMath.ts`](../shared/skewbotMath.ts) 生成每个分钟点；所有滚动脉冲 Z-score（如 `QuoteCallFlex Z>=2.0`）仅使用当前点之前的历史窗口 `t-30..t-1`（至少 `15` 个有效样本）均值与标准差，**不包含 `t` 本身**，杜绝未来函数。
2. **多均值基准对照（防单一基准过拟合）**：针对 Playbook 的“当日/近期均值（`0d avg`）”，同时检验 5 种基准口径：
   - **`Baseline A`**：当日开盘至 `t` 的累计均值（至少 15 分钟预热）；
   - **`B30` / `B60`**：过去 `30m` / `60m` 因果滚动均值；
   - **`C_exp`**：仅使用当前交易日之前的历史日、按同半小时时间桶统计的扩展均值（5 日因果评测）；
   - **`LODO`**：留一法（Leave-One-Day-Out）按半小时时间桶统计的其他 5 日均值，用于检验跨日稳定性。
3. **自相关重叠修正与日一致性**：同时汇报重叠样本下的 **Newey-West `t`（`L = h`）**、按窗口 `h` 去重叠后的**独立事件精确双侧二项检验 `p`**，以及信号日胜率跑赢各自当天无条件基准的天数比例（`days+ / 6`）。
4. **样本外（OOS）对照**：将 8–11 月 `4` 日补拉样本与 12 月 `2` 日样本拆开交叉对比，过滤单样本日历过拟合。
5. **领先—滞后（Lead-Lag）Spearman 相关矩阵**：并列考察特征与过去收益（`past5 / 15 / 30`）及未来收益（`fwd5 / 10 / 15 / 30`）的相关性与逐日符号一致性，区分“滞后镜像反应”与“前瞻预测力”。
6. **执行延迟压力测试（`Lag-1m`）**：信号于 `t` 分钟收线确认后，强制延后至 `t+1` 入场、`t+1+h` 离场（`ret = spot[t+1+h] - spot[t+1]`），剔除微结构即时成交幻觉。
7. **空仓不重叠 + 扣费实战仓位模拟**：模拟真实交易者在同一时间仅持有一笔头寸（`i >= prev_exit_idx` 时才允许下次触发入场，决策严格滞后 `1m`），并按双边 **`0.50 pt`**（ES 约 2 tick）与 **`1.00 pt`**（保守滑点+点差）扣除成本，汇报总收益、单笔均值、盈亏比 `PF`、均值 `MFE`/`MAE` 与逐日盈亏拆解。

### 5.3 假设矩阵验证总览（H1–H9a：证伪 vs 存活）

| 假设 / 规则 | 验证样本与方法 | 核心实证统计结果 | 裁定与关键解释 |
| :--- | :--- | :--- | :--- |
| **H1 Bullish Tilt**<br>(`callD<avg & putD<avg` 做多) | 5 种基准 × 6 日 | • `Baseline A h=15m`：`WR=57.3% (+5.3pp)`，`Lag-1m` 独立事件 `29/44=65.9% (p=0.049)`<br>• **`C_exp h=15m`**：`WR=52.1% (+1.0pp, p=0.649)`<br>• **`LODO h=15m`**：`WR=51.6% (-0.4pp, p=0.905)` | **不稳健（仅依赖当日累计基准，跨日失效）**。仅反映日内相对自身早期偏移，不可用固定/跨日均值机械追涨。 |
| **H2 Bearish Tilt**<br>(`callD>avg & putD>avg` 做空) | 5 种基准 × 6 日 | • `Baseline A h=15m`：`WR=50.1% (+2.2pp, p=0.606)`<br>• `C_exp h=15m`：`WR=48.8% (+0.0pp)`；`LODO`：`50.4% (+2.4pp, p=0.550)` | **未成立 / 无显著预测力**。接近随机基准。 |
| **H3 Range vs H4 Whippy** | 3 基准振幅对比（`h=15m`） | `Whippy` 波幅大于 `RangeBound` 的天数：`Baseline A` **`5/6` 天**、`B60` **`3/6` 天**、`LODO` **`2/5` 天**（`08-31 / 09-23 / 12-04` 均倒挂，`11-03` `R` 样本为 `0`） | **基准敏感、不稳健**。不同日内均线口径下振幅排序频繁翻转。 |
| **H5a ATM IV Rising 动量延续** | `w=5m / 10m`, `> +1.5%` | • 延续率 `46.8%–48.5%`；`w=10m, h=15m` 独立延续率仅 **`30/79 = 38.0% (p=0.0422)`**<br>• Lead-Lag：`dATM_IV_5m` 与 `past5` 相关 **`-0.471`**，对 `fwd5..30` 仅 **`+0.012 ~ +0.054`** | **证伪（反而轻度均值回归）**。ATM IV 快速走高主要是前序下跌的同期镜像，无顺势延续信号。 |
| **H5b ATM IV Dumping 反转** | `<-1.5%` 无条件 vs `+PrevDn` | • 无条件做多失效（`w=5,h=5 WR=47.9%, -3.1pp, 0/6` 天）<br>• `IVDump+PrevDn (w=10,h=10)` bar 级 `59.7% (+8.1pp)`，但 `Lag-1m` 独立仅 `44/90=48.9% (p=0.916)`，空仓不重叠实战毛亏 `-24.00pt`（扣 `0.50pt` 后净亏 `-67.50pt`） | **淘汰**。bar 级别的高胜率主要来自重叠聚簇与即时入场，空仓不重叠 + 延迟入场后边际消失。 |
| **H8a QuotePutFlex 突刺做多** | `Z>=2.0` (`t-30..t-1`, `n=106`) | • `h=15m`：`WR=50.0% (-2.0pp, p=0.771)`；Lead-Lag 矩阵显示 `flex.putDealer` 在 **`6/6` 天**与 `fwd15` 呈负相关（`-0.03 ~ -0.32`） | **证伪**。Put 曲率抬升后市场继续承压概率更大，不支持盲目抄底。 |
| **H8b QuoteCallFlex 突刺做空** | `Z>=2.0` (`t-30..t-1`, `n=115`) | • `h=15m` 6 日胜率 **`60.0% (+12.1pp)`**（独立 `33/53=62.3%`）<br>• **OOS 4 日 `57.1% (+10.3pp)`**（独立 `22/36=61.1%`）与原 2 日 **`65.8% (+15.7pp)`** 一致<br>• **`Lag-1m`**：`h=5m 60.9% (+12.0pp)`（独立 `51/78=65.4%, p=0.009`）；`h=15m 62.6% (+14.7pp, mean=-1.77pt)`，**`5/6` 天跑赢基准** | **唯一跨样本稳健存活的核心信号**。对应 Call 翼过度弯曲、做市短 Gamma/买盘挤压后的 `5–15m` 短线均值回归（`h=30m` 后衰减至 `47.8%`）。 |
| **H9a PutTilt > Avg ("Shorts are easy")** | 5 基准 × `5m..30m` | 全部口径 `h=15m` 超额胜率 **`-3.0pp ~ +0.6pp`**（`C_exp` 独立 `24/63=38.1%`，`LODO` 仅 `1~2/6` 天正提升） | **证伪**。Put Tilt 高于均值多为伴随指标，单独做空没有任何统计优势。 |

> [!NOTE]
> **Lead-Lag 矩阵重要发现**：`callD - avgA` 与 `flex.putDealer` 在 `fwd15` 上分别出现了 **`6/6` 天全为负** 的 Spearman 相关（`-0.03 ~ -0.33` 与 `-0.03 ~ -0.32`），表明“Call 翼买盘偏贵相对当日均值的上冲”和“Put 曲率走高”在微结构上偏向温和利空（`callD > avgA` 随后恰好作为重要过滤器显著强化了 `H8b`）。

### 5.4 空仓不重叠 + 延迟入场 + 扣费实战评估与风控指引

以下为严格按 **`Lag-1m` 入场 + 空仓期间不重复开仓** 跑通的 6 日全样本组合结果（核心窗口 `09:31..15:30 ET`）：

| 策略口径 | 笔数 | 毛胜率 | 总毛利 / 笔均 | 毛 `PF` | 扣 `0.50pt` 后净利 (`PF`) | 扣 `1.00pt` 后净利 (`均值`) | 均值 `MFE / MAE` & 逐日特征 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :--- |
| **`QuoteCallFlex Z>=2.0` Short (`h=5m`)** | 74 | 68.9% | `+72.06pt` (`+0.97`) | 1.84 | `+35.06pt` (`1.35`) | `-1.94pt` (`-0.03`) | `5/6` 天正（`10-05 -7.5pt`）；对高滑点敏感 |
| **`QuoteCallFlex Z>=2.0` Short (`h=10m`)** | 59 | 62.7% | `+121.33pt` (`+2.06`) | 2.33 | `+91.83pt` (`1.89`) | `+62.33pt` (`+1.06`) | `5/6` 天正（剔除 `10-05` 后 `50` 笔 `+146.03pt, PF=3.23`） |
| **`QuoteCallFlex Z>=2.0` Short (`h=15m`)** | 53 | 60.4% | `+130.45pt` (`+2.46`) | 2.62 | `+103.95pt` (`2.14`) | `+77.45pt` (`+1.46`) | `MFE +6.23 / MAE -3.44`；剔除 `10-05` 后 `45` 笔 **`+164.56pt (+3.66), PF=4.54`** |
| **过滤增强：`Z>=2.0` & `callD > avgA` (`h=5m`)** | 57 | **73.7%** | `+73.83pt` (`+1.30`) | 2.28 | `+45.33pt` (`1.68`) | `+16.83pt` (`+0.30`) | **6/6 天全部为正**；反面 `callD<=avgA` (`19` 笔) 亏损 `-13.81pt (PF=0.62)` |
| **过滤增强：`Z>=2.0` & `callD > avgA` (`h=15m`)** | 43 | **67.4%** | `+121.84pt` (`+2.83`) | **3.23** | `+100.34pt` (`2.62`) | `+78.84pt` (`+1.83`) | `MFE +6.39 / MAE -2.99`；`10-05` 回撤收窄至 `-10.9pt`；反面 `callD<=avgA` (`13` 笔) 亏 `-3.65pt (PF=0.87)` |
| 对照淘汰：`Bullish Tilt (A)` Long (`h=15m`) | 41 | 63.4% | `+73.13pt` (`+1.78`) | 1.84 | `+52.63pt` (`1.56`) | `+32.13pt` (`+0.78`) | 仅依赖 `Baseline A`，跨日基准 `C_exp/LODO` 已证伪 |
| 对照淘汰：`H5b IVDump+PrevDn` Long (`h=10m`) | 87 | 48.3% | `-24.00pt` (`-0.28`) | 0.89 | `-67.50pt` (`0.73`) | `-111.00pt` (`-1.28`) | 不重叠 + 延迟后负期望（`12-04` 单日 `-72.7pt`） |
| 对照淘汰：`(callD - avgA) Z>=1.5` Short (`h=15m`) | 64 | 48.4% | `-44.39pt` (`-0.69`) | 0.70 | `-76.39pt` (`0.54`) | `-108.39pt` (`-1.69`) | Spearman 相关无法直接转化为独立空仓胜率 |

- **GEX 体制分层效应（`QuoteCallFlex Z>=2.0 Short`, `h=15m`）**：
  - **`netGexUsd < 0`（负 Gamma，覆盖 `11-03 / 12-03 / 12-04`）**：`19` 笔，胜率 **`68.4%`**，总赚 **`+81.74pt`**（笔均 **`+4.30pt`**, **`PF = 4.87`**）；
  - **`netGexUsd > 0`（正 Gamma，覆盖 `09-23 / 10-05 / 12-03 / 12-04`）**：`27` 笔，胜率 `55.6%`，总赚 `+25.97pt`（笔均 `+0.96pt`, `PF = 1.46`）；
  - **`netGexUsd == 0`（`08-31` 未关联开盘 GEX 历史日）**：`7` 笔，胜率 `57.1%`，总赚 `+22.74pt`（笔均 `+3.25pt`）。
- **实战交易指引与风控边界**：
  1. **定位为“局部上冲衰竭触发器”而非全天候方向系统**：当 `QuoteCallFlex` 出现 30m 因果滚动 **`Z >= 2.0`** 且满足 **`tilt.callDealer > 当日累计均值`**（若处于负 GEX 体制下弹道更优）时，适合作为 **多单高位精准减仓/止盈信号** 或 **`10–15` 分钟短空**（控制双边成本 `<= 0.50–1.00` SPX 点；若无 `callD > avgA` 共振则放弃做空）。
  2. **强趋势轧空风控**：在类似 `2026-10-05`（单边强上涨 `+44.25pt`）行情中，单纯 Call 翼弯曲脉冲会反复被趋势轧空（未过滤前当天 `8` 笔全负 `-34.1pt`，加 `callD > avgA` 后仍有 `4` 笔 `-10.9pt`），实盘必须附加单边动量过滤或硬止损线。
  3. **后续待补全维度**：本轮回测聚焦 Dealer NBBO；待 DO 实时 WebSocket 录制出足够多完整 RTH 交易日后，应对 `H6 / H7 / H9b`（`Txn Flex` 与 `Richness`）执行同等七重护栏检验，以确认实时单腿成交流是否能进一步补强底部反转做多与顺势趋势过滤能力。

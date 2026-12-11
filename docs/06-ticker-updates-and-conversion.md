# 06. Ticker 更新模式与 `SPX/ES/SPY`、`NDX/NQ/QQQ` 双向换算规范

> **核心代码定位**：[server/synth.ts](../server/synth.ts) · [server/stockFeed.ts](../server/stockFeed.ts) · [shared/wsBarAggregator.ts](../shared/wsBarAggregator.ts) · [shared/barSanitizer.ts](../shared/barSanitizer.ts) · [shared/resample.ts](../shared/resample.ts) · [shared/straddleRange.ts](../shared/straddleRange.ts) · [shared/heatmapRange.ts](../shared/heatmapRange.ts) · [src/chartPanel.ts](../src/chartPanel.ts) · [src/keyLevels.ts](../src/keyLevels.ts) · [src/main.ts](../src/main.ts)

本系统覆盖两条跨品种联动家族——**标普家族（`US..SPX` / `US.ESmain` / `US.SPY`）** 与 **纳指家族（`US..NDX` / `US.NQmain` / `US.QQQ`）**——以及任意美股个股（`US.<TICKER>`）。由于现货指数（RTH Only）、股指期货（近 24h）与 ETF（盘前盘后扩展时段）交易时间和计价单位各不相同，系统构建了一套 **4 模行情更新管线 + 严格仅内存 24h 分层合成 + 历史按日动态基差/比值换算**体系。

---

## 1. 四种 Ticker 行情更新模式与数据源切换逻辑

| 更新模式 | 适用标的与运行环境 | 历史装载与实时推送机制 | 存储与关键特征 |
| :--- | :--- | :--- | :--- |
| **1. DO + Yehangshe 流式模式** | `SPX` / `SPY` / `QQQ`（`provider = yehangshe`，Deployed Worker + DO） | 初次挂载请求 `loadYehangsheSnapshot` -> 连接 DO WebSocket `/api/ws/live`（[src/collectorWs.ts](../src/collectorWs.ts)）**250ms** 级别下发实时 bar -> 分钟切换后延迟 **`+4s`** 自动触发 `scope=minute` 精确收线回填（`scheduleMinuteCloseBackfill`）；**即使前台处于 Yehangshe 模式，查看 `US..SPX` 时也默认启用 `volSourceYhs = 'self'`（`量:SPX(Futu)`，`spx-dashboard.volSourceYhs.v2`），由 DO RTH Futu WS（`source: 'futu'`）实时推送 SPX 真实成分股成交量并在 `applySnapshot` 保留缓存正成交量（`SPY 代理` / `无成交量` 仍可随时切换）；若 DO Futu WS 未就绪且已授权 Futu OAuth，前端自动启动 [`FutuBrowserWsClient`](../src/futuBrowserWs.ts) 的 `'spx-volume-only'` 模式直连 `/api/futu/ws` 仅订阅 `US..SPX` `quote` 作为零中断兜底**；`MarketEngine.getSnapshotAsync` 对 `SPY`/`QQQ` 在检测到同日 `04:00–19:59 ET`（`findRecentExtended1Gap` `>= 15m`）盘中/盘前大断档时，仅用 `1 unit` 调 `fetchLatestOhlc1m` 自动补齐（冷缓存 `15s` 重试、静默相同缺口 `30m` 抑制，不调昂贵的 `/bars`）；DO 同步全天候录制 `SPX`（Cboe GTH + RTH + Curb）与 `SPY`/`QQQ`/Watchlist（`07:28–17:02 ET` Flow 盘前/RTH/盘后，含双边 `do-flow-nbbo` 与因果 IV Black-Scholes 重算 `do-flow-approx`，图例标注 `Flow估算`）1m ATM Straddle 并通过 `/api/ws/live` `straddle` 频道实时推送（SPX/ETF/Watchlist 10s 内存预览 + `:50` 抗漂移落盘广播），主图 [`src/chartPanel.ts`](../src/chartPanel.ts) 采用 [`computeEffectiveStraddleLoadedToSec`](../shared/straddleRange.ts) 钳制未来缓冲水位线以支持实时尾端 `/api/straddle/range` 自愈补拉，全扩展时段实盘柱到达即触发 `rebuildStraddleSeries()` 按 `sessionDate` 锚定中心重绘（仅 `checkVisibleStraddleGaps` 的 Futu 历史补录限 RTH） | 延迟最低、0 额外快照积分消耗；非美东扩展时段切换至静态/Futu 快照 |
| **2. Worker + Futu 混合模式** | `NDX` / `ESmain` / `NQmain` 及多只 Futu 个股（Worker 环境） | `/api/snapshot?since=` 定时轮询（常规指数 **30s** / 个股 **15s**）+ `/api/futu/ws` 浏览器直连透传代理（`FutuBrowserWsClient`，[src/futuBrowserWs.ts](../src/futuBrowserWs.ts)），辅以 DO 降级 Tick | 自动通过 DO 串行刷新 Futu OAuth Token，私钥不落地浏览器 |
| **3. Node + Futu 自托管模式** | VPS 运行 [server/index.ts](../server/index.ts)（全标的支持） | 后端 `FutuQuoteWsClient` 直连订阅 + `15s/30s` 同步 + `3s/9s` WS 缓冲刷盘 + **SSE `/api/stream`** 推送至浏览器 | 本地 SQLite 存储，适合私有 VPS 部署 |
| **4. 单只美股个股模式（`StockFeed`）** | `US.<TICKER>` 任意美股（[server/stockFeed.ts](../server/stockFeed.ts)） | Futu 端固定 **`8s`（`STOCK_POLL_MS`）** 轮询（记录 `ext=1/2` 各自起始覆盖时间戳，合并 D1 历史时剔除落入 Futu 已覆盖时段内的零散 DO 残留柱）+ `futuBrowserWsClient.setExtraSymbol`；Yehangshe 端白天/盘前后强制 **`30s` `yhs/ohlc` 冷却**，并通过 [`findRecentExtended1Gap`](../shared/wsBarAggregator.ts) 检测同日 `04:00–19:59 ET` `>= 15m` 中段断档（即便尾部 K 线仍为最新，也自动以 `1 unit` `fetchLatestOhlc1m` 补齐；若上游返回昨日冷缓存或 `202` 则 `15s` 后自动重试一次，若最新数据已越过缺口仍无成交则 `30m` 内抑制重复查询），在 **`OVERNIGHT`（20:00–04:00 ET）因夜航社目前仅返回 `04:00–20:00 ET`、尚未提供夜盘个股 K 线，DO 会在 `19:58–04:15 ET` 除 `Futu Overnight WS` 之外冷启动及每 `5m` 自动通过 Futu `/cur-kline`（`ext=2`，360 根自愈缺口）持续入库 `futu-cur-1m`，`StockFeed` 也会在查看个股时以 15s 冷却补拉 `ext=2` 并回写 `bars`**；两路输出前均经 `sanitize1mBarSpikes` 清洗 | `enforceStockExtrasPolicy` 对非观察列表个股自动禁用 ATM Straddle 并默认休眠 Heatmap（除非列入账户 `heatmapWatchlist`）；在 DO 运行时对列入 `spotWatchlist` 的个股保留用户 Straddle 开关并自动跳过 Futu `history-kline` 历史补录（直接由 DO Flow 10s 实时流 + `/api/straddle/range` 提供 `do-flow-nbbo` / `do-flow-approx`） |

### 1.1 搜索别名与数据源自动切换（[src/main.ts](../src/main.ts)）
- **标准别名映射（`FAMILY_ALIASES`）**：输入框提交 `SPX` -> `US..SPX`、`NDX` -> `US..NDX`、`ES` / `ESMAIN` -> `US.ESmain`、`NQ` / `NQMAIN` -> `US.NQmain`、`SPY` -> `US.SPY`、`QQQ` -> `US.QQQ`。
- **切换保护规则**：
  - 在搜索框输入 Yehangshe 不支持的标的（如期货 `ES`/`NQ`、`NDX` 或需 Futu 拉取的个股，由 `!isYehangsheChartSymbol(canonical)` 判断）时，`submitStock` 会自动调用 `applyProvider('futu', false)` 切到 Futu 通道后再切换标的。
  - 若用户在全局按钮主动切回 `yehangshe`（`applyProvider('yehangshe')` 或 `applySymbol` 保护分支），当前若停留在 `US..NDX` 或 `US.NQmain` 将自动平滑映射至 **`US.QQQ`**，其余不支持标的则回退至 **`US..SPX`**。

### 1.2 实时 Tick 聚合与乱序/半柱/异常坏点防护（[shared/wsBarAggregator.ts](../shared/wsBarAggregator.ts) · [shared/barSanitizer.ts](../shared/barSanitizer.ts)）
前端及 DO 从 WS 收到裸逐笔 Tick 后交由 `WsBarAggregator` 聚合成 1 分钟 K 线，并执行五道安全门控；历史/读出阶段辅以 `sanitize1mBarSpikes` 兜底清洗：
1. **时间漂移裁剪**：丢弃早于 `connectedSinceMs - 120_000`（连接前 2 分钟外历史残留）或晚于 `nowMs + 60_000`（时钟超前 >1 分钟）的 Tick。
2. **指数 RTH 门控**：指数标的（`SPX`/`NDX`）校验 `isUsRegularTradingHour`（周一至周五美东 `[09:30, 16:00)`），盘前盘后异常心跳直接跳过。
3. **跨分钟宽限期**：`graceMs = 3000`（3 秒收线延迟等待）与 `lateTickWindowMs = 10_000`（10 秒迟到 Tick 容忍修正）。
4. **`-partial` 半柱隔离**：通过 `startedClean`（`connectedSinceMs <= minuteSec * 1000` 或存在开盘种子 `seedOpenBar`）判断当前分钟是否自开盘首秒起完整采集；非完整分钟标记 `-partial`，绝不覆盖完整收线柱或误导换算比率采样。
5. **严格因果待确认异常值门控（`ingestTickWithStatus`）**：相对当前权威锚价偏离超过 `maxSingleTickPct`（默认 `1.2%`）的打印进入待确认缓冲（`pending`，跨断线清理且绝不写入 `flushExpired`/`flushAllOnDisconnect` 或 WS 广播）；仅当同一 `1.0%` 价带内在 `30s` 窗内出现 `>= 2` 笔且跨度 `>= 1500ms`（防同毫秒拆单暗盘），或 `>= 5` 笔且含 `>= 3` 个不同价位（允许真实财报/新闻跳空脉冲）时方确认回放，否则一旦下一笔回归正常价格即作废丢弃。读盘阶段另由 [`shared/barSanitizer.ts`](../shared/barSanitizer.ts) 的 `sanitize1mBarSpikes`（盘前盘后/夜盘 `1.2%`、RTH `1.5%`、邻柱漂移上限 `0.8%`）在 `StockFeed` 与 `MarketEngine`（`SPY`/`QQQ`）内存装载时修复孤立历史毛刺并严格保留持续性跳空走势。

---

## 2. 跨标的双向数学换算模型

每条联动家族（`{SPX, ESmain, SPY}` 与 `{NDX, NQmain, QQQ}`）均通过当日锚定的**双参数 `(B_d, R_d)`** 实现精确双向转换：

- **基差 $B_d$（Basis，保留 2 位小数）**：期货相对现货指数的升贴水（含利率与股息折现）
  $$B_d = \text{FUT} - \text{IDX}$$
- **比值 $R_d$（Ratio，保留 6 位小数）**：现货指数相对追踪 ETF 的倍数比例（`SPX/SPY ≈ 10`，`NDX/QQQ ≈ 40+`）
  $$R_d = \frac{\text{IDX}}{\text{ETF}}$$

### 2.1 三类标的互转公式（Hub Formulas）

> [!IMPORTANT]
> 期货价格存在最小变动价位 `ES_TICK = 0.25`，因此在反向推算 `FUT` 时必须经由 `roundEsTick` 对齐至 `0.25` 整数倍；推算 `ETF` 则按 `round2` 对齐至 `0.01` 美元分位。

| 目标价格 | 由 `IDX`（指数）推算 | 由 `FUT`（期货）推算 | 由 `ETF`（SPY / QQQ）推算 |
| :--- | :--- | :--- | :--- |
| **`IDX`（SPX / NDX）** | $\text{IDX}$ | $\text{FUT} - B_d$ | $\text{ETF} \cdot R_d$ |
| **`FUT`（ES / NQ）** | $\text{roundEsTick}(\text{IDX} + B_d)$ | $\text{FUT}$ | $\text{roundEsTick}(\text{ETF} \cdot R_d + B_d)$ |
| **`ETF`（SPY / QQQ）** | $\text{round2}\!\left(\dfrac{\text{IDX}}{R_d}\right)$ | $\text{round2}\!\left(\dfrac{\text{FUT} - B_d}{R_d}\right)$ | $\text{ETF}$ |
| **Key Levels 期权行权价（SPY）** | $\text{Math.round}\!\left(\dfrac{\text{SPX}}{R_d}\right)$ | — | — |

---

## 3. `daily_mappings` 三级计算与 CME 18:00 ET 交易日边界

### 3.1 CME 交易日界定（`getTradingDayKey`）
美股现货按 **09:30–16:00 ET** 计日，而 CME 期货与 24h 合成图从前一个自然日 **18:00 ET** 即开始新交易日。因此 [server/synth.ts](../server/synth.ts) 统一采用以下偏移映射：
1. 将输入时间戳向未来平移 **6 小时**（`timeSec + 6 * 3600`），换算为美东时间（`ET`）自然日日期。
2. **周五夜盘尾部回钳**：周六早间对应周五 `18:00–20:00 ET` 之间仅 ETF 盘后有成交、CME 尚未到周日复盘的尾部时段，若日期落入周六，则强制回钳（Clamp）回**周五**交易日，避免产生虚设的周六 `trade_date`。

### 3.2 按日映射三层置信优先级（`computeDailyMappings`）

系统每天为 `{SPX/ES/SPY}` 与 `{NDX/NQ/QQQ}` 计算并持久化 `daily_mappings` 记录，按严格优先级降级：

| 优先级 | 来源枚举 (`source`) | 计算口径与触发条件 | 设计原因 |
| :---: | :--- | :--- | :--- |
| **1** | **`live-aligned`** | 优先筛选 **`09:31–15:59 ET`** 内分钟对齐的样本对计算中位数；若该区间样本不足 `10` 对，则放宽至全天所有对齐 1 分钟样本对取**中位数**。 | 避开 `09:30` 开盘集合竞价延迟与 `16:00` 尾盘 MOC 撮合导致的瞬时假基差。 |
| **2** | **`daily-close`** | 当日缺乏对齐 1 分钟样本对时，改用同日日线收盘价（EOD）直接做差/做比。 | 保证仅有日线回填的历史年份也能算准每日比值（适应 SPY 分红除息微幅漂移）。 |
| **3** | **`carried`** | 若某交易日（如半日市、停牌或缺失单边源）无法计算，按时间先后顺延继承上一已知有效交易日的 $(B_d, R_d)$。 | 防止映射表出现空洞导致合成断崖跳空。 |

---

## 4. 24 小时四层内存合成管线（严格不落库）

> [!CAUTION]
> **架构硬约束**：持久化层（D1 `bars` 表 `ktype=1/2` 与 R2）**永远只存各标的真实原生 K 线**；所有跨标的 `es-synth`、`spy-synth`、`spx-synth` 合成柱**仅在 API 返回阶段于内存中动态计算**（[server/synth.ts](../server/synth.ts)），**严禁写入任何数据库或归档表**。

```mermaid
flowchart TD
  subgraph RAW["持久化源数据（bars 表，ktype=1 真实 1m K 线）"]
    R_IDX["原生 IDX 1m 柱（仅 RTH 09:30-16:00）"]
    R_FUT["原生 FUT 1m 柱（CME 近 24h）"]
    R_ETF["原生 ETF 1m 柱（Futu extended_time=1/2 双通融合）"]
  end

  subgraph SYNTH["server/synth.ts 内存四层优先级拼接"]
    MAP["daily_mappings（B_d, R_d）按 CME 18:00 ET 交易日对齐"]
    L_IDX["合成 Index 序列（synthesizeUnifiedSpxBars）\nL3 原生 IDX > L2 FUT - B_d > L1 ETF * R_d + L4 实时尾"]
    L_FUT["合成 Future 序列（synthesizeUnifiedFutureBars）\nL3 原生 CME > L2 RTH IDX + B_d > L1 非RTH ETF*R_d+B_d + L4 尾"]
    L_ETF["ETF 序列（不合成）\n仅使用 bars 原生 extended_time=1/2 融合记录 + Live tail"]
  end

  subgraph VOL["严格分列成交量（严禁混加）"]
    V["volume（原生） / volFuture（期货量） / volEtf（ETF 量）"]
  end

  R_IDX & R_FUT & R_ETF --> MAP
  MAP --> L_IDX & L_FUT
  R_ETF --> L_ETF
  L_IDX & L_FUT & L_ETF --> V
```

### 4.1 三类标的合成层级与降级细节
1. **Index 24h 合成（`synthesizeUnifiedSpxBars`：`SPX` / `NDX`）**：
   - **L3 原生层（最高优）**：美东 RTH 内直接使用原生 `SPX`/`NDX` 1m K 线，仅标注 `volume`（原生指数成交量）。
   - **L2 期货合成层（`es-synth`）**：RTH 之外（或原生缺失的分钟），若有对应期货 `FUT` 1m 柱，按 `FUT - B_d` 生成，成交量填入 `volFuture`。
   - **L1 ETF 合成层（`spy-synth`）**：若既无原生指数也无活跃期货数据（如期货休市窗口/熔断/`esHalted`），回退用 `ETF * R_d` 生成，成交量填入 `volEtf`。
   - **L4 实时尾巴（Live Tail）**：拼接未满分钟或实时推送中的最新合成柱。
   - **成交量绝对分列铁律**：`volume`、`volFuture`、`volEtf` 相互独立，允许用户在图表面板自由切换查看不同渠道真实量能（`syncVolSourceControl`），**绝不允许把期货手数与 ETF 股数直接相加**。
2. **Future 24h 合成与停盘容错（`synthesizeUnifiedFutureBars`：`ESmain` / `NQmain`）**：
   - **L3 原生 CME 层** > **L2 RTH 现货反推层（`spx-synth`: `IDX + B_d`）** > **L1 非 RTH ETF 反推层（`spy-synth`: `ETF * R_d + B_d`）** + **L4 实时尾**。
   - **`esHalted` 熔断/断流探测**：当 `!futExplicitlyActive && refLiveTimeMs - futObservedTimeMs > 25min`（实时期货超 25 分钟无更新且参考基准仍在跳动）时，判定期货源中断，自动切换由现货/ETF 合成层无缝顶替。
3. **ETF 序列原则（`SPY` / `QQQ`）**：
   - **永不反向合成**：直接基于 Futu `extended_time=1`（盘前/盘中/盘后）与 `extended_time=2`（夜盘/盘中）融合落盘的 `bars` 原生记录并拼接实时尾部。

---

## 5. 前端图表换算联动：多轴旋转、Tick 投射与 Heatmap 对齐

| 前端交互组件 | 代码位置 | 换算与坐标对齐机制 |
| :--- | :--- | :--- |
| **动态历史映射与多 Y 轴旋转** | [src/chartPanel.ts](../src/chartPanel.ts)<br>(`getAxisRotation`, `resolveMappingForDate`) | 图表允许主/副价格轴旋转切换等价标尺（如看 SPX 主图同时在副轴显示等价 ES 点数或 SPY 价格）。`resolveMappingForDate` 根据当前**十字准线悬停时间戳**或**视口最右可见 K 线日期**实时检索对应历史交易日的 $(B_d, R_d)$，保证滚动复盘数周前走势时副轴换算仍忠实反映历史基差与比值。 |
| **RTH 实时 Tick 防污染投射与 `volumeOnly` 通道** | [src/chartPanel.ts](../src/chartPanel.ts)<br>(`applyLiveExternalTick`) | 当主图正在查看指数（如 SPX）且处于美东 RTH（09:30–16:00）时：① 到达的实时外部 ETF（SPY）Tick **严禁修改指数 K 线价格 OHLC**，仅增量累加该分钟的 **`volEtf`**；② 来自 DO Futu WS 或浏览器兜底 `spx-volume-only` 流的 `US..SPX` 成交量 Tick 以 **`volumeOnly: true`** 传入，仅累加该分钟原生 **`volume`**（标注 `Vol(Futu)` / `VWAP(Futu)`）而不篡改 Yehangshe 指数 OHLC，Futu 全量模式下亦同步累加原生指数 `volume`；在非 RTH 合成分钟内，才会触发跨标的等价价格映射刷新现价。 |
| **Key Levels 自动投影与隐藏** | [src/keyLevels.ts](../src/keyLevels.ts) | 后端基于 SPX 绝对点数下发 Key Levels（Gamma Wall / Flip / High / Low 等）；前端在渲染至 `ESmain` 时按 `roundEsTick(SPX + B_d)` 投影，渲染至 `SPY` 时取 `Math.round(SPX / R_d)` 对齐 SPY 期权整元行权价；当用户切至 **`NDX` / `NQmain` / `QQQ` 或个股**时自动隐藏 SPX Key Levels，避免误导。 |
| **Heatmap 行权价跨轴映射与盘中免刷新实时更新** | [shared/heatmapRange.ts](../shared/heatmapRange.ts), [src/collectorWs.ts](../src/collectorWs.ts), [src/heatmapPoller.ts](../src/heatmapPoller.ts) & [src/chartPanel.ts](../src/chartPanel.ts) | 切换至期货 **`US.ESmain`** 时，系统沿用底层 `SPX` 的 0DTE 5 分钟 Heatmap 矩阵数据，在前端绘制阶段根据每个 K 线桶所属 CME 交易日的 $B_d$ 将每个行权价桶执行 **`roundEsTick(strike + B_d)`** 平移对齐，使期权 Gamma 墙与 ES 期货 K 线精准贴合。盘中实时更新采用四层零额外积分机制：① `chartPanel.ts` 通过 [`computeEffectiveHeatmapLoadedToSec`](../shared/heatmapRange.ts) 钳制未来缓冲水位线并通过 [`evaluateHeatmapCacheFreshness`](../shared/heatmapRange.ts) 按美东 RTH 5m 闭合槽与冷却时间（`20s`/`45s`）触发增量 `/api/heatmap/range` 尾端补拉与 [`mergeHeatmapBuckets`](../shared/heatmapRange.ts) 无损融合；② DO `/api/ws/live` 在 `heatmap` 频道直接推送完整 `buckets` 与 `opening_gex` 事件（含重连握手回放），`main.ts` 对全部标的直接调用 `ingestLiveHeatmapBuckets` 与 `ingestOpeningDealerGex` 秒级重绘；③ [`CollectorWsClient`](../src/collectorWs.ts) 内置 **65s `pong` 心跳超时断线重连**及页面唤醒（`visibilitychange`/`pageshow`/`online`）主动恢复，并在重连后立即执行 `refreshHeatmapIfStale(true)`；④ 前端另挂 **20s RTH 尾端自愈定时器**，覆盖 Node 本地模式或漏帧兜底（含开收盘 GEX 同步刷新）。 |

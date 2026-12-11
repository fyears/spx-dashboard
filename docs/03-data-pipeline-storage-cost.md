# 03 · 数据采集管道、存储分层、定时调度与运行成本

本文档从**数仓工程师与系统架构师**视角，完整拆解本仓库全部上游数据源依赖（Futu vs Yehangshe、REST vs WebSocket）、长期流式 vs CronJob 调度机制、D1 热库与 R2 双时态冷库最终存储资产，以及各云资源与三方 API 的精细化运行成本模型。

---

## 0. TL;DR：Ground Truth 事后消费路径 vs 运行时路径速查

> [!TIP]
> **一句话消费原则**：
> - **做历史回测、研究建模、离线复盘或 D1 灾备恢复** → 一律只读 `ARCHIVE_R2` 的 **`_manifests/ground-truth-latest.json` + 10 条 D1 确定性流 + 3 条 `curated/` 按小时高频融合流**（全部经 SHA-256 校验、去重排序、带双时态 `event_ts_ms` + `recv_ts_ms` 与 `finalized` 终态标志）。
> - **R2 Bronze `raw` 分片、D1/SQLite 在线 13 表、DO `ctx.storage`/内存、本地/浏览器会话及 24h 合成 K 线** → 均属**在线服务/采集/收敛过程中的运行时产物**，事后研究不应直接拼读原始零散分片或运行时控制键。

### 0.1 事后可直接消费的 Ground Truth 路径（全在 `ARCHIVE_R2` / `spx-market-archive`）

| 类别 | R2 对象路径模板 | 更新频率与触发时刻 | 分区粒度 | 数据粒度与存储格式 | 终态（`finalized='true'`）判定 |
| --- | --- | --- | --- | --- | --- |
| **真相索引 Manifest** | `_manifests/ground-truth-latest.json` | Cron `*/15 * * * *`（及 Node 15m 后台 / CLI）当 D1、raw 融合或对账任一有更新时重写 | 全局单文件快照 | **明文 JSON**：汇总 10 流导出水位/游标、`curated/` 分区与摘要、`latestReconcile` 全量对账结论 | —（元数据索引快照） |
| **D1 确定流 · 分钟 K 线** | `bars_1m/{TICKER}/{YYYY-MM-DD}/bars_1m-{TICKER}-{YYYYMMDD}.ndjson.gz` | 每小时 `:15` 增量扫脏分区；有未完结/`deferredPartitions` 积压时每 `15m`（`:30/:45/:00`）续跑；`20:30 ET` EOD 重扫 | 标的 × ET `trade_date`（`SPX/ESMAIN/SPY` 等） | **1 分钟真实 OHLCV**（已剔除 `%-partial` 与未收盘分钟，`ktype=1`）· Gzip NDJSON + `sha256` | 历史日即时标 `true`；当日于 `20:30 ET` EOD 标 `true` |
| **D1 确定流 · 跨式期权** | `atm_straddle_1m/{TICKER}/{YYYY-MM-DD}/atm_straddle_1m-{TICKER}-{YYYYMMDD}.ndjson.gz` | 每小时 `:15` 增量更新；积压每 `15m` 续跑；`20:30 ET` EOD 终态化 | 标的 × ET `session_date` | **1 分钟 ATM 0DTE 跨式期权价格与 IV**（含 `strike`, `spot`, `call/put price & iv`） | 历史日即时标 `true`；当日于 `20:30 ET` 标 `true` |
| **D1 确定流 · 交易商热力图** | `heatmap_buckets/{TICKER}/{YYYY-MM-DD}/heatmap_buckets-{TICKER}-{YYYYMMDD}.ndjson.gz` | 每小时 `:15` 增量更新；积压每 `15m` 续跑；`20:30 ET` EOD 终态化 | 标的 × ET `session_date` | **5m / 1m Dealer GEX 分布桶**（已将 D1 二进制编码解码为明文 `cells: [{ strike, gex }]` JSON） | 历史日即时标 `true`；当日于 `20:30 ET` 标 `true` |
| **D1 确定流 · Skewbot 时序** | `skewbot_points/SPX/{YYYY-MM-DD}/skewbot_points-SPX-{YYYYMMDD}.ndjson.gz` | 每小时 `:15` 增量更新；积压每 `15m` 续跑；`20:30 ET` EOD 终态化 | `SPX` × ET `session_date` | **5 秒级 Skewbot 完整帧**（含 `fdvRaw/Smoothed`, `tilt`, `flex`, `shear`, `liquidity`, `flow` 及每 15s 曲面快照） | 历史日即时标 `true`；当日于 `20:30 ET` 标 `true` |
| **D1 确定流 · HIRO 对冲流** | `hiro_points/{TICKER}/{YYYY-MM-DD}/hiro_points-{TICKER}-{YYYYMMDD}.ndjson.gz` | 每小时 `:15` 增量更新；积压每 `15m` 续跑；`20:30 ET` EOD 终态化 | `SPX` × ET `session_date` | **5 秒级 HIRO 对冲流完整帧**（含 `All/0DTE/Rest`、`Call/Put`、`d1m/d5m/d15m`、多腿包隔离遥测与反序列化 JSON `payload`） | 历史日即时标 `true`；当日于 `20:30 ET` 标 `true` |
| **D1 确定流 · 官方日线** | `bars_1d/{TICKER}/{YYYY}/bars_1d-{TICKER}-{YYYY}.ndjson.gz` | 每小时 `:15` 增量覆盖当年分片（实际主写于 `16:05–16:45 ET` EOD 后） | 标的 × 自然年 `YYYY` | **日级（1D）官方 OHLCV**（`ktype=2`，美东 `00:00 ET` 对齐） | 过往年份标 `true`；当年待跨年后标 `true` |
| **D1 确定流 · 跨标的映射** | `daily_mappings/{TICKER}/{YYYY}/daily_mappings-{TICKER}-{YYYY}.ndjson.gz` | 每小时 `:15` 增量更新（主写于 `16:05–16:45 ET` EOD） | 指数标的（`SPX`/`NDX`）× 年 `YYYY` | **每日基差与比率**（`basis`, `ratio`, `basis_source`, `ratio_source`） | 过往年份标 `true`；当年跨年后标 `true` |
| **D1 确定流 · 开收盘 GEX** | `opening_dealer_gex/{TICKER}/{YYYY}/opening_dealer_gex-{TICKER}-{YYYY}.ndjson.gz` | 每小时 `:15` 增量更新（RTH 开盘与 `16:00 ET` 收盘后刷新） | 标的 × 年 `YYYY` | **每日 09:31 开盘与 16:00 收盘 0DTE GEX 汇总**（含 `gamma_flip`, `king_strike`, walls, `regime`） | 过往年份标 `true`；当年跨年后标 `true` |
| **D1 确定流 · 关键价位** | `key_levels/{TICKER}/{YYYY}/key_levels-{TICKER}-{YYYY}.ndjson.gz` | 每小时 `:15` 增量核对 `COUNT(*):MAX(updated_at)` 摘要；清空则自动 `delete` | 标的 × 年 `YYYY` | **单标的逐日关键价位明细行**（`price`, `role`, `strength`, `direction`, `kind`） | 过往年份标 `true`；当年跨年后标 `true` |
| **D1 确定流 · 标的元数据** | `instruments/ALL/snapshot/instruments-ALL-snapshot.ndjson.gz` | 每小时 `:15` 比对全表摘要，有新增/变更即整库覆盖 | 全局全库快照 | **单标的静态配置**（`symbol`, `asset_class`, `underlying`, `extended_time`, `tick_size`） | **恒定 `finalized='true'`** |
| **高频融合 · 0DTE 期权 NBBO** | `curated/nbbo/{TICKER}/{YYYY-MM-DD}/{HH}/nbbo-{TICKER}-{YYYYMMDD}T{HH}.ndjson.gz` | 每小时 `:15`（及积压每 `15m`；D1 重度回填轮自动让位错峰）流式/切片去重归并 | 标的 × ET 日期 × **ET 小时 `HH`** | **事件驱动最优买卖报价**（`bid/ask` 变化或 `>= 250ms` 节流；按主键去重保留最早 `recv_ts_ms`，按 `event_ts_ms ASC` 排序） | **该 ET 小时收盘 `+ 10 分钟`（`HH+1:10 ET`）**或历史日即时标 `true` |
| **高频融合 · 期权订单流** | `curated/flow/{TICKER}/{YYYY-MM-DD}/{HH}/flow-{TICKER}-{YYYYMMDD}T{HH}.ndjson.gz` | 同上（`> 2 MiB gz` 自动切 4–24 个时间切片流式合并，保证 `sha256` 一致且安全运行于 128 MiB Worker） | 标的 × ET 日期 × **ET 小时 `HH`** | **逐笔 Taker / Sweep 订单流**（`premium_usd > 0`，按 `aggregate_id` 去重保留最高 `print_count`/`contracts`/`event_ts_ms` 最新聚合快照，保留 `event_ts_ms`, `recv_ts_ms`） | **该 ET 小时收盘 `+ 10 分钟`**或历史日即时标 `true` |
| **高频融合 · 逐笔行情 Tick** | `curated/ticks/{TICKER}/{YYYY-MM-DD}/{HH}/ticks-{TICKER}-{YYYYMMDD}T{HH}.ndjson.gz` | 同上 | 标的 × ET 日期 × **ET 小时 `HH`** | **逐笔成交 Print**（含 Spot / 股票 / 夜盘期货，`outlier_filtered: true` 毛刺留痕审计） | **该 ET 小时收盘 `+ 10 分钟`**或历史日即时标 `true` |

### 0.2 仅用于在线运行与采集缓冲的运行时路径 / 状态清单

| 存储层 | 物理位置 / 键名 / 表名 | 写入与维护周期 | 对应存储信息与用途 | 是否进 Ground Truth / 可重建性 |
| --- | --- | --- | --- | --- |
| **R2 Bronze 原始着陆流** | `{nbbo,flow,ticks,heatmap,skewbot}/{TICKER}/{YYYY-MM-DD}/{HH}/{stream}-{TICKER}-{YYYYMMDD}T{HHMMSS}ET-{count}-{randHex}.ndjson.gz`（含早期无 ticker 旧前缀只读兼容） | DO 每 **5 分钟**全量刷写；单标的超 **3 MiB / 40,000 行**或整条流达 **10 MiB / 60,000 行**时按分标的选择性提前刷重队列至 6 MiB 目标以下，逐标的串行 PUT（失败 15s 退避、上限 100k 行 / 16 MiB） | DO 流式采集第一现场原始批次（`layer='raw'`，只增不删）；其中 `nbbo/flow/ticks` 会被定期融合进 `curated/`；`heatmap/skewbot` 原始片作流式审计备份（完整分析改读 `heatmap_buckets` / `skewbot_points`） | **原始着陆层，非最终收敛查询入口** |
| **D1 / SQLite 业务热表（9 张表 → 10 条流）** | `DB`: `bars`, `daily_mappings`, `atm_straddle_1m`, `skewbot_points`, `hiro_points`, `key_levels`, `instruments`<br>`HEATMAP_DB`: `heatmap_buckets`, `opening_dealer_gex`<br>（Node 模式对应本地 `data/market.db` 与 `data/heatmap.db`） | 实时在线低延迟读写（`bars`/`skewbot_points`/`hiro_points` 30s 刷盘；`atm_straddle` 60s；`heatmap` 5m 边界压缩存储；Futu EOD 日线/映射） | 支撑前端主图、`/skewbot`、`/hiro`、Heatmap、Key Levels、跨标的反算实时 API 查询的热数据库 | **可随时通过 [`rehydrateD1FromR2`](../server/r2Rehydrator.ts) 从 R2 10 流强制校 SHA-256 无损重建** |
| **D1 `kv_store` 运行态控制键** | `r2_d1_archive_state_v1`, `r2_raw_compaction_state_v1`, `r2_ground_truth_reconcile_v1`, `r2_ground_truth_manifest_v1`, `collector_daily_stats_history_v1`<br>`futu_oauth_pending:{state}`, `yhs_ws_lease[:<scopeHash>]` | 每次 Cron 导出/融合/对账更新游标与摘要；DO 每 5m / 换日 / 休眠滚动写入近 60 日 `dailyStats` 历史快照；OAuth PKCE / YHS WS 租约锁 | 分页游标（`resumeCursor`）、`deferredPartitions`、旧日级已清理记录、最近对账 JSON、60 日 DO 配额/Credit 历史账单、临时 OAuth/WS 租约控制状态 | **纯运行时控制态，严禁导出到 R2** |
| **D1 账号与审计限流表（3 张安全表）** | `DB.accounts`<br>`VISITS_DB.visit_hourly`, `VISITS_DB.auth_rate_limit`<br>（Node 对应 `data/visits.db`） | 登录、改密、绑定凭证、访问 `/visits` 或触发防爆破计数时实时更新 | PBKDF2 密码哈希与 AES-256-GCM 私钥密文、`WITHOUT ROWID` UTC 整点访客统计、IP/全局登录锁定期 | **涉密或运维安全审计表，严禁导出到 R2** |
| **Durable Object 内部状态** | `ctx.storage`：`dailyStats`, `forceWakeUntilMs`, Alarm<br>内存热态：`WsBarAggregator`, `nbboBook` (180s), `recentFlowEvents` (60s), `flowPulseGenerations` (16m/180 帧), `archiveBuffers`, `tokenRefreshInFlight` | 内存 5s/60s 实时运转；DO 关闭或空闲前将 `dailyStats` 与 Alarm 写入 `ctx.storage` | 24×5 采集引擎状态机、1m 成棒缓冲、5s Skewbot/FlowPulse 窗口、Token 串行刷新互斥锁、R2 重试队列 | **纯内存 + DO 实例状态** |
| **端侧 / CLI / 纯内存合成瞬态** | 浏览器 `spx_site_auth` HttpOnly Cookie、`localStorage`（仅 UI 偏好，无私钥）；CLI `.futu-dashboard-auth.json`；[`server/synth.ts`](../server/synth.ts) 内存合成 K 线 | 会话期鉴权 / 请求响应时纯内存实时合成 `es-synth` / `spy-synth` / `spx-synth` | 会话校验、离线脚本鉴权缓存与 24h 多标的联动视图 | **不持久化至业务表与 R2** |

---

## 1. 全链路数据架构图

```mermaid
flowchart LR
  subgraph Upstream["上游数据源 (Futu & Yehangshe)"]
    YHS_WS["Yehangshe WS (/v1/stream + /v1/flow/stream)"]
    YHS_REST["Yehangshe REST (api.yehangshe.com)"]
    FUTU_WS["Futu Cloud WS (wss://webapi-quote.futunn.com/ws)"]
    FUTU_REST["Futu Cloud REST (webapi.futunn.com)"]
  end

  subgraph DO["MarketCollectorDO (24x5 内存引擎 + 状态机)"]
    Agg["WsBarAggregator (1m OHLCV 成棒)"]
    Skew["5s Skewbot + Flow Pulse 计算"]
    Buf["流式 R2 缓冲 (按标的队列, 5m全刷 / 重标的3MB阈值选刷)"]
  end

  subgraph Cron["Worker Cron / Node 15m 调度 (runGroundTruthCronCycle)"]
    Watchdog["每15m /internal/watchdog"]
    Exporter["D1->R2 10流导出 + 20:30 ET EOD 终态化"]
    Compactor["raw -> curated 按小时流式/切片去重融合 & Manifest"]
  end

  subgraph HotD1["Cloudflare D1 / Node SQLite 热库 (在线查询)"]
    DB1["DB: bars, daily_mappings, atm_straddle_1m, skewbot_points, hiro_points, key_levels, accounts, kv_store, instruments"]
    DB2["HEATMAP_DB: heatmap_buckets (Codec v1/v2), opening_dealer_gex"]
    DB3["VISITS_DB: visit_hourly, auth_rate_limit"]
  end

  subgraph ColdR2["Cloudflare R2 Medallion Ground Truth v2 (Gzip NDJSON + SHA-256)"]
    R2Raw["Bronze raw 流: nbbo / flow / ticks / heatmap / skewbot"]
    R2Curated["Silver/Gold curated: 10 D1 确定性流 + curated/{nbbo,flow,ticks} + _manifests/"]
  end

  YHS_WS -->|"04:00-20:05 股票/指数 + GTH/RTH/Curb 29 SPXW NBBO + 07:28-17:02 Flow"| DO
  YHS_REST -->|"09:31-16:15 ET: 5m Heatmap + 开收盘 GEX"| DO
  FUTU_WS -->|"19:58-04:02 夜盘 + 09:28-16:02 RTH SPX/NDX 实时量"| DO
  FUTU_REST -->|"5m 增量 ES/NQ/SPX/NDX + 16:05 EOD 日线/映射"| DO

  DO -->|"30s 刷盘: 1m K线 & skewbot_points"| DB1
  DO -->|"60s/5m 刷盘: heatmap_buckets & opening_dealer_gex"| DB2
  DO -->|"5m 或阈值满刷 (无损重试): Gzip NDJSON"| R2Raw

  Cron --> Watchdog
  Watchdog --> DO
  Cron --> Exporter
  Cron --> Compactor
  DB1 & DB2 -->|"10流增量 + deferredPartitions + 20:30 ET 终态扫描"| Exporter
  Exporter -->|"sha256 + finalized 覆盖写入"| R2Curated
  R2Raw -->|"只读合并/去重/按 event_ts_ms 排序"| Compactor
  Compactor -->|"curated/ + _manifests/"| R2Curated
```

---

## 2. 上游数据源与协议依赖矩阵（Futu vs Yehangshe · REST vs WS）

系统同时接入 **富途云端 OpenAPI（Futu）** 与 **夜航社（Yehangshe / Nightwatch）**，各品类严格按能力边界与成本最优分工：

| 数据品类 | 依赖平台 | 传输协议 | 触发载体 | 关键职责与独占性说明 |
| --- | --- | --- | --- | --- |
| **CME 指数期货 1m**（`US.ESmain`, `US.NQmain`） | **Futu 独占** | REST (`history-kline`) + 夜盘 WS | DO 5m 定时同步 / Engine | 夜航社无期货标的；Futu 为期货唯一真实来源 |
| **美股现金指数 1m**（`US..SPX`, `US..NDX`） | **Futu（主/量）+ YHS（SPX 实时价格）** | Futu WS (`rth-index`) / REST + YHS WS `index-price` | DO / `/api/futu/ws` / Engine | `NDX` 仅 Futu；`SPX` 成分股真实成交量仅 Futu 拥有（YHS 指数成交量为 0）：RTH（`09:28–16:02 ET`）内 DO 自动长连 Futu WS 实时采集 `US..SPX`/`US..NDX` 累计成交量增量并即时广播（即使前台使用 Yehangshe 视图亦自动获取），并由 5m Futu REST 校准与 `repairZeroVolumeIndexBarsFromFutu` 历史兜底 |
| **ETF & 个股 1m**（`SPY/QQQ` + Watchlist + 任意个股） | **双源协同** | YHS WS `stock-trades` & REST `ohlc`/`bars`；Futu WS `quote`/`ticker` & REST `ext=[1,2]` | DO / `/api/futu/ws` / `StockFeed` | **YHS 实测目前仅覆盖 04:00–20:00 ET**（`stocks.ohlc` / `stock_state` / `lit_trades` 均在 `20:00 ET` 停更，尚未接入美股 23h 夜盘）；**Futu `ext=2` 独占 `20:00–04:00 ET` 夜盘**，DO 与 `StockFeed` 均会自动通过 `cur-kline` (`ext=2`) 补齐缺口 |
| **官方日线**（`ktype=2`） | **Futu（6 标的）+ YHS（SPX/SPY/QQQ/个股）** | REST | DO EOD (`16:05–16:45 ET`) / `/api/daily` | 双源共享 `bars (ktype=2)`；均统一对齐至美东零点（`etDateToMidnightEpochSec`）以主键去重 |
| **SPXW 29 合约实时 NBBO** | **Yehangshe 独占** | WS (`/v1/stream` 频道 `option-quotes`) | DO 全期权窗：`00:00–09:16` GTH 早盘 + `09:28–16:02` RTH + `16:03–17:02` Curb（次日合约）+ `20:13–23:59` GTH 夜盘（次日合约） | 0 credits 实时推流驱动 DO Skewbot（5s 帧）与 DO `SPX` 1m ATM Straddle 主源；按 `activeSpxOptionExpiry` 自动滚动到期日并用 `ES-basis`/`SPY*ratio`/Put-Call Parity 解析盘外基准点位；**全量原始 NBBO 仅入 R2** |
| **多标的·全到期期权订单流**（单腿 + 多腿） | **Yehangshe 独占** | WS (`/v1/flow/stream` 频道 `flow`, `filter.tickers`，豁免 4009 上限) | DO `07:28–17:02 ET`（交易日） | 0 credits 订阅 `SPX/SPXW/SPXO/VIX/VIXW/SPY/QQQ` + `spotWatchlist` 全到期日与 `order`+`package`：**覆盖 07:30–09:25 ETF/个股盘前、RTH、16:00–16:15 ETF 盘后及 16:00–17:00 SPX Cboe Curb** 全量落 R2；DO 内存同时维护 `flowNbboBook`（ETF/个股盘前后及 RTH 1m Straddle Tier-1 `do-flow-nbbo` + Tier-2 因果 IV Black-Scholes 重算 `do-flow-approx`，以及 SPX RTH/Curb 降级）、Curb/RTH `HIRO`（`09:30–17:00`），以及 Skewbot/FlowPulse |
| **Dealer Heatmap 5m Top-20** | **Yehangshe 独占** | REST (`/v1/derived/heatmap/{ticker}/snapshot` & `/history`) | DO 60s 轮询（每 5m 边界）/ 手动或脚本回填 | 1 credit/snapshot（`ETag` 304 与 503 为 0 credit）；10 credits/非空历史页 |
| **开盘/收盘 1m Dealer GEX** | **Yehangshe 独占** | REST (`dealer-gex/{ticker}/live` & `/history-1m`) | DO `09:31–16:15` & `16:00–16:08 ET` / 手动接口 | 开盘 GEX DO 在 `09:31:05–09:31:59 ET` 优先调 `/live`（1 credit），未命中再于 `>= 09:32 ET` 退回 `history-1m`（10 credits，识别 `no-0dte` 与 3 次退避封顶防空转）；收盘 GEX 调 `/live`（1 credit） |
| **1m ATM Straddle（实时 DO + 补录/Node）** | **YHS NBBO/Flow NBBO（DO 实时全标的）+ Futu（历史补录/Node）** | DO 双边 `nbboBook` + `flowNbboBook` (`nbbo_bid/ask_usd` / 因果 IV)；Futu REST | DO 10s WS 预览 + `:50`/60s 落库（`SPX` GTH+RTH+Curb；`SPY/QQQ`+Watchlist `07:28–17:02 ET`）/ `/api/straddle/{fill,live,record-live}` | `SPX` 全 GTH/RTH/Curb 主用 `/v1/stream`（`do-nbbo`）并在 RTH/Curb 断流时自动切 `/v1/flow/stream`（`do-flow-nbbo`，盘外通过 `resolveSpxReferenceSpot`：`ES-basis`/`SPY*ratio`/Put-Call Parity 解析基准点位并入库 `sessionDate = activeSpxOptionExpiry`）；`SPY/QQQ` 与 Watchlist 个股支持 Tier-1 `do-flow-nbbo` + Tier-2 因果 IV Black-Scholes 重算 `do-flow-approx`，覆盖 `07:30–09:25` 盘前、RTH 及 `16:00–16:15` 盘后实时录 1m 并通过 `/api/ws/live` `straddle` 频道 10s 级实时广播（0 credits）；Futu 历史补录按合约耗唯一标的额度 |
| **Skewbot 多期限链路 & Futu 兜底** | **Futu** | REST (`option-expiration`, `option-chain`, `quote/snapshot`) | `/api/skewbot/spx/{expirations,snapshot}` | 当使用 `/skewbot` 查看远月到期日、Term 曲线或非 DO 模式时，由 Futu REST 按需拉取 |
| **历史单张期权 1m NBBO 查询** | **Yehangshe** | REST (`/v1/options/contract-quote-history/{contract}`) | Worker `/api/yehangshe/option-quote-history` & Python 脚本 | 服务端加密 Key 代理查询或离线回测下载（约 `79 units/合约·交易日`） |

### 2.1 时间戳规范对齐（数仓关键一致性）
* **Futu 日内 K 线**：富途 REST 返回 `time_key` 为柱体**右端点（收盘时间）**；[`server/futuRest.ts`](../server/futuRest.ts) 的 `normalizeFutuKlineTimeSec()` 自动减去周期秒数（1m 减 `60s`），对齐为**左端点（开盘时间）**。
* **Yehangshe & `WsBarAggregator`**：原生采用柱体**左端点**，与修正后的 Futu 1m 完全一致，可直接通过主键 `(symbol, ktype, time_sec)` 无缝融合去重。
* **日线 `ktype=2`**：YHS 返回的 `bar_at` 通过 `etDateToMidnightEpochSec()` 归一为美东 `00:00:00 ET` 的 UTC 秒级时间戳，与 Futu 日线 `time_sec` 严格一致。

---

## 3. 长期流式、定时轮询与 CronJob 调度体系

### 3.1 美东市场时间窗口状态机（[`server/marketSchedule.ts`](../server/marketSchedule.ts)）

所有交易日判定基于 [`shared/usHolidays.ts`](../shared/usHolidays.ts)（内置 2026–2027 年美股休市日）。DO 的清醒/休眠、三路并发 WS 启停与 Cloudflare Cron 边界对齐统一受代码真源 **`COLLECTOR_SCHEDULE_SPEC`**（[`server/marketSchedule.ts`](../server/marketSchedule.ts)）与 [`wrangler.example.toml`](../wrangler.example.toml) 控制：

| 窗口 / 状态函数 | 美东时间范围（ET） | 适用日 | 触发动作与并发隔离策略 |
| --- | --- | --- | --- |
| `isYehangsheHours` (`EXTENDED`/`RTH`) | `04:00:00 – 20:05:59` | 交易日 | DO 清醒；在 `/v1/stream` 订阅 `index-price`（SPX）与 `stock-trades`（Watchlist 股票/ETF）；`20:06 ET` 动态退订股市频道以防夜盘无效订阅 |
| `isRth` (`RTH`) | `09:28:00 – 16:02:59` | 交易日 | 当日 SPXW 0DTE 常规盘（`activeSpxOptionExpiry = dateStr`）；激活 Flow Pulse、RTH 现货优先定价及默认 `30m +2σ` 摸顶基线；若已授权 Futu OAuth，`resolveCollectorFutuWsMode` 切换 Futu WS 至 `'rth-index'` 模式并发订阅 `US..SPX`/`US..NDX` 实时成交量 |
| `isSpxGthMorning` / `isSpxGthNight` (`isSpxGthWindow`) | `00:00 – 09:16`（早）<br>`20:13 – 23:59`（夜，次日为交易日） | 交易日 / 交易前夜 | **Cboe GTH**：早盘沿用 `dateStr`、夜盘自动滚动至 `nextDateStr`（跨 `00:00 ET` 换日时保持 `nbboBook`/`subscribedContracts`/`skewbotSession` 连续不丢）；仅订阅 `option-quotes` 29 合约，用 `resolveSpxReferenceSpot`（`ES-basis` / `SPY*ratio` / Put-Call Parity）锚定中心行权价并 5s 实时写入 `skewbot_points` 与 1m `atm_straddle_1m` |
| `isSpxCurbWindow` (`SPX Curb`) | `16:03:00 – 17:02:59` | 交易日 | **Cboe Curb**：当日 0DTE 已于 `16:00 ET` 停盘，`activeSpxOptionExpiry` 自动通过 `getNextUsTradingDayStr()` 滚动至下一交易日合约；继续运行 Skewbot 5s、SPX 1m Straddle 及 SPX Curb HIRO |
| `isYehangsheFlowWindow` | `07:28:00 – 17:02:59` | 交易日 | 连接 YHS `/v1/flow/stream`（0 credits、免 `4009` 封顶）：归档全市场多标的 Flow 至 R2，支撑 **07:30–09:25 ETF/个股盘前**、RTH、**16:00–16:15 ETF 盘后** 1m ATM Straddle 与 **09:30–17:00 SPX HIRO**（Flow Pulse 仍严格限定 `isRth`） |
| `isHeatmapWindow` | `09:31:00 – 16:15:59` | 交易日 | 经 MCP 实证 YHS Derived Heatmap 仅在 RTH 更新，维持 `09:31–16:15` 5m 错峰轮询（`heatmapWatchlist`），0 额外夜盘空耗 |
| 开盘 / 收盘 Dealer GEX | `09:31 – 16:15`（开）<br>`16:00 – 16:08`（收） | 交易日 | DO 每 60s 批量补全当日尚无记录的标（`09:31:05+` 全量优先走 `/live` 1u，`>=09:32` 每批最多 3 标走 `history-1m` 并带 `no-0dte`/3 次退避止损；收盘最多 4 标走 `/live`） |
| `isFutuOvernight` (`OVERNIGHT`) | `00:00 – 04:02`（早）<br>`19:58 – 23:59`（次日为交易日） | 美股交易夜 | 若已授权 Futu OAuth：DO 保持唤醒并连 Futu WS（`SPY/QQQ/ES/NQ`+个股）；**`20:13–03:59 ET` 与 YHS `option-quotes`（GTH）彻底解耦、双路并发运行** |
| `isCmeFuturesSyncWindow` | `00:00 – 17:24` & `18:00 – 23:59` | 交易日 / 次日交易日 | DO 每 5m 通过 Futu REST 增量同步 `US.ESmain` 与 `US.NQmain`（避开 `17:25–17:59` 维护），同步后反哺 `lastSpotByTicker['ESmain']` |
| `isFutuIndexSyncWindow` | `09:31 – 16:10` | 交易日 | DO 每 5m 通过 Futu REST 同步 `US..SPX` 与 `US..NDX` 真实成交量 1m K 线 |
| `isFutuOvernightStocksSyncWindow` | `19:58 – 04:15`（含 `04:00–04:15` 收尾） | 美股交易夜 | DO 首次唤醒及每 5m 调 Futu `/cur-kline` (`extended_time=2`, `0` 历史额度) 同步 `SPY/QQQ` 与 `spotWatchlist` 个股夜盘 `futu-cur-1m`（冷启动 `num=360` 自愈断线缺口并升级 `-partial`） |
| `isFutuEodSyncWindow` | `16:05 – 16:45` | 交易日 | DO 执行一次 EOD：修补指数零成交量日期 + 同步 6 标的 `ktype=2` 日线 + 重算并写 `daily_mappings` 并立即刷新 DO `spxLatestBasis/Ratio` |
| `CLOSED` | 休市时段 | 周五 `20:06+` / 周六全天 / 周日 `<19:58` / 节假日 | DO 清空内部定时器、断开三路 WS、全量刷写 D1 与 R2 后由 `computeNextCollectorWakeMs` 按能力精准设下一 Alarm（`04:00` / `07:28` / `19:58` / `20:06` / `20:13 ET`）进入 **Hibernation 休眠（0 算力成本）** |

### 3.2 长期流式连接（Durable Object · 三路独立生命周期解耦）
[`server/collectorDo.ts`](../server/collectorDo.ts) 在活跃期独立管控以下长连（互不阻塞）：
1. **Yehangshe `/v1/stream`（股票/指数与 SPXW NBBO 双子频道动态热插拔）**：优先用 `fetch` 携带 `Authorization: Bearer <key>` + `Sec-WebSocket-Extensions: permessage-deflate` 发起 101 升级；失败则回退 `POST /v1/stream/token`（`reconnectActiveStreamsIfDue` + `streamConnecting` 互斥支持 5s 级无并发重连）。连接维持期内按 `syncYehangsheStreamSubscriptions` 动态管理两路子订阅：① `index-price` + `stock-trades` 仅在 `04:00–20:05 ET` 订阅，对 `stock-trades` 执行 `isNonOhlcStockTradeRow` 前置过滤与 `WsBarAggregator` 因果异常值门控，并在 `20:06 ET` 自动发送 `unsubscribe` 退订股票频道；同时具备 **`stock-trades` 订阅 ACK / `error` `15s` 退避重订**（未 ACK 时每 `15s` 最多重发 `2` 次）及 `04:00–19:59 ET` **通道级静默看门狗**（仅当 Watchlist 含活跃股/多只股票时启用：RTH 静默 `90s` / 盘前盘后 `180s` 先原地热重订 `do-eq`，若 `+60s` 仍未恢复再强制重连 `/v1/stream`，连续 `2` 次重连仍无成交后自动进入 `5m` 退避防抖，防止被并发 `option-quotes` 推流掩盖“假活”）；② `option-quotes` 在 `isSpxOptionQuoteWindow`（`00:00–17:02` 与次日为交易日的 `20:13–23:59 ET`）持续在线，依托 `resolveSpxReferenceSpot`（RTH 现价 → `ESmain - basis` / `SPY * ratio` 择最新鲜 → 配对 `nbboBook` Put-Call Parity → `prevClose`）选出以平值 `[-15..+15]`（14 档）+ OTM Put `[-85..-20]`（8 档）+ OTM Call `[+20..+70]`（7 档）= **29 个 `activeSpxOptionExpiry` 合约**；到期切换（`16:03 Curb` / `20:13 夜盘`）或中心偏移 `>= 10 pt` 时增量退订并清理 `nbboBook`。遇到上游 `4009` 20 GB 压缩限流时，仅对 `/v1/stream` 做流级隔离。
2. **Yehangshe `/v1/flow/stream`（`07:28–17:02 ET` 全盘，0 credits，免 `4009` 限制）**：通过 `filter: { tickers }`（上限 50 个标的）订阅 `['SPX', 'SPXW', 'SPXO', 'VIX', 'VIXW', 'SPY', 'QQQ']` + `spotWatchlist` 全到期日及单/多腿。接收端按精确 `row.ticker` 与 OCC `parseOccContract` 分类（杜绝 `SPXL`/`SPXS`/`SPXT`/`SPXU` 误匹配），全量帧分别归档至 R2 `flow/`；DO 内存三轨并行：① **`SPX`/`SPXW` 全到期**在 `09:30–17:00 ET`（RTH + Curb）全部喂入因果 **HIRO** 引擎（Curb 缺现价时自动用 `resolveSpxReferenceSpot` / `underlying_price_usd`）；② **`activeSpxOptionExpiry` 单腿 `SPXW`** 经 `seenSpx0dteFlowByAggId`（5m TTL）增量去重后喂入 Skewbot `Paper` 曲面与 RTH 专属 Flow Pulse；③ **`SPY`/`QQQ`/Watchlist 与 `SPXW`** 近到期单腿（`SPX` `<=7d`、`SPY`/`QQQ`/个股 `<=45d`）NBBO/Fill 写入 `flowNbboBook`（每标上限 `160` 条、非 `SPX` 保留 `16m`），驱动 **`07:30–09:25` 盘前、RTH 与 `16:00–16:15` 盘后**多标的 1m ATM Straddle（Tier-1 `do-flow-nbbo` + Tier-2 因果 IV Black-Scholes 重算 `do-flow-approx`）与 SPX RTH/Curb 降级兜底。
3. **Futu 双模长连 WS（`resolveCollectorFutuWsMode`：`19:58–04:02 ET` 夜盘 + `09:28–16:02 ET` RTH 指数成交量）**：使用独立的 `futuBarAggregator` 与 `futuWsCumVol` 与 YHS `barAggregator` 彻底解耦，授权 Futu OAuth 时按美东窗口自动切换订阅模式：① **`'overnight'`（`isFutuOvernight`）** 订阅 `['US.SPY', 'US.QQQ', 'US.ESmain', 'US.NQmain']` 及 `spotWatchlist` 个股的 `quote` 与 `ticker`，并实时刷新 `latestSpxRefSpot` 锚定夜盘 GTH；② **`'rth-index'`（`isRth`）** 仅订阅 `['US..SPX', 'US..NDX']` 的 `quote` 频道（无 `ticker`），经 `isUsRegularTradingHour` 门控与同日累进成交量去乱序差值计算后以 `source: 'futu'` 落入 `futu-ws-1m` 并**免 250ms 节流即时广播**至 `/api/ws/live`（带 `symbol|source` 独立节流键与 `pendingBroadcastVol`）。
4. **DO Hibernation WS Hub (`/api/ws/live`)**：面向浏览器提供 `ticks`（含 `source?: 'yehangshe' | 'futu'`）、`skewbot`, `flow`, `hiro`, `heatmap`（携带完整 `buckets` 及开收盘 `opening_gex` 事件）, `straddle`, `status` 七频道广播（新连客户端握手时同步回放最新缓存的 `skewbot`/`flow_pulse`/`hiro`/`straddle`/`heatmap` 帧），配合 `WebSocketRequestResponsePair('ping', 'pong')` 零唤醒保活。

### 3.3 DO 内部周期定时器 vs Worker CronJob（全天候激活对照表）

| 调度机制 | 周期 / 表达式 / 美东时刻 | 核心执行内容 |
| --- | --- | --- |
| **DO 快定时器 (`onFast5sTick`)** | `5s` | 累计 `dailyStats.activeSec`；5s 级触发活跃流重连、`syncYehangsheStreamSubscriptions`（`04:00` 加股票 / `16:03` 切 Curb 到期日 / `20:06` 退订股票）与 `checkStockTradesChannelHealth`（`04:00–19:59 ET` 检查 `stock-trades` 未 ACK `15s` 重订与 `90s`/`180s` 静默热重订/`+60s` 重连/`5m` 退避）；① 独立于 `spxRefSpot`：在 **`isSpxOptionQuoteWindow`（GTH + RTH + Curb）** 与 **`isYehangsheFlowWindow`** 执行 10s 级纯内存计算并广播 `SPX` 及 `SPY`/`QQQ`/Watchlist 个股（`do-flow-nbbo` / `do-flow-approx`，`16:01+ ET` 停用个股盘后近似估算）实时 `straddle` 预览（0 D1 写入），且在每分钟 `:50`–`:59` 触发抗漂移 `recordAtmStraddleMinute` 落盘；② **`09:30–17:00 ET`** 发射 HIRO 5s 点并广播；③ **`isSpxOptionQuoteWindow`（GTH + RTH + Curb）** 使用 `resolveSpxReferenceSpot` 计算并写入 `skewbot_points`（`sessionDate = activeSpxOptionExpiry`，非 RTH 静默期若 NBBO 无新报价则 30s 节流防重复刷空点）；④ 严格仅 **`isRth`** 更新 `flowPulseGenerations` 并广播 Flow Pulse |
| **DO D1 刷盘器 (`flushD1Batches`)** | `30s` | 分别将 `barAggregator`（`yehangshe-ws-1m`）与 `futuBarAggregator`（`futu-ws-1m`）到期闭合与开盘分钟写入 D1 `bars`；将 `pendingD1Skewbot` 与 `pendingD1Hiro` 批量写入 `DB` |
| **DO 慢定时器 (`onSlow60sTick`)** | `60s` | ① `isSpxOptionQuoteWindow` 期间每分钟写 `SPX` ATM Straddle 并广播 `'straddle'`（`sessionDate = activeSpxOptionExpiry`），`isYehangsheFlowWindow`（`07:28–17:02`）期间写 `SPY`/`QQQ`/Watchlist 个股 1m Straddle（`do-flow-nbbo` 与因果 IV Black-Scholes `do-flow-approx`，覆盖 `07:30` 盘前与 RTH、`16:00–16:15` ETF 盘后，并在 `16:01+ ET` 抑制个股近似尾点）并广播 `'straddle'`；② Heatmap 窗口（`09:31–16:15`）按分标的 `heatmapSlotDoneByTicker` 错峰轮询 12 标的（遇 0 积分 `304`/`503` 或网络异常时在同一 5m 槽内每 60s 最多重试 3 次，一旦成功抓取立即锁定该槽保证 `<= 1 credit/标的·5m`），落盘后通过 `'heatmap'` 频道广播完整 `buckets` 并缓存供 WS 握手回放；③ 开盘 `09:31–16:15` / 收盘 `16:00–16:08` 补 GEX 并通过 `'heatmap'` 频道广播 `opening_gex`；④ 每 `5m` 调 `syncFutuRestIfDue`；⑤ 每 `5m` 全量刷 R2（重标的达 `3 MiB / 40,000 行`选择性提前刷出）；⑥ 持久化 `dailyStats` 与 `collector_daily_stats_history_v1` 并广播 `status` |
| **DO Alarm 看门狗 & 精确唤醒** | 活跃 `60s` / 休眠定点<br>美东 wake：**`04:00`、`07:28`、`19:58`、`20:06`、`20:13 ET`** | 活跃态每 `60s` 续约 `setAlarm(now + 60_000)`；休眠态由 `computeNextCollectorWakeMs(now, hasFutuOAuth, hasYehangsheKey)` 精准对齐至下一可清醒美东时刻——**即使未授权 Futu OAuth，只要配了 YHS Key 也会在交易前夜 `20:13 ET` 自动唤醒采集 Cboe GTH Night**，避开节假日与周末 0 算力空耗 |
| **Cloudflare Worker Cron / Node 15m** | **`*/15 * * * *`**（[`wrangler.example.toml`](../wrangler.example.toml) & [`runGroundTruthCronCycle`](../server/archiveApi.ts)） | 按 DST 无关的 **`:00 / :15 / :30 / :45`** 全天候触发，精准覆盖所有整刻会话边界（`04:00`、`07:30`、`09:15`、`09:30`、`16:00`、`16:15`、`17:00`、`20:00`、`20:15`、`20:30 ET`）：<br>1. `POST https://collector/internal/watchdog`：兜底唤醒并校验 DO 多流状态。<br>2. `runHourlyD1ArchiveIfDue()`：每小时 `:15` 分运行 **10 流**（含 `hiro_points`）D1→R2 导出；每日 `20:30 ET` 触发 EOD 终态化（`dateStr` 当天完结日标 `finalized='true'`，与次日 `nextDateStr` 夜盘 GTH 互不冲突）；积压时每 `15m` 续跑。<br>3. `reconcileD1WithR2()` 紧随 D1 导出立即执行以缩短盘中计数漂移并防超时；若本轮导出写分区 `>= 10` 或执行了对账，则 `runRawCompactionIfDue()` 自动错峰让位至 `:30 / :45 / :00` 执行（且 Cron 自动跳过未闭当前小时 `onlyFinalized=true`），融合 `curated/{nbbo,flow,ticks}` 后刷新 `_manifests/ground-truth-latest.json` |

---

## 4. 存储分层与最终持久化资产清单（D1 热库 vs R2 冷库）

系统采用经典的 **Lambda / Kappa 混合双层存储架构**：**D1 存低延迟可查询热数据（最近实时表 + 压缩热力图 + 状态鉴权）**，**R2 存不可变双时态原始流与全量确定性冷备份**。

### 4.1 Cloudflare D1 热库（3 库共 12 张表）

#### A. 行情主库 `DB`（示例名 `spx-dashboard-db`，[`server/store/schema.sql`](../server/store/schema.sql)）

| 表名 | 主键 | 存储内容与数仓工程规则 |
| --- | --- | --- |
| `instruments` | `(symbol)` | 默认 6 核心标的 + 自动注册的单股元数据（`asset_class`, `underlying`, `extended_time`, `tick_size`） |
| `bars` | `(symbol, ktype, time_sec)` | **严禁写入任何拟合 K 线**（`upsertBars` 强制过滤 `synthetic=true`）。`ktype=1`（1m）/ `2`（日线）。单条 SQL 严格限制 `8行×12列=96参数`（低于 D1 100 参数硬限）。写入优先级：`%-partial (rank 1) < %-ws-1m (rank 2) < 官方REST (rank 3)`，且支持**零成交量跨秩富化**（当既有高秩柱 `volume = 0` 而来柱 `volume > 0` 时，仅补齐 `volume` 与 `updated_at` 而不覆盖高秩 OHLC/source；同 rank 下零成交量亦不覆盖已有正成交量，保护 Futu SPX/NDX 成分股真实成交量）。DO 实时成棒经 `isNonOhlcStockTradeRow` 与 `WsBarAggregator` 因果异常值门控净化后入库；读取侧由 [`shared/barSanitizer.ts`](../shared/barSanitizer.ts) 对 1m 毛刺做兜底清洗。`trade_date`：指数用自然美东日期，期货/ETF 1m 用 CME 18:00 ET 换日规则（`computeTradeDate`）。含 `recv_ts_ms` 双时态列 |
| `daily_mappings` | `(index_symbol, trade_date)` | 标普/纳指双族每日 `basis` (`ES-SPX`/`NQ-NDX`) 与 `ratio` (`SPX/SPY`/`NDX/QQQ`) 及来源（`live-aligned` / `daily-close` / `carried`） |
| `kv_store` | `(key)` | 运行时轻量 KV 状态，已知 Key：`r2_d1_archive_state_v1`（D1→R2 v2 `10` 流游标与 `deferredPartitions`）、`r2_raw_compaction_state_v1`（`raw->curated` 精简线格式状态 + `archivedSummary` 超过 10 天滚动归档汇总防爆库）、`r2_ground_truth_reconcile_v1`（最近一次全量对账报告）、`r2_ground_truth_manifest_v1`、`collector_daily_stats_history_v1`（DO 近 60 日 `dailyStats` 与 `heatmapCreditsUsed` 历史快照）、`futu_oauth_pending:{state}`、`yhs_ws_lease[:<scopeHash>]` |
| `key_levels` | `(symbol, trade_date, price)` | 每日关键价位点位表（`role`, `strength`, `direction`, `kind`），Core 与 `extensions/*` 共用 |
| `atm_straddle_1m` | `(ticker, time_sec)` | 1m 0DTE（周内非每日到期标如 `SNDK` 取最近周五到期日）ATM 跨式期权价格与 IV（来自 `do-nbbo` / `do-flow-nbbo` / `do-flow-approx` / `futu-live` / `futu-1m`），含 `event_ts_ms`, `recv_ts_ms` |
| `skewbot_points` | `(session_date, front_expiry, time_sec)` | DO 每 5s 或前端保存的完整 `SkewbotSeriesPoint` JSON 快照（每 15s 嵌入 `curveSnapshot`/`termSnapshot`），含 `event_ts_ms`, `recv_ts_ms` |
| `accounts` | `(username)` | 用户账号、PBKDF2 密码哈希、AES-256-GCM 加密的 YHS 双 Key 与 Futu OAuth JSON、个人 Watchlist JSON |

#### B. 热力图专库 `HEATMAP_DB`（示例名 `spx-heatmap-db`，[`server/store/heatmapSchema.sql`](../server/store/heatmapSchema.sql)）

| 表名 | 主键 | 存储内容与压缩编码 |
| --- | --- | --- |
| `heatmap_buckets` | `(ticker, interval_sec, time_sec, expiration)` | 1m/5m Dealer GEX 分布桶。使用 [`shared/heatmapCodec.ts`](../shared/heatmapCodec.ts) 将 `(strike, gex)` 数组按行权价升序编码为 Base64：`codec=1`（`[0x01][uint16 count]` + `uLEB128 增量美分` + `float32 LE GEX`）；当 cell 数 `>=44` 时自动启用 `codec=2`（`deflate-raw` 压缩）。单条 SQL 写入 `7行×14列=98参数`。含运行时补列 `published_ts_ms`, `recv_ts_ms` |
| `opening_dealer_gex` | `(ticker, session_date)` | 每个交易日 09:31 ET 开盘 1m 与 16:00 ET 收盘 0DTE Dealer GEX 汇总（`total_gex_usd`, `gamma_flip_usd`, `king_strike_usd`, `call_wall_strike_usd`, `put_wall_strike_usd`, `regime`），含运行时补列 `recv_ts_ms`, `close_recv_ts_ms` |

#### C. 访客与限流专库 `VISITS_DB`（示例名 `spx-visits-db`，[`server/store/visitsSchema.sql`](../server/store/visitsSchema.sql)）

| 表名 | 主键 / 表特性 | 存储内容 |
| --- | --- | --- |
| `visit_hourly` | `(hour_ts, ip, ua, country, action, username)` · `WITHOUT ROWID` | 按 UTC 整点聚合的访客与账号动作计数，节省约 30–40% B-Tree 空间 |
| `auth_rate_limit` | `(key)` · `WITHOUT ROWID` | 登录防爆破计数与锁定截止时间戳（`ip:<ip>` 与 `__global__`） |

### 4.2 Cloudflare R2 Medallion Ground Truth v2（`ARCHIVE_R2` / `spx-market-archive`）

系统以 `ARCHIVE_R2` 作为全量业务行情与量化数据的**最终收敛唯一真相（Ground Truth）**，同时支持 Cloudflare Worker 原生 R2 Binding 与 Node VPS（S3 SigV4 客户端 [`server/r2S3Client.ts`](../server/r2S3Client.ts) + [`createSqliteD1Adapter`](../server/store/sqliteD1Adapter.ts) 或 D1 HTTP）。所有对象均为 **Gzip NDJSON（`Content-Type: application/x-ndjson`, `Content-Encoding: gzip`）**，并携带严格防前视偏差的双时态字段（`event_ts_ms` + `recv_ts_ms`）及完整性摘要 `sha256`（针对未压缩规范化 NDJSON 字节计算）。

#### A. Bronze 原始流式着陆层（5 个 Append-Only 前缀，[`server/r2Archive.ts`](../server/r2Archive.ts)）
对象 Key 格式：`{stream}/{TICKER}/{YYYY-MM-DD}/{HH}/{stream}-{TICKER}-{YYYYMMDD}T{HHMMSS}ET-{count}-{randHex}.ndjson.gz`，附加元数据 `schema_version='2'`, `layer='raw'`, `sha256`。
- **分标的选择性提前刷盘与无损重试机制**（[`server/collectorDo.ts`](../server/collectorDo.ts) & [`server/r2Archive.ts`](../server/r2Archive.ts)）：DO 按 `(stream, ticker)` 维护独立归档队列 `archiveQueues`；5 分钟定时/强制刷盘统一清空全流，而在高频 RTH 突发仅当单标队列达 **`3 MiB / 40,000 行`** 或整条流达 **`10 MiB / 60,000 行`** 时，才以 `selective = true` **仅将超标重标的队列按大到小串行上传至 R2（压回 `6 MiB` 目标以下，每次只压缩上传 1 个标的以控制 128 MiB DO 峰值内存）**，免除对低流量标的制造无谓碎片与 PUT 风暴（批工具 `writePartitionedArchiveBatch` 并发度亦收紧至 `2`）。当 R2 `put` 失败时，仅将失败标的批次插回各自队列头部并进入 `15s` 退避（全流重试上限 **`100,000` 条 / `16 MiB`**，仅当超出极限上限时按 `recvTsMs` 淘汰最老溢出行并累加 `dailyStats.r2DroppedEntries`；已彻底移除早期 `slice(-1000)` 静默截断）。

| 流名称 | 涵盖标的 | 采集频率与过滤规则 | 最终落地内容（JSON 行） |
| --- | --- | --- | --- |
| `nbbo` | `SPX`（由 `SPXW` 归一） | RTH 实时流，仅当 `bid/ask` 变化或距上次归档 `>= 250ms` 时落缓冲 | 29 合约精确 `c` (OCC), `b`, `a`, `m`, `bs`, `as`, `event_ts_ms`, `recv_ts_ms` |
| `flow` | `SPX`（含 `SPXW`）、`SPXO`、`VIX`（含 `VIXW`）、`SPY`、`QQQ` + Watchlist | RTH `/v1/flow/stream` 经 `filter.tickers` 订阅全到期单/多腿（`order`+`package`）并按精确 OCC 根归类后逐条落缓冲 | 完整上游订单流原始字段（单腿与多腿组合）+ `event_ts_ms`, `recv_ts_ms` |
| `ticks` | `SPX` + Watchlist + 夜盘期货 | 逐笔 Spot / Stock / Future Tick 全量入缓冲（孤立毛刺标 `outlier_filtered: true` 留痕审计） | `ticker`, `symbol`, `source?`, `price`, `size`, `outlier_filtered?`, `event_ts_ms`, `recv_ts_ms` |
| `heatmap` | `heatmapWatchlist`（12 标的） | 每 5m 抓取到新快照时全量落缓冲 | 原始 `{ strike, gex }[]` 明文明细 + `spot_usd` + 双时态 |
| `skewbot` | `SPX` | RTH 每 5s 同步落缓冲 | 完整 `SkewbotSeriesPoint`（含 `fdvRaw/Smoothed`, `tilt`, `flex`, `shear`, `liquidity`, `flow`, 15s 快照） |

#### B. Silver/Gold 确定性业务表收敛层（10 个全业务表确定性流，[`server/d1ArchiveExporter.ts`](../server/d1ArchiveExporter.ts)）
覆盖 D1/SQLite **全部 9 张业务热表（按粒度拆分为 10 条确定性收敛流**，彻底消除 `heatmap_buckets` / `skewbot_points` / `hiro_points` 写入导致 R2 缺数的分叉），统一写入 `schema_version='2'`, `layer='curated'`, `sha256`, `finalized='true'|'false'`。
- **`deferredPartitions` 防漏导机制**：若 `bars_1m` 导出**未终态**（`!finalized`）分区时因存在 `%-partial` 或当前未收盘分钟（`time_sec >= openMinuteCutoffSec`）跳过了部分行，自动将该分区登记进 `deferredPartitions`，即便水位线已前推也会在下一轮重导直至完整收口；一旦分区到达历史日或 `20:30 ET` 终态化（`finalized === true`），即使残留永久 `%-partial` 分钟也会完成最终导出并立即移出 `deferredPartitions`（杜绝历史队列滚雪球饿死下游流）；若有效行与跳过行皆为 `0` 且支持删除，自动调用 `bucket.delete` 清理 R2 残留空分区。
- **每日 `20:30 ET` EOD 终态化扫描**：美东收盘校准完成后触发重导出近 3 天日级分区，打标 `finalized='true'`。

| 流名称 | 源 D1 / SQLite 表 | 分区粒度与确定性 Key 模板 | 特殊数仓净化与解码规则 |
| --- | --- | --- | --- |
| `bars_1m` | `DB.bars (ktype=1)` | 按日：`bars_1m/{TICKER}/{YYYY-MM-DD}/bars_1m-{TICKER}-{YYYYMMDD}.ndjson.gz` | 过滤 `%-partial` 与未收盘分钟 + `deferredPartitions` 重试队列 |
| `atm_straddle_1m` | `DB.atm_straddle_1m` | 按日：`atm_straddle_1m/{TICKER}/{YYYY-MM-DD}/atm_straddle_1m-{TICKER}-{YYYYMMDD}.ndjson.gz` | 按 `(ticker, session_date)` 整日确定性覆盖 |
| `heatmap_buckets` | `HEATMAP_DB.heatmap_buckets` | 按日：`heatmap_buckets/{TICKER}/{YYYY-MM-DD}/heatmap_buckets-{TICKER}-{YYYYMMDD}.ndjson.gz` | 自动调 `decodeHeatmapPayload` 解码二进制为可读明文 `cells: [{ strike, gex }]`（兼顾离线脚本导出与 DO 路径） |
| `skewbot_points` | `DB.skewbot_points` | 按日：`skewbot_points/SPX/{YYYY-MM-DD}/skewbot_points-SPX-{YYYYMMDD}.ndjson.gz` | 同时涵盖 DO 5s 与 Futu/前端保存的点位，反序列化为结构化 JSON `payload` |
| `hiro_points` | `DB.hiro_points` | 按日：`hiro_points/{TICKER}/{YYYY-MM-DD}/hiro_points-{TICKER}-{YYYYMMDD}.ndjson.gz` | 同时涵盖 DO 5s 实时与 R2 历史补录的 HIRO 点位，反序列化为结构化 JSON `payload` |
| `bars_1d` | `DB.bars (ktype=2)` | 按年：`bars_1d/{TICKER}/{YYYY}/bars_1d-{TICKER}-{YYYY}.ndjson.gz` | 按 `(symbol, year)` 整年导出 |
| `daily_mappings` | `DB.daily_mappings` | 按年：`daily_mappings/{TICKER}/{YYYY}/daily_mappings-{TICKER}-{YYYY}.ndjson.gz` | 按 `(index_symbol, year)` 整年导出 |
| `opening_dealer_gex` | `HEATMAP_DB.opening_dealer_gex` | 按年：`opening_dealer_gex/{TICKER}/{YYYY}/opening_dealer_gex-{TICKER}-{YYYY}.ndjson.gz` | 涵盖开盘 + 收盘 GEX 字段 |
| `key_levels` | `DB.key_levels` | 按年：`key_levels/{TICKER}/{YYYY}/key_levels-{TICKER}-{YYYY}.ndjson.gz` | `COUNT(*):MAX(updated_at)` 摘要比对 + 删空清理 `bucket.delete` |
| `instruments` | `DB.instruments` | 全库快照：`instruments/ALL/snapshot/instruments-ALL-snapshot.ndjson.gz` | 摘要变化时重写，恒为 `finalized='true'` |

#### C. 按小时原始流融合、Manifest 与 R2→D1 闭环重灌（[`server/r2Archive.ts`](../server/r2Archive.ts), [`server/r2Compactor.ts`](../server/r2Compactor.ts) & [`server/r2Rehydrator.ts`](../server/r2Rehydrator.ts)）
1. **Curated 按小时原始流融合（`curated/{nbbo,flow,ticks}`）**：扫描原始碎片 `shard`，按规范主键去重并按 `(event_ts_ms ASC, recv_ts_ms ASC)` 确定性排序，写入 **`curated/{stream}/{TICKER}/{YYYY-MM-DD}/{HH}/{stream}-{TICKER}-{YYYYMMDD}T{HH}.ndjson.gz`**（ET 小时结束 `+ 10` 分钟即标 `finalized='true'`；永不删除原始 `raw/` 分片，并自动清理历史非小时旧 `curated` 对象）：
   - **流式精确去重规则**：`nbbo`/`ticks` 保留最早 `recv_ts_ms`；`flow` 以 `aggregate_id ?? id ?? trade_id` 为主键（回退字段精确涵盖 `contract_symbol`、`min/max_strike_usd`、`avg_fill_usd`、`contracts` 防不同行权价碰撞），多版本累进更新按更高 `print_count` → 更高 `contracts` → 更高 `event_ts_ms` → 更早 `recv_ts_ms` 胜出，保留最终成交聚合并以 `v2:` 前缀 `sourceDigest` 自动升级旧版分区；
   - **防饥饿、仅闭小时 Cron 与紧凑状态裁剪**：脏分区严格按 `finalized` 已闭小时优先、再到 `dateStr / hourStr` 升序、最后按 `compactedAtMs` 最早（未融合过最优先）排序；`runRawCompactionIfDue` 周期调度固定启用 `onlyFinalized: true` 跳过尚未结束的当前小时（避免重复读写两遍），若某超大分区超出剩余 `maxShardReads` 则让位小分区并置 `pendingBacklog = true`。`kv_store` 持久化采用紧凑短字段格式（`{ d, t, r, h, f }`，省略可推导出 `key` 与冗余前缀）并对超过 `10` 天且全量已终态的历史分区滚动压缩进 `archivedSummary` 汇总（R2 对象与 Manifest 永不删减），彻底防止 KV 体积随天数线性逼近 D1 上限；
   - **CF Worker 128 MiB Isolate 内存安全引擎**：由 [`StreamingSha256`](../server/r2Archive.ts)、[`createStreamingGzipSha256Writer`](../server/r2Archive.ts) 与 [`forEachGunzipLine`](../server/r2Archive.ts) 提供全流式分块解压/压缩与边写边摘要，彻底消除多份大字符串拷贝；
   - **大分区时间切片两阶段模式**：单小时 `<= 2 MiB gz` 走单遍流式归并，`> 2 MiB gz`（上限 `48 MiB gz`）自动切分为 `4..24` 个半开连续时间切片 `[lo, hi)`（优先用碎片 `customMetadata` 上下界，S3 `ListObjectsV2` 缺元数据时回退 `[hourStart, hourEnd)` 切片）逐段去重排序写入同一流式 gzip 管道（输出字节流与 `sha256` 与单遍归并完全一致）；单轮预算限制 `24` 分区 / `400` 分片读 / `32 MiB gz`，并增量持久化 `kv_store` 断点。
2. **统一真相索引 Manifest**：自动发布 `_manifests/ground-truth-latest.json`，汇总 10 流导出水位、`curated/` 分区与最近一次对账状态。
3. **无损重建与对账（Rehydrate & Reconcile）**：[`rehydrateD1FromR2`](../server/r2Rehydrator.ts) 下载 R2 确定性对象并**强制校验 `sha256`**（篡改即拒）后按 D1 `<100` 参数限制无损重灌进任意空/新 D1 或 SQLite 库；[`reconcileD1WithR2`](../server/r2Rehydrator.ts) 逐一核对 D1 与 R2 的 10 流分区行数、`sha256` 存在性与历史 `finalized` 状态，验证 `ARCHIVE_R2` 作为唯一 Ground Truth 的完备性。

> [!NOTE]
> **哪些表始终严禁归档到 R2？**
> `accounts`（含加密凭证）、`kv_store`（导出状态游标/OAuth 临时状态）、`visit_hourly`（站点访客聚合）与 `auth_rate_limit`（登录防爆破计数）属鉴权安全或内部审计数据，永远仅留在数据库内，不进入 R2。

---

## 5. 运行成本与额度消耗精算（按单交易日 & 21 交易日/月）

基于 [`server/collectorDo.ts`](../server/collectorDo.ts) 与 [`server/d1ArchiveExporter.ts`](../server/d1ArchiveExporter.ts) 源码的实测逻辑及默认值（12 个默认 Watchlist 标的：`SPX, SPY, QQQ, AAPL, MSFT, NVDA, AMZN, GOOGL, META, TSLA, SNDK, MU`）：

### 5.1 Cloudflare 基础设施成本（Workers Paid `$5/月` 套餐基准）

| 资源维度 | 免费/套餐内含额度 | 单交易日实际估算（典型值） | 月度实际估算（21 交易日 + 周末空闲） | DO 安全熔断硬上限 | 预期超额费用 |
| --- | --- | --- | --- | --- | --- |
| **Workers 请求** | `1,000 万次 / 月`（Paid 含） | Cron `96 次/日` + 浏览器交互数百~数千次 | `~5万 ~ 20万 次 / 月` | — | **\$0** |
| **Durable Object Active Duration** | `400,000 GB-s / 月`（128 MB 实例即 ~312.5 万秒 ≈ 868 小时/月） | 仅 YHS 时段(16h)：`57,600s`；开 Futu 夜盘(24h)：`86,400s` | 16h/日：`~1.21M s` ≈ `151k GB-s`<br>24×5：`~1.87M s` ≈ **`234k GB-s`** | `activeSecLimit = 90,000 / 日` | **\$0**（低于 400k 限额；若长期开 2 实例则会超） |
| **D1 写入行数** | `5,000 万行写 / 月`（Paid 含） | `bars` 1m(~2万) + `skewbot_points`(~4.7k) + `hiro_points`(~4.7k) + `straddle`(390) + `heatmap`(~2.8k) + `futu`(~1.5k) + `ws` 盘中 ≈ **3.5万 ~ 7.5万 行/日** | **75万 ~ 160万 行 / 月** | `d1RowsLimit = 300,000 / 日` | **\$0**（占限额 `< 4%`） |
| **D1 读取 & 存储** | `250 亿行读 / 月`，`5 GB` 存储 | 看板查询 + 小时归档扫描（带索引） | 远低于限额；Heatmap 已二进制压缩（`codec=2`） | — | **\$0** |
| **R2 Class A (PUT / LIST)** | `100 万次 / 月`（免费层） | 流式（5m×12h/24h 分桶×多 ticker）：`~3,000 ~ 7,000 PUT/日` + 小时 D1 导出：`~300 ~ 600 PUT/日` ≈ **3,500 ~ 8,000 PUT/日** | **7.5万 ~ 17万 次 / 月** | `r2PutsLimit = 40,000 / 日` | **\$0**（占限额 `< 20%`） |
| **R2 存储与出站流量** | `10 GB / 月`存储，出站 `\$0` | 全部经过 Gzip 压缩（流式 + curated 合计视 NBBO/Flow 活跃度变化） | 约 `数 GB ~ 数十 GB / 月`（超 `10 GB` 部分按 `\$0.015/GB·月` 计费） | 浏览器上传单文件上限 `32 MB` | **极低（<$1/月 量级）** |

> [!TIP]
> **为什么 R2 流式 PUT 数量可控？** 虽然按多标的分区，但 DO 默认每 `5 分钟`（300s）才全量刷写一次各流队列；在 RTH 开盘等极高并发期触发提前刷盘时，也仅针对达到 **`3 MiB / 40,000 行`**（或全流达 `10 MiB / 60,000 行`）的高流量重标的执行选择性单独刷出，低流量标的继续安心攒够 5 分钟再刷，将 `flow` 与高密度 `nbbo` 分片碎片及 R2 PUT 消耗压低 **3–20 倍**。若需进一步压缩 PUT 次数，可将 `R2_FLUSH_INTERVAL_MS` 调大至 10m~15m。

### 5.2 上游三方 API 额度与限流消耗

#### A. 夜航社（Yehangshe）额度与流量账单

1. **WebSocket 流式通道（`0 credits`）**：
   - DO 连接 `/v1/stream`（`index-price` + `stock-trades` + RTH 29 个 `option-quotes`）与 `/v1/flow/stream` 均 **消耗 0 credits**。
   - **出口带宽上限与纯上游 `4009` 流级隔离**：夜航社上游每日 **20 GB** 出口流量限制（按 `permessage-deflate` **压缩后实际线上字节**计，超限以 WebSocket 关闭码 `4009` 断连）仅适用于 `/v1/stream`，`/v1/flow/stream` 不受 `4009` 字节封顶。因 Worker 侧仅能观测到解压后的 JSON 字符长度（`dailyStats.estEgressBytes`），DO 将 **`estEgressBytes` 仅作纯观测计数（`estEgressLimitBytes = 0`，不再设本地估算熔断阈值）**，严格仅在 `streamWs` 的 `close` 事件（`closeEv.code === 4009`）或 error 帧捕获到上游真实 `4009` 时触发流级隔离（`applyStreamCapPause`）：仅将 `/v1/stream` 置为 `paused-cap` 至次日美东换日重置（亦可通过主界面「重置熔断」按钮 / `POST /api/collector/control { action: "reset_cap" }` 手动清零 `capTrippedReason` 与 `activeSec` 计时，或更换备用 `yehangsheApiKey` 后自动清零重连），**绝不触发全局 `enterSleepMode()`**，确保 Heatmap REST、开收盘 GEX、`/v1/flow/stream`、Futu 5m REST 与夜盘 Futu WS 继续正常工作；同时在 DO 重启时对历史遗留的本地 `estEgressBytes` 熔断自动解除。`flowEgressBytes` 仍单独观测统计；遇到 `4409`（连接限流）自动退避 `30s`。
2. **DO 后台自动 REST 轮询（默认 12 标的 vs 精简 3 标的）**：
   - **5m Heatmap Snapshot**：RTH `09:35–16:00 ET` 共 `78` 个 5m 桶 × `1 credit`（有 `ETag` 保护，未更新 `304` 与 `503` 为 `0 credit`）= **`78 units / 标的·日`**。
     - 12 标的：`12 × 78 = 936 units / 日`（约 `19,656 units / 月`）。
     - 3 标的（仅 `SPX, SPY, QQQ`）：`3 × 78 = 234 units / 日`。
   - **Opening Dealer GEX**：[`server/collectorDo.ts`](../server/collectorDo.ts) `pollOpeningDealerGexBatch` 在 **`09:31:05–09:31:59 ET`** 优先调用 `fetchDealerGexLive`（`1 unit / 标的`，存为 `yehangshe-1m-live`）；未赶上或仍未出桶的标的在 `>= 09:32 ET` 回退调用 `fetchOpeningDealerGex1m`（`/history-1m` 第 1 页，**`10 units / 标的·日`**，传入挂钟 `nowMs`），并内置 **`no-0dte` 或挂钟 `>= 09:46 ET`（及历史日期）全零 GEX 终态落库、付费 `unavailable`（`creditsUsed > 0`）即时熔断、以及未计费 `202/503` 最多 3 次退避重试**，彻底杜绝周内无 0DTE 个股每分钟无限空转烧额度。
     - **12 标的优化后**：若全命中 `09:31 /live` 仅需 **`12 units / 日`**（回退 `history-1m` 上限 `120 units / 日`；原 [`engine.ts`](../server/engine.ts) `10u vs 1u` 审计优化已解决）。
   - **Closing Dealer GEX**：`16:00–16:08 ET` 调 `/live`，**`1 unit / 标的·日`**（同享最多 3 次重试保护）→ 12 标的 = `12 units / 日`。
   - **RTH 启动 Spot 兜底**：`fetchIndexPriceNow('SPX')` 仅当 `latestSpot` 为空时调用一次 = `0~1 unit / 日`。
   - **DO 自动 REST 合计**：
     - **默认 12 标的观察列表**：约 **`960 ~ 1,068 units / 交易日`（约 `20,160 ~ 22,428 units / 月`）**。
     - **精简 3 标的（`SPX, SPY, QQQ`）**：约 **`240 ~ 267 units / 交易日`（约 `5,040 ~ 5,607 units / 月`）**。
3. **其余按需/脚本 REST 单价参考**：
   - `GET /v1/discover`（查余额）：**0 units**
   - `POST /v1/stream/token`（换流 Token）：**0 units**
   - `GET /v1/stocks/ohlc/{ticker}?candle_size=1m`（最近 400 根含盘前后）：**1 unit / 次**
   - `GET /v1/derived/heatmap/{ticker}/history`（历史回填分页）：**10 units / 非空页**（空页 0 units，404 0 units）
   - `GET /v1/options/contract-quote-history/{contract}`（单合约日内 1m NBBO）：**约 79 units / 合约·日**

#### B. 富途云端（Futu OpenAPI）额度与限频消耗
1. **认证与费用**：只读 `scope=quote:read` 授权，无按次计费 credits，但受**接口限频（错误码 `-12011` / `-12009`）**及富途账号级别的 **`history-kline` 历史唯一标的数量额度**约束。
2. **DO 自动同步消耗**：
   - 日内 `5m` 增量：日内与全天 CME 窗口同步 `US.ESmain`, `US.NQmain`（全天 CME 窗口）与 `US..SPX`, `US..NDX`（RTH 窗口，先试免费 `cur-kline`，无数据才退回 `history-kline`）；美东 `19:58–04:15 ET` 夜盘窗口同步 `US.SPY`, `US.QQQ` 及 `spotWatchlist` 全部个股（`cur-kline` `extended_time=2`，`0` `history-kline` 额度，冷启动拉 `360` 根自动自愈断线缺口并升级 `-partial`，之后每 5m 增量带 3m 重叠，每次间隔 `250ms`）。
   - 收盘 EOD：仅固定对 **6 个核心标的**（`SPX, ESmain, SPY, NDX, NQmain, QQQ`）调 `history-kline` 拉日线及修补零量指数日。**固定仅占用 6 个 `history-kline` 唯一标的额度**。
3. **ATM Straddle 额度差异（重要约束）**：
   - **RTH 实时录制**（DO NBBO 或 `POST /api/straddle/record-live` / `GET /api/straddle/live`）：Futu 模式走 `POST /api/v1.0/quote/stock-quote`，**消耗 0 个 `history-kline` 标的额度**。
   - **历史补录**（`POST /api/straddle/fill`）：需按行权价逐个查询历史 0DTE 期权合约的 `history-kline`，**每张期权合约都会消耗 1 个 Futu 历史 K 线唯一标的额度**，且以 `350ms` 节流防 `-12011` 限频（遇限频立即停止本轮并返回 `retryAfterSec: 15`）。前端可通过「自动补跨式」开关控制。
4. **Skewbot Futu 兜底**：使用 `option-expiration`（缓存 15m）+ `option-chain`（缓存 10m）+ `POST /api/v1.0/quote/snapshot`（每批 180 合约、间隔 250ms），**0 `history-kline` 额度消耗**。
5. **任意单股切换 (`StockFeed`)**：Futu 模式下每查看 1 只未缓存个股，对 `ext=[1, 2]` 调用 `cur-kline` + `stock-quote` + `market-state` + 10 分钟缓存日线（仅在查日线或历史向左翻页时调用 `history-kline`）。

---

### 5.3 历史回测数据可用性矩阵与注意事项（Yehangshe REST vs DO 实时流）

在开展 Skewbot / 期权微结构历史回测或批量补拉时，必须严格区分**“可低成本保真回测的维度”**与**“REST 历史近似存在失真或财务不可行的维度”**：

| 目标回测维度 | 推荐 / 候选数据源 | 回溯深度与配额单价 | 是否可用于 Skewbot 回测 | 核心机理与实测依据 |
| :--- | :--- | :--- | :--- | :--- |
| **Dealer 侧 1m 曲面指标**<br>(`Dealer Tilt`、`Dealer Flex`、`Shear`、`FDV`、`ATM IV`、`repricingImpulse`) | **`options.contract_quote_history`**<br>(`/v1/options/contract-quote-history/{contract}`) | **2 年**（早于两年前报 `404 RANGE_TOO_DEEP`）；固定 `391` 分钟/交易日；**`79 units / 合约·日`** | **完全可行（保真）** | 直接提供每分钟 `bid_usd` / `ask_usd` / `mid_usd`，与实时 `nbboBook` 1m 截面一致；仅缺少盘口挂单量 `bidSize/askSize`（故 `liquidity` 置 `null`）。注意 `options.chain_history` 虽仅 1 unit/次，但按行权价升序受组合预算截断，SPX 1m 整链易在低行权价处截断，**不可替代逐合约拉取**。 |
| **Paper 侧 1m 指标（近似方案）**<br>(`Paper Tilt`、`Txn Put/Call Flex`、`Call/Put Richness`) | **`options.contract_bars`**<br>(`/v1/options/contract-bars/{contract}`) | **3 年**；无成交分钟省略；每 20 根 K 线 1 unit（上限 **`20 units / 合约·日`**） | **不可用于高精度 Paper 回测**（仅适合单合约自身 OHLC/量能分析） | ① **混杂多腿组合单**：SPX 0DTE 过半成交为多腿 `package`，腿内作价常偏离盘口；② **分钟内时间错位**：K 线 `close` 与整分 `NBBO/spot` 存在秒级漂移；③ **无主动买卖方向**。在 `2026-12-04 15:26–15:55 ET`（766 合约-分钟点）与 R2 **100,123 笔真实单腿 Flow** 剥离 Dealer 基准后同口径对照：纯增量相关性仅 `edge r=0.276`、`ΔCallTilt r=0.370`、`ΔPutTilt r=0.173`、`ΔCallFlex r=0.113`、`ΔPutFlex r=0.213`，噪音被放大 **`1.5× ~ 7.9×`**（`ΔPutFlex` 高达 `7.87×`），且 `50.7%` 点位退化为零溢价。 |
| **Paper 侧 1m 指标（Flow 柱替代）** | **`flow.contract_bars`**<br>(`/v1/flow/contracts/{contract_symbol}/bars`) | **约 90 天**；`1 unit / 页`（上限 100 行） | **不可用于 1m Skewbot** | 实测返回为 **5 分钟固定桶**（如 `14:30–14:35`），0DTE 在 5 分钟内的标的 Delta 价格漂移远大于盘口微结构溢价，无法适配 [shared/skewbotMath.ts](../shared/skewbotMath.ts) 60s 半衰期 EWMA，且不提供 `kind=order` 过滤参数。 |
| **Paper 侧（逐笔高精度）** | **`options.contract_prints`** / **`contract_trade_greeks`** | 最长可达 **3 年**（以 `available_dates` 为准）；单次限 `1 小时`；**每 5 笔 1 unit** | **小范围大单研究可行；全天回测财务不可行** | 实测 SPX 0DTE 活跃合约单日合计 `70 万 ~ 83 万` 笔成交，拉 1 个完整交易日需 **`14万 ~ 16.6万 units`**，超过 Pro 月度 `100,000 units` 总配额。 |
| **Paper 侧（Flow 逐笔聚合）** | **`flow.trades`**<br>(`/v1/flow/trades`) | **约 90 天**；`limit=25`，`1 unit / 页`，`flow` 域并发上限 **1** | **仅限高门槛大单筛选**（全量翻页不可行） | `12-04 15:00` 单小时就有 `10.1 万` 条 0DTE 订单，全天约 `40–60 万` 条；全量翻页需 `1.6万–2.4万 units` 且受 60 RPM 限速耗时数小时。 |
| **完整双轨实时流（Dealer + Paper）** | **DO WebSocket 长期录制**<br>(`/v1/stream` + `/v1/flow/stream` -> D1 `skewbot_points` & R2 `curated/{nbbo,flow}`) | 随系统运行持续累积；**`0 units`**（仅 `/v1/stream` 计 20 GB/日出口流量上限） | **唯一 100% 保真路径** | 上游全到期/单多腿入 R2 归档，DO 内存毫秒级严格过滤 `root === 'SPXW'` 0DTE 单腿（排除 `package`/多腿及杠杆 ETF），自带成交瞬时 `nbbo_bid_usd`/`nbbo_ask_usd` 与 60s 半衰期 EWMA 严格因果推进。 |

> [!CAUTION]
> **历史回填防污染纪律（对应 `AGENTS.md` 不变量 #6）**：
> 1. 使用 Yehangshe REST `1m NBBO` 回填历史日（如 `2026-08-31`、`2026-09-23`、`2026-10-05`、`2026-11-03`）构建 `skewbot_points` 时，必须传入 `flowWindow = null`，**严禁**用 `options.contract_bars` 或 `lastPrice` 拼凑/伪造 Paper 指标——所有 Paper 字段（`paperIv`、`tilt.{callPaper,putPaper,callRichness,putRichness}`、`flex.*Paper`、`shear.*Paper`）及无盘口量时的 `liquidity` 均须保持 `null`。
> 2. 仓库早期于 `2026-12-03` 与 `2026-12-04` 写入的 1m 重构过渡样本（可见 `flow.callBuyUsd == flow.callSellUsd`、`netCallUsd == 0`）包含了 1m K 线重构的 Paper 近似噪音，回测时对其 Paper 侧结果仅作定性线索，正式验证 Paper/Richness 规则须等待 DO RTH WebSocket 实时录制样本累积。

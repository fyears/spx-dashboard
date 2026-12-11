# 01 · 系统现状与全景架构

本文档从系统架构师视角梳理 `spx-dashboard` 的现行架构、多端入口、Cloudflare 与 Node.js 双运行时拓扑、全量接口目录，以及代码与既有文档之间的客观现状核查结果。

---

## 1. 系统定位与多页面入口

基于 [`vite.config.ts`](../vite.config.ts) 构建配置，前端打包产物（`dist/`）包含五个独立 HTML 入口页面，所有页面均强制加载 [`src/apiAuth.ts`](../src/apiAuth.ts) 的 `installApiAuthFetchInterceptor()`（自动上报 `X-Client-UA`、清理历史遗留浏览器凭证、遇到 `401 + X-Site-Auth-Required: 1` 自动刷新进入登录门控）：

| 访问路径 | HTML 入口 | 前端主模块 | 核心功能定位 | 鉴权要求 |
| --- | --- | --- | --- | --- |
| `/` 或 `/index.html` | [`index.html`](../index.html) | [`src/main.ts`](../src/main.ts), [`src/chartPanel.ts`](../src/chartPanel.ts) | 24h 多标的融合行情与复盘主终端（SPX/ES/SPY、NDX/NQ/QQQ、任意美股个股；叠加 Dealer Heatmap、ATM Straddle、Key Levels、SMC、VRVP、Flow Pulse） | 生产 Worker 强制账号登录；Node 依环境变量开关 |
| `/skewbot` 或 `/skewbot.html` | [`skewbot.html`](../skewbot.html) | [`src/skewbot.ts`](../src/skewbot.ts), [`src/skewbotCharts.ts`](../src/skewbotCharts.ts) | SPX 0DTE Skewbot 终端（0d Tilt / Flex / Shear / FDV / Liquidity / Smile Curve / Term Structure；支持 Cboe GTH 早夜盘 + RTH + Curb 全时段实时采集与 `仅RTH / 含GTH` 切换，`30m +2σ` 摸顶信号严限 RTH） | 同全站门控 |
| `/hiro` 或 `/hiro.html` | [`hiro.html`](../hiro.html) | [`src/hiro.ts`](../src/hiro.ts), [`src/hiroCharts.ts`](../src/hiroCharts.ts) | SPX HIRO 实时做市商对冲流终端（All / 0DTE / Rest 累计对冲流、Call vs Put、5m/15m 速度与 30m ±2σ 脉冲、GEX 墙位、RTH + `16:00–17:00 ET` Cboe Curb 实时采集、一键 R2 含 Curb 历史补录与 `含Curb / 仅RTH` 切换） | 同全站门控 |
| `/visits` 或 `/visits.html` | [`visits.html`](../visits.html) | [`src/visits.ts`](../src/visits.ts) | 访客与行为审计终端（按 `<ip, ua>` 聚合人数、按小时/天/国家/UA/动作/账号统计，严禁向浏览器返回原始 IP） | **仅登录账号可访问**（未登录返回 `401`） |
| `/health` 或 `/health.html` | [`health.html`](../health.html) | [`src/health.ts`](../src/health.ts) | 系统健康与数仓监控终端（9 项端到端诊断含 HIRO 5s 连续性、DO 安全水位线、10 流 D1→R2 水位线与对账、D1/R2 存储容量、YHS Credit 账单与余额；跳过 Cboe GTH→RTH / RTH→Curb / Curb→GTH Night（含跨周末节假日）计划休市段及盘中合法漂移，Skewbot 分段判障 `RTH >30s / 非RTH >120s` 与单次 `>180s`；盘中 WS+自动刷新、盘后自动跳最新有量日、支持任意历史日期查看） | **仅登录账号可访问**（未登录返回 `401`） |

> [!NOTE]
> 在 Worker 生产模式下，[`server/worker.ts`](../server/worker.ts) 对 `/visits`、`/skewbot`、`/hiro` 与 `/health` 使用干净路径从 `env.ASSETS` 读取 HTML 并统一注入 `Cache-Control: private, no-store` 与 `X-Robots-Tag: noindex, nofollow`；Node 模式下由 [`server/index.ts`](../server/index.ts) 对 `.html` 返回 `Cache-Control: no-cache, no-store, must-revalidate`。

---

## 2. 双运行时全景拓扑架构

系统围绕一套**零 Node 专属依赖的纯 Web-Standards 核心层**（`fetch` / `WebSocket` / `crypto.subtle` / `CompressionStream`）构建，支持两套部署运行时：

```mermaid
flowchart TB
  Browser["浏览器终端 (/, /skewbot, /hiro, /visits, /health)"]

  subgraph CF["Cloudflare 生产云端运行时 (server/worker.ts)"]
    Worker["Worker Fetch & Cron Router (ASSETS + run_worker_first)"]
    DO["MarketCollectorDO (单例 global-collector-v1, 24x5 + Hibernation WS)"]
    Cron["Cron Trigger (*/15 * * * *)"]
    D1Main["D1: DB (spx-dashboard-db)"]
    D1Hm["D1: HEATMAP_DB (spx-heatmap-db)"]
    D1Vis["D1: VISITS_DB (spx-visits-db)"]
    R2["R2: ARCHIVE_R2 (spx-market-archive)"]
  end

  subgraph Node["Node >= 23.6 本地 / VPS 自托管运行时 (server/index.ts)"]
    NodeSrv["Node HTTP + SSE (/api/stream) + FutuQuoteWsClient"]
    SQLite["node:sqlite (data/market.db, heatmap.db, visits.db) 或 D1 HTTP API"]
  end

  subgraph Core["共享 Web-Standards 核心引擎"]
    ApiCore["server/apiCore.ts (/api/* 统一路由)"]
    Engine["server/engine.ts + synth.ts + stockFeed.ts"]
    Shared["shared/* (skewbotMath, hiroMath, flowPulse, wsBarAggregator, resample, heatmapCodec)"]
  end

  subgraph Upstream["上游数据源"]
    Futu["Futu Cloud OpenAPI (webapi.futunn.com REST + wss://webapi-quote.futunn.com/ws)"]
    YHS["Yehangshe Nightwatch (api.yehangshe.com REST + stream.yehangshe.com WS)"]
  end

  Browser -->|"HTTPS + HttpOnly Cookie (spx_site_auth)"| Worker
  Browser -->|"WS /api/ws/live (Hibernation)"| DO
  Browser -->|"WS /api/futu/ws (服务端鉴权代理)"| Worker
  Worker --> ApiCore
  Worker -->|"internal/status, control, futu-token, skewbot-live, hiro-live, straddle-live"| DO
  Cron -->|"每15m watchdog(全时区DST免疫) + :15 D1->R2归档"| Worker
  DO --> D1Main
  DO --> D1Hm
  DO --> R2
  Worker --> D1Main
  Worker --> D1Hm
  Worker --> D1Vis
  Worker --> R2
  DO -->|"WS /v1/stream + /v1/flow/stream + REST"| YHS
  DO -->|"Overnight + RTH Index WS + 5m REST + EOD + Token Broker"| Futu
  Worker -->|"REST / WS Proxy"| Futu
  Worker -->|"REST (key 仅服务端解密透传)"| YHS

  Browser -.->|"本地开发 / VPS 模式"| NodeSrv
  NodeSrv --> ApiCore
  NodeSrv --> SQLite
  NodeSrv --> Futu
  NodeSrv --> YHS

  ApiCore --> Engine
  Engine --> Shared
```

### 2.1 Cloudflare 生产云端模式（主生产形态）
* **入口**：[`server/worker.ts`](../server/worker.ts)（部署配置模版见 [`wrangler.example.toml`](../wrangler.example.toml)）。
* **静态资源**：`[assets]` 绑定 `ASSETS`（`./dist`），`run_worker_first = true`，所有请求先经过 Worker 的 HTTPS 强制检查与 [`server/siteAuth.ts`](../server/siteAuth.ts) 全站鉴权门控。
* **24×5 后台采集器与实时枢纽**：[`server/collectorDo.ts`](../server/collectorDo.ts) 中的 Durable Object 类 `MarketCollectorDO`（全局单例名 `global-collector-v1`，启用 SQLite-backed DO 存储 `new_sqlite_classes = ["MarketCollectorDO"]`），按并发解耦生命周期长连上游 WS（YHS 股市 `04:00–20:05`、Cboe GTH/RTH/Curb `SPXW` NBBO/Skewbot/Straddle、Flow `07:28–17:02`、Futu 双模 WS：`19:58–04:02` 夜盘与 `09:28–16:02` RTH 指数实时成分股成交量 `US..SPX`/`US..NDX`，并在夜盘与 RTH 均与 YHS 并发运行），配合精准 ET Alarm（`04:00` / `07:28` / `19:58` / `20:06` / `20:13 ET` + 60s watchdog）按需唤醒与退订，5s 计算 Skewbot / HIRO / Flow Pulse、1m 全时段录制 ATM Straddle、轮询 Heatmap / GEX、同步 Futu 日内与 EOD K 线、写 D1 与缓冲写 R2，并通过 Hibernation WebSocket（`/api/ws/live`）向浏览器多频道广播。
* **三库分离的 D1 + R2 永久冷存**：
  * `DB`（示例名 `spx-dashboard-db`）：行情主表、日映射、点位、Straddle、Skewbot 点、HIRO 点、KV 状态、账号与加密凭证。
  * `HEATMAP_DB`（示例名 `spx-heatmap-db`，未配置时回退 `DB`）：压缩后的 1m/5m Dealer Heatmap 分桶与开收盘 Dealer GEX。
  * `VISITS_DB`（示例名 `spx-visits-db`）：访客行为小时聚合表与登录防爆破限流表（读写隔离，不干扰行情库）。
  * `ARCHIVE_R2`（示例名 `spx-market-archive`）：Medallion 双层 Gzip NDJSON 双时态永久数仓（DO 流式 `5` 前缀 + `curated/{nbbo,flow,ticks}` 按小时流式/时间切片去重融合 `3` 流 + D1 确定性收敛 `10` 流 + `_manifests/ground-truth-latest.json`，均带 `sha256` 与 `finalized` 标记）。
* **Cron Trigger**：`crons = ["*/15 * * * *"]`（UTC `*/15` 与美东夏/冬令时恒为整数对齐，天然免疫 DST 切换），驱动 DO watchdog 巡检与 [`runGroundTruthCronCycle`](../server/archiveApi.ts)（每小时 `:15` D1→R2 `10` 流导出 + `20:30 ET` EOD 终态化扫描 + 错峰隔离 `curated/` 按小时流式融合 + D1↔R2 对账 + Manifest 发布）。

### 2.2 Node.js VPS / 本地开发模式
* **入口**：[`server/index.ts`](../server/index.ts)，要求 Node.js `>= 23.6.0`（环境运行实测为 `v26.14.0`，原生 strip-types + 内置 `node:sqlite`）。
* **存储后端自动切换**：配置 `CF_ACCOUNT_ID` + `CF_API_TOKEN` + `CF_D1_DATABASE_ID`（及可选 `CF_HEATMAP_D1_DATABASE_ID` / `CF_VISITS_D1_DATABASE_ID`）时走 Cloudflare D1 HTTP API；否则默认落本地 WAL 模式 SQLite（`data/market.db`、`data/heatmap.db`、`data/visits.db`）。
* **R2 Ground Truth 兼容**：通过 [`server/r2S3Client.ts`](../server/r2S3Client.ts) 配置 `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ACCOUNT_ID`（或 `R2_ENDPOINT`）后，Node VPS 可利用本地 SQLite（[`createSqliteD1Adapter`](../server/store/sqliteD1Adapter.ts)）或远程 D1 HTTP 原生支持全套 `/api/archive/*` 导出、融合、对账、SHA-256 重建恢复及 15 分钟自动后台收敛调度（可通过 `DISABLE_R2_AUTO_SYNC=1` 关闭）。
* **进程内推流**：无 `MarketCollectorDO`；服务端进程常驻运行 [`FutuQuoteWsClient`](../server/futuWs.ts) + 定时 REST 同步 + `30s` RTH live straddle 录制，并通过 SSE（`/api/stream`）推送至浏览器。`/api/collector/status` 返回 `runtime: "node-local"`。

---

## 3. 代码目录与模块职责全景

| 目录 / 文件 | 核心职责 | 运行时约束 |
| --- | --- | --- |
| [`server/worker.ts`](../server/worker.ts) | Cloudflare Worker 入口：HTTPS 跳转/HSTS、全站鉴权门控、DO 路由转发、Futu WS 代理、R2 读写/导出接口、Cron 触发器 | Cloudflare Workers |
| [`server/index.ts`](../server/index.ts) | Node.js VPS / 本地入口：HTTP 服务、静态托管、SSE 广播、进程内 `FutuQuoteWsClient` 与定时同步、加载 `extensions/*/server.ts` | Node `>= 23.6` |
| [`server/collectorDo.ts`](../server/collectorDo.ts) | `MarketCollectorDO`：24×5 美股时段调度、YHS/Futu Outbound WS、Futu Token 刷新代理、5s Skewbot/FlowPulse 计算、Heatmap/GEX/Futu REST 同步、D1 批写与 R2 流式归档、浏览器 Hibernation WS | Durable Object |
| [`server/apiCore.ts`](../server/apiCore.ts) | `/api/*` 共享 Fetch 路由器（账号凭证、行情快照/历史/日线、OAuth、YHS 代理、存储/回填、Key Levels、Heatmap、Straddle、Skewbot） | 运行时无关 |
| [`server/engine.ts`](../server/engine.ts) | `MarketEngine`：6 核心标的内存态、双通拉取（`ext=[1,2]`）、本地优先历史分页、零成交量自动回补、Heatmap 回填计划、Straddle 录制/补录 | 运行时无关 |
| [`server/synth.ts`](../server/synth.ts) | `basis` / `ratio` 每日映射计算、`SPX/ES/SPY` 与 `NDX/NQ/QQQ` 24h 内存合成、纯单源成交量通道分离 | 运行时无关 |
| [`server/stockFeed.ts`](../server/stockFeed.ts) | 任意单只美股（非 6 家族标的）行情与历史管道，不走家族合成 | 运行时无关 |
| [`server/futuRest.ts`](../server/futuRest.ts), [`server/futuWs.ts`](../server/futuWs.ts) | 富途纯云端 REST（`webapi.futunn.com`）与 WS 客户端；含日内 K 线右端点转左端点标准化 | 运行时无关 |
| [`server/yehangsheRest.ts`](../server/yehangsheRest.ts) | 夜航社纯云端 REST 客户端（`api.yehangshe.com`）：额度查询、WS Token、OHLC/Bars、Heatmap、Dealer GEX、202 物化重试 | 运行时无关 |
| [`server/accountCrypto.ts`](../server/accountCrypto.ts), [`server/siteAuth.ts`](../server/siteAuth.ts), [`server/oauth.ts`](../server/oauth.ts) | PBKDF2-SHA256、AES-256-GCM、Cookie HMAC-SHA256 鉴权与防爆破限流、Futu OAuth 2.1 + PKCE 管理 | 运行时无关 |
| [`server/marketSchedule.ts`](../server/marketSchedule.ts) | 集中声明 `COLLECTOR_SCHEDULE_SPEC`（CF Cron 与 DO Alarm 边界）、美东交易窗口状态机（YHS 股市 `04:00–20:05`、Cboe GTH 早/夜盘 + Curb、`activeSpxOptionExpiry`、`isYehangsheFlowWindow` `07:28–17:02`、Futu 夜盘/EOD、Heatmap）、SPXW 0DTE 26 合约构造与 OCC 解析 | 运行时无关 |
| [`server/r2Archive.ts`](../server/r2Archive.ts), [`server/d1ArchiveExporter.ts`](../server/d1ArchiveExporter.ts), [`server/r2Compactor.ts`](../server/r2Compactor.ts), [`server/r2Rehydrator.ts`](../server/r2Rehydrator.ts), [`server/r2S3Client.ts`](../server/r2S3Client.ts), [`server/archiveApi.ts`](../server/archiveApi.ts) | R2 v2 Ground Truth 流式压缩/`StreamingSha256` 校验、`10` 流 D1→R2 导出、`curated/{nbbo,flow,ticks}` 按小时时间切片融合与 Manifest、R2→D1 无损重灌与对账、Node S3 SigV4 客户端及共享 `/api/archive/*` 路由 | 运行时无关 |
| [`server/futuCollectorSync.ts`](../server/futuCollectorSync.ts) | DO 专用 Futu 增量 1m（CME 期货 + 现金指数）与 EOD（零量修复 + 6 日线 + `daily_mappings`）同步逻辑 | 运行时无关 |
| [`server/visitsApi.ts`](../server/visitsApi.ts) | 访客统计非阻塞写入与 `/api/visits/stats` 聚合响应 | 运行时无关 |
| [`server/healthApi.ts`](../server/healthApi.ts) | 系统健康诊断、D1/R2 水位线、存储体积、DO 配额与 Credit 聚合接口 (`/api/health/overview`) | 运行时无关 |
| [`server/store/`](../server/store/types.ts) | `MarketStore` / `HeatmapStore` / `VisitStore` 接口与 SQLite / D1 Binding / D1 HTTP 三栖实现及 DDL | SQLite / D1 |
| [`shared/`](../shared/types.ts) | 共享类型、`skewbotMath.ts`、`hiroMath.ts`、`flowPulse/`、`wsBarAggregator.ts`、`resample.ts`、`straddleRange.ts`、`heatmapRange.ts`、`heatmapCodec.ts`、`keyLevelsParser.ts`、`levelExtension.ts`、`usHolidays.ts` | 前后端通用 |
| [`src/`](../src/main.ts) | 前端应用：`main.ts`, `chartPanel.ts`, `skewbot.ts`, `skewbotCharts.ts`, `hiro.ts`, `hiroCharts.ts`, `visits.ts`, `health.ts`, `collectorWs.ts`, `futuBrowserWs.ts`, `heatmapPoller.ts`, `flowPulse/`, `smc/`, `vrvp/`, 图表 Primitives | 浏览器 |
| [`scripts/`](../scripts/backfill-range.ts) | 历史回填与离线研究工具：Futu 区间回填、YHS Heatmap/Dealer GEX/SPXW NBBO Parquet 下载与导入脚本 | CLI (Node / Python) |
| [`extensions/`](../extensions/.gitkeep) | Open-Core 私有 Key Levels 扩展插槽（被 `.gitignore` 忽略），通过 [`shared/levelExtension.ts`](../shared/levelExtension.ts) 对接 | 构建时/Node 启动时 |
| [`tests/`](../tests/accountCrypto.test.ts) | 基于 `node --test` 的单元测试集（覆盖鉴权、WS 门控、D1→R2 导出、R2 融合/重灌/对账、S3 客户端、DO 重试、Skewbot、Flow Pulse、Visits 等） | Node `>= 23.6` |

---

## 4. 全量 HTTP & WebSocket 接口目录

### 4.1 运行时入口专属路由（[`server/worker.ts`](../server/worker.ts) & [`server/index.ts`](../server/index.ts)）

| 端点 | 方法 / 协议 | 职责与运行时差异 |
| --- | --- | --- |
| `/api/auth/login` | `POST` | 验证账号+PBKDF2 密码（或本地单密码模式），触发 IP 阶梯锁定与全局熔断，签发 `spx_site_auth` Cookie |
| `/api/auth/logout` | `POST` | 记录 `auth_logout` 审计日志并清除 `spx_site_auth` Cookie |
| `/api/visits/stats` | `GET` | **仅登录态可调用**；查询 `VISITS_DB` 聚合访客与用户行为统计（支持 `days`, `tzOffsetMin`, `action`, `country`, `user`） |
| `/api/health/overview` | `GET` | **仅登录态可调用**（[`server/healthApi.ts`](../server/healthApi.ts)）；聚合 9 项全链路健康检查（含 HIRO 5s、豁免 Cboe GTH→RTH / RTH→Curb / Curb→GTH Night 计划休市与盘中合法对账漂移，Skewbot 分段异常断档阈值 `RTH >30s / 非RTH >120s`、单次 `>180s`）、DO 安全水位、10 流 D1→R2 水位线、D1/R2 存储容量与 YHS Credit 消耗（支持 `date=YYYY-MM-DD`, `includeR2Scan=1`, `includeQuota=1`） |
| `/api/ws/live` | `WS` | **Worker 专属**：转接至 `MarketCollectorDO` Hibernation WS，支持 `channels=ticks,skewbot,flow,hiro,heatmap,straddle,status`（`heatmap` 推送含完整 `buckets` 与 `opening_gex`，且握手回放最新 `skewbot`/`flow_pulse`/`hiro`/`straddle`/`heatmap`）；`ping` 零算力回复 `pong` |
| `/api/futu/ws` | `WS` | **Worker 专属**：服务端代理连接 `wss://webapi-quote.futunn.com/ws`，服务端读取 D1 OAuth Token 发送 `auth`，并屏蔽浏览器侧任何 `auth` 帧 |
| `/api/stream` | `GET (SSE)` | **Node 主用 / Worker 轻量兼容**：Node 下持久推送 `snapshot`/`tick`/`storage`/`levels`/`heartbeat`；Worker 下执行一次同步后返回单帧 `snapshot` SSE 响应 |
| `/api/collector/status` | `GET` | Worker 返回 `MarketCollectorDO` 实时运行状态与今日安全配额统计；Node 返回 `runtime: "node-local"` 状态对象 |
| `/api/collector/control` | `POST` | 控制 DO 动作：`wake` / `sleep` / `flush` / `reload` / `force_wake_30m` / `reset_cap` / `restart`（Node 下返回 `noop-node-local`） |
| `/api/skewbot/spx/live` | `GET` | Worker 从 DO 拉取内存最新 `SkewbotComputedFrame`（含 `nbboCount` 与 DO 状态）；Node 返回 `frame: null` |
| `/api/hiro/spx/live` | `GET` | Worker 从 DO `/internal/hiro-live` 拉取内存最新 `HiroSeriesPoint` 与现价；Node 返回 `point: null` |
| `/api/hiro/spx/backfill` | `POST` | **Worker 与 Node 通用（需登录 + 需配置 R2）**：调用 [`server/hiroBackfill.ts`](../server/hiroBackfill.ts) 从 R2 `curated/flow`（或 `flow/`）流式重建 5s HIRO 写入 `hiro_points`，并后台导出第 10 流 |
| `/api/archive/list` | `GET` | **Worker 与 Node VPS 通用（[`server/archiveApi.ts`](../server/archiveApi.ts)）**：列出 `ARCHIVE_R2` 对象（`prefix`, `limit<=1000`, `cursor`）；Node 未配 R2 时返回空列表 |
| `/api/archive/download` | `GET` | **Worker 与 Node VPS 通用**：按 `key` 下载 R2 `.ndjson.gz`/`.json` 归档对象（校验防路径穿越） |
| `/api/archive/object` | `PUT` | **Worker 与 Node VPS 通用（需登录）**：校验分区/D1/`curated/` key、gzip 魔数及不超过 `32 MB` 后写入 R2 |
| `/api/archive/d1-status` | `GET` | **Worker 与 Node VPS 通用（需登录）**：返回 `r2Configured` 与 `kv_store` 中的 `r2_d1_archive_state_v1`、`r2_raw_compaction_state_v1` 及最近一次 `reconcile` 报告 |
| `/api/archive/export-d1` | `POST` | **Worker 与 Node VPS 通用（需登录）**：手动触发 `10` 流 D1 → R2 确定性导出（`mode: 'incremental' \| 'full'`, `streams`, `maxPartitions` 1..150, `reset`）并刷新 Manifest |
| `/api/archive/compact-raw` | `POST` | **Worker 与 Node VPS 通用（需登录）**：触发 DO 原始流 `nbbo` / `flow` / `ticks` → `curated/{stream}/{TICKER}/{DATE}/{HH}/` 按小时去重排序融合并更新 Manifest |
| `/api/archive/reconcile` | `POST` | **Worker 与 Node VPS 通用（需登录）**：全量核对 D1/SQLite 与 R2 10 流分区行数、`sha256` 存在性与历史 `finalized` 状态 |
| `/api/archive/rehydrate` | `POST` | **Worker 与 Node VPS 通用（需登录）**：校验 `sha256` 后从 R2 无损回灌重建 D1/SQLite 业务表（支持 `streams`, `tickers`, `fromDate`, `toDate`, `dryRun`） |
| `/api/archive/delete-legacy` | `POST` | **Worker 与 Node VPS 通用（需登录）**：严格校验 `isLegacyArchiveKey` 后批量删除旧版非 ticker 分区 R2 对象（每次 1..500 个 key） |
| `/api/yehangshe/option-quote-history` | `GET` | **Worker 专属（需登录）**：服务端解密账号绑定的夜航社 Key 并代理 `GET /v1/options/contract-quote-history/{contract}`（校验 OCC 合约格式与日期、`limit` 1..1000、`cursor <= 512`） |

### 4.2 共享核心 API（[`server/apiCore.ts`](../server/apiCore.ts)，Worker 与 Node 通用）

| 模块分组 | 端点 | 方法 | 说明 |
| --- | --- | --- | --- |
| **账号与凭证** | `/api/account/me` | `GET` | 返回当前账号名、脱敏 Key Hint、Futu OAuth 授权状态与观察列表配置 |
| | `/api/account/credentials` | `POST` / `PUT` | 加密写入夜航社行情 Key / Heatmap Key、清空 Futu OAuth、更新 `spotWatchlist` / `heatmapWatchlist` 并通知 DO `reload` |
| | `/api/account/password` | `POST` | 校验旧密码后用 PBKDF2-SHA256 更新新密码（10~128 位） |
| **行情核心** | `/api/snapshot` | `GET` | 返回指定 `symbol` 与 `provider=futu\|yehangshe` 的 24h 合成（或单股）K 线、实时摘要与每日映射；支持 `since` 增量过滤与 `includeSpy`、`repairVol=1` |
| | `/api/history` | `GET` | 向左分页加载 `before` 秒之前的 `num`（60..2880）根 1m K 线，本地 DB 优先，缺口按当前数据源回源 REST 并入库 |
| | `/api/daily` | `GET` | 读取官方 `ktype=2` 日线（供 1D/1W/1M/1Y 聚合），指数自动附带期货/ETF 纯单源辅助成交量 |
| | `/api/refresh` | `POST` | 强制同步最新行情与分钟 K 线（`scope=minute\|full`, `auto=1` 不计入行为审计） |
| | `/api/ws/bars` | `POST` | 接收外部/前端上报的 WS 聚合 1m K 线（单次最多 500 条），按完整性写入 `bars` |
| | `/api/config` | `POST` | 调整服务端 `polling.activeIntervalMs`（5000..60000 ms） |
| **Futu OAuth** | `/api/oauth/status` | `GET` | 检查/刷新有效 Token 并返回传输状态（`ws-cloud` / `rest-cloud` / `unauthorized`） |
| | `/api/oauth/start` | `POST` | 注册 OAuth Client 并生成 PKCE `S256` 授权链接，将 `pending` 存入 `kv_store` |
| | `/api/oauth/exchange` | `POST` | 用 `code` + `state` 换取 Token 并加密存入 `accounts.futu_oauth_enc`，绝不向浏览器返回原始 Token |
| | `/api/oauth/callback` | `GET` | OAuth 回调中转页，在浏览器中自动 `POST /api/oauth/exchange` 后关闭弹窗或回跳首页 |
| | `/api/oauth/logout` | `POST` | 清除当前账号 Futu OAuth Token 并通知 DO 重载 |
| **Yehangshe 辅助** | `/api/yehangshe/quota` | `GET` | 查询剩余月度额度（0 credits，支持 `kind=market\|heatmap`） |
| | `/api/yehangshe/stream-token` | `POST` | 换取 10 分钟 WS 短期 Token（0 credits） |
| | `/api/yehangshe/ws-lease` | `POST` | 多端 WS 租约互斥状态读写（存 `kv_store`） |
| **存储与点位** | `/api/storage/stats` | `GET` | 统计数据库体积、所有 `bars` 标的（含未在 `instruments` 注册的单股）K 线数量与覆盖时间及回填进度 |
| | `/api/storage/backfill` | `POST` | 异步启动历史 1m/日线回填任务（支持 `futu` / `yehangshe`，冲突返回 `409`） |
| | `/api/storage/bars` | `GET` | 导出指定 `symbol`/`ktype`/时间范围的纯真实历史 K 线（供回测） |
| | `/api/levels` | `GET`/`POST`/`DELETE` | 读取、合并/覆盖保存（支持自定义扩展解析）、按日删除 Key Levels |
| **Dealer Heatmap** | `/api/heatmap/stats` | `GET` | 查询 `HEATMAP_DB` 各标的 5m/1m 桶统计与回填状态 |
| | `/api/heatmap/range` | `GET` | 按时间窗与 DTE 过滤（`0\|1\|2\|012\|all`）查询解压后的热力图桶（`preferInterval=60` 无数据时自动回退 `300`） |
| | `/api/heatmap/poll-snapshot` | `POST` | 探测并抓取最新 5m Heatmap 快照（支持 DB 去重与 `ETag` 0 消耗校验） |
| | `/api/heatmap/opening-gex` | `GET` | 查询开盘/收盘 1m Dealer GEX 历史记录 |
| | `/api/heatmap/opening-gex/fetch` | `POST` | 按需拉取指定交易日开盘（`09:31 ET` 用 `/live` 1u 或 `/history-1m` 10u）GEX |
| | `/api/heatmap/backfill/estimate` | `POST` | 预估缺失交易日所需的页数与 Yehangshe credits 消耗 |
| | `/api/heatmap/backfill/plan` | `POST` | 生成按到期日聚合的分步回填计划（`0dte` 或 `nearest3`） |
| | `/api/heatmap/backfill/step` | `POST` | 执行单步断点分页回填（适配 Worker 请求超时限制，每次 `maxPages` 1..4） |
| | `/api/heatmap/backfill` | `POST` | 后台整批执行 Heatmap 历史回填 |
| **ATM Straddle** | `/api/straddle/range` | `GET` | 查询 `atm_straddle_1m` 历史 1m ATM 跨式价格与 IV |
| | `/api/straddle/fill` | `POST` | 用 Futu `history-kline` 补录缺失分钟的历史 0DTE（或最近周五）ATM Straddle（无缺口时直接返回既有 D1 记录） |
| | `/api/straddle/live` | `GET` | Worker 优先走 DO `/internal/straddle-live` 返回实时内存中点跨式报价（同时支持 Watchlist/ETF 的按需 `do-flow-nbbo`/`do-flow-approx` 计算）；未命中时查 D1（保护 `do-nbbo`/`do-flow-nbbo`/`do-flow-approx` 不被覆盖）或降级 Futu `stock-quote` |
| | `/api/straddle/record-live` | `POST` | RTH 批量录制当前分钟多标的（默认 `SPX,SPY,QQQ`）ATM Straddle；若 D1 已存在则直接返回既有记录 |
| **Skewbot** | `/api/skewbot/spx/expirations` | `GET` | 优先返回 Futu `US..SPX` 真实期权到期日列表；未授权或失败时兜底生成未来 12 个 SPXW 交易日 |
| | `/api/skewbot/spx/snapshot` | `GET` | Futu REST 获取 SPX 现价 + `front`（近 85 个行权价）+ 最多 6 个 `termExpiries`（各 22 个行权价）的期权快照 |
| | `/api/skewbot/spx/history` | `GET` | 从 `skewbot_points` 读取指定日期序列及最近 30 个有数据的日期列表 |
| | `/api/skewbot/spx/points` | `POST` | 前端批量持久化 Skewbot 序列点（单次上限 300 点、单点 JSON 上限 16 KB） |
| **HIRO** | `/api/hiro/spx/history` | `GET` | 读取 `DB.hiro_points` 指定日期序列、已有日期列表、R2 `curated/flow` 可补录日期与 `HEATMAP_DB` Call/Put Wall/Flip/King 汇总 |
| | `/api/hiro/spx/points` | `POST` | 批量写入/导入 `hiro_points` 序列点（单次上限 `5,000` 点、单点 JSON 上限 16 KB） |

---

## 5. 现状差距、技术债与已知边界（架构师核查清单）

在后续演进或排查问题时，需特别注意以下已在源码中确认的事实与边界：

1. **~~[`README.md`](../README.md) 严重滞后~~（已解决）**：根目录 `README.md` 已同步更新为当前四入口终端（含 `/health`）、全服务端 PBKDF2/AES-GCM 鉴权、`MarketCollectorDO` 24×5、3×D1 + R2 双时态归档、Skewbot / Flow Pulse 与美股个股架构，并已纳入 [`AGENTS.md`](../AGENTS.md) 强制回填矩阵。仍需注意深层数仓参数、公式阈值与不变量以 `AGENTS.md` 与 `docs/` 为权威基准。
2. **~~Schema SQL 文件与运行时自动迁移存在 4 列差异~~（已解决）**：[`server/store/heatmapSchema.sql`](../server/store/heatmapSchema.sql) 已同步补齐 `heatmap_buckets` 的 `published_ts_ms` / `recv_ts_ms` 与 `opening_dealer_gex` 的 `recv_ts_ms` / `close_recv_ts_ms` 列及 `idx_hm_buckets_updated_at` 索引（[`server/store/schema.sql`](../server/store/schema.sql) 同步补充 `idx_skewbot_points_updated_at`），[`server/store/heatmapD1Store.ts`](../server/store/heatmapD1Store.ts) 与 [`server/store/heatmapSqliteStore.ts`](../server/store/heatmapSqliteStore.ts) 仍保留 `PRAGMA table_info` 兼容旧库迁移。
3. **Key Levels 扩展机制的前后端运行时不对称**：
   * 前端 [`src/keyLevels.ts`](../src/keyLevels.ts) 使用 `import.meta.glob('../extensions/*/client.ts', { eager: true })`，在 `npm run build` 时静态打包进 `dist/`，Worker 与 Node 均可使用前端展示与解析扩展。
   * 服务端 [`server/index.ts`](../server/index.ts) 动态扫描 `extensions/*/server.ts`，而 [`server/worker.ts`](../server/worker.ts) **不会**自动加载 `extensions/*/server.ts`（因为 Worker 打包入口未扫描忽略目录）。
4. **DO 单例对多账号的选择逻辑**：[`server/collectorDo.ts`](../server/collectorDo.ts) 是全局单例（`global-collector-v1`），其 `reloadAccountConfig()` 通过 `selectCollectorAccount()` 决定采纳哪个账号：若配置了可选环境变量 `COLLECTOR_ACCOUNT` 且存在于 `accounts` 表则优先选用；否则自动按凭证完备度加权（`yehangshe_key_enc` + `futu_oauth_enc` > 仅 `yehangshe_key_enc` > 仅 `futu_oauth_enc` > 按 `username ASC` 兜底）。虽 `accounts` 表支持多用户登录隔离，但后台 24×5 DO 采集器仍作为全局单实例服务单一主账号凭证。
5. **美股节假日列表存在双份维护**：后端/共享模块使用 [`shared/usHolidays.ts`](../shared/usHolidays.ts)（涵盖 2026–2027），前端 [`src/heatmapPoller.ts`](../src/heatmapPoller.ts) 内部独立硬编码了一份 `US_HOLIDAYS` 常量；更新假期日历时必须两处同步。
6. **无账号开发模式保留 Header 透传兜底**：[`server/apiCore.ts`](../server/apiCore.ts) 中的 `getYehangsheApiKey()` 在 `hooks.account` 存在时严格忽略 `X-Yehangshe-Api-Key`；但在未配置账号的纯本地开发模式下仍允许通过该 Header（以及 Skewbot 的 `x-futu-oauth` Header）透传调试。
7. **Node 本地模式不含 DO（但已兼容 R2）**：在 `server/index.ts` 下运行时，`/api/ws/live` 与 `/api/futu/ws` 仍不可用，Skewbot `/api/skewbot/spx/live` 固定返回 `frame: null`（前端走 Futu 轮询 / SSE 模式）；但配置 `R2_*` S3 凭证后，`/api/archive/*` 全部接口与本地 SQLite / 远程 D1 HTTP 的定时收敛流水线均可完整运行。

# SPX Dashboard — 美股指数 / 期货 / ETF / 个股 24h 云端行情与期权微结构量化终端

基于 **TypeScript + Web Standards (`WebSocket` / `fetch` / `crypto.subtle`) + TradingView `lightweight-charts` v5 + 双云端数据源（Futu OpenAPI + 夜航社 Nightwatch）** 构建的美股 **标普系（`SPX / ESmain / SPY`）、纳指系（`NDX / NQmain / QQQ`）与任意美股个股（`US.<TICKER>`）** 24h 融合行情、期权微结构量化与双时态冷热数仓终端（兼容 **Cloudflare Worker + Durable Object + 3×D1 + R2** 与 **Node.js VPS SQLite / D1 HTTP**）。

> [!NOTE]
> 本文档面向快速上手、功能概览与本地/云端部署指引。关于全局拓扑、鉴权密码学、11 条数仓流水线与成本模型、Skewbot/Flow Pulse 公式推导、跨标的换算细节及代码变更同步规范，请参阅：
> - **AI Agent 与开发者规范入口**：[`AGENTS.md`](./AGENTS.md)
> - **架构与数仓深度文档目录**：[`docs/README.md`](./docs/README.md)（涵盖 [01 架构总览](./docs/01-architecture-overview.md) · [02 账号与私钥安全](./docs/02-auth-crypto-secrets.md) · [03 数据采集存储与成本（含第 5.3 节历史回测可用性矩阵）](./docs/03-data-pipeline-storage-cost.md) · [04 Skewbot](./docs/04-skewbot-module.md) · [05 Flow Pulse](./docs/05-flow-pulse-module.md) · [06 Ticker 更新与换算](./docs/06-ticker-updates-and-conversion.md) · [07 Skewbot Playbook](./docs/07-skewbot-playbook.md) · [08 HIRO 与实证研究](./docs/08-hiro-module.md)）

---

## 一、核心特性

### 1. 五入口多页面终端
- **`/`（[`index.html`](./index.html)）**：主行情与微结构终端（24h 融合 K 线、动态三坐标轴、SMC、VRVP、5m Dealer Heatmap、Opening Dealer GEX、ATM 0DTE Straddle、Flow Pulse 侧栏与图表 Overlay、Key Levels）。
- **`/skewbot`（[`skewbot.html`](./skewbot.html)）**：SPX 0DTE（及多到期日）期权隐波曲面定量分析与日内回放终端（Black-76 / Put-Call Parity、FDV 固定 Delta 曲线、`0d Tilt` / `Richness` / `Flex` / `Shear` / 流动性 / `Front GEX`；支持 Cboe GTH 早夜盘 + RTH + Curb 全时段实时采集与 `仅RTH / 含GTH` 视图切换，因果 Peak 摸顶信号严限 RTH）。
- **`/hiro`（[`hiro.html`](./hiro.html)）**：SPX HIRO（做市商实时对冲影响）监控与历史重建终端（All / 0DTE / Rest 拆分、Call vs Put 拆分、5m/15m 速度与 30m ±2σ 严格因果脉冲、GEX 墙位叠加、RTH + `16:00–17:00 ET` Cboe Curb 实时采集、R2 一键含 Curb 历史补录与 `含Curb / 仅RTH` 视图切换）。
- **`/visits`（[`visits.html`](./visits.html)）**：需登录后访问的站点访客与 18 类账号行为审计统计面板（基于独立库 `VISITS_DB`，统计口径剥离敏感原值并排除原始 IP 暴露）。
- **`/health`（[`health.html`](./health.html)）**：需登录后访问的系统健康（9 项诊断含 HIRO 5s）、数据流、10 流归档水位线、D1/R2 存储容量与夜航社 Credit 监控终端（盘中 WS+轮询实时刷新，盘后自动跳转至最新有量交易日，支持任意历史日期查看）。

### 2. 全服务端鉴权与零浏览器凭证落盘
- **Fail-Closed 全站门控（[`server/siteAuth.ts`](./server/siteAuth.ts)）**：
  - Cloudflare Worker 生产环境若 `ACCOUNT_SECRET` 与 `SITE_PASSWORD` 均未配置直接返回 `503` 拒绝访问；非本地请求强制 HTTPS。
  - 登录校验基于 D1/SQLite `accounts` 表 **PBKDF2-SHA256（`100,000` 轮 + 防枚举占位哈希校验）**，签发 `30` 天 **`spx_site_auth` HttpOnly HMAC-SHA256 Cookie**，并由 `VISITS_DB.auth_rate_limit` 执行单 IP 阶梯锁定与 `__global__` 全局熔断。
- **第三方私钥与 Token 全部服务端加密托管**：
  - 夜航社行情主 Key、独立 Heatmap Key 与富途 OAuth 数据全部使用 **`ACCOUNT_SECRET` 派生的 AES-256-GCM 密钥**加密持久化在 `accounts` 表中，**绝不落盘浏览器 `localStorage`**（[`src/apiAuth.ts`](./src/apiAuth.ts) 启动时主动清扫历史遗留键，接口仅返回掩码提示）。
  - **富途 OAuth 2.1 + PKCE 全服务端闭环（[`server/oauth.ts`](./server/oauth.ts)）**：仅申请只读权限 `scope=quote:read`；浏览器通过同源 `/api/futu/ws` 代理接收行情（Worker 服务端注入认证并拦截客户端伪造认证帧），到期 Refresh Token 通过全局单例 `MarketCollectorDO`（`/internal/futu-token` + `tokenRefreshInFlight`）**严格串行防撕裂刷新**。
- **双云端数据源能力**：
  - **Futu（零本地 OpenD）**：覆盖 `SPX / ESmain / SPY / NDX / NQmain / QQQ` 6 核心标的（ETF 自动拉取 `extended_time=1 ∪ 2` 覆盖夜盘）及任意美股个股（`StockFeed` 8s 轮询 + 实时 WS）。
  - **夜航社（Yehangshe）**：聚焦 `SPX / SPY / QQQ` 24×5 流式采集、SPXW 0DTE 26 合约 NBBO 与全量成交流（`MarketCollectorDO` 长期连线）、个人自选股 OHLC（30s 冷却）、5m Dealer Heatmap 与 Opening Dealer GEX。

### 3. 六标的动态三轴、任意美股个股与 24h 内存合成
- **顶部快切 + 个人 Watchlist**：一键切换 `SPX / ES / SPY` 与 `NDX / NQ / QQQ`（支持 `FAMILY_ALIASES` 缩写检索），并支持检索任意美股个股（保存于账号级 `spotWatchlist` / `heatmapWatchlist`）；查看个股时默认禁用 ATM Straddle 并按白名单休眠 Heatmap（`enforceStockExtrasPolicy`）。
- **动态三坐标轴轮转与历史基差对齐**：主轴锚定当前标的，副轴自动按同族优先级排列（如 `SPX ↔ ES / SPY`、`NDX ↔ NQ / QQQ`）；向左滚动或悬停历史任意日时，根据 CME 18:00 ET 交易日历从 `daily_mappings` 动态读取当日 `basis`（`ES - SPX` / `NQ - NDX`）与 `ratio`（`SPX / SPY` / `NDX / QQQ`）实时对齐。识别 `esHalted`（期货停盘/提前休市超过 25 分钟时自动标记并平滑接管）。
- **双维即时过滤与严格分列成交量**：
  - 支持 `全时段 ↔ 常规盘` 与 `含拟合 ↔ 仅真实` 无刷新重算，并支持切换 `1m / 2m / 5m / 10m / 15m / 1h` 与 `1D / 1W / 1M / 1Y`。
  - **严格分列成交量铁律**：`volume`（原生）、`volFuture`（期货手数）与 `volEtf`（ETF 股数）严禁相加混算；美股 RTH 期间收到的外部 ETF Tick（`applyLiveExternalTick`）仅累加 `volEtf`，绝不篡改指数现价 OHLC。
- **TradingView Light Mode 与丰富叠加图层**：包括交易时段框（Asia / London / NY）、**SMC（[`src/smc/`](./src/chartPanel.ts)）**、**VRVP**、**5m Dealer Heatmap & Opening Dealer GEX**、**ATM 0DTE Straddle** 以及 **Key Levels**（支持核心格式与置于 `.gitignore` `extensions/<name>/` 下的可选扩展；注：前端扩展打包进 `dist/`，服务端扩展扫描仅 Node 模式生效，细节见 [01 架构总览](./docs/01-architecture-overview.md)）。

### 4. Skewbot、HIRO 与 Flow Pulse 实时期权量化
- **Skewbot（[`shared/skewbotMath.ts`](./shared/skewbotMath.ts)）**：Worker 部署下由 `MarketCollectorDO` 在 Cboe GTH 早/夜盘（`00:00–09:16` / `20:13–23:59 ET`）+ RTH + Cboe Curb（`16:03–17:02 ET`）全时段每 5s 消费内存 SPXW 0DTE NBBO（26 合约）零额外积分算出实时隐波曲面并推送至 `/skewbot`；非 RTH 期间采用严格因果参考现货层级（RTH 现货 > `ESmain - basis` / `SPY * ratio` > Put-Call Parity 远期 > 昨收）；非 0DTE 或 Futu 模式下自动降级为多到期日快照接口。所有指标（Put-Call Parity 隐含远期、Black-76 `effSpot`、`dealerIv` 零买价剔除、FDV、`0d Tilt`、`Flex`、`Shear` 与 30m +2σ MAD+STD 摸顶信号）均**严格因果**，其中 30m +2σ 摸顶信号严限 RTH。
- **HIRO（[`shared/hiroMath.ts`](./shared/hiroMath.ts), [`server/hiroBackfill.ts`](./server/hiroBackfill.ts)）**：实时零额外额度消费 `/v1/flow/stream` 全部 SPX/SPXW 期权订单（RTH + `16:00–17:00 ET` Cboe Curb；Quote Rule + 严格因果 Lee-Ready + `[0.03, 2.50]` 小数 IV 钳制），拆分 `0DTE` vs `Rest`、隔离多腿 `package`，通过 DO 每 5s 写入 `hiro_points`（独立于 `/v1/stream` NBBO 护栏）并支持 Worker 流式 R2 含 Curb 历史重建与严格因果实证评估（详见 [08 HIRO 与实证研究](./docs/08-hiro-module.md)）。
- **Flow Pulse（[`shared/flowPulse/`](./shared/flowPulse/engine.ts)）**：面向 SPX 0DTE 的纯只读因果成交流脉冲检测（严限 `isRth`，`/v1/flow/stream` 盘前 `07:28–09:27` 与 Curb 仍正常存档与计算 Straddle/HIRO），内置预热与昨收污染清洗、`FULL_TAPE` / `SAMPLED_SNAPSHOT` 双剖面、G1–G4 100 分制评分、三分支状态机与 OTM 尾部买盘遥测（当前 DO 传参缺口详见 [05 Flow Pulse 文档](./docs/05-flow-pulse-module.md)）。

### 5. 纯真实 K 线落盘 + D1 热库 / R2 双时态冷归档
- **24h 合成柱严禁落库**：`bars` 表严格拦截 `synthetic=true` 与未闭合半残柱，仅存各标的官方真实 1m 与日线；24h 跨标的互补序列仅在 [`server/synth.ts`](./server/synth.ts) 响应阶段纯内存动态合成。
- **Cloudflare 采集与双层存储**：`MarketCollectorDO` 依据 `COLLECTOR_SCHEDULE_SPEC`（[`server/marketSchedule.ts`](./server/marketSchedule.ts)）通过并发解耦 WS（YHS 股市 `04:00–20:05 ET` + Cboe GTH/RTH/Curb SPXW + Flow `07:28–17:02 ET` + Futu 夜盘 `19:58–04:02 ET`）与精准 ET Alarm（`04:00` / `07:28` / `19:58` / `20:06` / `20:13 ET` + 60s watchdog）按需驻留与 `5s / 30s / 60s` 定时刷盘；Worker DST 免疫 `*/15 * * * *` Cron 执行 DO Watchdog 自愈唤醒，并在每小时 `:15` 将 D1 增量导出为 `ARCHIVE_R2` Gzip NDJSON 永久归档（详细配额与月成本测算见 [03 数据采集存储与成本](./docs/03-data-pipeline-storage-cost.md)）。

---

## 二、目录结构

```text
├── index.html                          # 主看板终端入口 (/)
├── skewbot.html                        # 0DTE 波动率曲面终端入口 (/skewbot)
├── hiro.html                           # SPX HIRO 实时做市商对冲流终端入口 (/hiro)
├── visits.html                         # 访客与账号动作审计面板入口 (/visits)
├── health.html                         # 系统健康、水位线、存储与额度监控入口 (/health)
├── AGENTS.md                           # AI Agent 统一索引、九大不变量与强制文档回填契约
├── wrangler.example.toml               # Cloudflare Worker / DO / 3×D1 / R2 / Cron 配置模板
├── vite.config.ts                      # Vite 多页构建配置与本地 /api (含 WS) 代理
├── package.json                        # Node >=23.6.0, lightweight-charts ^5.1.0, vite, typescript
├── docs/                               # 系统架构、安全、数仓成本、Skewbot/Pulse 与换算深度文档
│
├── shared/
│   ├── types.ts                        # 共享行情、账户、审计动作与 API 契约类型
│   ├── resample.ts                     # 多周期重采样 (1m~1h / 1D~1Y) 与时段过滤
│   ├── wsBarAggregator.ts              # 实时逐笔成棒、宽限窗口与 -partial 半柱隔离
│   ├── skewbotMath.ts                  # Black-76、Put-Call Parity IV 求解、形态量化与回放重建
│   ├── hiroMath.ts                     # HIRO 严谨因果对冲流积累器、Quote/Lee-Ready 方向与脉冲信号
│   ├── heatmapCodec.ts                 # Dealer Heatmap 二进制增量/压缩编解码
│   ├── usHolidays.ts                   # 美股官方休市/早收盘日历
│   ├── keyLevelsParser.ts              # Key Levels 文本解析与序列化
│   ├── levelExtension.ts               # 可选点位扩展插件契约 (extensions/<name>/)
│   └── flowPulse/                      # Flow Pulse 因果四门引擎、双校准档案与事件追踪器
│
├── server/
│   ├── worker.ts                       # Cloudflare Worker 主入口 (Fetch, /api/futu/ws, Scheduled Cron)
│   ├── index.ts                        # Node.js VPS 主入口 (SQLite/D1 HTTP, SSE, Futu WS, 扩展扫描)
│   ├── apiCore.ts                      # 运行时共享 API 路由核 (/api/*)
│   ├── engine.ts                       # 核心行情引擎 (本地优先历史页、24h 调度、Futu 同步与回填)
│   ├── collectorDo.ts                  # MarketCollectorDO (24×5 流式采集、OAuth 刷新代理、R2 流冲刷)
│   ├── marketSchedule.ts               # COLLECTOR_SCHEDULE_SPEC、ET 时钟/GTH/Curb/Flow/EOD 窗口与 SPXW 26 合约生成器
│   ├── futuCollectorSync.ts            # DO 与 Worker 触发的富途 1m/日线同步及 daily_mappings 更新
│   ├── synth.ts                        # 24h 纯内存四层合成、CME 18:00 ET 交易日历与三级映射计算
│   ├── stockFeed.ts                    # 美股个股即时行情源调度 (8s Futu 轮询 / 30s YHS 冷却)
│   ├── siteAuth.ts / accountCrypto.ts  # PBKDF2-SHA256、30d HMAC Cookie、防爆破限流、AES-256-GCM
│   ├── oauth.ts                        # Web Crypto OAuth 2.1 + PKCE 只读授权与 Refresh Broker
│   ├── futuRest.ts / futuWs.ts         # 富途纯云端 REST / WS 客户端
│   ├── yehangsheRest.ts                # 夜航社纯云端 REST 客户端与配额解析
│   ├── r2Archive.ts / d1ArchiveExporter.ts # ARCHIVE_R2 v2 SHA-256 写入与 10 流 D1/SQLite 确定性导出
│   ├── hiroBackfill.ts                     # Worker 内存安全 R2 Curated/Raw -> hiro_points 流式重建
│   ├── r2Compactor.ts / r2Rehydrator.ts    # curated/{nbbo,flow,ticks} 融合、Manifest 与无损重灌/对账
│   ├── r2S3Client.ts / archiveApi.ts       # Node S3 SigV4 客户端及 Worker/VPS 共享 /api/archive/* 路由
│   ├── visitsApi.ts                        # /visits 接口与非阻塞审计记录
│   ├── healthApi.ts                        # /api/health/overview 全链路健康、水位线与额度聚合接口
│   └── store/                              # schema.sql / heatmapSchema.sql / visitsSchema.sql 及三栖适配器
│
├── src/
│   ├── main.ts                         # 主看板状态管理、Provider/标的切换与模块编排
│   ├── chartPanel.ts / chartViewport.ts # 全屏 K 线、动态三轴旋转、纯单源量价、十字光标联动
│   ├── apiAuth.ts                      # 401 重载拦截与历史浏览器密钥清理 (purgeLegacyBrowserSecrets)
│   ├── collectorWs.ts                  # 同源 /api/ws/live 客户端（行情、Heatmap、Skewbot、Flow、Straddle）
│   ├── futuBrowserWs.ts                # 同源 /api/futu/ws 客户端与个股额外订阅管理
│   ├── heatmapPoller.ts / heatmapPrimitive.ts # 5m Dealer Heatmap 轮询/渲染与 ES 行权价映射
│   ├── keyLevels.ts / levelsPrimitive.ts / sessionsPrimitive.ts / nonCashPrimitive.ts
│   ├── skewbot.ts / skewbotCharts.ts   # /skewbot 页面控制、DO WS 订阅、本地会话缓存与回放
│   ├── hiro.ts / hiroCharts.ts         # /hiro 页面控制、DO 'hiro' WS 订阅、R2 一键补录与交互画布
│   ├── visits.ts                       # /visits 页面交互与图表渲染
│   ├── health.ts / health.css          # /health 实时监控、盘后跳最新有量日与历史日期趋势页
│   ├── flowPulse/                      # Flow Pulse 面板 UI、图表 Primitive、Web Audio 提醒与演示回放
│   ├── smc/                            # Smart Money Concepts 市场结构与流动性识别
│   └── vrvp/                           # 成交量分布图 (Visible Range Volume Profile)
│
├── scripts/                            # CLI 历史回填、R2 Ground Truth 运维与离线期权/Heatmap 脚本
└── tests/                              # 鉴权、PKCE、DO、合成、Skewbot、Flow Pulse、R2 导出等测试集
```

---

## 三、存储架构概览（3 库 13 表 + R2 双时态冷数仓）

系统在 Cloudflare（及本地对应 3 个 SQLite 文件）划分为 **3 套独立数据库共 13 张表**，外加 `ARCHIVE_R2` 冷存储（Ground Truth 事后消费路径、更新频率/粒度与运行时路径对照速查见 [03 章第 0 节 TL;DR](./docs/03-data-pipeline-storage-cost.md#0-tldrground-truth-事后消费路径-vs-运行时路径速查)）：

| 数据库 / 存储 | DDL / 定义 | 包含对象与核心职责 |
| :--- | :--- | :--- |
| **`DB` 主库**（本地 `data/market.db`） | [`server/store/schema.sql`](./server/store/schema.sql) | `instruments`, `bars`（仅官方真实 1m/日线）, `daily_mappings`, `kv_store`（含 R2 导出游标 `r2_d1_archive_state_v1`）, `key_levels`, `atm_straddle_1m`, `skewbot_points`, `hiro_points`, `accounts` |
| **`HEATMAP_DB` 热力图库**（本地 `data/heatmap.db`） | [`server/store/heatmapSchema.sql`](./server/store/heatmapSchema.sql) | `heatmap_buckets`（[`shared/heatmapCodec.ts`](./shared/heatmapCodec.ts) Base64/Deflate 压缩分桶）, `opening_dealer_gex`（每日开收盘 GEX 汇总） |
| **`VISITS_DB` 审计与限流库**（本地 `data/visits.db`） | [`server/store/visitsSchema.sql`](./server/store/visitsSchema.sql) | `visit_hourly`（按 UTC 小时聚合的 `WITHOUT ROWID` 行为审计计数，不暴露原始 IP）, `auth_rate_limit`（登录防爆破锁定状态） |
| **`ARCHIVE_R2` 收敛 Ground Truth（v2）** | [`server/r2Archive.ts`](./server/r2Archive.ts)<br>[`server/d1ArchiveExporter.ts`](./server/d1ArchiveExporter.ts)<br>[`server/r2Compactor.ts`](./server/r2Compactor.ts)<br>[`server/r2Rehydrator.ts`](./server/r2Rehydrator.ts) | 均采用 **流式 Gzip NDJSON**（`StreamingSha256` + `forEachGunzipLine`）+ 双时态字段（`event_ts_ms` + `recv_ts_ms`）+ `schema_version=2`、`sha256`、`finalized` 标记：<br>• **5 个 DO 原始着陆流（`raw` 只增不删）**：`nbbo`、`flow`、`ticks`、`heatmap`、`skewbot`<br>• **3 个按小时流式/时间切片去重融合流（`curated/`）**：`curated/{nbbo,flow,ticks}/{TICKER}/{DATE}/{HH}/`（保留最早 `recv_ts_ms`，支持 Worker 128 MiB 内存安全切片归并）<br>• **10 个 D1/SQLite 确定性收敛流（全业务表覆盖）**：`bars_1m`（含 `deferredPartitions` 防尾根漏导与空分区删除）、`bars_1d`、`daily_mappings`、`atm_straddle_1m`、`opening_dealer_gex`、`key_levels`、`heatmap_buckets`（解码为明文 JSON）、`skewbot_points`、`hiro_points`、`instruments`<br>• **Manifest 与闭环验证**：`_manifests/ground-truth-latest.json`，配合 `rehydrateD1FromR2`（强制 `sha256` 校验）与 `reconcileD1WithR2` 随时重建与对账 |

---

## 四、本地开发、测试与部署

> 环境要求：**Node.js `>= 23.6.0`**（支持内置 `node:sqlite` 与原生运行 `.ts` 测试）。

### 1. 本地开发与全量验证
```bash
npm install
npx tsc --noEmit               # 全量 TypeScript 类型校验
node --test tests/*.test.ts    # 运行全部单元测试套件
```
启动双进程前后端开发服务（Vite 默认将 `/api` 代理至 `127.0.0.1:3001`，含 WebSocket）：
```bash
npm run dev:server   # 终端 1：启动 Node 后端 (:3001)
npm run dev:web      # 终端 2：启动 Vite 前端开发服务
```

### 2. Node.js VPS 自部署（默认本地 SQLite）
```bash
# 生产构建静态资源（生成 index.html / skewbot.html / visits.html 产物并复制 reports/）
npm run build

# 建议配置鉴权与加密环境变量（若全不配置，Node 模式将以免密 'local' 开发态启动）
export ACCOUNT_SECRET="<高强度随机主密钥>"
export AUTH_BOOTSTRAP_USER="admin"
export AUTH_BOOTSTRAP_PASSWORD="<10~128位初始化密码>"

# 可选：切换为远程 Cloudflare D1 HTTP 模式（未全配时默认使用本地 data/*.db）
# export CF_ACCOUNT_ID="..."
# export CF_API_TOKEN="..."
# export CF_D1_DATABASE_ID="..."
# export CF_HEATMAP_D1_DATABASE_ID="..."
# export CF_VISITS_D1_DATABASE_ID="..."

# 可选：兼容 Cloudflare R2 Ground Truth v2（通过 S3 SigV4 API，配合本地 SQLite 或远程 D1 HTTP）
# export R2_ACCOUNT_ID="<Cloudflare Account ID，也可直接复用 CF_ACCOUNT_ID>"
# export R2_ACCESS_KEY_ID="<R2 S3 Access Key ID>"
# export R2_SECRET_ACCESS_KEY="<R2 S3 Secret Access Key>"
# export R2_BUCKET_NAME="spx-market-archive"
# export DISABLE_R2_AUTO_SYNC="0"   # 设为 1 可禁用 15 分钟自动后台收敛

npm start
```

### 3. CLI 批量补录历史与 R2 Ground Truth 运维
[`scripts/backfill-range.ts`](./scripts/backfill-range.ts) 可按日期区间批量回填官方真实 1m（ETF 自动双通 `ext=1,2`）与日线（该脚本离线使用的 `.futu-dashboard-auth.json` 已被 `.gitignore` 忽略）；[`scripts/r2-ground-truth.ts`](./scripts/r2-ground-truth.ts) 支持对本地 SQLite 或远程 D1 执行全量导出、原始流融合、对账与 SHA-256 无损重灌：
```bash
node scripts/backfill-range.ts --start 2026-09-01 --symbols US..SPX,US.ESmain,US.SPY
node scripts/backfill-range.ts --start 2026-09-01 --symbols US..NDX,US.NQmain,US.QQQ

# Node / VPS 上执行 R2 Ground Truth v2 全量收敛、对账与从 R2 灾备重建
node scripts/r2-ground-truth.ts --cmd export --mode full --loop
node scripts/r2-ground-truth.ts --cmd compact --loop
node scripts/r2-ground-truth.ts --cmd reconcile
node scripts/r2-ground-truth.ts --cmd rehydrate --dry-run
```

### 4. Cloudflare Worker + DO + 3×D1 + R2 部署
> [!CAUTION]
> 真实 `wrangler.toml` 包含账户 ID、D1 UUID 与自定义域名，已被 `.gitignore` 忽略；请基于 [`wrangler.example.toml`](./wrangler.example.toml) 创建本地 `wrangler.toml`，**严禁提交真实 ID 或 Secret**。

1. 参照 [`wrangler.example.toml`](./wrangler.example.toml) 创建 `3` 个 D1 数据库（`DB`、`HEATMAP_DB`、`VISITS_DB`）与 `1` 个 R2 桶（`ARCHIVE_R2`），填入本地 `wrangler.toml`。
2. 分别向远端 3 个 D1 执行建表 DDL（数据库名请与你的配置一致）：
   ```bash
   npx wrangler d1 execute spx-dashboard-db --remote --file=server/store/schema.sql
   npx wrangler d1 execute spx-heatmap-db --remote --file=server/store/heatmapSchema.sql
   npx wrangler d1 execute spx-visits-db --remote --file=server/store/visitsSchema.sql
   ```
3. 通过 Wrangler 注入至少 `ACCOUNT_SECRET`（Worker 未配置 `ACCOUNT_SECRET` 与 `SITE_PASSWORD` 将直接 `503` Fail-Closed）；多账号部署如需显式固定驱动 `MarketCollectorDO` 的采集账号，可额外配置可选变量/Secret `COLLECTOR_ACCOUNT`（未配置时 DO 将自动选取已配置 API 凭证的账号）：
   ```bash
   npx wrangler secret put ACCOUNT_SECRET
   # 可选（多账号显式指定采集账号）：
   # npx wrangler secret put COLLECTOR_ACCOUNT
   ```
4. 构建并发布（含 `MarketCollectorDO` 与 `*/15 * * * *` Cron 触发器）：
   ```bash
   npm run build
   npx wrangler deploy
   ```

---

## 五、核心 API 模块速查

完整 HTTP 与 WebSocket 端点清单请查阅 [`docs/01-architecture-overview.md`](./docs/01-architecture-overview.md)：

| 模块分类 | 代表端点 | 说明 |
| :--- | :--- | :--- |
| **鉴权与账号** | `POST /api/auth/login` · `POST /api/auth/logout`<br>`GET /api/account/me` · `POST /api/account/password`<br>`PUT /api/account/yehangshe-key` · `PUT /api/account/watchlist` | PBKDF2 登录与 30d Cookie、个人双 Key（主 Key / Heatmap Key）密文保存（掩码回显）、Watchlist 持久化 |
| **Futu OAuth** | `POST /api/oauth/start` · `POST /api/oauth/exchange` · `GET /api/oauth/status` | 服务端 PKCE 换 Token 加密落库，配合 DO `/internal/futu-token` 串行刷新 |
| **行情与历史** | `GET /api/snapshot` · `GET /api/history` · `GET /api/daily` · `GET /api/stream` | 本地优先历史分页、24h 内存合成序列、Node SSE 实时推送 |
| **DO & WS 代理** | `WS /api/ws/live` · `WS /api/futu/ws`<br>`GET/POST /api/collector/status` & `/control` | 浏览器复用同源 WS（行情 / Heatmap / Skewbot / Flow / Straddle）及 DO 状态监控与强制重启/重载 |
| **期权量化与点位** | `GET/POST /api/heatmap/history` & `/sync`<br>`GET/POST /api/straddle/spx`<br>`GET /api/skewbot/spx/live` · `/snapshot` · `/history`<br>`GET/POST /api/hiro/spx/live` · `/history` · `/backfill`<br>`GET/POST/DELETE /api/levels` | 5m Heatmap、Opening Dealer GEX、0DTE ATM Straddle、Skewbot 曲面、HIRO 对冲流与 Key Levels |
| **数仓导出与审计** | `GET /api/storage/stats` · `POST /api/storage/backfill`<br>`GET/POST /api/archive/d1-status` · `/export-d1` · `/compact-raw` · `/reconcile` · `/rehydrate`<br>`GET /api/visits/stats` | D1/SQLite 存储统计、手工回填、R2 Ground Truth v2（Worker & Node VPS 通用）导出/融合/对账/重灌与 `/visits` 审计 |

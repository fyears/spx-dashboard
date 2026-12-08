# AGENTS.md — 架构索引、系统不变量与文档强制回填规范

本文件是所有进入 `spx-dashboard` 仓库开展研发、排障、重构或数据分析任务的 AI Agent 与工程师的**统一入口契约（Source of Truth）**。

> [!IMPORTANT]
> **权威文档层级声明**：根目录 [README.md](./README.md) 提供同步后的产品概览、五入口介绍与快速部署指引；**本 `AGENTS.md` 与 [docs/](./docs/README.md) 共同作为系统的唯一权威深度技术规范与 Agent 行为契约**。修改任何代码前，请先阅读对应主题文档并遵守第 3 节不变量与第 4 节同步回填要求。

---

## 1. 任务启动前必读索引（Reading Router）

**原则**：修改任何代码前，先通读对应主题文档，明确上游依赖、存储形态、Quota 预算及架构红线后再动手。

| 文档章节 | 适用场景 / 修改前必读范围 | 链接 |
| :--- | :--- | :--- |
| **文档总览目录** | 快速定位章节与核心表名/接口 | [docs/README.md](./docs/README.md) |
| **01. 系统现状与架构总览** | 全局拓扑（CF Worker vs Node VPS）、前端五入口（`/`、`/skewbot`、`/hiro`、`/visits`、`/health`）、完整 API 清单、架构师审计已知问题 | [docs/01-architecture-overview.md](./docs/01-architecture-overview.md) |
| **02. 账号、密码与私钥安全** | `accounts` 登录鉴权、PBKDF2/HMAC 会话 Cookie、限流熔断、AES-256-GCM 私钥加密、Futu PKCE & DO 单例 Token 刷新、Yehangshe 防伪造 | [docs/02-auth-crypto-secrets.md](./docs/02-auth-crypto-secrets.md) |
| **03. 数据采集、数仓与成本** | **（核心数仓 · 含开篇 TL;DR 速查表）** Ground Truth 事后路径 vs 运行时路径、Futu vs YHS 11 条链路、`COLLECTOR_SCHEDULE_SPEC`（YHS 股市 `04:00–20:05`、Cboe GTH/RTH/Curb `SPXW` NBBO+Skewbot、Flow `07:28–17:02` 盘前后+Curb、DO 并发 WS 解耦与 `04:00`/`07:28`/`19:58`/`20:06`/`20:13 ET` Alarm + Cron `*/15` 边界矩阵）、3 套 D1 13 表 & R2 v2 流（`5 raw` + `3 curated` + `10 D1`）、成本额度与第 5.3 节回测矩阵 | [docs/03-data-pipeline-storage-cost.md](./docs/03-data-pipeline-storage-cost.md) |
| **04. Skewbot 模块** | DO vs Futu 双路数据源（含 GTH 早夜盘 + RTH + Curb 实时采集与 `仅RTH / 含GTH` 视图切换）、Put-Call Parity Black-76、FDV / `0d Tilt` / `Richness` / `Flex` / `Shear` / 流动性 / `Front GEX`、严格因果峰值与 **`30m +2σ` 摸顶做空提示**（严限 RTH）、回放重建 | [docs/04-skewbot-module.md](./docs/04-skewbot-module.md) |
| **05. Flow Pulse 模块** | DO 5s 成交流帧（`/v1/flow/stream` `07:28–17:02 ET` 全盘存档，Flow Pulse 严限 `isRth`）、预热与昨收污染清洗、`FULL_TAPE` vs `SAMPLED_SNAPSHOT`、G1–G4 评分、三分支状态机与护栏、OTM 遥测及 DO 传参缺口 | [docs/05-flow-pulse-module.md](./docs/05-flow-pulse-module.md) |
| **06. Ticker 更新与跨标的换算** | 4 种行情更新模式、`WsBarAggregator`、`SPX/ES/SPY` & `NDX/NQ/QQQ` 双向换算、CME 18:00 ET 日历、`daily_mappings`、24h 内存合成、多轴 / 全时段 Straddle 叠加与 Heatmap 对齐 | [docs/06-ticker-updates-and-conversion.md](./docs/06-ticker-updates-and-conversion.md) |
| **07. Skewbot Playbook 交易手册与图像 OCR** | 官方 Playbook 思路、7 张官网图片完整 OCR、Tilt 四象限 / ATM Vol / Flex 入场法则、仓库字段对齐、可检验假设矩阵 H1–H9 与 **6 日严格因果实证回测方法与结论（第 5 节）** | [docs/07-skewbot-playbook.md](./docs/07-skewbot-playbook.md) |
| **08. HIRO 模块与严谨实证研究** | SpotGamma HIRO 严格因果计算（RTH + `16:00–17:00 ET` Cboe Curb）、DO 5s 实时流 + Worker 安全 R2 补录（第 10 条 D1 确定性流 `hiro_points`）、`/hiro` 终端（含 `含Curb / 仅RTH` 切换）及 **2 日 R2/D1 实盘数据严格因果实证研究（第 4 节）** | [docs/08-hiro-module.md](./docs/08-hiro-module.md) |

---

## 2. 标准开发、构建与验证命令（Command Cheat Sheet）

> 运行环境要求 Node.js `>= 23.6.0`（支持原生剥离运行 `.ts` 测试）。

| 用途 | 命令 | 说明 |
| :--- | :--- | :--- |
| **启动本地后端** | `npm run dev:server` | 启动 Node 开发后端（默认代理目标端口 `3001`） |
| **启动前端 Vite** | `npm run dev:web` | 启动 Vite 开发服务（自动将 `/api` 转发至 `127.0.0.1:3001`，含 WS） |
| **全量 TypeScript 检查** | `npx tsc --noEmit` | 校验前后端及 `shared/` 全部类型定义 |
| **运行自动化测试集** | `node --test tests/*.test.ts` | 执行单元、鉴权、合成、Skewbot、Flow Pulse 等测试套件 |
| **前端生产构建** | `npm run build` | 构建 `index.html`、`visits.html`、`skewbot.html`、`hiro.html`、`health.html` 并复制 `reports/` 到 `dist/` |
| **Node 生产启动** | `npm start` | 以 Node VPS 模式运行服务 |
| **部署配置参考模板** | 查看 [wrangler.example.toml](./wrangler.example.toml) | 真实部署使用被 gitignore 忽略的本地 `wrangler.toml`，**禁止将真实 ID 写入仓库** |

---

## 3. 九大架构与数仓硬性不变量（Hard Invariants）

任何 Agent 修改代码时，以下 **9 条架构红线不得违背**：

1. **鉴权 Fail-Closed 与私钥不出服务端**：
   - Cloudflare Worker 运行时若 `ACCOUNT_SECRET` 与 `SITE_PASSWORD` 均未配置，必须 **Fail-Closed（拒绝登录/返回 `503`）**，严禁退化为默认密钥或跳过鉴权。
   - Futu OAuth 私钥/Token 与 Yehangshe Raw API Key 必须始终保存在服务端加密态（`accounts.futu_oauth_enc` / `accounts.yehangshe_key_enc`），前端仅持有 **`spx_site_auth` HttpOnly Cookie**，绝不能将真实凭证下发到浏览器内存或 `localStorage`。
   - 只要账号系统生效（`hooks.account` 存在），严禁信任客户端可控请求头 `X-Yehangshe-Api-Key` 绕过加密账户凭证或覆盖全局采集器状态。
2. **Futu Token Refresh 单一控制点**：
   - Futu OAuth `refresh_token` 具备轮转失效语义，所有 Refresh 请求**必须通过 `MarketCollectorDO` 的 `/internal/futu-token` + `tokenRefreshInFlight` 串行执行**，严禁在无状态 Worker Isolate 中并发刷新。
3. **24 小时合成 K 线绝对禁止落库**：
   - `bars`（D1/SQLite，主键 `(symbol, ktype, time_sec)`；Futu 拉取 ETF 时通过 `extended_time=1/2` 双通融合写入真实柱）及 R2 仅存储**各标的真实原生 K 线**。所有 `es-synth`、`spy-synth`、`spx-synth` 合成柱只能在 [server/synth.ts](./server/synth.ts) 读取响应阶段**纯内存动态合成**。
4. **分渠道成交量严格隔离**：
   - K 线对象上的 `volume`（原生）、`volFuture`（期货手数）与 `volEtf`（ETF 股数）**严禁相加或覆盖**；前端 RTH `applyLiveExternalTick` 接到 ETF 实时 Tick 时，只能更新 `volEtf`，不得篡改 SPX 指数价格 OHLC。
5. **CME 18:00 ET 交易日历与三层映射规则**：
   - 必须沿用 `getTradingDayKey`（`+6h` ET 偏移 + 周六尾部回钳周五）及 `daily_mappings` 的三级置信顺序（`live-aligned` > `daily-close` > `carried`），不可破坏 `esHalted`（`>25min` 断流接管）逻辑。
6. **Skewbot & Flow Pulse 严格因果性**：
   - 严禁引入未来函数（Look-ahead Bias）；保留 `expiryToYears` **60 秒下限**、Put-Call Parity -> Black-76 `effSpot`、Cboe VIX 连续双零买价截断、`dealerIv` 对 `bid <= 0`/`ask <= bid` 合约强制置 `null`、Paper 曲面基于单腿净成交 60s 半衰期 EWMA（无流置 `null`）、以及 Flow Pulse 的预热期（`>= 2` 帧且 `>= 60s`）与首帧昨收污染清洗。
7. **Medallion R2 Ground Truth v2、DO 防丢重试与额度克制**：
   - 业务数据以 `ARCHIVE_R2` 为最终收敛 Ground Truth（含 10 个确定性 D1 收敛流、`curated/{nbbo,flow,ticks}` 去重融合流与 `_manifests/ground-truth-latest.json`），所有确定性归档对象均需写入 `schema_version='2'`、`sha256` 与 `finalized` 标记，重灌恢复（[server/r2Rehydrator.ts](./server/r2Rehydrator.ts)）默认强制校验 `sha256`；原始流式 `nbbo`/`flow`/`ticks`/`heatmap`/`skewbot` 只增不删，DO R2 重试采用 `100k 条 / 16 MiB` 上限与退避并暴露 `r2DroppedEntries`（严禁退回 `slice(-1000)` 静默截断）。
   - **禁止在高频循环中新增消费 `10 units` 级别的高耗 API（如 `history-1m`），优先评估流式内存状态或 `/live`（`1 unit`）**。
8. **Worker 运行时环境边界**：
   - [server/worker.ts](./server/worker.ts) 运行在 Cloudflare Workers 沙箱，严禁引入 Node 原生 `fs`/`path` 等 API，也不要假设 Worker 会像 [server/index.ts](./server/index.ts) 那样加载本地 `extensions/*/server.ts`。
9. **零敏感信息与个人账号硬编码泄漏红线**：
   - 严禁将本地 `wrangler.toml`、`.env*`、`.futu-dashboard-auth.json` 中的真实 Cloudflare `account_id`、D1 `database_id`、自定义域名、任何真实 Secret 值、以及真实/个人账号用户名硬编码提交至源码、测试或文档中（DO 采集账号通过可选 `COLLECTOR_ACCOUNT` 配置或按凭证完备度自动选取）。

---

## 4. 代码变更同步回填文档规范（强制约束 Mandatory Doc-Backfill）

> [!CAUTION]
> **强制规定**：任何 Agent（及开发者）完成代码改动、功能增删、Schema 调整、接口变更或参数重标定后，**必须在同一次交付/提交前同步更新对应 `docs/*.md` 与 `AGENTS.md`**。未完成文档回填的代码变更视为**未完成（Incomplete）**。

### 4.1 文件路径 -> 必更文档映射矩阵

当你的改动命中下表左列任意路径时，必须检查并同步更新右列对应文档章节：

| 改动命中的源码目录 / 文件 | 必须检查并同步回填的文档 | 必须核对并更新的关键内容 |
| :--- | :--- | :--- |
| [wrangler.example.toml](./wrangler.example.toml)、[vite.config.ts](./vite.config.ts)、[package.json](./package.json) | `docs/01` + `AGENTS.md` + [README.md](./README.md) | 运行时 Binding 变化、多页面入口增加、Node 版本、构建/测试命令或目录结构变化 |
| [server/worker.ts](./server/worker.ts)、[server/index.ts](./server/index.ts)、[server/apiCore.ts](./server/apiCore.ts)、[server/healthApi.ts](./server/healthApi.ts) | `docs/01` + 对应业务文档 | 新增/删除/改名 HTTP 路由或 WS/SSE 端点（含 `/health` 与 `/api/health/overview`）、修改 DO Stub 分发或扩展加载机制 |
| [server/siteAuth.ts](./server/siteAuth.ts)、[server/accountCrypto.ts](./server/accountCrypto.ts)、[server/oauth.ts](./server/oauth.ts)、[src/apiAuth.ts](./src/apiAuth.ts) | `docs/02` + `AGENTS.md`（若改不变量） | 登录策略、密码强度、PBKDF2 轮次、Cookie/Session 字段、限流参数、AES 加密上下文、Futu OAuth PKCE 流程 |
| [server/collectorDo.ts](./server/collectorDo.ts)、[server/marketSchedule.ts](./server/marketSchedule.ts)、[server/futuCollectorSync.ts](./server/futuCollectorSync.ts)、[server/yehangsheRest.ts](./server/yehangsheRest.ts)、[server/futuRest.ts](./server/futuRest.ts)、[server/futuWs.ts](./server/futuWs.ts) | `docs/03` +（若改流向则同步 `docs/04`/`05`/`06`） | 新增/停用采集流、REST 轮询频率或 Cron 表达式变化、**第三方 API 积分单价或每日 Quota 估算变化**、DO 定时/Alarm 逻辑调整 |
| [server/store/](./server/store/)、[server/r2Archive.ts](./server/r2Archive.ts)、[server/d1ArchiveExporter.ts](./server/d1ArchiveExporter.ts)、[server/r2Compactor.ts](./server/r2Compactor.ts)、[server/r2Rehydrator.ts](./server/r2Rehydrator.ts)、[server/r2S3Client.ts](./server/r2S3Client.ts)、[server/archiveApi.ts](./server/archiveApi.ts)、[scripts/r2-ground-truth.ts](./scripts/r2-ground-truth.ts) | `docs/03` + `docs/01` + [README.md](./README.md) | D1 表/索引增删、R2 v2 `sha256`/`finalized`/确定性键与 `curated/` 融合规则、`kv_store` 状态键（`r2_d1_archive_state_v1`, `r2_raw_compaction_state_v1`, `r2_ground_truth_reconcile_v1`）、R2→D1 重建对账或 Node S3 兼容变更 |
| [shared/skewbotMath.ts](./shared/skewbotMath.ts)、[src/skewbot.ts](./src/skewbot.ts)、[skewbot.html](./skewbot.html) | `docs/04` | 隐波求解器边界、`RISK_FREE_RATE`、FDV/`0d Tilt`/`Flex`/`Shear`/脉冲/流动性计算公式、因果峰值阈值或回放数据结构变化 |
| [shared/hiroMath.ts](./shared/hiroMath.ts)、[server/hiroBackfill.ts](./server/hiroBackfill.ts)、[scripts/backfill-hiro.ts](./scripts/backfill-hiro.ts)、[scripts/backtest-hiro.py](./scripts/backtest-hiro.py)、[src/hiro.ts](./src/hiro.ts)、[src/hiroCharts.ts](./src/hiroCharts.ts)、[hiro.html](./hiro.html) | `docs/08` + `docs/03` + `docs/01` | HIRO 方向推理（Quote Rule / Lee-Ready）、小数 IV 钳制边界、0DTE/Rest/多腿隔离、DO 5s 实时及 R2 流式补录流程、`/api/hiro/spx/*` 接口与实证结论 |
| [shared/flowPulse/](./shared/flowPulse/)、[src/flowPulse/](./src/flowPulse/) | `docs/05` | 校准档案阈值（`FULL_TAPE`/`SAMPLED_SNAPSHOT`）、G1–G4 评分权重与窗口、状态机阈值/护栏、OTM 过滤条件；**若从 DO 打通了 `topGexNodes`/`callWallStrike`/`putWallStrike`/`microstructure` 传参，务必立即更新 `docs/05` 第 5 节已知缺口状态** |
| [server/synth.ts](./server/synth.ts)、[server/stockFeed.ts](./server/stockFeed.ts)、[shared/wsBarAggregator.ts](./shared/wsBarAggregator.ts)、[shared/resample.ts](./shared/resample.ts)、[src/chartPanel.ts](./src/chartPanel.ts)、[src/keyLevels.ts](./src/keyLevels.ts)、[src/main.ts](./src/main.ts) | `docs/06` | Ticker 更新频率与冷却窗口、支持家族/别名新增、`daily_mappings` 算法或 CME 交易日逻辑、24h 合成层优先级、`esHalted` 阈值、Key Levels/Heatmap 坐标换算公式 |
| `docs/01`–`08` 增删文档标题或新开 `09+` 章节 | `docs/README.md` + `AGENTS.md` | 同步导航目录表与本文第 1 节“任务启动前必读索引” |

### 4.2 若修复了“已知审计问题”，如何回填
在 [docs/01-architecture-overview.md](./docs/01-architecture-overview.md)、[docs/03-data-pipeline-storage-cost.md](./docs/03-data-pipeline-storage-cost.md) 与 [docs/05-flow-pulse-module.md](./docs/05-flow-pulse-module.md) 中已明确标注了当前架构审计发现的已知问题（如 DO Flow Pulse 缺少 `topGexNodes` 传参、`US_HOLIDAYS` 重复等；其中 `README.md` 同步、`heatmapSchema.sql` 缺列、以及 DO `pollOpeningDealerGexBatch` `10u` vs `1u` 优先 `/live` 与 `no-0dte` 防空转均已解决）。**一旦你在代码 PR 中解决了其中任意一项，请同步将其状态在对应文档中改为“已解决”并写明新行为。**

---

## 5. 交付前自检清单（Agent Definition of Done）

每次完成编码与文档回填后，按以下顺序逐项确认通过再汇报结束：

1. **文档回填完毕**：对照第 4.1 节矩阵，所有涉及路径对应的 `docs/*.md`、`docs/README.md` 与 `AGENTS.md` 已同步更新，新旧描述一致。
2. **静态与单元回归通过**：已运行 `npx tsc --noEmit`（返回 exit code `0`）且 `node --test tests/*.test.ts` 全部测试用例通过。
3. **相对链接有效性**：文档内部新增或调整的 `[text](relative/path)` Markdown 相对链接均为合法仓库相对路径且目标文件真实存在。
4. **敏感信息零泄漏**：确认修改后的代码、测试、文档中均**不含**真实 Cloudflare `account_id`、真实 D1 `database_id`、私有生产域名或任何明文 API Key / Token / Master Key。

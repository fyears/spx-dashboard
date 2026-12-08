# SPX Dashboard 架构与数仓文档中心

本目录面向**系统架构师、数仓数据工程师、量化策略研发、前端工程师及 AI Coding Agent**，系统梳理 `spx-dashboard` 的现行架构、安全体系、实时与批处理数据管道、存储成本模型、核心量化引擎及多标的坐标转换规范。

> [!IMPORTANT]
> 本目录（`docs/`）与根目录 [`AGENTS.md`](../AGENTS.md) 共同构成项目的**权威深度架构与数仓规范（Single Source of Truth）**；根目录 [`README.md`](../README.md) 已同步更新为当前全栈系统的快速上手与部署概览。后续任何设计变更与代码改造请一律以源码及本规范体系为准并同步回填。

---

## 文档目录（Documentation Index）

| 文档 | 主题 | 核心内容与目标读者 | 覆盖核心源码 |
| --- | --- | --- | --- |
| [01-architecture-overview.md](./01-architecture-overview.md) | 系统现状与全景架构 | 多入口应用（主看板 / Skewbot / HIRO / Visits / Health）、Cloudflare Worker+DO+D1+R2 与 Node VPS 双运行时拓扑、全量 API 目录、技术债与现状核查清单（架构师 / 全栈） | [`server/worker.ts`](../server/worker.ts), [`server/index.ts`](../server/index.ts), [`server/apiCore.ts`](../server/apiCore.ts), [`server/engine.ts`](../server/engine.ts), [`vite.config.ts`](../vite.config.ts) |
| [02-auth-crypto-secrets.md](./02-auth-crypto-secrets.md) | 账号、密码与私钥体系 | `accounts` 账号模型、PBKDF2-SHA256 密码与防爆破限流、`spx_site_auth` HMAC 会话、AES-256-GCM 凭证加密、Futu OAuth 2.1 + PKCE 服务端闭环与并发刷新代理、Yehangshe 双 Key 隔离（架构师 / 安全） | [`server/accountCrypto.ts`](../server/accountCrypto.ts), [`server/siteAuth.ts`](../server/siteAuth.ts), [`server/oauth.ts`](../server/oauth.ts), [`src/apiAuth.ts`](../src/apiAuth.ts) |
| [03-data-pipeline-storage-cost.md](./03-data-pipeline-storage-cost.md) | 数据采集、存储与成本模型 | **开篇含 TL;DR（Ground Truth 消费路径 vs 运行时路径速查）**；Futu vs Yehangshe 依赖矩阵、DO 24×5 流式与定时器、CronJob (`*/15`)、D1 热库（3 库 13 表）vs Medallion R2 Ground Truth v2（`5` raw + `3` 按小时流式切片 `curated/` + `10` D1 确定性流 + Manifest + Node S3）、成本与额度精算、**历史回测数据可用性矩阵与 NBBO/Flow 边界（第 5.3 节）**（数仓工程师 / 架构师） | [`server/collectorDo.ts`](../server/collectorDo.ts), [`server/r2Archive.ts`](../server/r2Archive.ts), [`server/d1ArchiveExporter.ts`](../server/d1ArchiveExporter.ts), [`server/r2Compactor.ts`](../server/r2Compactor.ts), [`server/r2Rehydrator.ts`](../server/r2Rehydrator.ts), [`server/r2S3Client.ts`](../server/r2S3Client.ts) |
| [04-skewbot-module.md](./04-skewbot-module.md) | Skewbot 0DTE 波动率引擎 | DO NBBO+Flow 0 额度主路径与 Futu REST 多期限兜底、Black-76 与 Put-Call Parity 隐含远期、Newton-Raphson IV 求解、FDV / 0d Tilt / Flex / Shear / Liquidity / Repricing Impulse / 因果 Peak 检测、**`30m +2σ` 摸顶做空提示**与历史回放还原（量化研发 / 全栈） | [`shared/skewbotMath.ts`](../shared/skewbotMath.ts), [`src/skewbot.ts`](../src/skewbot.ts), [`src/skewbotCharts.ts`](../src/skewbotCharts.ts), [`server/collectorDo.ts`](../server/collectorDo.ts) |
| [05-flow-pulse-module.md](./05-flow-pulse-module.md) | Flow Pulse 因果四门脉冲 | 只读观察约束、SPX 0DTE 订单流摄入与 `FlowGeneration` 生成、双源归一化剖面、G1~G4 评分公式、反转与顺势点火状态机、防追高护栏、共振分层、OTM 翼部遥测及当前 DO 接线缺口（量化研发 / 前端） | [`shared/flowPulse/constants.ts`](../shared/flowPulse/constants.ts), [`shared/flowPulse/engine.ts`](../shared/flowPulse/engine.ts), [`shared/flowPulse/tracker.ts`](../shared/flowPulse/tracker.ts), [`shared/flowPulse/types.ts`](../shared/flowPulse/types.ts), [`src/flowPulse/`](../src/flowPulse/index.ts) |
| [06-ticker-updates-and-conversion.md](./06-ticker-updates-and-conversion.md) | Ticker 更新模式与跨标的转换 | 四大实时更新路径（DO+YHS、Worker+Futu WS 代理、Node+SSE、单只个股 `StockFeed`）、`WsBarAggregator` 成棒机制、`SPX/ES/SPY` 与 `NDX/NQ/QQQ` 双向坐标转换、每日 `basis/ratio` 三级优先级、24h 内存合成与热力图/点位联动映射（数仓工程师 / 前端） | [`server/synth.ts`](../server/synth.ts), [`server/stockFeed.ts`](../server/stockFeed.ts), [`shared/wsBarAggregator.ts`](../shared/wsBarAggregator.ts), [`shared/resample.ts`](../shared/resample.ts), [`src/chartPanel.ts`](../src/chartPanel.ts), [`src/keyLevels.ts`](../src/keyLevels.ts) |
| [07-skewbot-playbook.md](./07-skewbot-playbook.md) | Skewbot Playbook 交易手册 | 官方 Playbook 核心方法论（Tilt 四象限 / ATM Vol / Put & Call Flex / Quote Flex 突刺）、7 张官网示意图完整逐字 OCR 记录、仓库符号映射、可量化验证假设 H1–H9 与 **6 日严格因果实证回测方法与实战结论（第 5 节）**（量化研发 / 交易策略） | [`shared/skewbotMath.ts`](../shared/skewbotMath.ts), [`src/skewbotCharts.ts`](../src/skewbotCharts.ts) |
| [08-hiro-module.md](./08-hiro-module.md) | HIRO 模块与严谨实证研究 | SpotGamma HIRO 公式、Quote Rule + 严格因果 Lee-Ready、IV 异常钳制、`0DTE` vs `Rest` 与多腿隔离、DO 5s 实时流 + Worker 安全 R2 补录（第 10 条 D1 确定性流 `hiro_points`）、`/hiro` 终端及 **2 日 R2/D1 实盘数据严格因果实证评估（第 4 节）**（量化研发 / 全栈） | [`shared/hiroMath.ts`](../shared/hiroMath.ts), [`server/hiroBackfill.ts`](../server/hiroBackfill.ts), [`scripts/backfill-hiro.ts`](../scripts/backfill-hiro.ts), [`scripts/backtest-hiro.py`](../scripts/backtest-hiro.py), [`src/hiro.ts`](../src/hiro.ts) |

---

## 维护与回填规范

根据 [`AGENTS.md`](../AGENTS.md) 中的强制文档同步约束：

1. **禁止写死敏感配置**：任何情况下都不得将 `wrangler.toml` 中的真实 `account_id`、`database_id`、自定义域名或任何密钥/Token 写入文档。
2. **代码变更必同步文档**：凡修改架构拓扑、表结构、HTTP/WS API、鉴权加密、DO 采集与 Cron 策略、R2 分区格式、额度限制、Skewbot/Flow Pulse 公式阈值、Ticker 更新与跨标的转换逻辑，必须同步回填对应的 `docs/*.md` 与 [`AGENTS.md`](../AGENTS.md)。
3. **验证基准**：文档内引用的所有文件名、符号名、SQL 表字段与数值参数必须直接核对源码后再落笔。

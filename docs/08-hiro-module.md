# 08 · HIRO 模块与严谨实证研究

本文档记录 `spx-dashboard` 中 **SPX HIRO（Hedging Impact of Real-Time Options）** 模块的定量数学规范、DO 实时流与 R2 流式历史补录架构、`/hiro` 前端与 API 契约，以及基于本地缓存 R2 + D1 实盘采集样本开展的**严格因果离线实证回测**结果。

---

## 1. SpotGamma HIRO 理论框架与严格因果实现（`shared/hiroMath.ts`）

### 1.1 指标定义与四象限对冲语义

HIRO 衡量单腿期权主动成交订单流在成交瞬时引发的**做市商增量对冲名义敞口（USD）**：

$$\mathrm{HIRO}_i = d_i \cdot \Delta_i \cdot Q_i \cdot 100 \cdot S_i$$

其中：
- $S_i$ 为成交时刻（严格因果 $\le t_i$）标的现货价格；
- $Q_i > 0$ 为成交合约张数（合约乘数 `100`）；
- $\Delta_i \in [-1, 1]$ 为期权 Black-Scholes 有符号 Delta（Call $\Delta > 0$，Put $\Delta < 0$）；
- $d_i \in [-1, +1]$ 为 **客户主动方向**（买向 Ask 推 $+1$，卖向 Bid 推 $-1$）。按 SpotGamma 做市商作为净买/卖对手方的经验惯例，四象限贡献如下：

| 客户主动方向 | 期权类型 | $d_i$ | $\Delta_i$ 符号 | $\mathrm{HIRO}_i$ 符号 | 对冲与资金流含义 |
| :--- | :--- | :---: | :---: | :---: | :--- |
| **Buy Call**（Ask 主动买） | Call | $+1$ | $> 0$ | **`+`（正）** | 做市商倾向于被动做空 Call，随正 Gamma/Delta 敞口趋于买入标的/期货对冲 |
| **Sell Call**（Bid 主动卖） | Call | $-1$ | $> 0$ | **`-`（负）** | 做市商倾向于被动接多 Call，趋于卖出标的/期货对冲 |
| **Buy Put**（Ask 主动买） | Put | $+1$ | $< 0$ | **`-`（负）** | 做市商被动做空 Put 承担正向 Delta，趋于卖出标的/期货对冲 |
| **Sell Put**（Bid 主动卖） | Put | $-1$ | $< 0$ | **`+`（正）** | 做市商被动做多 Put 承担负向 Delta，趋于买入标的/期货对冲 |

---

### 1.2 源码严格因果规范与异常清洗（[`shared/hiroMath.ts`](../shared/hiroMath.ts)）

1. **连续 Quote Rule + 严格因果 Lee-Ready Mid Tick Rule（`inferCustomerTradeDirection`）**：
   - `above_ask` 直接置 $+1.0$，`below_bid` 直接置 $-1.0$；
   - 具备有效盘口（`bid > 0 && ask > bid`）且 `avgFillUsd > 0` 时，连续插值 $\mathrm{raw} = \mathrm{clamp}((fill - mid) / halfSpread, -1, 1)$；当 $|\mathrm{raw}| \ge 0.05$ 直接采纳；
   - 当成交精准落于盘口中位（$|\mathrm{raw}| < 0.05$ 或 `side === 'mid'`）时，**绝不前瞻未来成交价**，而是对比该合约内存记录的上一笔成交价 `prevFillUsd`（`lastFillByContract`）：高于上一笔记 $+0.5$，低于上一笔记 $-0.5$，相等或首笔无前值记 $0$；无盘口时回退离散标签（`at_ask=+1`, `at_bid=-1`, `above_mid=+0.5`, `below_mid=-0.5`）。
2. **多源 0 前瞻标的价与隐含波动率容错（`resolveTradeVolatility` + `computeSafeOptionDelta`）**：
   - 上游 `/v1/flow/stream` 的 SPX 流 `underlying_price_usd` 实测恒为 `null`，因此在实时流按 DO `latestSpot`、在 R2 回放按 `ticks` → `skewbot_points` → 已收盘 `bars_1m`（未收盘当前分钟使用上分钟收盘价或当分钟开盘价，零前瞻）严格时间上界检索（$\le t_i$）；
   - **异常小数 IV 拦截**：上游 `min_iv_pct`/`max_iv_pct` 字段虽名带 `_pct` 实为小数制（如 `0.18`），实测在深实值短期限合约会出现 `11.34` 等病态尖峰。`normalizeVolInput` 严格限定 `[0.03, 2.50]`，越界值一律剔除并调用 [`solveImpliedVol`](../shared/skewbotMath.ts) 从有效 NBBO 中间价 / 成交价反解 BS 隐波，仍无效时回落当日 causal `atmIv` 或 `DEFAULT_FALLBACK_IV = 0.16`；
   - 沿用 `RISK_FREE_RATE = 0.045` 与 `expiryToYears` **60 秒剩余到期下限**，并在 $| \ln(S/K) | > 4\sigma\sqrt{T}$ 时将 Delta 收敛至内在价值渐近线（$0$ 或 $\pm 1$），杜绝临近收盘虚值期权数值溢出。
3. **跨期结构拆分、多腿包隔离与 `aggregate_id` 替换去重（`HiroAccumulator`）**：
   - 严格过滤多腿组合单（`kind === 'package'`、`leg_count > 1`、`strategy !== 'single'`、`contains_stock_leg === true`）不计入单腿 HIRO，但单独累加其合约张数（`cumPackageContracts`）与权利金（`cumPackagePremiumUsd`）作为市场结构遥测；
   - 根据 `expiration === sessionDate`（无显式日期时回落 `max_dte / min_dte === 0`）准确将净对冲敞口拆分为 **`hiro0dte`** 与 **`hiroRest`**（非 0DTE 跨期流），并同步维护 **`Call` vs `Put`**、`Sweep`、`1m / 5m / 15m` 因果滚动增量（`d1mAll`, `d5mAll`, `d15mAll`, `d5m0dte`）；
   - 对相同 `aggregate_id` 的上游累进聚合快照执行先减旧贡献再加新快照，配合递增 `print_count` / `contracts` 防逆序保序与 bounded LRU 清理（TTL 5m / 上限 `25,000` 条）。
4. **严格因果 30m 速度脉冲与 15m 背离信号（`computeCausalHiroSignals`）**：
   - 仅利用当前时间点 $t_i$ 严格之前的历史样本（$j < i$，滚动 30 分钟窗口且至少 15 个样本点），对 `d5mAll` 计算滚动均值与标准差生成 $\pm 2\sigma$ 上下轨包络与实时 $Z$ 分数（`|z5m| >= 2.0`）；
   - 15 分钟价格-HIRO 背离要求现货位移 $|\Delta S_{15m}| \ge 4$ 点且 `d15mAll` 与 `d5mAll` 同向反指现货变化，配合 5 分钟同向冷却。

---

## 2. 双路径数仓架构与 R2 Ground Truth v2 接入（0 额外额度）

HIRO 模块完全复用现有 `/v1/flow/stream`、`curated/` R2 流与 `MarketCollectorDO` 内存状态，**消耗 0 额外上游 API 积分**：

1. **实时路径（[`server/collectorDo.ts`](../server/collectorDo.ts)）**：
   - **流式摄入**：在 `handleYehangsheFlowMessage` 中拦截全部 `archiveTicker === 'SPX'`（覆盖 `SPX` + `SPXW` 全到期合约）在 **`09:30–17:00 ET`**（[`isSpxFlowSessionEtTimestamp`](../shared/hiroMath.ts)，涵盖 **RTH + 16:00–17:00 Cboe Curb 盘后**）的成交流并实时喂入每日 `HiroAccumulator`；Curb 期间若现价停更，自动使用 `resolveSpxReferenceSpot`（`ES-basis` / `SPY*ratio` / Put-Call Parity）或 `underlying_price_usd`；当流水线自身缺少有效盘口时，回落查询 DO `nbboBook` 与 `flowNbboBook`（45s 时效内）。
   - **5s 快照与断流免疫**：在 `onFast5sTick` 中，**故意置于 `if (this.nbboBook.size < 6) return;` 护栏之前**且在 `win.isRth || win.isSpxCurbWindow` 时触发 `hiroAccumulator.snapshot()`；即使 `/v1/stream` 触发上游 `4009` 出口上限断流导致 Skewbot 暂停，只要 `/v1/flow/stream` 与参考现货在线，HIRO 仍可每 5s 持续生成、`flushD1Batches` 批量写入 `DB.hiro_points`（每批 `8` 行遵守 D1 100 参数上限）并通过 `/api/ws/live?channels=hiro` 实时广播。
   - **重启恢复**：`ensureHiroHydrated` 在 DO 重启时从 `DB.hiro_points` 读回当日尾端 20 分钟滚动序列（恢复 `historyRing` 与累计总量）并带并发互斥防覆盖，避免丢失盘中已累计基线。
2. **历史补录与重建（[`server/hiroBackfill.ts`](../server/hiroBackfill.ts) & [`scripts/backfill-hiro.ts`](../scripts/backfill-hiro.ts)）**：
   - **Worker 内存安全流式重建**：[`reconstructHiroFromR2Date`](../server/hiroBackfill.ts) 扫描 `SPX_FLOW_HOURS = ['09'..'17']`，通过 [`forEachGunzipLine`](../server/r2Archive.ts) 逐行流式读取 R2 `curated/flow/SPX/...`（缺失时自动回退原始 `flow/SPX/` 分片），匹配同小时 `ticks` 与 `DB.skewbot_points` / `bars` / `HEATMAP_DB`（`>16:00 ET` Curb 无实时 tick 时回落 `row.underlying_price_usd`）构造严格因果上下文（[`isSpxFlowSessionEtTimestamp`](../shared/hiroMath.ts) `09:30–17:00 ET`）；
   - **CLI 批量运维**：`node scripts/backfill-hiro.ts --wrangler [--dry-run] [--date YYYY-MM-DD]` 动态解析本地 `wrangler.toml` 绑定名（禁止硬编码敏感 ID），支持将 R2 历史与 D1 参考数据缓存至 `/tmp/hiro-cache`，并以 `CREATE TABLE IF NOT EXISTS hiro_points` + 8 行分片 SQL 批量灌入远端 D1。
3. **第 10 条 D1 → R2 确定性收敛流（[`server/r2Archive.ts`](../server/r2Archive.ts), [`server/d1ArchiveExporter.ts`](../server/d1ArchiveExporter.ts), [`server/r2Rehydrator.ts`](../server/r2Rehydrator.ts)）**：
   - 归档路径模板：`hiro_points/SPX/{YYYY-MM-DD}/hiro_points-SPX-{YYYYMMDD}.ndjson.gz`（按日 `WATERMARK_STREAM_SPECS` 增量导出与 `20:30 ET` EOD 终态化，写入 `schema_version='2'`、`sha256`、`event_ts_ms` + `recv_ts_ms`，支持 [`rehydrateD1FromR2`](../server/r2Rehydrator.ts) 无损恢复与 `reconcileD1WithR2` 对账）。

---

## 3. API 契约与 `/hiro` 前端终端

| 端点 / 入口 | 方法 / 类型 | 职责与实现位置 |
| :--- | :--- | :--- |
| `/hiro` 或 `/hiro.html` | `GET` (HTML) | [`hiro.html`](../hiro.html)、[`src/hiro.ts`](../src/hiro.ts)、[`src/hiroCharts.ts`](../src/hiroCharts.ts)、[`src/hiro.css`](../src/hiro.css)；全站登录门控与 `visit_hiro` 审计 |
| `WS /api/ws/live?channels=hiro` | `WebSocket` | [`server/collectorDo.ts`](../server/collectorDo.ts) 与 [`src/collectorWs.ts`](../src/collectorWs.ts) 实时推送 `type: 'hiro'` 5s 帧 |
| `/api/hiro/spx/live` | `GET` | Worker 从 DO `/internal/hiro-live` 拉取当前内存最新点；Node 模式返回空帧占位 |
| `/api/hiro/spx/history` | `GET` | [`server/apiCore.ts`](../server/apiCore.ts) 返回指定 `date` 的 `DB.hiro_points` 序列、已有日期列表、`r2AvailableDates`（R2 可补录日期）及 `gexLevels`（Call/Put Wall、Gamma Flip、King Strike） |
| `/api/hiro/spx/backfill` | `POST` | 鉴权后调用 [`reconstructHiroFromR2Date`](../server/hiroBackfill.ts) 重建指定或全部 R2 历史日写入 D1，并后台触发 `exportD1ArchiveToR2(..., { streams: ['hiro_points'] })` |
| `/api/hiro/spx/points` | `POST` | 支持外部/回放批量写入 `hiro_points`（单次上限 `5,000` 点、单点 JSON 上限 `16 KB`） |

前端提供三联同步可交互画布：**主累计曲线**（`All / 0DTE / Rest` 对比 `SPX Spot` + 可选 GEX Walls 与背离三角）、**Call vs Put 期权类型拆分**（可切 `All / 0DTE / Rest`）、**5m/15m 滚动速度与严格因果 30m ±2σ 脉冲包络**；配套时间轴拖拽回放、尾盘 `-5m / -30m` 过滤、**`盘后: 含Curb / 仅RTH` 切换**（`spx-hiro.includeCurb.v1`，默认含 Curb，当选 `-5m/-30m` 尾盘截断时自动收敛回 RTH）、R2 可补录日期识别与右上角 **「⚡ 补录当日」** 一键重建；同时 `/health` 与 [`/api/health/overview`](../server/healthApi.ts) 已接入第 9 项 **HIRO 5s 对冲流连续性** 实时诊断（自动剔除 Cboe 计划休市停盘间隔）。

---

## 4. 严格因果实证研究：HIRO 有预测力还是仅为同期资金解释？

为避免先入为主，使用纯离线严格因果评估脚本 [`scripts/backtest-hiro.py`](../scripts/backtest-hiro.py) 对仓库实际采集并沉淀于 `ARCHIVE_R2` 与远端 `D1` 的实盘高频数据进行实证检验。

### 4.1 观测样本边界与微结构数据质量审计（务必首先披露）

截至回测日（`2026-12-08`），`ARCHIVE_R2` 共沉淀 **2 个美股交易日的部分 RTH 高频成交流时段**（非完整全天），覆盖情况如下：

| 交易日 | 标的 | RTH 覆盖窗口 (ET) | 原始 Flow 总行数 | 单腿 Single-Leg | 多腿 Package 占比 | Flow 自带 NBBO | 异常高 IV 拦截 | 5s 网格点数 | 收尾累计 HIRO (`All = 0DTE + Rest`) |
| :--- | :---: | :---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| **`2026-12-04`** | **SPX** | `15:25:15–16:00:00` | `128,344` | `109,668` | `18,676` (`14.6%`) | **`98.4%`** | `173` 笔 | `417` | **`+$1,770.1M`** (`0DTE +$1,498.9M` + `Rest +$271.3M`) |
| **`2026-12-07`** | **SPX** | `09:30:02–12:10:53` | `458,086` | `395,087` | `62,999` (`13.8%`) | **`99.7%`** | `1` 笔 | `1,930` | **`+$81.6M`** (`0DTE +$1,628.6M` + **`Rest -$1,547.0M`**) |
| **`2026-12-04`** | SPY | `15:25:15–15:59:59` | `95,950` | `88,352` | `7,598` (`7.9%`) | `99.0%` | `185` 笔 | `416` | `+$485.4M` (`0DTE +$370.0M` + `Rest +$115.4M`) |
| **`2026-12-07`** | SPY | `09:30:00–12:10:53` | `614,919` | `588,533` | `26,386` (`4.3%`) | `99.4%` | `10` 笔 | `1,930` | `+$965.6M` (`0DTE +$518.4M` + `Rest +$447.2M`) |
| **`2026-12-04`** | QQQ | `15:25:15–15:59:59` | `73,209` | `66,809` | `6,400` (`8.7%`) | `98.0%` | `544` 笔 | `416` | `+$356.8M` (`0DTE +$147.2M` + `Rest +$209.6M`) |
| **`2026-12-07`** | QQQ | `09:30:00–12:10:53` | `483,315` | `459,921` | `23,394` (`4.8%`) | `98.9%` | `0` 笔 | `1,930` | `-$221.5M` (`0DTE +$383.6M` + `Rest -$605.2M`) |

> [!WARNING]
> **小样本边界与数据结构发现**：
> 1. 两日有效样本合计仅约 **`3` 小时 `16` 分钟**（`2,347` 个 SPX 5s 网格点，约 `36`–`38` 个非重叠 5m 独立块），**不具备大样本统计显著性（尤其低频事件研究 `N=13`）**。
> 2. **结构分叉实证**：`2026-12-07` 上午 SPX 总累计 HIRO 仅 `+$81.6M`，但拆解后发现 **`0DTE (+$1,628.6M)` 与 `Rest (-$1,547.0M)`** 呈现超过 `15` 亿美元的剧烈多空拉锯；若只看单一总曲线将完全淹没这一机构对冲特征。
> 3. NBBO 与盘口：`2026-12-07` 第 12 小时缓存的 29 合约 0DTE `curated/nbbo/SPX` 切片主要覆盖核心行权价，未能匹配该小时流内非 0DTE/远翼合约 NBBO（`flow_checked=0`），但 Flow 流自带即时 `nbbo_bid_usd`/`nbbo_ask_usd` 覆盖率已达 `98.4%–99.7%`（其中 SPX `2026-12-07` `at_ask=139,063`, `at_bid=138,312`, `mid=92,229`），数据质量完全支撑精确四象限方向推理。

---

### 4.2 同期解释力 vs 严格前瞻预测力矩阵（`d5m` 滚动变化量，Newey-West HAC 检验）

全部严格检验过去 5 分钟/1 分钟变化（`Past -5m`, `Past -1m`）与未来现货点位变化（`Fwd +15s .. +15m`，绝不跨日跨缺口拼接），并用 Bartlett 核 Newey-West HAC `t` 值修正重叠窗口自相关，再配以严格不重叠块（`NonOv N`）的双向精确二项检验 `p` 值：

| 指标变体 | 对比窗口 | 样本 `N` | Spearman `ρ` | Pearson `r` | NW HAC `t` | 非重叠 `N` | 同向胜率 | 二项 `p` | `12-04` `ρ` | `12-07` `ρ` |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **SPX HIRO All** | **Past -5m**（同期） | `2,227` | **`+0.6676`** | `+0.5226` | **`+2.73`** | `38` | **`76.3%`** | **`0.0017`** | `+0.4720` | `+0.6462` |
| **SPX HIRO All** | **Past -1m**（同期） | `2,227` | **`+0.2585`** | `+0.1673` | **`+2.85`** | `186` | **`58.6%`** | **`0.0228`** | `+0.3602` | `+0.2263` |
| SPX HIRO All | Fwd +15s（前瞻） | `2,221` | `+0.0066` | `-0.0170` | `-0.55` | `741` | `47.4%` | `0.1627` | `-0.0214` | `-0.0067` |
| SPX HIRO All | Fwd +30s（前瞻） | `2,215` | `+0.0051` | `-0.0218` | `-0.56` | `370` | `50.3%` | `0.9585` | `-0.0649` | `-0.0206` |
| SPX HIRO All | Fwd +1m（前瞻） | `2,203` | `-0.0071` | `-0.0380` | `-0.69` | `184` | `48.4%` | `0.7125` | `-0.2278` | `-0.0390` |
| SPX HIRO All | Fwd +3m（前瞻） | `2,155` | `+0.0620` | `-0.0163` | `-0.20` | `60` | `46.7%` | `0.6989` | `-0.0207` | `-0.0295` |
| SPX HIRO All | Fwd +5m（前瞻） | `2,107` | `+0.0013` | `-0.0599` | `-0.63` | `36` | `50.0%` | `1.0000` | `-0.0524` | `-0.1285` |
| SPX HIRO All | Fwd +15m（前瞻） | `1,867` | `+0.1263` | `+0.1169` | `+1.12` | `11` | `63.6%` | `0.5488` | `+0.0455` | `-0.0525` |
| **SPX HIRO 0DTE** | **Past -5m**（同期） | `2,227` | **`+0.6928`** | **`+0.6895`** | **`+10.47`** | `38` | **`78.9%`** | **`0.0005`** | `+0.3772` | `+0.6829` |
| SPX HIRO 0DTE | Fwd +5m（前瞻） | `2,107` | `+0.0317` | `-0.0100` | `-0.08` | `36` | `47.2%` | `0.8679` | `-0.0589` | `-0.0949` |
| SPX HIRO Rest | Past -5m（同期） | `2,227` | `+0.2490` | `+0.0699` | `+1.35` | `38` | `63.2%` | `0.1433` | `+0.4515` | `+0.1998` |
| SPX HIRO Rest | Fwd +5m（前瞻） | `2,107` | `-0.0604` | `-0.0780` | `-2.36` | `36` | `50.0%` | `1.0000` | `-0.0405` | `-0.1049` |
| **SPX+SPY Basket** | **Past -5m**（同期） | `2,227` | **`+0.7586`** | `+0.6370` | **`+3.59`** | `38` | **`81.6%`** | **`0.0001`** | `+0.5672` | `+0.7473` |
| SPX+SPY Basket | Fwd +5m（前瞻） | `2,107` | `-0.0370` | `-0.0762` | `-0.79` | `36` | `44.4%` | `0.6177` | `-0.2414` | `-0.1515` |
| SPX Strict Ask/Bid | Past -5m（同期） | `2,227` | `+0.6674` | `+0.5458` | `+3.13` | `38` | `78.9%` | `0.0005` | `+0.5699` | `+0.6383` |
| SPX Sweep Only | Past -5m（同期） | `2,227` | `-0.2414` | `-0.2053` | `-2.27` | `38` | `47.4%` | `0.8714` | `+0.1907` | `-0.2053` |
| SPY Standalone | Past -5m（同期） | `2,226` | `+0.4935` | `+0.4627` | `+4.62` | `38` | `65.8%` | `0.0730` | `+0.2183` | `+0.5198` |
| QQQ Standalone | Past -5m（同期） | `2,226` | `+0.5344` | `+0.5354` | `+9.03` | `38` | `68.4%` | `0.0336` | `+0.6396` | `+0.5061` |
| QQQ Standalone | Fwd +5m（前瞻） | `2,106` | `-0.1658` | `-0.1643` | `-1.84` | `36` | `38.9%` | `0.2430` | `-0.5008` | `-0.1826` |

**表 4.2 关键实证发现**：
1. **极强的同期资金驱动特征（Contemporaneous Explanatory Power）**：`Past -5m` 窗口下，`SPX HIRO All`、`SPX HIRO 0DTE` 与 **`SPX+SPY Basket`** 与过去 5 分钟 SPX 涨跌高度同步（`SPX+SPY Basket` Spearman $\rho = +0.7586$，非重叠块方向胜率 `31/38 = 81.6%`，$p = 0.0001$，且 `12-04` 与 `12-07` 两日均一致显著为正）。这证明我们基于 Yehangshe `flow_v3` + Quote Rule + 严格因果 Lee-Ready 构建的 HIRO **准确捕获了盘中真实驱动价格变动的做市商期权对冲流**。
2. **全线无独立线性前瞻预测力**：一旦切到严格的**未来窗口**（`Fwd +15s` 至 `Fwd +15m`），`SPX HIRO All`、`0DTE`、`Call`、`Put`、`Strict Ask/Bid`、`SPX+SPY Basket` 与 `SPX 1m Velocity` 的前瞻相关性均围绕 `0` 随机波动（`p = 0.55 ~ 1.00`，且分日方向经常翻转）。**绝对不能把盘中回看 HIRO 与价格高度吻合的“同期共变”误认为“可以线性顺势预测未来涨幅”。**

---

### 4.3 事件研究（`30m |Z| >= 2.0` 脉冲、价格背离、GEX 分层与 Skewbot 联合检验）

严格采用 **信号触发后 `Lag-1`（`+5s`）开仓** 与 **不重叠单仓状态机**（扣除 SPX `0.50 pt` 与 `1.00 pt` 双边滑点成本）：

1. **严格因果 30m Z-Score 极端脉冲（`|Z| >= 2.0` on `d5mAll`, `5m` 冷却）**：
   - **顺势追随（Momentum）全面亏损**：
     - `Hold 5m`（`N=13`）：均笔 `-3.645 pts`，累计毛收益 `-47.05 pts`，扣 `0.50 pt` 成本后净损 **`-53.55 pts`**（胜率 `38.5%`, Profit Factor `0.37`, MaxDD `72.12 pts`）；
     - `Direct |d5m| >= $50M Follow (Hold 5m, N=35)`：毛收益 `-23.16 pts`，扣 `0.50 pt` 后净损 **`-40.66 pts`**（PF `0.78`）。
   - **反向衰竭均值回归（Fade）出现微弱正倾向但远未达显著性**：
     - `Fade Z>=2.0 (Hold 5m, N=13)`：均笔 `+3.645 pts`，累计毛收益 `+47.05 pts`，扣 `0.50 pt` 成本净 **`+40.55 pts`**、扣 `1.00 pt` 成本净 **`+34.05 pts`**（胜率 `61.5%`, PF `2.72`, MaxDD `21.23 pts`），但 **`N = 13` 时双向精确二项 `p = 0.581`**，统计学上仍完全处于偶然随机波动范围内（需 $\ge 20$ 个完整交易日验证）。
2. **15m 价格-HIRO 背离信号**：样本仅出现 `BULL_DIV N=7`、`BEAR_DIV N=1`，按 `+5s` 延迟入场后 `Fwd +5m` 均值分别 `-2.141 pts`（胜率 `28.6%`）与 `-6.430 pts`（`0%`），**孤立价格背离并无可靠反转边际**。
3. **GEX Regime 条件分层**：
   - `POS_GAMMA`（正 Gamma 区间，`N = 1,835`）：`d5m_all` 与 `+5m` 未来收益呈弱负相关 $\rho = -0.1135$（符合做市商在正 Gamma 下高卖低买吸收脉冲、导致极端单边 HIRO 后更易短期回吐的微观机理）；
   - `NEG_GAMMA`（负 Gamma 区间，`N = 272`）：$\rho = -0.0073$（未见上述均值回归倾向）。
4. **与 `skewbot_points` 联合实证（`2026-12-07` causal join `N = 1,869`）**：
   - `d5m HIRO` 与 `QuoteCallFlex` 显著正相关（$\rho = +0.3883$）、与 `0d Tilt (Call-Put)` 正相关（$\rho = +0.2359$）；
   - 这从资金流微观机理上交叉印证了 [07 章 Skewbot Playbook](./07-skewbot-playbook.md) 的发现：单边正 HIRO 脉冲往往与买方把虚值 Call 波动率买高（`Call Flex` / `Call Tilt` 上翘）同时发生；当 `d5m HIRO > 0` 与 `Tilt > 0`（或同负）共振顺追时，`+5m` 均收益反为 **`-1.351 pts`（胜率 `39.5%`，`N=965`）**，说明 **极端正 HIRO + 高 Call Flex/Tilt 更接近买方短期情绪过热（Exhaustion / Top-Picking）而非持续趋势起点**。

---

### 4.4 对实际交易与研发的客观结论

1. **HIRO 有没有直接预测力？**
   - 在这两日部分时段样本中，**纯 HIRO 不具备独立、可单独按线性信号做趋势追高的前瞻预测力**；任何基于“看到 HIRO 急升就顺势追多”的机械规则在扣除交易摩擦后均明显亏损。
2. **HIRO 是否有构建价值与交易指导意义？**
   - **有明确的盘中“情境解释与防追高”指导意义**：
     1. **解释“谁在推动当前行情”**：`Past -5m` `SPX+SPY Basket` $\rho = +0.7586$（81.6% 胜率）证明 HIRO 能实时揭示价格走势是否由真实单腿期权做市商对冲盘驱动（还是无量空涨/多腿换仓）；
     2. **识别 0DTE 投机盘 vs 非 0DTE 机构对冲背离**：如 `2026-12-07` 上午 `0DTE +$1.63B` 与 `Rest -$1.55B` 对冲角力，帮助识别看似风平浪静的震荡背后隐藏的结构切换；
     3. **充当 Exhaustion / 正 Gamma 逆向过滤因子**：在 `POS_GAMMA` 且接近 GEX Wall、同时 Skewbot `Call Flex` 触发 `30m +2σ` 时，正 `|Z|>=2` HIRO 脉冲可作为确认短线脉冲衰竭（或抑制顺势追高单）的辅助依据。
   - **后续验证计划**：待生产 DO 积累 **`>= 20` 个完整 RTH 交易日** 的 `curated/flow` 与 `hiro_points` 后，重跑 `scripts/backtest-hiro.py` 对 `POS_GAMMA` vs `NEG_GAMMA` 与 GEX 墙位距离进行样本外 Walk-Forward 检验。

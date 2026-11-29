# SPX Dashboard — 美股指数 / 期货 / ETF 24h 纯云端实时行情与复盘终端

基于 **TypeScript + Web Standards (`WebSocket` / `fetch` / `crypto.subtle`) + TradingView `lightweight-charts` v5 + 富途云端 OpenAPI（零本地客户端）** 构建的美股 **标普系（`SPX / ESmain / SPY`）与纳指系（`NDX / NQmain / QQQ`）** 24 小时融合行情、动态三坐标价格对照、纯真实历史数据库与本地极速复盘终端（兼容 **Cloudflare Worker + D1** 与 **VPS 自部署 + SQLite/D1**）。

---

## 一、核心特性

### 1. 双云端数据源切换（Futu ↔ 夜航社 Nightwatch）· 零本地客户端
- **富途（Futu）纯云端模式**：
  - 零 `futu.exe` / 零 OpenD 依赖，Web Crypto OAuth 2.1 + PKCE 只读授权（`scope=quote:read`）。
  - 直连富途云端 WebSocket（`wss://webapi-quote.futunn.com/ws`）覆盖 6 标的实时行情；对 `US.SPY / US.QQQ` 自动执行双通拉取（`extended_time=1` 盘前/正盘/盘后 ∪ `extended_time=2` 夜盘/正盘），彻底消除夜盘/亚盘缺失。
- **夜航社（Yehangshe / Nightwatch）纯云端模式**：
  - 支持标的自动聚焦为 **`SPX` / `SPY` / `QQQ`**（自动隐藏 `ES / NDX / NQ`），其中 **`SPX` 与 `SPY` 保持同步双坐标轴**，`QQQ` 采用全宽单轴。
  - **API Key 浏览器本地隐私隔离**：在右上角夜航社弹窗输入 API Key 后**仅保存在当前浏览器 `localStorage`**，绝不落盘至后端 SQLite/D1 或服务器文件；每次请求仅通过临时请求头 `X-Yehangshe-Api-Key` 透传。
  - **零配额消耗实时推送 + 历史复用省额度**：优先使用免费 WebSocket（`POST /v1/stream/token` + 浏览器直连 `wss://stream.yehangshe.com/v1/stream`，订阅 `stock-trades` 与 `index-price`，0 units 消耗）；历史 1m/日线**优先复用 SQLite 中已下载的 Futu 真实数据（0 消耗）**，仅在本地缺口时按需调用 `/v1/stocks/bars/{ticker}` 并统一落盘至 `bars` 表（带 `source='yehangshe-1m'/'yehangshe-1d'` 标记，日线时间归一至美东零点实现完全兼容去重）。
  - **剩余 Credit 实时展示与每小时自动刷新**：历史拉取后立即通过免费接口 `GET /v1/discover`（0 消耗）刷新并展示剩余额度，同时每 1 小时自动静默更新一次。

### 2. 六标的瞬切与动态三坐标轴优先级
- **顶部一键切换 6 大标的**：支持在 **标普系（`SPX` / `ES` / `SPY`）** 与 **纳指系（`NDX` / `NQ` / `QQQ`）** 之间即时切换，并持久化选中标的。
- **动态主副轴轮转**：主图右侧主纵轴始终对应当前激活标的，紧邻的两列辅助价格轴按同族优先级自动重排：
  - `SPX` → 副轴 `ES` / `SPY`；`ES` → 副轴 `SPX` / `SPY`；`SPY` → 副轴 `SPX` / `ES`
  - `NDX` → 副轴 `NQ` / `QQQ`；`NQ` → 副轴 `NDX` / `QQQ`；`QQQ` → 副轴 `NDX` / `NQ`
- **历史每日动态基差/比率映射**：左滑复盘任意历史交易日时，副轴自动按视野右缘日（或十字光标悬停日）的当日真实基差（`ES - SPX` / `NQ - NDX`）与比率（`SPX / SPY` / `NDX / QQQ`）实时微调，三轴现价、VWAP、十字光标价格标签 1:1 水平对齐。
- **期货休市精准识别**：当 CME 期货提前休市（如黑五 `13:15 ET`）而 ETF 仍在盘后交易时，准确标注期货真实收盘价（`esHalted=true`）与由 ETF 盘后实时折算的隐含参考价（`esImpliedPrice`）。

### 3. 双维即时过滤与纯单源成交量 / VWAP 选择
- **时段过滤（`全时段` ↔ `常规盘`）**：一键切换完整扩展时段（ETH，含盘前 / 盘后 / 隔夜）或仅显示美东常规交易时段（RTH，`09:30–16:00 ET`），支持全部 6 个标的。
- **数据源过滤（`含拟合` ↔ `仅真实`）**：一键切换全 6 标的 24h 连续走势（`SPX/NDX` 用期货+ETF 补齐盘外；`SPY/QQQ` 优先使用 `ext=1∪2` 真实 24h 含夜盘数据，仅在周日 `18:00–20:00 ET` 或美股节假日等极少数休市缝隙用 `ES/NQ` 拟合补全；`ES/NQ` 同理在 `17:00–18:00 ET` 维护或提前休市盘后用 `SPY/QQQ` 拟合补全）或严格仅显示交易所官方真实 K 线（过滤全部 `synthetic: true` 拟合段）。
- **纯单源成交量与 VWAP（零跨源融合）**：
  - **Futu `SPX / NDX`**：默认使用富途指数自带成分股总成交量（`量:SPX` / `量:NDX`，盘外时段严格为 `0` 不做跨源拼接），也可一键切换为 `量:ES`（`量:NQ`，延时/休市期间保持 `0` 不拟合）或 `量:SPY`（`量:QQQ`），VWAP 与底部柱状图严格按所选单源真实成交量计算。
  - **Futu `ES / SPY / NQ / QQQ`**：直接使用标的自身官方真实成交量（拟合缝隙段成交量为 `0`）。
  - **夜航社 `SPX`**：默认不显示成交量与 VWAP（`量:无`，省额度），允许一键切换使用 `量:SPY` 真实成交量与 VWAP；夜航社 `SPY / QQQ` 直接使用自身真实成交量。
  - **自动真实成交量补录**：数据库仅持久化真实成交量（绝不写入拟合量）；若夜航社写入了 `volume=0` 的 `SPX/NDX` 历史 K 线，切回 Futu 模式或刷新时自动从富途回补真实成交量。
- **零延迟前端重算**：过滤开关与成交量源直接作用于内存 1m/日线缓存后重采样（K 线、VWAP、成交量、时段框及叠加点位全部同步重算），切换时保持视角锚点不跳动，配置自动保存至 `localStorage`。

### 4. 全周期实时重采样（`1m / 2m / 5m / 10m / 15m / 1h` + `1D / 1W / 1M / 1Y`）
- **日内周期（`1m ~ 1h`）**：基于 1m 序列前端实时合成，同时保留精确的 **1m 基准 24h VWAP**，切换周期自动锚定当前视野中点，支持无级缩放与左滑历史无缝衔接。
- **高周期（`1D / 1W / 1M / 1Y`）**：通过 `/api/daily` 直接读取本地数据库多年官方日线（`ktype=2`），在美东自然周 / 自然月 / 自然年边界实时聚合为周线、月线与年线，自动适配日期横轴并保留三坐标轴动态映射与实时最新日线更新。

### 5. 仅落盘真实行情 · 本地优先极速复盘 · SQLite / D1 双栖存储
- **纯真实数据落盘原则**：存储层（[server/store/types.ts](server/store/types.ts)）**严格拦截任何拟合/合成/未收盘 tick 数据**，数据库 `bars` 表仅保存官方真实交易所 1m 与日线 K 线；24h 跨标的补全走势仅在内存中实时合成。
- **本地优先历史分页（带 `dataSource` 标识）**：
  - `/api/history` 统一以 23h 连续期货（`ESmain` / `NQmain`）为时间骨架窗口（单页最高 `2880` 根 1m K 线，避免指数 6.5h/日跨度跳过亚盘/欧盘时段），优先直读本地 SQLite/D1，仅当本地无覆盖时回源富途 REST 并自动入库。
  - 响应体明确附带 `dataSource: "sqlite" | "futu-api"`，便于核验历史加载来源。
- **三态部署无缝切换**：
  - **VPS + 本地 SQLite（默认）**：基于 Node 26 内置 `node:sqlite`（`data/market.db`，WAL 模式 + `PRAGMA busy_timeout = 8000` 并发锁保护）。
  - **VPS + Cloudflare D1 HTTP**：配置 `CF_ACCOUNT_ID` / `CF_API_TOKEN` / `CF_D1_DATABASE_ID` 自动切换为远程 D1。
  - **Cloudflare Worker + D1**：通过 [server/worker.ts](server/worker.ts) 与 [wrangler.toml](wrangler.toml) 全托管部署，与 Node VPS 共享同一套 Web-Standards 引擎（[server/engine.ts](server/engine.ts) + [server/apiCore.ts](server/apiCore.ts)）。

### 6. TradingView Light Mode 极简视觉与交易时段框
- **38px 极窄单行工具栏**（窄屏自动横向滚动不换行裁切）+ 左上角磨砂悬浮 `OHLC / 三标的 / VWAP` Legend，K 线主图占满视口主体，辅助工具收纳为悬浮弹窗。
- **主图底部叠加归一化成交量**：独立隐藏 `volume` 价格轴 + 按来源分组 p85 幂次归一化，避免收盘集合竞价巨量压扁盘中/夜盘柱体，同时 Legend 保留真实原始 `Vol`。
- **美东时间与英文日期格式**：默认 `America/New_York (ET)`（一键切换 `Asia/Shanghai (UTC+8)`），横轴采用 `en-US` 日期显示（如 `Nov 9`、`Nov 9, 11:50`）。
- **轻量化交易时段框**：极淡透明底色 + 1px 细边框（`Asia` 琥珀 / `London` 紫 / `New York` 蓝），`LDN/NY` 重叠区自然透明叠加，自动合并重合高低点标签（如 `London L / NY L`）。
- **HTML 防旧缓存**：服务端对 `.html` 返回 `Cache-Control: no-cache, no-store, must-revalidate`，执行 `npm run build` 后刷新页面即刻生效。

### 7. 可选叠加模块：Key Levels 关键点位线与极薄扩展接口
- 作为主图的独立可选图层（工具栏 **`Key Levels`** 开关与 **`点位库`** 悬浮弹窗），支持按交易日持久化管理自定义 SPX 水平位（后端通用 `key_levels` 表，支持增量合并、覆盖保存、按日删除）。
- 通用输入格式简单直观，输入日期与价位即可自动画线并实时同步换算至 `ES`（四舍五入至 `0.25` tick）与 `SPY` 坐标（纳指系自动隐藏）：
  ```text
  2026-11-28
  7300 | Resistance | Strong
  7200 | Pivot
  7100 | Support | Major
  ```
- **极薄可选扩展机制（Open-Core）**：如需兼容私有自定义点位格式解析与画线样式，可在被 `.gitignore` 忽略的 `extensions/<name>/` 目录下放置实现 [shared/levelExtension.ts](shared/levelExtension.ts) 接口（仅需 `parseText` / `formatLine`）的 `client.ts` 与 `server.ts`，前后端启动时自动加载，与开源核心共享同一套 `key_levels` 数据库表结构。

---

## 二、目录结构

```text
├── index.html                          # 响应式 TradingView 工具栏 + 全屏主图 + 悬浮弹窗
├── wrangler.toml                       # Cloudflare Worker + D1 + Static Assets + Cron 配置
├── package.json                        # lightweight-charts ^5.1.0, vite ^6.2.0, typescript ^5.8.0
├── data/market.db                      # 本地 SQLite 数据库（仅存官方真实 K 线、映射与点位）
│
├── shared/
│   ├── types.ts                        # 前后端共享类型（6 标的、快照、历史页、存储统计等）
│   ├── resample.ts                     # 多周期重采样（1m~1h / 1D~1Y）与 CME 18:00 ET 交易日工具
│   ├── keyLevelsParser.ts              # 通用 Key Levels 日期与点位解析/序列化工具
│   └── levelExtension.ts               # 可选点位扩展插件接口（extensions/<name>/，已加入 .gitignore）
│
├── server/
│   ├── engine.ts                       # 运行时无关核心引擎（6 标的 24h 合成、双通拉取、本地优先历史页、回填）
│   ├── apiCore.ts                      # Web Standards Fetch Router（Worker & VPS 共用全部 /api/*）
│   ├── index.ts                        # Node.js VPS 入口（SQLite / D1 HTTP + WS 推流 + SSE + 可选扩展加载）
│   ├── worker.ts                       # Cloudflare Worker 入口（原生 D1 Binding + Cron + Assets）
│   ├── futuRest.ts                     # 纯云端 HTTPS REST 客户端（webapi.futunn.com，限流退避）
│   ├── futuWs.ts                       # 纯云端 WebSocket 推送客户端（含盘前/盘后/夜盘毫秒时间戳）
│   ├── yehangsheRest.ts                # 夜航社纯云端无状态 REST 客户端（API Key 仅浏览器透传）
│   ├── oauth.ts                        # Web Crypto OAuth 2.1 + PKCE 只读授权管理器
│   ├── synth.ts                        # 6 标的 24h 内存融合合成、每日基差/比率计算、纯单源成交量通道
│   └── store/
│       ├── schema.sql                  # SQLite / Cloudflare D1 行情主表 DDL（5 张表）
│       ├── heatmapSchema.sql           # SQLite / Cloudflare D1 Dealer Heatmap 压缩分桶表 DDL
│       ├── types.ts                    # 异步 MarketStore 接口与 6 标的默认元数据
│       ├── sqliteStore.ts              # Node node:sqlite 实现（WAL + busy_timeout）
│       ├── heatmapSqliteStore.ts       # Heatmap 专用 SQLite 存储（data/heatmap.db）
│       ├── d1Store.ts                  # Cloudflare D1 Binding & D1 HTTP REST 实现
│       └── heatmapD1Store.ts           # Heatmap 专用 Cloudflare D1 存储实现
│
├── src/
│   ├── main.ts                         # 前端主控（双源切换、6 标的、周期/过滤/成交量、响应式弹窗与 SSE）
│   ├── chartPanel.ts                   # 全屏主图（悬浮 Legend、纯单源成交量/VWAP、动态三坐标轴、双击重置）
│   ├── yehangsheWs.ts                  # 浏览器直连夜航社免费 WebSocket 实时推流客户端
│   ├── sessionsPrimitive.ts            # 透明 Asia / London / NY 时段框与合并高低点 Primitive
│   ├── nonCashPrimitive.ts             # 可选非 Cash 微淡背景 Primitive
│   ├── levelsPrimitive.ts              # 通用每日关键点位横线居中标注 Primitive
│   ├── keyLevels.ts                    # 通用 Key Levels 解析、ES/SPY 换算与可选扩展加载器
│   └── style.css                       # TradingView Light Mode 响应式样式（桌面 / 平板 / 手机）
│
└── scripts/
    └── backfill-range.ts               # CLI 批量指定日期范围回填真实 1m/日线脚本（支持 6 标的与双通 ext=1,2）
```

---

## 三、数据库表结构（SQLite & Cloudflare D1 通用）

行情主库定义于 [server/store/schema.sql](server/store/schema.sql)，热力图分桶库定义于 [server/store/heatmapSchema.sql](server/store/heatmapSchema.sql)（本地 SQLite 模式下由服务端启动时自动创建并初始化）：

| 表名 | 用途 |
| --- | --- |
| `instruments` | 6 个默认标的元数据（`US..SPX`, `US.ESmain`, `US.SPY`, `US..NDX`, `US.NQmain`, `US.QQQ`）与配置 |
| `bars` | **仅存储官方真实交易所 K 线**（主键 `(symbol, ktype, time_sec)`，`ktype=1` 为 1m、`ktype=2` 为日线） |
| `daily_mappings` | 标普系与纳指系每日历史 `basis`（期货 - 指数）与 `ratio`（指数 / ETF）映射表 |
| `key_levels` | 可选关键点位表（主键 `(symbol, trade_date, price)`，含 `role / strength / direction / kind`，核心与扩展通用） |
| `kv_store` | OAuth Token 等轻量运行时状态存储（Cloudflare Worker 模式使用） |
| `heatmap_buckets` | Dealer Heatmap 压缩分桶快照表（定义于 `heatmapSchema.sql`，支持本地 `data/heatmap.db` 与 D1） |

---

## 四、部署、运行与历史补录

### 1. 本地 / VPS 自部署（默认本地 SQLite）
需要 **Node.js >= 23.6**（推荐 Node 24 / 26，内置 `node:sqlite` 与默认开启原生 TypeScript strip-types 支持；首次启动会自动创建 `data/market.db` 与 `data/heatmap.db` 并初始化全部表结构）：
```powershell
npm install
npm run build
npm start
# 访问 http://127.0.0.1:3001
```
首次使用可在页面右上角点击 `连接 WS`（或调用 `/api/oauth/start`）完成富途只读 OAuth 授权，凭据保存在本地 `.futu-dashboard-auth.json`（已被 `.gitignore` 忽略）。

### 2. CLI 指定起始日期批量补录历史真实 K 线
使用 [scripts/backfill-range.ts](scripts/backfill-range.ts) 可补录任意日期区间（对 `US.SPY` / `US.QQQ` 自动双通拉取 `ext=1` 与 `ext=2`，也可传 `--ext 2` 单独补夜盘或 `--force` 强制重扫）：
```powershell
# 补录标普系（SPX / ESmain / SPY）自 2026-09-01 至今的真实 1m 与日线
node scripts/backfill-range.ts --start 2026-09-01 --symbols US..SPX,US.ESmain,US.SPY

# 补录纳指系（NDX / NQmain / QQQ）自 2026-09-01 至今的真实 1m 与日线
node scripts/backfill-range.ts --start 2026-09-01 --symbols US..NDX,US.NQmain,US.QQQ
```

### 3. VPS 自部署 + 远程 Cloudflare D1
先在 Cloudflare 初始化表结构（如使用 Heatmap 热力图，需一并执行 `heatmapSchema.sql`），再配置环境变量启动（`npm start` 与 `scripts/backfill-range.ts` 均会自动切换为 D1 HTTP 模式）：
```powershell
npx wrangler d1 execute spx-dashboard-db --remote --file=server/store/schema.sql
npx wrangler d1 execute spx-dashboard-db --remote --file=server/store/heatmapSchema.sql

$env:CF_ACCOUNT_ID = "<你的 Account ID>"
$env:CF_API_TOKEN = "<具备 D1 Edit 权限的 API Token>"
$env:CF_D1_DATABASE_ID = "<你的 D1 Database ID>"
npm start
```

### 4. Cloudflare Worker + D1 全托管部署
1. 在 [wrangler.toml](wrangler.toml) 中填入你的 `database_id`。
2. 执行建表、构建与发布：
```powershell
npx wrangler d1 execute spx-dashboard-db --remote --file=server/store/schema.sql
npx wrangler d1 execute spx-dashboard-db --remote --file=server/store/heatmapSchema.sql
npm run build
npx wrangler deploy
```

---

## 五、HTTP API 速查

| 端点 | 方法 | 说明 |
| --- | --- | --- |
| `/api/snapshot?symbol=US..SPX&provider=futu\|yehangshe` | `GET` | 指定标的与数据源当前 24h K 线、实时摘要、每日映射与 WS 状态 |
| `/api/stream?symbol=US..SPX` | `GET` | Futu 模式 SSE 实时流（推送 `snapshot` / `tick` / `storage` / `heartbeat`） |
| `/api/history?symbol=US..SPX&before=<sec>&num=2880&provider=...` | `GET` | 优先读 SQLite/D1 真实历史（双源共享复用，0 消耗），本地不足时按当前数据源回源 REST 并落盘；返回 `dataSource: "sqlite" \| "futu-api" \| "yehangshe-api"` 及 `yehangsheQuota` |
| `/api/daily?symbol=US..SPX&provider=...` | `GET` | 读取多年官方日线（供 `1D / 1W / 1M / 1Y` 聚合展示），双源共享本地日线库 |
| `/api/yehangshe/quota` | `GET` | 透传 `X-Yehangshe-Api-Key` 查询夜航社剩余额度（`GET /v1/discover`，0 消耗，绝不保存 Key） |
| `/api/yehangshe/stream-token` | `POST` | 透传 `X-Yehangshe-Api-Key` 换取 10 分钟短期 WebSocket 凭据（0 消耗） |
| `/api/storage/stats` | `GET` | 存储后端体积、6 标的真实 1m/日线条数、覆盖区间与回填进度 |
| `/api/storage/backfill` | `POST` | 异步分页回填官方真实 K 线（`{ symbols, days, includeDaily }`） |
| `/api/storage/bars` | `GET` | 按 `symbol / ktype / startDate / endDate / limit` 导出纯真实行情供回测 |
| `/api/levels` | `GET` / `POST` / `DELETE` | Key Levels 关键点位库读写接口（支持按日查询、增量 `merge`、覆盖 `replace`、按日删除） |
| `/api/oauth/status` / `/start` / `/callback` / `/logout` | `GET`/`POST` | 富途云端只读 OAuth 2.1 + PKCE 授权管理 |
| `/api/refresh` | `POST` | 强制同步最新官方 K 线与日线映射 |

# 02 · 账号体系、密码体系、私钥与凭证体系

本系统的安全基线为：**全站强制鉴权（Fail-Closed）+ 所有第三方 API Key 与 OAuth Token 严禁落盘浏览器、严格服务端加密存储 + 服务端代持上游长连与刷新**。全部密码学实现基于纯 Web Standards（`crypto.subtle` / `crypto.getRandomValues`），在 Cloudflare Workers、Durable Objects 与 Node.js 23.6+/26 中行为完全一致。

---

## 1. 账号体系（`accounts` 表与多运行时门控）

### 1.1 数据模型与用户配置
账号记录存储于行情主库 `DB` 的 `accounts` 表（DDL 定义于 [`server/store/schema.sql`](../server/store/schema.sql)）：

| 列名 | 类型 | 说明 |
| --- | --- | --- |
| `username` | `TEXT PRIMARY KEY` | 用户名，经 `sanitizeUsername` 清洗，Cookie 校验正则 `^[a-zA-Z0-9_.-]{1,64}$` |
| `password_hash` | `TEXT NOT NULL` | PBKDF2-SHA256 哈希串（`pbkdf2$100000$<saltHex>$<hashHex>`） |
| `yehangshe_key_enc` | `TEXT` | AES-256-GCM 密文：夜航社行情主 Key（用于行情 WS/REST 与 NBBO/Flow） |
| `yehangshe_heatmap_key_enc` | `TEXT` | AES-256-GCM 密文：夜航社独立 Heatmap Key（未配置时运行时自动回退主 Key） |
| `futu_oauth_enc` | `TEXT` | AES-256-GCM 密文：`StoredOAuthData` JSON（含 `clientId`, `redirectUri`, `scope`, `accessToken`, `refreshToken`, `expiresAtMs`, `updatedAtMs`） |
| `settings_json` | `TEXT` | JSON 字符串，保存个人 `spotWatchlist` 与 `heatmapWatchlist`（各最多 40 个标准化美股代码，见 [`server/apiCore.ts`](../server/apiCore.ts)） |
| `updated_at` | `INTEGER NOT NULL` | 最近修改时间（UTC epoch ms） |

> [!NOTE]
> 代码库**不开放前端自助注册**（无 `/api/auth/register`）。生产环境用户需通过 `AUTH_BOOTSTRAP_USER` + `AUTH_BOOTSTRAP_PASSWORD` 引导初始化（Node 模式），或由运维直接向 D1 `accounts` 表写入 PBKDF2 哈希记录。

### 1.2 Worker vs Node 鉴权门控差异

[`server/siteAuth.ts`](../server/siteAuth.ts) 中的 `handleSiteAuthGate()` 拦截全部 HTTP 与 WebSocket 请求：

| 维度 | Cloudflare Worker ([`server/worker.ts`](../server/worker.ts)) | Node.js VPS / 本地 ([`server/index.ts`](../server/index.ts)) |
| --- | --- | --- |
| **开关条件** | 始终开启（`failClosedIfUnset: true`）；若 `ACCOUNT_SECRET` 与 `SITE_PASSWORD` 均未配置，直接返回 `503 Account secret is not configured` | 仅当配置了 `SITE_PASSWORD`、`AUTH_BOOTSTRAP_USER` 或 `ACCOUNT_SECRET` 任一项时开启；否则退化为本地免密开发模式（`username = 'local'`） |
| **HTTPS 强制** | 非本地 Host 强制 HTTPS（`GET/HEAD` 返回 `301` 跳转，其余返回 `426`），响应注入 `Strict-Transport-Security: max-age=31536000` | 依赖反向代理/本机网络 |
| **登录模式** | 仅支持 `accounts` 表用户名 + PBKDF2 密码（`allowLegacySinglePassword` 未启用） | 若设 `AUTH_BOOTSTRAP_USER` + `AUTH_BOOTSTRAP_PASSWORD` 启动时自动幂等建号；仅当设 `SITE_PASSWORD` 且未设 `AUTH_BOOTSTRAP_USER` 时允许 Legacy 单密码登录 |
| **未登录响应** | HTML 导航返回 `401` 内联暗色登录页；`/api/*` 返回 `401` JSON 并带 `X-Site-Auth-Required: 1`（前端拦截器触发重载） | 同左（若开启鉴权） |
| **`/visits` & `/health` 权限** | `/visits`、`/health` 与 `/api/visits/stats`、`/api/health/overview` 均强制要求已登录有效 `authUsername`（未登录返回 `401`）；`VISITS_DB` 隔离读写、`includeQuota=1` 仅在服务端解密 Key 查余额后丢弃 | 同左（若开启鉴权，未登录返回 `401`） |

### 1.3 账号行为审计归因
所有关键动作通过 [`server/visitsApi.ts`](../server/visitsApi.ts) 非阻塞记录到 `VISITS_DB.visit_hourly`（带 `username` 字段），共 17 类 `VisitAction`（[`shared/types.ts`](../shared/types.ts)）：
- 访问：`visit_site`, `visit_visits`, `visit_skewbot`, `visit_health`
- 认证：`auth_password_attempt`, `auth_password_success`, `auth_password_fail`, `auth_logout`, `account_password_change`
- 凭证与控制：`collector_control`, `futu_auth_start`, `futu_auth_success`, `yehangshe_market_key_save`, `yehangshe_heatmap_key_save`
- 操作：`refresh_ticker`（仅手动触发，排除 `auto=1`）, `update_levels`, `manual_backfill_db`

---

## 2. 密码体系、会话与防爆破防护

核心实现位于 [`server/accountCrypto.ts`](../server/accountCrypto.ts) 与 [`server/siteAuth.ts`](../server/siteAuth.ts)：

### 2.1 密码哈希与校验算法
- **哈希算法**：PBKDF2-HMAC-SHA256，默认迭代 `PBKDF2_ITERATIONS = 100_000`（校验允许范围 `10,000..500,000`），每次生成 `16` 字节随机盐，派生 `256-bit` 摘要。
- **存储格式**：`pbkdf2$100000$<32位hex盐>$<64位hex哈希>`。
- **抗时序与防枚举设计**：
  - 使用手写无早退的 `timingSafeEqual(a, b)` 比对字节。
  - 当账号不存在、哈希字段为空或格式非法时，仍对占位常量 `DUMMY_PBKDF2_HASH` 执行完整的 `100,000` 轮 PBKDF2 运算后再返回失败，保证响应耗时一致。
- **自助改密约束**：`POST /api/account/password` 校验原密码通过后，强制要求新密码长度在 `10..128` 字符之间。
- **Legacy 单密码兜底（仅 Node 单密码模式）**：计算 `SHA-256("spx-site-pw-v1:" + input)` 与预期值做常量时间比对。

### 2.2 会话 Cookie 签发与校验
- **Cookie 名**：`spx_site_auth`
- **有效期**：`SESSION_TTL_SEC = 30 * 24 * 60 * 60`（`2,592,000` 秒 = 30 天）
- **Cookie 属性**：`Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`；当请求为 HTTPS（`url.protocol === 'https:'` 或 `x-forwarded-proto === 'https'`）时追加 `; Secure`。
- **令牌格式**：`v2:<username>:<expSec>.<hmacSha256Hex>`
  - `sessionSecret` 取值顺序：`ACCOUNT_SECRET || SITE_PASSWORD`（Node 无秘密模式下仅当鉴权关闭才跳过）。
  - 签名原文为域隔离前缀 + 载荷：`spx-account-auth-v2:v2:<username>:<expSec>`。
  - 校验时先检查正则与未过期，再用 `timingSafeEqual` 比对 HMAC-SHA256 签名。

### 2.3 分布式防爆破保护（D1 + 内存双层限流）
登录接口 `POST /api/auth/login` 限制请求体大小 `<= 4096` 字节，由 `VISITS_DB.auth_rate_limit` 持久化状态（存储不可用时降级为进程内 `MemoryAuthRateLimitStore`）：

1. **每次失败强制延时**：`DEFAULT_FAIL_DELAY_MS = 500ms`。
2. **单 IP 阶梯锁定**（Key = `ip:<clientIp>`，优先取 `cf-connecting-ip` → `x-forwarded-for` → `x-real-ip` → `fallbackIp`）：
   - `1..3` 次失败：不锁定（仅延时 `500ms`）
   - `4..5` 次失败：锁定 **1 分钟**（`60,000 ms`，返回 HTTP `429` + `Retry-After`）
   - `6..8` 次失败：锁定 **15 分钟**（`900,000 ms`）
   - `>= 9` 次失败：锁定 **24 小时**（`86,400,000 ms`）
   - **重置条件**：登录成功后立即删除该 IP 记录；或距上次失败空闲超过 `24 小时`（`IP_IDLE_RESET_MS`）自动归零。
3. **全局熔断器**（Key = `__global__`）：
   - 任意 `10 分钟`（`GLOBAL_WINDOW_MS`）窗口内全站累计失败 `>= 30` 次（`GLOBAL_MAX_FAILURES`），触发 **10 分钟全站登录锁定**（`GLOBAL_LOCKOUT_MS`）。

---

## 3. 私钥与第三方凭证加密体系

### 3.1 主密钥（Master Secret）与静态加密（AES-256-GCM）
- **Master Secret 解析优先级**：
  - Worker (`server/worker.ts`)：`env.ACCOUNT_SECRET?.trim() || env.SITE_PASSWORD?.trim() || ''`
  - Node (`server/index.ts`)：`process.env.ACCOUNT_SECRET?.trim() || SITE_PASSWORD || 'local-dev-secret'`
  - Collector DO (`server/collectorDo.ts`)：`(env.ACCOUNT_SECRET || env.SITE_PASSWORD || 'local-dev-secret').trim()`
- **加密细节 (`encryptSecret` / `decryptSecret`)**：
  - 使用域隔离 SHA-256 导出 256-bit AES-GCM 密钥：`SHA-256("spx-account-enc-v1:" + masterSecret)`。
  - 每次加密随机生成 `12` 字节 IV（96-bit），输出密文格式为 `v1:<24位hex IV>:<cipher+tag hex>`。
  - 若密文被篡改或 `masterSecret` 不匹配，AES-GCM 认证标签校验失败，`decryptSecret` 安全返回 `null`。

> [!CAUTION]
> **主密钥轮换警告**：`sessionSecret`（用于 Cookie HMAC 签名）与 `masterSecret`（用于加密 `accounts` 表全部第三方凭证）默认共享 `ACCOUNT_SECRET || SITE_PASSWORD`。若在生产环境未单独设置 `ACCOUNT_SECRET`，修改 `SITE_PASSWORD` 将同时导致**所有已签发登录态失效**且**数据库中已加密的夜航社 Key 与 Futu OAuth Token 全部无法解密**。因此生产环境务必单独配置稳定的 `ACCOUNT_SECRET` Worker Secret。

### 3.2 零浏览器凭证落盘架构（与历史版本差异）
在安全加固提交（`06da66a`）之后，前端浏览器被严格剥夺任何凭证持久化与上游直连能力：
- [`src/apiAuth.ts`](../src/apiAuth.ts) 页面初始化时立刻执行 `purgeLegacyBrowserSecrets()`，清除以下 5 个历史遗留 `localStorage` 键（同时保留图表 UI 偏好键）：
  - `spx-dashboard.futuOAuth.v1`
  - `spx-dashboard.futuOAuthPending.v1`
  - `spx-dashboard.yehangsheApiKey.v1`
  - `spx-dashboard.yehangsheHeatmapKey.v1`
  - `spx-dashboard.yhsWsPendingBars.v1`
- `/api/account/me` 仅返回布尔状态（`hasYehangsheKey`, `hasYehangsheHeatmapKey`, `hasFutuOAuth`）与掩码提示 `maskApiKeyHint()`（长度 `<=8` 取 `前2...后2`，否则取 `前4...后4`），**永不向浏览器返回明文 API Key 或 OAuth Token**。

### 3.3 Futu OAuth 2.1 + PKCE 全服务端闭环与并发刷新代理

```mermaid
sequenceDiagram
  autonumber
  participant Browser as "浏览器"
  participant Worker as "CF Worker (apiCore / worker.ts)"
  participant D1 as "D1 (kv_store & accounts)"
  participant DO as "MarketCollectorDO (/internal/futu-token)"
  participant Futu as "Futu OpenAPI (webapi.futunn.com)"

  Browser->>Worker: "POST /api/oauth/start"
  Worker->>Futu: "POST /oauth2/register (client_name, token_endpoint_auth_method=none)"
  Futu-->>Worker: "client_id"
  Worker->>D1: "写 kv_store: futu_oauth_pending:{state} (含 codeVerifier)"
  Worker-->>Browser: "{ ok: true, authUrl } (不返回 pending)"
  Browser->>Futu: "用户授权跳回 /api/oauth/callback?code=...&state=..."
  Browser->>Worker: "POST /api/oauth/exchange { code, state }"
  Worker->>D1: "读取并删除 futu_oauth_pending:{state}"
  Worker->>Futu: "POST /oauth2/token (authorization_code + code_verifier)"
  Futu-->>Worker: "access_token + refresh_token"
  Worker->>D1: "AES-256-GCM 加密写入 accounts.futu_oauth_enc"
  Worker->>DO: "POST /internal/control { action: reload }"
  Worker-->>Browser: "{ ok: true, scope, expiresAtMs } (无 Token)"

  Note over Worker,DO: "Token 到期前 60s 的并发防撕裂刷新"
  Worker->>DO: "POST /internal/futu-token { username }"
  DO->>DO: "tokenRefreshInFlight.get(username) 串行去重"
  DO->>Futu: "POST /oauth2/token (grant_type=refresh_token)"
  DO->>D1: "加密写回最新 accounts.futu_oauth_enc"
  DO-->>Worker: "{ ok: true, data }"
```

1. **只读权限边界**：[`server/oauth.ts`](../server/oauth.ts) 固定申请 `scope = 'quote:read'`（无交易、无资金权限），`EXPIRY_BUFFER_MS = 60_000`（到期前 60 秒主动刷新）。
2. **并发刷新防撕裂（Refresh Broker）**：Futu OAuth 的 `refresh_token` 在刷新后会轮换。若多个 Cloudflare Worker Isolate 同时检测到过期并各自调用 `/oauth2/token`，第二个请求会因旧 `refresh_token` 失效而整库掉线。为此 `createWorkerFutuOAuth()` 为 `FutuOAuthManager` 注入 `refreshBroker`，将刷新请求统一路由到全局单例 `MarketCollectorDO` 的 `/internal/futu-token`，后者通过 `Map<username, Promise>` 保证同一时刻全站最多只有一次上游刷新请求，并在刷新前先重载 D1 持久化状态。
3. **浏览器 Futu WebSocket 代理 (`/api/futu/ws`)**：
   - 前端 [`src/futuBrowserWs.ts`](../src/futuBrowserWs.ts) 连接同源 `/api/futu/ws`，携带站点登录 Cookie，前端不持有任何 Token。
   - [`server/worker.ts`](../server/worker.ts) 在服务端验证站点会话后从 `accounts.futu_oauth_enc` 解密 Token，服务端主动向上游 `https://webapi-quote.futunn.com/ws` 发送 `action: "auth"`，并在消息转发管道中**丢弃浏览器侧发送的任何 `action: "auth"` 帧**，防止浏览器越权或窥探上游鉴权。
4. **本地 Node 兼容持久化**：[`server/index.ts`](../server/index.ts) 使用 `AccountOrMemoryTokenPersistence`（有账号时存 `accounts.futu_oauth_enc`，无账号本地开发时存进程内存，遗留常量 `AUTH_STORE_PATH = .futu-dashboard-auth.json` 主要供 CLI 脚本 [`scripts/backfill-range.ts`](../scripts/backfill-range.ts) 离线使用，该文件已被 `.gitignore` 忽略）。

### 3.4 Yehangshe 双 Key 隔离与防 Header 伪造
- **双 Key 分流**（[`server/apiCore.ts`](../server/apiCore.ts)）：`getYehangsheApiKey(request, hooks, kind)` 支持 `kind = 'market' | 'heatmap'`。当 `kind === 'heatmap'` 时优先使用 `accounts.yehangshe_heatmap_key_enc`，未设置则回退 `accounts.yehangshe_key_enc`。
- **防伪造约束**：只要 `hooks.account` 存在（所有生产登录态及配置了账号的 Node 实例），服务端**强制忽略**请求头 `X-Yehangshe-Api-Key`（由单元测试 [`tests/backendAuthWs.test.ts`](../tests/backendAuthWs.test.ts) 验证），彻底避免浏览器恶意替换配额账户。仅在纯无账号本地开发模式（`hooks.account === undefined`）下保留该 Header 兜底。

---

## 4. 环境变量、Secrets 与本地凭证清单

> [!WARNING]
> 本仓库 `.gitignore` 已忽略 `wrangler.toml`、`.env`、`.env.*`、`.futu-dashboard-auth.json`、`data/`、`extensions/*`。严禁向 Git 提交任何真实密钥、Token 或 Cloudflare 资源 UUID。

| 变量 / Secret / 文件 | 适用运行时 | 用途 | 默认值 / 缺失行为 | 安全级别 |
| --- | --- | --- | --- | --- |
| `ACCOUNT_SECRET` | Worker / DO / Node | 账号凭证 AES-256-GCM 加密主密钥 + 会话 HMAC 密钥（优先于 `SITE_PASSWORD`） | Worker 回退 `SITE_PASSWORD`；Node/DO 回退 `SITE_PASSWORD \|\| 'local-dev-secret'` | **最高机密 (Secret)** |
| `SITE_PASSWORD` | Worker / DO / Node | 当未设 `ACCOUNT_SECRET` 时兜底主密钥；Node 单密码模式站点密码 | Worker 二者皆空则 `503` 拒绝全部请求 | **最高机密 (Secret)** |
| `COLLECTOR_ACCOUNT` | Worker / DO | 多账号部署下显式指定驱动全局单例 `MarketCollectorDO` 的 `accounts.username` | 未配置时按凭证完备度排序（YHS+Futu > YHS > Futu > `username ASC`）自动选取 | 普通配置 / Secret |
| `AUTH_BOOTSTRAP_USER` / `AUTH_BOOTSTRAP_PASSWORD` | Node VPS | 启动时自动向 `accounts` 表幂等创建管理员账号 | 空（不自动建号） | **最高机密 (Env)** |
| `HOST` / `PORT` | Node VPS | HTTP 服务监听地址与端口 | `127.0.0.1` / `3001` | 普通配置 |
| `CF_ACCOUNT_ID` / `CF_API_TOKEN` / `CF_D1_DATABASE_ID` | Node VPS / CLI | 令 Node 服务或 `backfill-range.ts` 切换为远程 Cloudflare D1 HTTP API | 未全设则使用本地 `data/market.db` | **机密 (Env)** |
| `CF_HEATMAP_D1_DATABASE_ID` / `CF_VISITS_D1_DATABASE_ID` | Node VPS | 远程 Heatmap / Visits 独立 D1 库 ID（Heatmap 未设时回退 `CF_D1_DATABASE_ID`） | 本地 `data/heatmap.db` / `data/visits.db` | 配置 / ID |
| `DISABLE_FUTU_AUTO_SYNC` | Node VPS | 设为 `'1'` 时禁止 Node 启动时自动连 Futu WS 与 30s Straddle/MarketState 定时同步 | 未启用 | 运维开关 |
| `R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY` / `R2_ACCOUNT_ID` | Node VPS / CLI | 通过 S3 SigV4 API 读写 `ARCHIVE_R2`（`R2_ACCOUNT_ID` 可回退 `CF_ACCOUNT_ID`，也可用 `R2_ENDPOINT` 与 `R2_BUCKET_NAME`） | 未全配则 Node R2 归档禁用 | **最高机密 (Env)** |
| `DISABLE_R2_AUTO_SYNC` | Node VPS | 设为 `'1'` 时禁止 Node 启动 15 分钟自动 R2 收敛定时任务（仍保留手动 `/api/archive/*` 与 CLI） | 未启用 | 运维开关 |
| `YEHANGSHE_API_KEY` / `NIGHTWATCH_API_KEY` | CLI 脚本 | 仅供 `scripts/*.py` 与 `scripts/yehangshe-heatmap.ts` 离线下载脚本读取 | 空 | **机密 (Env)** |
| `.futu-dashboard-auth.json` | CLI 回填脚本 | `scripts/backfill-range.ts` 本地 OAuth Token 文件（`mode: 0o600`） | 不存在则未授权 | **机密文件 (Gitignored)** |

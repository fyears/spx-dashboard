import type { VisitAction } from '../shared/types.ts';
import {
  bytesToHex,
  hexToBytes,
  timingSafeEqual,
  verifyPasswordHash,
} from './accountCrypto.ts';
import type { MarketStore } from './store/types.ts';
import type { AuthRateLimitRecord, AuthRateLimitStore } from './store/visitsTypes.ts';
import { extractRequestVisitorInfo, sanitizeUsername } from './store/visitsTypes.ts';

export const AUTH_COOKIE_NAME = 'spx_site_auth';
export const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const GLOBAL_RATE_LIMIT_KEY = '__global__';
const IP_IDLE_RESET_MS = 24 * 60 * 60_000; // 24 hours idle resets IP failure streak
const GLOBAL_WINDOW_MS = 10 * 60_000; // 10 minutes
const GLOBAL_MAX_FAILURES = 30;
const GLOBAL_LOCKOUT_MS = 10 * 60_000; // 10 minutes
const DEFAULT_FAIL_DELAY_MS = 500;

const encoder = new TextEncoder();

async function sha256(text: string): Promise<Uint8Array> {
  const buf = await crypto.subtle.digest('SHA-256', encoder.encode(text));
  return new Uint8Array(buf);
}

async function importHmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
}

async function hmacSha256(secret: string, message: string): Promise<Uint8Array> {
  const key = await importHmacKey(secret);
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(message));
  return new Uint8Array(sig);
}

export async function verifyPassword(input: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([
    sha256(`spx-site-pw-v1:${input}`),
    sha256(`spx-site-pw-v1:${expected}`),
  ]);
  return timingSafeEqual(a, b);
}

export async function signAccountSessionToken(
  sessionSecret: string,
  username: string,
  expSec: number,
): Promise<string> {
  const payload = `v2:${username}:${expSec}`;
  const sig = await hmacSha256(sessionSecret, `spx-account-auth-v2:${payload}`);
  return `${payload}.${bytesToHex(sig)}`;
}

function parseCookieHeader(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      return part.slice(idx + 1).trim();
    }
  }
  return null;
}

export async function verifySessionCookieUser(
  request: Request,
  sessionSecret: string,
): Promise<string | null> {
  const token = parseCookieHeader(request.headers.get('cookie'), AUTH_COOKIE_NAME);
  if (!token) return null;
  const dotIdx = token.lastIndexOf('.');
  if (dotIdx <= 0) return null;
  const payload = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  const parts = payload.split(':');
  if (parts.length !== 3 || parts[0] !== 'v2') return null;
  const username = parts[1] ?? '';
  const expRaw = parts[2] ?? '';
  if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(username) || !/^\d+$/.test(expRaw)) return null;
  const expSec = Number(expRaw);
  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(Date.now() / 1000)) {
    return null;
  }
  const actualBytes = hexToBytes(sigHex);
  if (!actualBytes) return null;
  const expectedBytes = await hmacSha256(sessionSecret, `spx-account-auth-v2:${payload}`);
  return timingSafeEqual(actualBytes, expectedBytes) ? username : null;
}

function isHttpsRequest(request: Request, url: URL): boolean {
  if (url.protocol === 'https:') return true;
  const xfProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase();
  return xfProto === 'https';
}

function buildSetAuthCookie(token: string, secure: boolean): string {
  return `${AUTH_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL_SEC}${secure ? '; Secure' : ''}`;
}

function buildClearAuthCookie(secure: boolean): string {
  return `${AUTH_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`;
}

class MemoryAuthRateLimitStore implements AuthRateLimitStore {
  private readonly records = new Map<string, AuthRateLimitRecord>();

  private prune(nowMs: number): void {
    if (this.records.size < 256) return;
    for (const [k, rec] of this.records.entries()) {
      if (rec.lockedUntilMs <= nowMs && nowMs - rec.updatedAtMs > IP_IDLE_RESET_MS) {
        this.records.delete(k);
      }
    }
  }

  async getAuthRateLimit(key: string): Promise<AuthRateLimitRecord | null> {
    return this.records.get(key) ?? null;
  }

  async upsertAuthRateLimit(record: AuthRateLimitRecord): Promise<void> {
    this.prune(record.updatedAtMs);
    this.records.set(record.key, record);
  }

  async deleteAuthRateLimit(key: string): Promise<void> {
    this.records.delete(key);
  }
}

const memoryRateLimitStore = new MemoryAuthRateLimitStore();

function computeIpLockoutMs(failCount: number): number {
  if (failCount <= 3) return 0;
  if (failCount <= 5) return 60_000; // 1 minute
  if (failCount <= 8) return 15 * 60_000; // 15 minutes
  return 24 * 60 * 60_000; // 24 hours
}

function formatWaitMessage(prefix: string, retryAfterSec: number): string {
  if (retryAfterSec >= 3600) {
    return `${prefix}，请 ${Math.ceil(retryAfterSec / 3600)} 小时后再试`;
  }
  if (retryAfterSec >= 60) {
    return `${prefix}，请 ${Math.ceil(retryAfterSec / 60)} 分钟后再试`;
  }
  return `${prefix}，请 ${Math.max(1, retryAfterSec)} 秒后再试`;
}

async function safeGetRateLimit(
  store: AuthRateLimitStore | null | undefined,
  key: string,
): Promise<AuthRateLimitRecord | null> {
  if (store) {
    try {
      return await store.getAuthRateLimit(key);
    } catch {
      // Fall back to in-memory store if persistent storage fails
    }
  }
  return memoryRateLimitStore.getAuthRateLimit(key);
}

async function safeUpsertRateLimit(
  store: AuthRateLimitStore | null | undefined,
  record: AuthRateLimitRecord,
): Promise<void> {
  await memoryRateLimitStore.upsertAuthRateLimit(record);
  if (store) {
    try {
      await store.upsertAuthRateLimit(record);
    } catch {
      // Never block auth response if persistent storage fails
    }
  }
}

async function safeDeleteRateLimit(
  store: AuthRateLimitStore | null | undefined,
  key: string,
): Promise<void> {
  await memoryRateLimitStore.deleteAuthRateLimit(key);
  if (store) {
    try {
      await store.deleteAuthRateLimit(key);
    } catch {
      // Ignore cleanup errors
    }
  }
}

function jsonNoStore(data: unknown, status: number, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...extraHeaders,
    },
  });
}

function renderAccountLoginHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>SPX Dashboard 登录</title>
  <style>
    :root {
      color-scheme: dark;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0d1117;
      color: #e6edf3;
      padding: 20px;
    }
    .gate-card {
      width: 100%;
      max-width: 380px;
      background: #161b22;
      border: 1px solid #30363d;
      border-radius: 12px;
      padding: 28px 24px;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.45);
    }
    .gate-title {
      margin: 0 0 6px;
      font-size: 18px;
      font-weight: 600;
      color: #f0f6fc;
    }
    .gate-sub {
      margin: 0 0 18px;
      font-size: 13px;
      color: #8b949e;
    }
    .gate-form {
      display: flex;
      flex-direction: column;
      gap: 12px;
    }
    .gate-input {
      width: 100%;
      height: 40px;
      padding: 0 12px;
      border-radius: 8px;
      border: 1px solid #30363d;
      background: #0d1117;
      color: #f0f6fc;
      font-size: 14px;
      outline: none;
    }
    .gate-input:focus {
      border-color: #2f81f7;
      box-shadow: 0 0 0 2px rgba(47, 129, 247, 0.25);
    }
    .gate-btn {
      height: 40px;
      border-radius: 8px;
      border: 0;
      background: #238636;
      color: #ffffff;
      font-size: 14px;
      font-weight: 600;
      cursor: pointer;
    }
    .gate-btn:hover { background: #2ea043; }
    .gate-btn:disabled { opacity: 0.6; cursor: not-allowed; }
    .gate-error {
      min-height: 18px;
      margin: 0;
      font-size: 13px;
      color: #f85149;
    }
  </style>
</head>
<body>
  <main class="gate-card">
    <h1 class="gate-title">SPX Dashboard 账号登录</h1>
    <p class="gate-sub">登录后自动加载账号绑定的夜航社 / Futu 凭证与采集服务</p>
    <form id="gateForm" class="gate-form" autocomplete="on">
      <input
        id="usernameInput"
        class="gate-input"
        type="text"
        name="username"
        placeholder="用户名"
        autocomplete="username"
        autofocus
        required
      />
      <input
        id="passwordInput"
        class="gate-input"
        type="password"
        name="password"
        placeholder="密码"
        autocomplete="current-password"
        required
      />
      <button id="submitBtn" class="gate-btn" type="submit">登录</button>
      <p id="errorMsg" class="gate-error" role="alert"></p>
    </form>
  </main>
  <script>
    (function () {
      var form = document.getElementById('gateForm');
      var userInput = document.getElementById('usernameInput');
      var pwInput = document.getElementById('passwordInput');
      var btn = document.getElementById('submitBtn');
      var err = document.getElementById('errorMsg');
      form.addEventListener('submit', async function (e) {
        e.preventDefault();
        err.textContent = '';
        btn.disabled = true;
        try {
          var res = await fetch('/api/auth/login', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ username: userInput.value.trim(), password: pwInput.value })
          });
          if (res.ok) {
            window.location.reload();
            return;
          }
          var msg = '用户名或密码错误';
          try {
            var data = await res.json();
            if (data && data.error) msg = data.error;
          } catch (_) {}
          err.textContent = msg;
          pwInput.select();
          pwInput.focus();
        } catch (_) {
          err.textContent = '网络请求失败，请重试';
        } finally {
          btn.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}

export interface SiteAuthGateOptions {
  /** Secret used to sign HMAC session cookies (`ACCOUNT_SECRET || SITE_PASSWORD`). */
  sessionSecret?: string | null;
  /** Account lookup store for username + PBKDF2 password login. */
  accountStore?: Pick<MarketStore, 'getAccount'> | null;
  /** Optional legacy password (only used when allowLegacySinglePassword=true and no matching DB user). */
  password?: string | null;
  allowLegacySinglePassword?: boolean;
  failClosedIfUnset: boolean;
  recordVisit?: (request: Request, action: VisitAction, username?: string | null) => void;
  fallbackIp?: string;
  rateLimitStore?: AuthRateLimitStore | null;
  nowMs?: () => number;
  failDelayMs?: number;
}

export interface SiteAuthGateResult {
  response: Response | null;
  username: string | null;
}

/**
 * Enforces whole-site account authentication on every HTTP/WebSocket request.
 * Returns `{ response: null, username }` when authorized, or `{ response, username: null }`.
 */
export async function handleSiteAuthGate(
  request: Request,
  opts: SiteAuthGateOptions,
): Promise<SiteAuthGateResult> {
  const sessionSecret = opts.sessionSecret?.trim() || opts.password?.trim() || '';
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const secure = isHttpsRequest(request, url);

  if (!sessionSecret) {
    if (opts.failClosedIfUnset) {
      return {
        response: jsonNoStore({ ok: false, error: 'Account secret is not configured' }, 503),
        username: null,
      };
    }
    return { response: null, username: 'local' };
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    const currentUser = await verifySessionCookieUser(request, sessionSecret);
    opts.recordVisit?.(request, 'auth_logout', currentUser ?? '');
    return {
      response: jsonNoStore(
        { ok: true },
        200,
        { 'Set-Cookie': buildClearAuthCookie(secure) },
      ),
      username: null,
    };
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    let submittedUser = '';
    let submittedPassword = '';
    const contentLen = Number(request.headers.get('content-length') ?? 0);
    if (!Number.isFinite(contentLen) || contentLen <= 4096) {
      try {
        const rawText = await request.text();
        if (rawText.length <= 4096) {
          const body = JSON.parse(rawText) as { username?: unknown; password?: unknown } | null;
          if (body && typeof body.username === 'string') {
            submittedUser = sanitizeUsername(body.username);
          }
          if (body && typeof body.password === 'string') {
            submittedPassword = body.password;
          }
        }
      } catch {
        submittedUser = '';
        submittedPassword = '';
      }
    }

    opts.recordVisit?.(request, 'auth_password_attempt', submittedUser);
    const nowMs = opts.nowMs ? opts.nowMs() : Date.now();
    const { ip } = extractRequestVisitorInfo(request, opts.fallbackIp);
    const ipKey = `ip:${ip}`;
    const store = opts.rateLimitStore;

    const [globalRec, ipRec] = await Promise.all([
      safeGetRateLimit(store, GLOBAL_RATE_LIMIT_KEY),
      safeGetRateLimit(store, ipKey),
    ]);

    if (globalRec && globalRec.lockedUntilMs > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((globalRec.lockedUntilMs - nowMs) / 1000));
      opts.recordVisit?.(request, 'auth_password_fail', submittedUser);
      return {
        response: jsonNoStore(
          {
            ok: false,
            error: formatWaitMessage('触发全局防爆破保护', retryAfterSec),
            retryAfterSec,
          },
          429,
          { 'Retry-After': String(retryAfterSec) },
        ),
        username: null,
      };
    }

    if (ipRec && ipRec.lockedUntilMs > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((ipRec.lockedUntilMs - nowMs) / 1000));
      opts.recordVisit?.(request, 'auth_password_fail', submittedUser);
      return {
        response: jsonNoStore(
          {
            ok: false,
            error: formatWaitMessage('登录失败次数过多', retryAfterSec),
            retryAfterSec,
          },
          429,
          { 'Retry-After': String(retryAfterSec) },
        ),
        username: null,
      };
    }

    let authedUser: string | null = null;
    if (submittedPassword.length > 0 && submittedUser.length > 0 && opts.accountStore) {
      const rec = await opts.accountStore.getAccount(submittedUser).catch(() => null);
      const valid = await verifyPasswordHash(submittedPassword, rec?.passwordHash);
      if (valid && rec) {
        authedUser = rec.username;
      }
    } else if (
      opts.allowLegacySinglePassword &&
      opts.password &&
      submittedPassword.length > 0 &&
      (await verifyPassword(submittedPassword, opts.password))
    ) {
      authedUser = submittedUser || 'local';
    } else if (submittedPassword.length > 0) {
      // Constant-time parity delay even on malformed login request
      await verifyPasswordHash(submittedPassword, null);
    }

    if (authedUser) {
      await safeDeleteRateLimit(store, ipKey);
      opts.recordVisit?.(request, 'auth_password_success', authedUser);
      const expSec = Math.floor(nowMs / 1000) + SESSION_TTL_SEC;
      const token = await signAccountSessionToken(sessionSecret, authedUser, expSec);
      return {
        response: jsonNoStore(
          { ok: true, username: authedUser },
          200,
          { 'Set-Cookie': buildSetAuthCookie(token, secure) },
        ),
        username: authedUser,
      };
    }

    const resetIpStreak =
      !ipRec || (ipRec.lockedUntilMs <= nowMs && nowMs - ipRec.updatedAtMs > IP_IDLE_RESET_MS);
    const nextIpCount = resetIpStreak ? 1 : ipRec.failCount + 1;
    const ipLockMs = computeIpLockoutMs(nextIpCount);
    const nextIpLockedUntilMs = ipLockMs > 0 ? nowMs + ipLockMs : 0;
    const nextIpRec: AuthRateLimitRecord = {
      key: ipKey,
      failCount: nextIpCount,
      windowStartMs: resetIpStreak ? nowMs : ipRec.windowStartMs,
      lockedUntilMs: nextIpLockedUntilMs,
      updatedAtMs: nowMs,
    };

    const resetGlobalWindow = !globalRec || nowMs - globalRec.windowStartMs >= GLOBAL_WINDOW_MS;
    const nextGlobalCount = resetGlobalWindow ? 1 : globalRec.failCount + 1;
    const nextGlobalLockedUntilMs =
      nextGlobalCount >= GLOBAL_MAX_FAILURES
        ? nowMs + GLOBAL_LOCKOUT_MS
        : resetGlobalWindow
          ? 0
          : globalRec.lockedUntilMs;
    const nextGlobalRec: AuthRateLimitRecord = {
      key: GLOBAL_RATE_LIMIT_KEY,
      failCount: nextGlobalCount,
      windowStartMs: resetGlobalWindow ? nowMs : globalRec.windowStartMs,
      lockedUntilMs: nextGlobalLockedUntilMs,
      updatedAtMs: nowMs,
    };

    await Promise.all([
      safeUpsertRateLimit(store, nextIpRec),
      safeUpsertRateLimit(store, nextGlobalRec),
    ]);

    opts.recordVisit?.(request, 'auth_password_fail', submittedUser);
    const delayMs = opts.failDelayMs ?? DEFAULT_FAIL_DELAY_MS;
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    if (nextGlobalLockedUntilMs > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((nextGlobalLockedUntilMs - nowMs) / 1000));
      return {
        response: jsonNoStore(
          {
            ok: false,
            error: formatWaitMessage('触发全局防爆破保护', retryAfterSec),
            retryAfterSec,
          },
          429,
          { 'Retry-After': String(retryAfterSec) },
        ),
        username: null,
      };
    }

    if (nextIpLockedUntilMs > nowMs) {
      const retryAfterSec = Math.max(1, Math.ceil((nextIpLockedUntilMs - nowMs) / 1000));
      return {
        response: jsonNoStore(
          {
            ok: false,
            error: formatWaitMessage('登录失败次数过多', retryAfterSec),
            retryAfterSec,
          },
          429,
          { 'Retry-After': String(retryAfterSec) },
        ),
        username: null,
      };
    }

    return {
      response: jsonNoStore({ ok: false, error: '用户名或密码错误' }, 401),
      username: null,
    };
  }

  const verifiedUser = await verifySessionCookieUser(request, sessionSecret);
  if (verifiedUser) {
    return { response: null, username: verifiedUser };
  }

  if (method === 'GET') {
    if (pathname === '/' || pathname === '/index.html') {
      opts.recordVisit?.(request, 'visit_site', '');
    } else if (pathname === '/visits' || pathname === '/visits/' || pathname === '/visits.html') {
      opts.recordVisit?.(request, 'visit_visits', '');
    } else if (pathname === '/skewbot' || pathname === '/skewbot/' || pathname === '/skewbot.html') {
      opts.recordVisit?.(request, 'visit_skewbot', '');
    } else if (pathname === '/health' || pathname === '/health/' || pathname === '/health.html') {
      opts.recordVisit?.(request, 'visit_health', '');
    }
  }

  const accept = request.headers.get('accept') ?? '';
  const isHtmlNav =
    method === 'GET' &&
    !pathname.startsWith('/api/') &&
    !pathname.startsWith('/assets/') &&
    (pathname === '/' ||
      pathname === '/index.html' ||
      pathname === '/skewbot' ||
      pathname === '/skewbot/' ||
      pathname === '/skewbot.html' ||
      pathname === '/visits' ||
      pathname === '/visits/' ||
      pathname === '/visits.html' ||
      pathname === '/health' ||
      pathname === '/health/' ||
      pathname === '/health.html' ||
      accept.includes('text/html'));

  if (isHtmlNav) {
    return {
      response: new Response(renderAccountLoginHtml(), {
        status: 401,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Robots-Tag': 'noindex, nofollow',
        },
      }),
      username: null,
    };
  }

  if (pathname.startsWith('/api/')) {
    return {
      response: jsonNoStore(
        { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
        401,
        { 'X-Site-Auth-Required': '1' },
      ),
      username: null,
    };
  }

  return {
    response: new Response('Unauthorized', {
      status: 401,
      headers: {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    }),
    username: null,
  };
}

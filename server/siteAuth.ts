import type { VisitAction } from '../shared/types.ts';
import { extractRequestVisitorInfo } from './store/visitsTypes.ts';

export const AUTH_COOKIE_NAME = 'spx_site_auth';
export const SESSION_TTL_SEC = 30 * 24 * 60 * 60; // 30 days
const RATE_LIMIT_WINDOW_MS = 15 * 60_000; // 15 minutes
const RATE_LIMIT_MAX_FAILURES = 10;

const encoder = new TextEncoder();

interface RateLimitEntry {
  count: number;
  resetAtMs: number;
}

const failedAttemptsByIp = new Map<string, RateLimitEntry>();

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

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

export async function signSessionToken(password: string, expSec: number): Promise<string> {
  const sig = await hmacSha256(password, `spx-site-auth-v1:${expSec}`);
  return `${expSec}.${bytesToHex(sig)}`;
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

export async function verifySessionCookie(request: Request, password: string): Promise<boolean> {
  const token = parseCookieHeader(request.headers.get('cookie'), AUTH_COOKIE_NAME);
  if (!token) return false;
  const dotIdx = token.indexOf('.');
  if (dotIdx <= 0) return false;
  const expRaw = token.slice(0, dotIdx);
  const sigHex = token.slice(dotIdx + 1);
  if (!/^\d+$/.test(expRaw)) return false;
  const expSec = Number(expRaw);
  if (!Number.isSafeInteger(expSec) || expSec <= Math.floor(Date.now() / 1000)) {
    return false;
  }
  const actualBytes = hexToBytes(sigHex);
  if (!actualBytes) return false;
  const expectedBytes = await hmacSha256(password, `spx-site-auth-v1:${expSec}`);
  return timingSafeEqual(actualBytes, expectedBytes);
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

function pruneExpiredRateLimits(nowMs: number): void {
  if (failedAttemptsByIp.size < 128) return;
  for (const [ip, entry] of failedAttemptsByIp.entries()) {
    if (entry.resetAtMs <= nowMs) {
      failedAttemptsByIp.delete(ip);
    }
  }
}

function isRateLimited(ip: string, nowMs: number): boolean {
  const entry = failedAttemptsByIp.get(ip);
  if (!entry) return false;
  if (entry.resetAtMs <= nowMs) {
    failedAttemptsByIp.delete(ip);
    return false;
  }
  return entry.count >= RATE_LIMIT_MAX_FAILURES;
}

function recordFailure(ip: string, nowMs: number): void {
  pruneExpiredRateLimits(nowMs);
  const entry = failedAttemptsByIp.get(ip);
  if (!entry || entry.resetAtMs <= nowMs) {
    failedAttemptsByIp.set(ip, { count: 1, resetAtMs: nowMs + RATE_LIMIT_WINDOW_MS });
  } else {
    entry.count += 1;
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

function renderPasswordGateHtml(): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Access Restricted</title>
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
      max-width: 360px;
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
    <h1 class="gate-title">访问受限</h1>
    <p class="gate-sub">请输入访问密码以继续</p>
    <form id="gateForm" class="gate-form" autocomplete="off">
      <input
        id="passwordInput"
        class="gate-input"
        type="password"
        name="password"
        placeholder="输入密码"
        autocomplete="current-password"
        autofocus
        required
      />
      <button id="submitBtn" class="gate-btn" type="submit">验证并进入</button>
      <p id="errorMsg" class="gate-error" role="alert"></p>
    </form>
  </main>
  <script>
    (function () {
      var form = document.getElementById('gateForm');
      var input = document.getElementById('passwordInput');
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
            body: JSON.stringify({ password: input.value })
          });
          if (res.ok) {
            window.location.reload();
            return;
          }
          var msg = '密码错误';
          try {
            var data = await res.json();
            if (data && data.error) msg = data.error;
          } catch (_) {}
          err.textContent = msg;
          input.select();
          input.focus();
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
  password?: string | null;
  failClosedIfUnset: boolean;
  recordVisit?: (request: Request, action: VisitAction) => void;
  fallbackIp?: string;
}

/**
 * Enforces whole-site password authentication on every HTTP/WebSocket request.
 * Returns `null` when the request is authorized to continue to application routing,
 * or a `Response` (login page, login/logout API result, or 401/429/503 rejection).
 */
export async function handleSiteAuthGate(
  request: Request,
  opts: SiteAuthGateOptions,
): Promise<Response | null> {
  const password = opts.password?.trim() ?? '';
  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();
  const secure = isHttpsRequest(request, url);

  if (!password) {
    if (opts.failClosedIfUnset) {
      return jsonNoStore({ ok: false, error: 'Site password is not configured' }, 503);
    }
    return null;
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    return jsonNoStore(
      { ok: true },
      200,
      { 'Set-Cookie': buildClearAuthCookie(secure) },
    );
  }

  if (method === 'POST' && pathname === '/api/auth/login') {
    opts.recordVisit?.(request, 'auth_password_attempt');
    const nowMs = Date.now();
    const { ip } = extractRequestVisitorInfo(request, opts.fallbackIp);

    if (isRateLimited(ip, nowMs)) {
      opts.recordVisit?.(request, 'auth_password_fail');
      return jsonNoStore({ ok: false, error: '尝试次数过多，请稍后再试' }, 429);
    }

    let submitted = '';
    try {
      const body = (await request.json()) as { password?: unknown } | null;
      if (body && typeof body.password === 'string') {
        submitted = body.password;
      }
    } catch {
      submitted = '';
    }

    if (submitted.length > 0 && (await verifyPassword(submitted, password))) {
      failedAttemptsByIp.delete(ip);
      opts.recordVisit?.(request, 'auth_password_success');
      const expSec = Math.floor(nowMs / 1000) + SESSION_TTL_SEC;
      const token = await signSessionToken(password, expSec);
      return jsonNoStore(
        { ok: true },
        200,
        { 'Set-Cookie': buildSetAuthCookie(token, secure) },
      );
    }

    recordFailure(ip, nowMs);
    opts.recordVisit?.(request, 'auth_password_fail');
    await new Promise((resolve) => setTimeout(resolve, 400));
    return jsonNoStore({ ok: false, error: '密码错误' }, 401);
  }

  if (await verifySessionCookie(request, password)) {
    return null;
  }

  if (method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
    opts.recordVisit?.(request, 'visit_site');
  }

  const accept = request.headers.get('accept') ?? '';
  const isHtmlNav =
    method === 'GET' &&
    !pathname.startsWith('/api/') &&
    !pathname.startsWith('/assets/') &&
    (pathname === '/' ||
      pathname === '/index.html' ||
      pathname === '/visits' ||
      pathname === '/visits/' ||
      accept.includes('text/html'));

  if (isHtmlNav) {
    return new Response(renderPasswordGateHtml(), {
      status: 401,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Robots-Tag': 'noindex, nofollow',
      },
    });
  }

  if (pathname.startsWith('/api/')) {
    return jsonNoStore(
      { ok: false, error: 'Unauthorized', code: 'SITE_AUTH_REQUIRED' },
      401,
      { 'X-Site-Auth-Required': '1' },
    );
  }

  return new Response('Unauthorized', {
    status: 401,
    headers: {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

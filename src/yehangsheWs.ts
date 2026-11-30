import type { TrackedSymbol, YehangsheStreamTokenResponse } from '../shared/types.ts';

export type YehangsheWsState = 'disconnected' | 'connecting' | 'connected' | 'error';

export interface YehangsheTick {
  symbol: TrackedSymbol;
  price: number;
  size: number;
  timeMs: number;
  channel: 'stock-trades' | 'index-price';
}

export interface YehangsheWsCallbacks {
  onStatus: (state: YehangsheWsState, detail: string) => void;
  onTick: (tick: YehangsheTick) => void;
}

const TICKER_TO_SYMBOL: Record<string, TrackedSymbol> = {
  SPX: 'US..SPX',
  SPY: 'US.SPY',
  QQQ: 'US.QQQ',
};

async function hashKeyScope(apiKey: string): Promise<string> {
  const input = `yhs-lease-v1:${apiKey}`;
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    try {
      const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
      const bytes = new Uint8Array(buf);
      let hex = '';
      for (let i = 0; i < 12 && i < bytes.length; i++) {
        hex += bytes[i]!.toString(16).padStart(2, '0');
      }
      if (hex.length === 24) return hex;
    } catch {
      // fall back to deterministic 64-bit FNV-1a
    }
  }
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
}

/**
 * Browser-direct WebSocket client for Yehangshe (Nightwatch) `/v1/stream`.
 * - Exchanges API Key -> short-lived 10m token via stateless `/api/yehangshe/stream-token` (0 credits).
 * - Connects directly via `Sec-WebSocket-Protocol: dataplus-v1, <token>` (`permessage-deflate` browser default).
 * - Subscribes to `stock-trades` (SPY, QQQ) and `index-price` (SPX).
 * - Replies to 25s JSON `{"type":"ping"}` with `{"type":"pong"}` immediately.
 * - Zero disk I/O inside message handler to prevent `4008` slow-consumer disconnects.
 */
export class YehangsheBrowserWsClient {
  private readonly callbacks: YehangsheWsCallbacks;
  private ws: WebSocket | null = null;
  private apiKey = '';
  private active = false;
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private connectSeq = 0;
  private connecting = false;
  private conflictRetries = 0;
  private readonly clientId: string;
  private readonly deviceLabel: string;
  private scopeHash = '';
  private scopeHashKey = '';
  private leaseCheckTimer: number | null = null;
  private preemptedBy: string | null = null;

  constructor(callbacks: YehangsheWsCallbacks) {
    this.callbacks = callbacks;
    const rand =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    this.clientId = rand.slice(0, 32);
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
    this.deviceLabel = /iPhone/i.test(ua)
      ? 'iPhone'
      : /iPad/i.test(ua)
        ? 'iPad'
        : /Android/i.test(ua)
          ? 'Android'
          : '桌面端';
  }

  isPreempted(): boolean {
    return this.preemptedBy !== null;
  }

  reclaim(apiKey: string): void {
    this.start(apiKey);
  }

  start(apiKey: string): void {
    const clean = apiKey.trim();
    if (!clean) {
      this.stop('未配置 API Key');
      return;
    }
    if (clean !== this.scopeHashKey) {
      this.scopeHash = '';
      this.scopeHashKey = '';
    }
    this.apiKey = clean;
    this.active = true;
    this.attempt = 0;
    this.conflictRetries = 0;
    this.preemptedBy = null;
    this.clearReconnect();
    this.clearLeaseCheck();
    void this.connectOnce(true);
  }

  stop(reason = '已断开'): void {
    const wasPreempted = this.preemptedBy !== null;
    this.active = false;
    this.connectSeq += 1;
    this.connecting = false;
    this.conflictRetries = 0;
    this.clearReconnect();
    this.clearLeaseCheck();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close(1000, 'switch');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    if (!wasPreempted) {
      this.releaseLease();
    }
    this.callbacks.onStatus('disconnected', reason);
  }

  reconnectIfNeeded(): void {
    if (!this.active || !this.apiKey || this.connecting) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.attempt = 0;
    this.conflictRetries = 0;
    this.clearReconnect();
    void this.connectOnce(true);
  }

  private async ensureScopeHash(): Promise<string> {
    if (!this.apiKey) return '';
    if (this.scopeHash && this.scopeHashKey === this.apiKey) {
      return this.scopeHash;
    }
    const key = this.apiKey;
    const h = await hashKeyScope(key);
    if (this.apiKey === key) {
      this.scopeHash = h;
      this.scopeHashKey = key;
    }
    return h;
  }

  private clearLeaseCheck(): void {
    if (this.leaseCheckTimer !== null) {
      window.clearInterval(this.leaseCheckTimer);
      this.leaseCheckTimer = null;
    }
  }

  private startLeaseCheck(): void {
    this.clearLeaseCheck();
    this.leaseCheckTimer = window.setInterval(() => {
      if (!this.active || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      void (async () => {
        try {
          const scopeHash = await this.ensureScopeHash();
          const res = await fetch('/api/yehangshe/ws-lease', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId: this.clientId, action: 'check', scopeHash }),
          });
          if (!res.ok || !this.active) return;
          const data = (await res.json()) as {
            ownerClientId?: string | null;
            label?: string | null;
          };
          if (data.ownerClientId && data.ownerClientId !== this.clientId) {
            this.preemptedBy = data.label || '其他设备';
            this.stop(`已被${this.preemptedBy}接管`);
          }
        } catch {
          // ignore transient check failures
        }
      })();
    }, 4000);
  }

  private async claimLease(): Promise<void> {
    try {
      const scopeHash = await this.ensureScopeHash();
      await fetch('/api/yehangshe/ws-lease', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: this.clientId,
          action: 'claim',
          label: this.deviceLabel,
          scopeHash,
        }),
      });
    } catch {
      // non-fatal if offline or local dev
    }
  }

  private releaseLease(): void {
    try {
      void fetch('/api/yehangshe/ws-lease', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: this.clientId,
          action: 'release',
          ...(this.scopeHash ? { scopeHash: this.scopeHash } : {}),
        }),
        keepalive: true,
      }).catch(() => {});
    } catch {
      // ignore
    }
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(baseMs?: number): void {
    if (!this.active) return;
    this.clearReconnect();
    this.attempt += 1;
    const delay =
      baseMs ?? Math.min(30_000, 2000 * Math.pow(2, Math.min(this.attempt - 1, 4))) +
      Math.round(Math.random() * 800);
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.active) void this.connectOnce(false);
    }, delay);
  }

  private async connectOnce(shouldClaimLease = false): Promise<void> {
    if (!this.active || !this.apiKey) return;
    const seq = ++this.connectSeq;
    this.connecting = true;
    this.clearLeaseCheck();
    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.onerror = null;
        this.ws.onmessage = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.callbacks.onStatus('connecting', '换取 WS 凭据...');

    let tokenInfo: YehangsheStreamTokenResponse;
    try {
      await this.ensureScopeHash();
      if (seq !== this.connectSeq || !this.active) {
        return;
      }
      if (shouldClaimLease) {
        await this.claimLease();
        if (seq !== this.connectSeq || !this.active) {
          return;
        }
      }
      const res = await fetch('/api/yehangshe/stream-token', {
        method: 'POST',
        headers: { 'X-Yehangshe-Api-Key': this.apiKey },
      });
      if (seq !== this.connectSeq || !this.active) {
        return;
      }
      const data = (await res.json()) as Partial<YehangsheStreamTokenResponse> & {
        ok?: boolean;
        error?: string;
      };
      if (!res.ok || !data.token || !data.url) {
        const msg = data.error ?? `HTTP ${res.status}`;
        this.callbacks.onStatus('error', msg);
        if (res.status === 401 || res.status === 402 || res.status === 403) {
          this.active = false;
          return;
        }
        this.scheduleReconnect();
        return;
      }
      tokenInfo = {
        token: data.token,
        expiresAt: data.expiresAt ?? '',
        url: data.url,
        flowUrl: data.flowUrl,
      };
    } catch (err) {
      if (seq !== this.connectSeq || !this.active) {
        return;
      }
      this.callbacks.onStatus('error', err instanceof Error ? err.message : 'Token 请求失败');
      this.scheduleReconnect();
      return;
    } finally {
      if (seq === this.connectSeq) {
        this.connecting = false;
      }
    }

    if (seq !== this.connectSeq || !this.active) return;
    const leftoverWs = this.ws as WebSocket | null;
    if (leftoverWs) {
      try {
        leftoverWs.onclose = null;
        leftoverWs.onerror = null;
        leftoverWs.onmessage = null;
        leftoverWs.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.callbacks.onStatus('connecting', '连接夜航社 WS...');

    try {
      const ws = new WebSocket(tokenInfo.url, ['dataplus-v1', tokenInfo.token]);
      this.ws = ws;

      ws.onopen = () => {
        // Wait for `hello` frame before sending subscribe
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws) return;
        if (typeof ev.data !== 'string') return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = msg.type;
        if (type === 'ping') {
          try {
            ws.send('{"type":"pong"}');
          } catch {
            // ignore
          }
          return;
        }
        if (type === 'hello') {
          this.attempt = 0;
          this.conflictRetries = 0;
          this.preemptedBy = null;
          this.startLeaseCheck();
          this.callbacks.onStatus('connected', '夜航社 WS 实时 (SPX/SPY/QQQ)');
          try {
            ws.send(
              JSON.stringify({
                type: 'subscribe',
                id: 'yhs-eq',
                channel: 'stock-trades',
                tickers: ['SPY', 'QQQ'],
              }),
            );
            ws.send(
              JSON.stringify({
                type: 'subscribe',
                id: 'yhs-idx',
                channel: 'index-price',
                tickers: ['SPX'],
              }),
            );
          } catch {
            // ignore
          }
          return;
        }
        if (type === 'data') {
          const channel = msg.channel;
          const rows = Array.isArray(msg.rows) ? msg.rows : [];
          if (channel === 'stock-trades') {
            for (const row of rows) {
              const r = row as { ticker?: string; reported_at?: string; price_usd?: number; size?: number };
              const sym = r.ticker ? TICKER_TO_SYMBOL[r.ticker] : undefined;
              if (!sym || typeof r.price_usd !== 'number' || r.price_usd <= 0) continue;
              const timeMs = r.reported_at ? Date.parse(r.reported_at) : Date.now();
              this.callbacks.onTick({
                symbol: sym,
                price: r.price_usd,
                size: typeof r.size === 'number' && r.size > 0 ? r.size : 0,
                timeMs: Number.isFinite(timeMs) ? timeMs : Date.now(),
                channel: 'stock-trades',
              });
            }
          } else if (channel === 'index-price') {
            for (const row of rows) {
              const r = row as { ticker?: string; as_of?: string; index_points?: number };
              const sym = r.ticker ? TICKER_TO_SYMBOL[r.ticker] : undefined;
              if (!sym || typeof r.index_points !== 'number' || r.index_points <= 0) continue;
              const timeMs = r.as_of ? Date.parse(r.as_of) : Date.now();
              this.callbacks.onTick({
                symbol: sym,
                price: r.index_points,
                size: 0,
                timeMs: Number.isFinite(timeMs) ? timeMs : Date.now(),
                channel: 'index-price',
              });
            }
          }
        }
      };

      ws.onerror = () => {
        // onclose handles state transition & reconnect
      };

      ws.onclose = (ev) => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.clearLeaseCheck();
        if (!this.active) return;
        const code = ev.code;
        if (code === 4003) {
          this.active = false;
          this.callbacks.onStatus('error', 'API Key 权限不足或已失效 (4003)');
          return;
        }
        if (code === 4009) {
          this.active = false;
          this.callbacks.onStatus('error', 'WS 当日 20GB 出口额度已用尽 (4009)');
          return;
        }
        if (code === 4409) {
          if (this.conflictRetries < 4) {
            this.conflictRetries += 1;
            this.callbacks.onStatus('connecting', '等待旧设备释放连接，重试 (4409)...');
            this.scheduleReconnect(2500);
            return;
          }
          this.active = false;
          this.callbacks.onStatus('error', '同账户已有其他 WS 连接在线 (4409)');
          return;
        }
        if (code === 4001) {
          this.callbacks.onStatus('connecting', 'Token 过期，重新换发...');
          this.scheduleReconnect(1500);
          return;
        }
        this.callbacks.onStatus('connecting', `WS 断开 (${code})，重连中...`);
        this.scheduleReconnect();
      };
    } catch (err) {
      this.callbacks.onStatus('error', err instanceof Error ? err.message : 'WS 连接异常');
      this.scheduleReconnect();
    }
  }
}

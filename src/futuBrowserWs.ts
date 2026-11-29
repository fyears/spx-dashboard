import type { TrackedSymbol, WsConnectionState } from '../shared/types.ts';
import { getStoredFutuOAuthData } from './apiAuth.ts';

const WS_ENDPOINT = 'wss://webapi-quote.futunn.com/ws';
const FUTU_WS_SYMBOLS: TrackedSymbol[] = ['US..SPX', 'US.SPY', 'US..NDX', 'US.QQQ'];
const VALID_WS_SYMBOLS = new Set<TrackedSymbol>([
  'US..SPX',
  'US.ESmain',
  'US.SPY',
  'US..NDX',
  'US.NQmain',
  'US.QQQ',
]);

export interface FutuBrowserTick {
  symbol: TrackedSymbol;
  price: number;
  size: number;
  timeMs: number;
}

export interface FutuBrowserWsCallbacks {
  onStatus: (state: WsConnectionState, detail: string) => void;
  onTick: (tick: FutuBrowserTick) => void;
}

function isTrackedSymbol(sym: string): sym is TrackedSymbol {
  return VALID_WS_SYMBOLS.has(sym as TrackedSymbol);
}

function normalizeTimeMs(raw: unknown): number | null {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? n : n * 1000;
}

function pickBestLivePrice(payload: Record<string, unknown>): { price: number; timeMs: number } | null {
  let bestPrice = Number(payload.last_price ?? payload.price);
  let bestTime = normalizeTimeMs(payload.data_time_ms ?? payload.data_time) ?? Date.now();
  if (!Number.isFinite(bestPrice) || bestPrice <= 0) {
    bestPrice = 0;
    bestTime = 0;
  }

  for (const key of ['pre_market', 'after_market', 'overnight'] as const) {
    const ext = payload[key];
    if (!ext || typeof ext !== 'object') continue;
    const rec = ext as Record<string, unknown>;
    const p = Number(rec.price);
    const t = normalizeTimeMs(rec.data_time_ms ?? rec.data_time);
    if (Number.isFinite(p) && p > 0 && t !== null && t >= bestTime) {
      bestPrice = p;
      bestTime = t;
    }
  }

  if (bestPrice <= 0) return null;
  return { price: bestPrice, timeMs: bestTime > 0 ? bestTime : Date.now() };
}

/**
 * Browser-direct WebSocket push client for `wss://webapi-quote.futunn.com/ws`.
 * Used on stateless backends (Cloudflare Workers) where server-side WS cannot persist across requests.
 * Authenticates via JSON OAuth2 Bearer message using the browser's own `localStorage` token.
 */
export class FutuBrowserWsClient {
  private readonly callbacks: FutuBrowserWsCallbacks;
  private ws: WebSocket | null = null;
  private state: WsConnectionState = 'disconnected';
  private active = false;
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private lastCumulativeVolume = new Map<TrackedSymbol, number>();

  constructor(callbacks: FutuBrowserWsCallbacks) {
    this.callbacks = callbacks;
  }

  getState(): WsConnectionState {
    return this.state;
  }

  start(): void {
    if (this.active && (this.state === 'connected' || this.state === 'connecting' || this.state === 'authenticating')) {
      return;
    }
    this.active = true;
    this.attempt = 0;
    this.clearReconnect();
    void this.connectOnce();
  }

  stop(reason = '已断开'): void {
    this.active = false;
    this.clearReconnect();
    this.lastCumulativeVolume.clear();
    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close(1000, 'stop');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setState('disconnected', reason);
  }

  private setState(next: WsConnectionState, detail: string): void {
    this.state = next;
    this.callbacks.onStatus(next, detail);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (!this.active) return;
    this.clearReconnect();
    this.attempt += 1;
    const delayMs = Math.min(30_000, 1500 * Math.pow(1.8, Math.min(this.attempt - 1, 6)));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      if (this.active) void this.connectOnce();
    }, delayMs);
  }

  private async resolveAccessToken(forceRefresh = false): Promise<string | null> {
    let data = getStoredFutuOAuthData();
    if (!data) return null;
    const nearExpiry = data.expiresAtMs > 0 && Date.now() >= data.expiresAtMs - 60_000;
    if (forceRefresh || nearExpiry) {
      try {
        await fetch('/api/oauth/status');
        data = getStoredFutuOAuthData();
      } catch {
        // fall back to existing token if network blip
      }
    }
    return data?.accessToken ?? null;
  }

  private async connectOnce(forceRefresh = false): Promise<void> {
    if (!this.active) return;
    const token = await this.resolveAccessToken(forceRefresh);
    if (!token) {
      this.active = false;
      this.setState('disconnected', '未授权 Futu OAuth');
      return;
    }
    if (!this.active) return;

    if (this.ws) {
      try {
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.setState('connecting', '连接富途云端 WS...');

    try {
      const ws = new WebSocket(WS_ENDPOINT);
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws || !this.active) return;
        this.setState('authenticating', '富途 WS 鉴权中...');
        try {
          ws.send(
            JSON.stringify({
              action: 'auth',
              data: {
                auth_type: 'oauth2',
                authorization: `Bearer ${token}`,
              },
            }),
          );
        } catch {
          // onclose will handle reconnect
        }
      };

      ws.onmessage = (ev) => {
        if (this.ws !== ws || !this.active) return;
        this.handleMessage(ws, typeof ev.data === 'string' ? ev.data : String(ev.data));
      };

      ws.onerror = () => {
        if (this.ws !== ws || !this.active) return;
        this.setState('error', 'WS 连接异常');
      };

      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        if (!this.active) return;
        this.setState('disconnected', 'WS 重连中...');
        this.scheduleReconnect();
      };
    } catch (err) {
      this.setState('error', err instanceof Error ? err.message : String(err));
      this.scheduleReconnect();
    }
  }

  private handleMessage(ws: WebSocket, raw: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return;
    }

    const msgType = String(msg.type ?? msg.action ?? '').toUpperCase();
    const errCode =
      typeof msg.code === 'number'
        ? msg.code
        : typeof msg.ret_code === 'number'
          ? msg.ret_code
          : 0;
    const errText =
      typeof msg.message === 'string'
        ? msg.message
        : typeof msg.error === 'string'
          ? msg.error
          : typeof msg.ret_msg === 'string'
            ? msg.ret_msg
            : '';

    if (this.state === 'authenticating' && msgType !== 'QUOTE' && msgType !== 'MARKET_STATE') {
      const statusLower = String(msg.status ?? '').toLowerCase();
      const failed =
        errCode !== 0 ||
        msg.ok === false ||
        msg.success === false ||
        msgType === 'ERROR' ||
        statusLower === 'error' ||
        statusLower === 'failed';
      if (failed) {
        this.setState('error', `WS 鉴权失败: ${errText || errCode || statusLower}`);
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.attempt = 0;
      this.setState('connected', '富途云端 WS 实时');
      try {
        ws.send(
          JSON.stringify({
            id: `sub-quote-${Date.now()}`,
            action: 'subscribe',
            quote: FUTU_WS_SYMBOLS,
          }),
        );
      } catch {
        // ignore
      }
      return;
    }

    if (msgType === 'QUOTE') {
      const payload = ((msg.data && typeof msg.data === 'object' ? msg.data : msg) ??
        {}) as Record<string, unknown>;
      const sym = String(msg.symbol ?? payload.symbol ?? payload.code ?? '');
      if (!isTrackedSymbol(sym)) return;
      const best = pickBestLivePrice(payload);
      if (!best) return;

      let deltaVol = 0;
      const rawVol = Number(payload.volume);
      if (Number.isFinite(rawVol) && rawVol > 0) {
        const prevVol = this.lastCumulativeVolume.get(sym);
        if (prevVol !== undefined && rawVol > prevVol) {
          deltaVol = rawVol - prevVol;
        }
        this.lastCumulativeVolume.set(sym, rawVol);
      }

      this.callbacks.onTick({
        symbol: sym,
        price: best.price,
        size: deltaVol,
        timeMs: best.timeMs,
      });
    }
  }
}

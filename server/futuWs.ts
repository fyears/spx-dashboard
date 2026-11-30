import type {
  ExtendedSessionPrice,
  QuoteData,
  TrackedSymbol,
  WsConnectionState,
} from '../shared/types.ts';

const WS_ENDPOINT = 'wss://webapi-quote.futunn.com/ws';

const VALID_WS_SYMBOLS = new Set<TrackedSymbol>([
  'US..SPX',
  'US.ESmain',
  'US.SPY',
  'US..NDX',
  'US.NQmain',
  'US.QQQ',
]);

function isTrackedSymbol(sym: string): sym is TrackedSymbol {
  return VALID_WS_SYMBOLS.has(sym as TrackedSymbol);
}

export interface WsQuotePushCallbacks {
  onQuotePush: (
    symbol: TrackedSymbol,
    partial: Partial<QuoteData> & { lastPrice: number; dataTimeMs: number; pushTimestampMs: number },
  ) => void;
  onStatusChange: () => void;
  onConnected?: (connectionId: number, connectedAtMs: number) => void;
  onDisconnected?: (connectionId: number) => void;
}

function parseWsSessionPrice(
  raw: unknown,
  prevClose: number | undefined,
  regularClose: number | undefined,
): ExtendedSessionPrice | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const s = raw as Record<string, unknown>;
  const price = Number(s.price);
  if (!Number.isFinite(price) || price <= 0) return undefined;
  const rawTs = Number(s.data_time_ms ?? s.data_time ?? 0);
  const dataTimeMs =
    Number.isFinite(rawTs) && rawTs > 0 ? (rawTs > 1e11 ? rawTs : rawTs * 1000) : undefined;
  const base = regularClose && regularClose > 0 ? regularClose : prevClose ?? 0;
  const changeVal = base > 0 ? +(price - base).toFixed(4) : 0;
  const changeRate = base > 0 ? +((changeVal / base) * 100).toFixed(4) : 0;
  return {
    price,
    highPrice: Number.isFinite(Number(s.high_price)) ? Number(s.high_price) : price,
    lowPrice: Number.isFinite(Number(s.low_price)) ? Number(s.low_price) : price,
    volume: Number.isFinite(Number(s.volume)) ? Number(s.volume) : 0,
    changeVal,
    changeRate,
    dataTimeMs,
  };
}

/**
 * Pure WebSocket push client for `wss://webapi-quote.futunn.com/ws`.
 * Parses real-time regular + pre_market + after_market + overnight quote payloads with exact ms timestamps.
 */
export class FutuQuoteWsClient {
  private readonly symbols: TrackedSymbol[];
  private readonly getAccessToken: () => Promise<string | null>;
  private readonly callbacks: WsQuotePushCallbacks;
  private ws: WebSocket | null = null;
  private state: WsConnectionState = 'disconnected';
  private subscribed = new Set<TrackedSymbol>();
  private lastPushMs: number | null = null;
  private lastError: string | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private stopped = true;
  private lastPushBySymbol = new Map<TrackedSymbol, number>();
  private connectionId = 0;
  private activeConnNotified = false;

  constructor(
    symbols: TrackedSymbol[],
    getAccessToken: () => Promise<string | null>,
    callbacks: WsQuotePushCallbacks,
  ) {
    this.symbols = symbols;
    this.getAccessToken = getAccessToken;
    this.callbacks = callbacks;
  }

  getConnectionId(): number {
    return this.connectionId;
  }

  isSymbolSubscribed(symbol: TrackedSymbol): boolean {
    return this.state === 'connected' && this.subscribed.has(symbol);
  }

  getStatus(): {
    wsState: WsConnectionState;
    wsSubscribed: TrackedSymbol[];
    wsLastPushMs: number | null;
    wsError: string | null;
  } {
    return {
      wsState: this.state,
      wsSubscribed: Array.from(this.subscribed),
      wsLastPushMs: this.lastPushMs,
      wsError: this.lastError,
    };
  }

  hasFreshPush(symbol: TrackedSymbol, maxAgeMs = 15_000): boolean {
    if (this.state !== 'connected') return false;
    const last = this.lastPushBySymbol.get(symbol);
    return typeof last === 'number' && Date.now() - last <= maxAgeMs;
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.connect();
  }

  stop(): void {
    this.stopped = true;
    const wasNotified = this.activeConnNotified;
    this.activeConnNotified = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore close error
      }
      this.ws = null;
    }
    this.subscribed.clear();
    this.lastPushBySymbol.clear();
    this.setState('disconnected', null);
    if (wasNotified) {
      this.callbacks.onDisconnected?.(this.connectionId);
    }
  }

  private setState(next: WsConnectionState, error: string | null): void {
    this.state = next;
    this.lastError = error;
    this.callbacks.onStatusChange();
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    const delayMs = Math.min(30_000, 1500 * Math.pow(1.8, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, delayMs);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    const token = await this.getAccessToken();
    if (!token) {
      this.setState('disconnected', null);
      return;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.subscribed.clear();
    this.setState('connecting', null);

    try {
      const ws = new WebSocket(WS_ENDPOINT);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.reconnectAttempt = 0;
        this.setState('authenticating', null);
        ws.send(
          JSON.stringify({
            action: 'auth',
            data: {
              auth_type: 'oauth2',
              authorization: `Bearer ${token}`,
            },
          }),
        );
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws) return;
        this.handleMessage(ws, typeof ev.data === 'string' ? ev.data : String(ev.data));
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this.setState('error', 'WebSocket connection error');
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.subscribed.clear();
        const wasNotified = this.activeConnNotified;
        this.activeConnNotified = false;
        if (wasNotified) {
          this.callbacks.onDisconnected?.(this.connectionId);
        }
        if (!this.stopped) {
          this.setState('disconnected', this.lastError ?? 'Reconnecting...');
          this.scheduleReconnect();
        }
      });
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
      console.log('[futu-ws] Auth response:', raw.slice(0, 240));
      const statusLower = String(msg.status ?? '').toLowerCase();
      const failed =
        errCode !== 0 ||
        msg.ok === false ||
        msg.success === false ||
        msgType === 'ERROR' ||
        statusLower === 'error' ||
        statusLower === 'failed';
      if (failed) {
        this.setState('error', `WS auth failed: ${errText || errCode || statusLower}`);
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.connectionId += 1;
      this.activeConnNotified = true;
      this.setState('connected', null);
      console.log('[futu-ws] Authenticated, subscribing:', this.symbols.join(', '));
      ws.send(
        JSON.stringify({
          id: `sub-quote-${Date.now()}`,
          action: 'subscribe',
          quote: this.symbols,
        }),
      );
      this.callbacks.onConnected?.(this.connectionId, Date.now());
      return;
    }

    // Subscribe ack (ret_code === 0 with data.id starting with sub-quote)
    if (
      msgType === 'SUBSCRIBE' ||
      msgType === 'SUBSCRIBE_ACK' ||
      msg.action === 'subscribe' ||
      (msg.ret_code === 0 && msg.data && typeof (msg.data as Record<string, unknown>).id === 'string')
    ) {
      const skipped = Array.isArray(msg.skipped)
        ? new Set(
            (msg.skipped as Array<Record<string, unknown>>)
              .map((x) => String(x.code ?? ''))
              .filter(Boolean),
          )
        : new Set<string>();
      for (const s of this.symbols) {
        if (!skipped.has(s)) {
          this.subscribed.add(s);
        }
      }
      this.callbacks.onStatusChange();
      return;
    }

    if (msgType === 'QUOTE') {
      const payload = ((msg.data && typeof msg.data === 'object' ? msg.data : msg) ??
        {}) as Record<string, unknown>;
      const sym = String(msg.symbol ?? payload.symbol ?? payload.code ?? '');
      if (!isTrackedSymbol(sym)) return;
      const lastPrice = Number(payload.last_price ?? payload.price);
      if (!Number.isFinite(lastPrice) || lastPrice <= 0) return;

      const rawTime = Number(payload.data_time_ms ?? payload.data_time ?? Date.now());
      const dataTimeMs = rawTime > 1e11 ? rawTime : rawTime * 1000;
      const rawPush = Number(msg.timestamp ?? Date.now());
      const pushTimestampMs =
        Number.isFinite(rawPush) && rawPush > 0
          ? rawPush > 1e11
            ? rawPush
            : rawPush * 1000
          : Date.now();

      this.subscribed.add(sym);
      this.lastPushMs = Date.now();
      this.lastPushBySymbol.set(sym, this.lastPushMs);

      const numOrUndef = (v: unknown): number | undefined => {
        const n = Number(v);
        return v !== undefined && v !== null && Number.isFinite(n) ? n : undefined;
      };

      const prevClosePrice = numOrUndef(payload.prev_close_price);

      this.callbacks.onQuotePush(sym, {
        lastPrice,
        openPrice: numOrUndef(payload.open_price),
        highPrice: numOrUndef(payload.high_price),
        lowPrice: numOrUndef(payload.low_price),
        prevClosePrice,
        volume: numOrUndef(payload.volume),
        dataTimeMs,
        pushTimestampMs,
        preMarket: parseWsSessionPrice(payload.pre_market, prevClosePrice, lastPrice),
        afterMarket: parseWsSessionPrice(payload.after_market, prevClosePrice, lastPrice),
        overnight: parseWsSessionPrice(payload.overnight, prevClosePrice, lastPrice),
      });
    }
  }
}

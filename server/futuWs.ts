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

const TICKER_WS_SYMBOLS = new Set<TrackedSymbol>(['US.SPY', 'US.QQQ']);

function isTrackedSymbol(sym: string): sym is TrackedSymbol {
  return VALID_WS_SYMBOLS.has(sym as TrackedSymbol);
}

function normalizeWsTimeMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string') {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e11 ? asNum : asNum * 1000;
    }
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? n : n * 1000;
}

export interface WsQuotePushCallbacks {
  onQuotePush: (
    symbol: TrackedSymbol,
    partial: Partial<QuoteData> & { lastPrice: number; dataTimeMs: number; pushTimestampMs: number },
  ) => void;
  onTickerPush?: (
    symbol: TrackedSymbol,
    tick: { price: number; volume: number; timeMs: number; pushTimestampMs: number },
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
  private lastTickerPushBySymbol = new Map<TrackedSymbol, number>();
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

  hasFreshTickerPush(symbol: TrackedSymbol, maxAgeMs = 10_000): boolean {
    if (this.state !== 'connected') return false;
    const last = this.lastTickerPushBySymbol.get(symbol);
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
    this.lastTickerPushBySymbol.clear();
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
        this.lastPushBySymbol.clear();
        this.lastTickerPushBySymbol.clear();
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

    if (this.state === 'authenticating' && msgType !== 'QUOTE' && msgType !== 'TICKER' && msgType !== 'MARKET_STATE') {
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
      console.log('[futu-ws] Authenticated, subscribing quote:', this.symbols.join(', '));
      ws.send(
        JSON.stringify({
          id: `sub-quote-${Date.now()}`,
          action: 'subscribe',
          quote: this.symbols,
        }),
      );
      const tickerSymbols = this.symbols.filter((s) => TICKER_WS_SYMBOLS.has(s));
      if (tickerSymbols.length > 0) {
        console.log('[futu-ws] Subscribing ticker:', tickerSymbols.join(', '));
        ws.send(
          JSON.stringify({
            id: `sub-ticker-${Date.now()}`,
            action: 'subscribe',
            ticker: tickerSymbols,
          }),
        );
      }
      this.callbacks.onConnected?.(this.connectionId, Date.now());
      return;
    }

    // Subscribe ack (ret_code === 0 with data.id starting with sub-quote/sub-ticker)
    if (
      msgType === 'SUBSCRIBE' ||
      msgType === 'SUBSCRIBE_ACK' ||
      msg.action === 'subscribe' ||
      (msg.data && typeof (msg.data as Record<string, unknown>).id === 'string')
    ) {
      const dataObj = msg.data && typeof msg.data === 'object' ? (msg.data as Record<string, unknown>) : null;
      const reqId = typeof dataObj?.id === 'string' ? dataObj.id : typeof msg.id === 'string' ? msg.id : '';
      const skipped = Array.isArray(msg.skipped)
        ? new Set(
            (msg.skipped as Array<Record<string, unknown>>)
              .map((x) => String(x.code ?? x.symbol ?? ''))
              .filter(Boolean),
          )
        : new Set<string>();
      if (errCode !== 0 || skipped.size > 0) {
        console.warn('[futu-ws] Subscribe warning:', {
          id: reqId,
          errCode,
          errText,
          skipped: Array.from(skipped),
        });
      }
      if (!reqId.startsWith('sub-ticker') && errCode === 0) {
        for (const s of this.symbols) {
          if (!skipped.has(s)) {
            this.subscribed.add(s);
          }
        }
      }
      this.callbacks.onStatusChange();
      return;
    }

    const pushTimestampMs = normalizeWsTimeMs(msg.timestamp) ?? Date.now();

    if (msgType === 'TICKER') {
      const payload = ((msg.data && typeof msg.data === 'object' && !Array.isArray(msg.data)
        ? msg.data
        : msg) ?? {}) as Record<string, unknown>;
      const rawItems = Array.isArray(msg.data)
        ? msg.data
        : Array.isArray(payload.ticker_list)
          ? payload.ticker_list
          : Array.isArray(payload.tickers)
            ? payload.tickers
            : Array.isArray(msg.ticker_list)
              ? msg.ticker_list
              : [payload];
      const now = Date.now();
      for (const rawItem of rawItems) {
        if (!rawItem || typeof rawItem !== 'object') continue;
        const item = rawItem as Record<string, unknown>;
        const sym = String(item.code ?? item.symbol ?? msg.symbol ?? payload.symbol ?? payload.code ?? '');
        if (!isTrackedSymbol(sym)) continue;
        const price = Number(item.price ?? item.last_price);
        if (!Number.isFinite(price) || price <= 0) continue;
        const rawVol = Number(item.volume ?? item.size ?? 0);
        const volume = Number.isFinite(rawVol) && rawVol >= 0 ? rawVol : 0;
        const timeMs =
          normalizeWsTimeMs(item.time_ms ?? item.data_time_ms ?? item.timestamp ?? item.time) ??
          pushTimestampMs;

        this.subscribed.add(sym);
        this.lastPushMs = now;
        this.lastPushBySymbol.set(sym, now);
        this.lastTickerPushBySymbol.set(sym, now);
        this.callbacks.onTickerPush?.(sym, {
          price,
          volume,
          timeMs,
          pushTimestampMs,
        });
      }
      return;
    }

    if (msgType === 'QUOTE') {
      const payload = ((msg.data && typeof msg.data === 'object' ? msg.data : msg) ??
        {}) as Record<string, unknown>;
      const sym = String(msg.symbol ?? payload.symbol ?? payload.code ?? '');
      if (!isTrackedSymbol(sym)) return;

      const numOrUndef = (v: unknown): number | undefined => {
        const n = Number(v);
        return v !== undefined && v !== null && Number.isFinite(n) ? n : undefined;
      };

      const prevClosePrice = numOrUndef(payload.prev_close_price);
      const rawLastPrice = Number(payload.last_price ?? payload.price);
      const regLastPrice = Number.isFinite(rawLastPrice) && rawLastPrice > 0 ? rawLastPrice : undefined;
      const preMarket = parseWsSessionPrice(payload.pre_market, prevClosePrice, regLastPrice);
      const afterMarket = parseWsSessionPrice(payload.after_market, prevClosePrice, regLastPrice);
      const overnight = parseWsSessionPrice(payload.overnight, prevClosePrice, regLastPrice);

      const effectiveLastPrice =
        regLastPrice ?? overnight?.price ?? afterMarket?.price ?? preMarket?.price ?? 0;
      if (!Number.isFinite(effectiveLastPrice) || effectiveLastPrice <= 0) return;

      const dataTimeMs =
        normalizeWsTimeMs(payload.data_time_ms ?? payload.data_time) ??
        overnight?.dataTimeMs ??
        afterMarket?.dataTimeMs ??
        preMarket?.dataTimeMs ??
        pushTimestampMs;

      this.subscribed.add(sym);
      this.lastPushMs = Date.now();
      this.lastPushBySymbol.set(sym, this.lastPushMs);

      this.callbacks.onQuotePush(sym, {
        lastPrice: effectiveLastPrice,
        openPrice: numOrUndef(payload.open_price),
        highPrice: numOrUndef(payload.high_price),
        lowPrice: numOrUndef(payload.low_price),
        prevClosePrice,
        volume: numOrUndef(payload.volume),
        dataTimeMs,
        pushTimestampMs,
        preMarket,
        afterMarket,
        overnight,
      });
    }
  }
}

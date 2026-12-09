import type { ChartSymbol, MarketPhase, TrackedSymbol, WsConnectionState } from '../shared/types.ts';
import { isStockSymbol } from '../shared/types.ts';
import { isUsRegularTradingHour } from '../shared/wsBarAggregator.ts';

function getFutuWsEndpoint(): string {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/api/futu/ws`;
}
const FUTU_WS_SYMBOLS: TrackedSymbol[] = ['US..SPX', 'US.SPY', 'US..NDX', 'US.QQQ'];
const FUTU_TICKER_SYMBOLS: TrackedSymbol[] = ['US.SPY', 'US.QQQ'];
const VALID_WS_SYMBOLS = new Set<TrackedSymbol>([
  'US..SPX',
  'US.ESmain',
  'US.SPY',
  'US..NDX',
  'US.NQmain',
  'US.QQQ',
]);

export type FutuBrowserWsMode = 'full' | 'spx-volume-only';

export interface FutuBrowserTick {
  symbol: ChartSymbol;
  price: number;
  size: number;
  timeMs: number;
}

export interface FutuBrowserWsCallbacks {
  onStatus: (state: WsConnectionState, detail: string) => void;
  onTick: (tick: FutuBrowserTick) => void;
}

function isIndexSymbol(sym: ChartSymbol): boolean {
  return sym === 'US..SPX' || sym === 'US..NDX';
}

function normalizeTimeMs(raw: unknown): number | null {
  if (raw === undefined || raw === null || raw === '') return null;
  if (typeof raw === 'string') {
    const asNum = Number(raw);
    if (Number.isFinite(asNum) && asNum > 0) {
      return asNum > 1e11 ? asNum : asNum * 1000;
    }
    const parsed = Date.parse(raw.includes(' ') ? raw.replace(' ', 'T') : raw);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n > 1e11 ? n : n * 1000;
}

const etClockFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function formatEtDate(nowMs: number): string {
  const parts = etClockFmt.formatToParts(new Date(nowMs));
  let year = '';
  let month = '';
  let day = '';
  for (const p of parts) {
    if (p.type === 'year') year = p.value;
    if (p.type === 'month') month = p.value;
    if (p.type === 'day') day = p.value;
  }
  return `${year}-${month}-${day}`;
}

function inferMarketPhaseFromClock(nowMs: number): MarketPhase {
  const parts = etClockFmt.formatToParts(new Date(nowMs));
  let weekday = '';
  let hour = 0;
  let minute = 0;
  for (const p of parts) {
    if (p.type === 'weekday') weekday = p.value;
    if (p.type === 'hour') hour = Number(p.value) % 24;
    if (p.type === 'minute') minute = Number(p.value);
  }
  const mins = hour * 60 + minute;
  if (weekday === 'Sat') return 'CLOSED';
  if (weekday === 'Sun') return mins >= 20 * 60 ? 'OVERNIGHT' : 'CLOSED';
  if (mins >= 9 * 60 + 30 && mins < 16 * 60) return 'CASH';
  if (mins >= 4 * 60 && mins < 9 * 60 + 30) return 'PRE_MARKET';
  if (mins >= 16 * 60 && mins < 20 * 60) return 'AFTER_HOURS';
  if (mins < 4 * 60) return 'OVERNIGHT';
  // Mon-Thu >= 20:00 ET is overnight; Fri >= 20:00 ET is closed
  return weekday === 'Fri' ? 'CLOSED' : 'OVERNIGHT';
}

function readSessionCandidate(
  raw: unknown,
  pushTimeMs: number,
): { price: number; explicitTimeMs: number | null; timeMs: number; cumVol: number | null } | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const price = Number(rec.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const explicitTimeMs = normalizeTimeMs(rec.data_time_ms ?? rec.data_time);
  const rawVol = rec.volume !== undefined && rec.volume !== null && rec.volume !== '' ? Number(rec.volume) : NaN;
  return {
    price,
    explicitTimeMs,
    timeMs: explicitTimeMs ?? pushTimeMs,
    cumVol: Number.isFinite(rawVol) && rawVol >= 0 ? rawVol : null,
  };
}

function pickBestLivePrice(
  payload: Record<string, unknown>,
  phase: MarketPhase,
  pushTimeMs: number,
): { price: number; timeMs: number; cumVol: number | null; sessionKey: string } | null {
  const pre = readSessionCandidate(payload.pre_market, pushTimeMs);
  const after = readSessionCandidate(payload.after_market, pushTimeMs);
  const overnight = readSessionCandidate(payload.overnight, pushTimeMs);

  if (phase === 'OVERNIGHT' && overnight) {
    return { price: overnight.price, timeMs: overnight.timeMs, cumVol: overnight.cumVol, sessionKey: 'OVERNIGHT' };
  }
  if (phase === 'PRE_MARKET' && pre) {
    return { price: pre.price, timeMs: pre.timeMs, cumVol: pre.cumVol, sessionKey: 'PRE_MARKET' };
  }
  if (phase === 'AFTER_HOURS' && after) {
    return { price: after.price, timeMs: after.timeMs, cumVol: after.cumVol, sessionKey: 'AFTER_HOURS' };
  }

  const regPrice = Number(payload.last_price ?? payload.price);
  const regExplicitTime = normalizeTimeMs(payload.data_time_ms ?? payload.data_time);
  const regTimeMs = regExplicitTime ?? pushTimeMs;
  const regRawVol =
    payload.volume !== undefined && payload.volume !== null && payload.volume !== ''
      ? Number(payload.volume)
      : NaN;
  const regVol = Number.isFinite(regRawVol) && regRawVol >= 0 ? regRawVol : null;

  let best: { price: number; timeMs: number; cumVol: number | null; sessionKey: string } | null =
    Number.isFinite(regPrice) && regPrice > 0
      ? { price: regPrice, timeMs: regTimeMs, cumVol: regVol, sessionKey: 'CASH' }
      : null;

  for (const [sessionKey, cand] of [
    ['PRE_MARKET', pre],
    ['AFTER_HOURS', after],
    ['OVERNIGHT', overnight],
  ] as const) {
    if (!cand) continue;
    if (!best || (cand.explicitTimeMs !== null && cand.explicitTimeMs > best.timeMs)) {
      best = {
        price: cand.price,
        timeMs: cand.timeMs,
        cumVol: cand.cumVol,
        sessionKey,
      };
    }
  }

  return best;
}

/**
 * Browser WebSocket client connecting exclusively to the same-origin backend proxy (`/api/futu/ws`).
 * All OAuth token storage, refresh, and upstream `auth` handshakes happen strictly on the backend.
 */
export class FutuBrowserWsClient {
  private readonly callbacks: FutuBrowserWsCallbacks;
  private ws: WebSocket | null = null;
  private state: WsConnectionState = 'disconnected';
  private active = false;
  private reconnectTimer: number | null = null;
  private attempt = 0;
  private connectSeq = 0;
  private connecting = false;
  private pendingForceRefresh = false;
  private tickCount = 0;
  private lastCumulativeVolume = new Map<string, number>();
  private lastTickerPushBySymbol = new Map<ChartSymbol, number>();
  private tickerActive = false;
  private marketPhase: MarketPhase = 'CLOSED';
  private extraSymbol: ChartSymbol | null = null;
  private mode: FutuBrowserWsMode = 'full';

  constructor(callbacks: FutuBrowserWsCallbacks) {
    this.callbacks = callbacks;
  }

  setMode(next: FutuBrowserWsMode): void {
    if (this.mode === next) return;
    const wasActive = this.active;
    this.mode = next;
    if (wasActive) {
      this.stop('切换富途 WS 订阅模式');
      this.start();
    }
  }

  private isAcceptedSymbol(sym: string): sym is ChartSymbol {
    if (this.mode === 'spx-volume-only') {
      return sym === 'US..SPX';
    }
    return VALID_WS_SYMBOLS.has(sym as TrackedSymbol) || (this.extraSymbol !== null && sym === this.extraSymbol);
  }

  setExtraSymbol(sym: ChartSymbol | null): void {
    const next = sym && isStockSymbol(sym) ? sym : null;
    if (next === this.extraSymbol) return;
    const prev = this.extraSymbol;
    this.extraSymbol = next;
    if (this.mode === 'full' && this.state === 'connected' && this.ws && this.ws.readyState === WebSocket.OPEN) {
      try {
        if (prev) {
          this.ws.send(
            JSON.stringify({
              id: `unsub-stock-${Date.now()}`,
              action: 'unsubscribe',
              quote: [prev],
              ticker: [prev],
            }),
          );
        }
        if (next) {
          this.ws.send(
            JSON.stringify({
              id: `sub-stock-quote-${Date.now()}`,
              action: 'subscribe',
              quote: [next],
            }),
          );
          this.ws.send(
            JSON.stringify({
              id: `sub-stock-ticker-${Date.now()}`,
              action: 'subscribe',
              ticker: [next],
            }),
          );
        }
      } catch {
        // ignore
      }
    }
  }

  setMarketPhase(phase: MarketPhase): void {
    this.marketPhase = phase;
  }

  getState(): WsConnectionState {
    return this.state;
  }

  getTickCount(): number {
    return this.tickCount;
  }

  start(): void {
    if (
      this.active &&
      (this.connecting ||
        this.state === 'connected' ||
        this.state === 'connecting' ||
        this.state === 'authenticating')
    ) {
      return;
    }
    this.active = true;
    this.attempt = 0;
    this.clearReconnect();
    void this.connectOnce();
  }

  stop(reason = '已断开'): void {
    this.active = false;
    this.connectSeq += 1;
    this.connecting = false;
    this.pendingForceRefresh = false;
    this.tickCount = 0;
    this.clearReconnect();
    this.lastCumulativeVolume.clear();
    this.lastTickerPushBySymbol.clear();
    this.tickerActive = false;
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

  reconnectIfNeeded(): void {
    if (!this.active || this.connecting) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }
    this.attempt = 0;
    this.clearReconnect();
    void this.connectOnce();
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

  private scheduleReconnect(forceRefresh = false): void {
    if (!this.active) return;
    if (forceRefresh) this.pendingForceRefresh = true;
    this.clearReconnect();
    this.attempt += 1;
    const delayMs = Math.min(30_000, 1500 * Math.pow(1.8, Math.min(this.attempt - 1, 6)));
    this.reconnectTimer = window.setTimeout(() => {
      this.reconnectTimer = null;
      const force = this.pendingForceRefresh;
      this.pendingForceRefresh = false;
      if (this.active) void this.connectOnce(force);
    }, delayMs);
  }

  private async connectOnce(forceRefresh = false): Promise<void> {
    if (!this.active) return;
    const seq = ++this.connectSeq;
    this.connecting = true;
    try {
      if (forceRefresh) {
        await fetch('/api/oauth/status').catch(() => undefined);
      }
    } finally {
      if (seq === this.connectSeq) {
        this.connecting = false;
      }
    }
    if (seq !== this.connectSeq || !this.active) return;

    if (this.ws) {
      try {
        this.ws.onopen = null;
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }

    this.setState('connecting', '连接后端富途 WS 代理...');

    try {
      const ws = new WebSocket(getFutuWsEndpoint());
      this.ws = ws;

      ws.onopen = () => {
        if (this.ws !== ws || !this.active) return;
        // Backend `/api/futu/ws` proxy performs OAuth2 authentication upstream; wait for auth ack.
        this.setState('authenticating', '等待服务端富途 WS 鉴权...');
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
        this.lastTickerPushBySymbol.clear();
        this.tickerActive = false;
        this.tickCount = 0;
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

    if (this.state === 'authenticating' && msgType !== 'QUOTE' && msgType !== 'TICKER' && msgType !== 'MARKET_STATE') {
      const statusLower = String(msg.status ?? '').toLowerCase();
      const failed =
        errCode !== 0 ||
        msg.ok === false ||
        msg.success === false ||
        msgType === 'ERROR' ||
        statusLower === 'error' ||
        statusLower === 'failed';
      if (failed) {
        this.pendingForceRefresh = true;
        this.setState('error', `WS 鉴权失败: ${errText || errCode || statusLower}`);
        try {
          ws.close();
        } catch {
          // ignore
        }
        return;
      }
      this.attempt = 0;
      this.tickerActive = false;
      this.tickCount = 0;
      this.setState('connected', this.mode === 'spx-volume-only' ? '富途云端 WS (SPX 成交量)' : '富途云端 WS 实时');
      try {
        if (this.mode === 'spx-volume-only') {
          ws.send(
            JSON.stringify({
              id: `sub-quote-${Date.now()}`,
              action: 'subscribe',
              quote: ['US..SPX'],
            }),
          );
        } else {
          const quoteSyms: ChartSymbol[] = this.extraSymbol
            ? [...FUTU_WS_SYMBOLS, this.extraSymbol]
            : FUTU_WS_SYMBOLS;
          const tickerSyms: ChartSymbol[] = this.extraSymbol
            ? [...FUTU_TICKER_SYMBOLS, this.extraSymbol]
            : FUTU_TICKER_SYMBOLS;
          ws.send(
            JSON.stringify({
              id: `sub-quote-${Date.now()}`,
              action: 'subscribe',
              quote: quoteSyms,
            }),
          );
          ws.send(
            JSON.stringify({
              id: `sub-ticker-${Date.now()}`,
              action: 'subscribe',
              ticker: tickerSyms,
            }),
          );
        }
      } catch {
        // ignore
      }
      return;
    }

    if (
      msgType === 'SUBSCRIBE' ||
      msgType === 'SUBSCRIBE_ACK' ||
      msg.action === 'subscribe' ||
      (msg.data && typeof (msg.data as Record<string, unknown>).id === 'string')
    ) {
      const dataObj = msg.data && typeof msg.data === 'object' ? (msg.data as Record<string, unknown>) : null;
      const reqId = typeof dataObj?.id === 'string' ? dataObj.id : typeof msg.id === 'string' ? msg.id : '';
      const skippedList = Array.isArray(msg.skipped)
        ? (msg.skipped as Array<Record<string, unknown>>)
            .map((x) => String(x.code ?? x.symbol ?? ''))
            .filter(Boolean)
        : [];
      if (errCode !== 0 || skippedList.length > 0) {
        console.warn('[futu-browser-ws] Subscribe warning:', {
          id: reqId,
          errCode,
          errText,
          skipped: skippedList,
        });
      }
      if (!reqId.startsWith('sub-ticker') && skippedList.length > 0) {
        this.setState('connected', `富途云端 WS 实时 (跳过: ${skippedList.join(', ')})`);
      }
      return;
    }

    if (msgType === 'TICKER') {
      const pushTimeMs = normalizeTimeMs(msg.timestamp) ?? Date.now();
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
        if (!this.isAcceptedSymbol(sym)) continue;
        const price = Number(item.price ?? item.last_price);
        if (!Number.isFinite(price) || price <= 0) continue;
        const rawVol = Number(item.volume ?? item.size ?? 0);
        const size = Number.isFinite(rawVol) && rawVol >= 0 ? rawVol : 0;
        const timeMs =
          normalizeTimeMs(item.time_ms ?? item.data_time_ms ?? item.timestamp ?? item.time) ??
          pushTimeMs;
        if (isIndexSymbol(sym) && !isUsRegularTradingHour(Math.floor(timeMs / 1000))) {
          continue;
        }
        this.lastTickerPushBySymbol.set(sym, now);
        this.tickCount += 1;
        if (!this.tickerActive) {
          this.tickerActive = true;
          this.setState('connected', '富途云端 WS 实时 (逐笔)');
        }
        this.callbacks.onTick({
          symbol: sym,
          price,
          size,
          timeMs,
        });
      }
      return;
    }

    if (msgType === 'QUOTE') {
      const payload = ((msg.data && typeof msg.data === 'object' ? msg.data : msg) ??
        {}) as Record<string, unknown>;
      const sym = String(msg.symbol ?? payload.symbol ?? payload.code ?? '');
      if (!this.isAcceptedSymbol(sym)) return;
      const pushTimeMs = normalizeTimeMs(msg.timestamp) ?? Date.now();
      const effectivePhase =
        this.marketPhase && this.marketPhase !== 'CLOSED'
          ? this.marketPhase
          : inferMarketPhaseFromClock(pushTimeMs);
      const best = pickBestLivePrice(payload, effectivePhase, pushTimeMs);
      if (!best) return;
      if (isIndexSymbol(sym) && !isUsRegularTradingHour(Math.floor(best.timeMs / 1000))) {
        return;
      }

      const lastTickerAt = this.lastTickerPushBySymbol.get(sym);
      const hasFreshTicker = typeof lastTickerAt === 'number' && Date.now() - lastTickerAt <= 10_000;

      let deltaVol = 0;
      if (best.cumVol !== null) {
        const volKey = `${sym}|${best.sessionKey}|${formatEtDate(best.timeMs)}`;
        const prevVol = this.lastCumulativeVolume.get(volKey);
        if (prevVol === undefined) {
          this.lastCumulativeVolume.set(volKey, best.cumVol);
        } else if (best.cumVol > prevVol) {
          if (!hasFreshTicker) {
            deltaVol = best.cumVol - prevVol;
          }
          this.lastCumulativeVolume.set(volKey, best.cumVol);
        }
      }

      this.tickCount += 1;
      if (this.tickCount === 1) {
        this.setState(
          'connected',
          this.mode === 'spx-volume-only'
            ? '富途云端 WS (SPX 成交量)'
            : this.tickerActive
              ? '富途云端 WS 实时 (逐笔)'
              : '富途云端 WS 实时 (已收流)',
        );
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

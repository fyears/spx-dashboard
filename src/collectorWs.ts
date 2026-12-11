import type { FlowPulseResult } from '../shared/flowPulse/index.ts';
import type { HiroSeriesPoint } from '../shared/hiroMath.ts';
import type { SkewbotComputedFrame } from '../shared/skewbotMath.ts';
import type {
  AtmStraddlePoint,
  ChartSymbol,
  CollectorStatusResponse,
  HeatmapBucketRecord,
  OpeningDealerGexRecord,
} from '../shared/types.ts';

export type CollectorChannel =
  | 'ticks'
  | 'skewbot'
  | 'flow'
  | 'hiro'
  | 'heatmap'
  | 'straddle'
  | 'status';

export interface CollectorTickMsg {
  type: 'tick';
  symbol: ChartSymbol;
  ticker: string;
  source?: 'yehangshe' | 'futu';
  price: number;
  size: number;
  timeMs: number;
  recvTimeMs: number;
}

export interface CollectorSkewbotMsg {
  type: 'skewbot';
  sessionDate: string;
  frontExpiry: string;
  frame: SkewbotComputedFrame;
  eventTsMs: number;
  recvTsMs: number;
}

export interface CollectorFlowPulseMsg {
  type: 'flow_pulse';
  result: FlowPulseResult;
  eventTsMs: number;
  recvTsMs: number;
}

export interface CollectorHeatmapMsg {
  type: 'heatmap';
  ticker: string;
  bucketTimeSec: number;
  buckets?: HeatmapBucketRecord[];
  eventTsMs: number;
  recvTsMs: number;
}

export interface CollectorOpeningGexMsg {
  type: 'opening_gex';
  record: OpeningDealerGexRecord;
  recvTsMs: number;
}

export interface CollectorStraddleMsg {
  type: 'straddle';
  points: AtmStraddlePoint[];
  eventTsMs: number;
  recvTsMs: number;
}

export interface CollectorHiroMsg {
  type: 'hiro';
  ticker: string;
  sessionDate: string;
  point: HiroSeriesPoint;
  eventTsMs: number;
  recvTsMs: number;
}

export interface CollectorStatusMsg {
  type: 'collector_status';
  status: CollectorStatusResponse;
}

export type CollectorWsConnectionState = 'connecting' | 'connected' | 'disconnected';

export interface CollectorWsCallbacks {
  onTick?: (msg: CollectorTickMsg) => void;
  onSkewbot?: (msg: CollectorSkewbotMsg) => void;
  onFlowPulse?: (msg: CollectorFlowPulseMsg) => void;
  onHiro?: (msg: CollectorHiroMsg) => void;
  onHeatmap?: (msg: CollectorHeatmapMsg) => void;
  onOpeningGex?: (msg: CollectorOpeningGexMsg) => void;
  onStraddle?: (msg: CollectorStraddleMsg) => void;
  onStatus?: (status: CollectorStatusResponse) => void;
  onConnectionChange?: (state: CollectorWsConnectionState) => void;
}

/**
 * Browser WebSocket client connecting to same-origin `/api/ws/live` (Cloudflare Durable Object Hibernation WS).
 * Plain `'ping'` frames are answered with `'pong'` at zero DO compute cost.
 */
export class CollectorWsClient {
  private readonly channels: CollectorChannel[];
  private readonly callbacks: CollectorWsCallbacks;
  private ws: WebSocket | null = null;
  private stopped = true;
  private attempt = 0;
  private reconnectTimer: number | null = null;
  private pingTimer: number | null = null;
  private lastRxAtMs = 0;
  private state: CollectorWsConnectionState = 'disconnected';

  constructor(channels: CollectorChannel[], callbacks: CollectorWsCallbacks) {
    this.channels = channels;
    this.callbacks = callbacks;
  }

  getState(): CollectorWsConnectionState {
    return this.state;
  }

  start(): void {
    this.stopped = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.clearTimers();
    if (this.ws) {
      try {
        this.ws.close(1000, 'Client stop');
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setState('disconnected');
  }

  reconnectIfNeeded(): void {
    if (this.stopped) return;
    if (
      !this.ws ||
      this.ws.readyState === WebSocket.CLOSED ||
      this.ws.readyState === WebSocket.CLOSING
    ) {
      this.connect();
      return;
    }
    if (this.ws.readyState === WebSocket.OPEN && Date.now() - this.lastRxAtMs > 55_000) {
      const stale = this.ws;
      this.ws = null;
      this.clearTimers();
      this.setState('disconnected');
      try {
        stale.close(4000, 'Stale wake reconnect');
      } catch {
        // ignore
      }
      this.connect();
    }
  }

  private setState(next: CollectorWsConnectionState): void {
    if (this.state === next) return;
    this.state = next;
    this.callbacks.onConnectionChange?.(next);
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      window.clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.pingTimer !== null) {
      window.clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    if (this.reconnectTimer !== null) window.clearTimeout(this.reconnectTimer);
    const delayMs = Math.min(20_000, 1500 * Math.pow(1.6, this.attempt));
    this.attempt += 1;
    this.reconnectTimer = window.setTimeout(() => {
      if (!this.stopped) this.connect();
    }, delayMs);
  }

  private connect(): void {
    if (this.stopped) return;
    this.clearTimers();
    this.setState('connecting');

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const qs = encodeURIComponent(this.channels.join(','));
    const url = `${proto}//${window.location.host}/api/ws/live?channels=${qs}`;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.addEventListener('open', () => {
        if (this.ws !== ws) return;
        this.attempt = 0;
        this.lastRxAtMs = Date.now();
        this.setState('connected');
        this.pingTimer = window.setInterval(() => {
          if (this.ws === ws && ws.readyState === WebSocket.OPEN) {
            if (Date.now() - this.lastRxAtMs > 65_000) {
              this.ws = null;
              this.clearTimers();
              this.setState('disconnected');
              try {
                ws.close(4000, 'Heartbeat timeout');
              } catch {
                // ignore
              }
              this.scheduleReconnect();
              return;
            }
            try {
              ws.send('ping');
            } catch {
              // ignore
            }
          }
        }, 25_000);
      });

      ws.addEventListener('message', (ev) => {
        if (this.ws !== ws || typeof ev.data !== 'string') return;
        this.lastRxAtMs = Date.now();
        if (ev.data === 'pong') return;
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(ev.data) as Record<string, unknown>;
        } catch {
          return;
        }
        const type = parsed.type;
        if (type === 'tick') {
          this.callbacks.onTick?.(parsed as unknown as CollectorTickMsg);
        } else if (type === 'skewbot') {
          this.callbacks.onSkewbot?.(parsed as unknown as CollectorSkewbotMsg);
        } else if (type === 'flow_pulse') {
          this.callbacks.onFlowPulse?.(parsed as unknown as CollectorFlowPulseMsg);
        } else if (type === 'hiro') {
          this.callbacks.onHiro?.(parsed as unknown as CollectorHiroMsg);
        } else if (type === 'heatmap') {
          this.callbacks.onHeatmap?.(parsed as unknown as CollectorHeatmapMsg);
        } else if (type === 'opening_gex') {
          this.callbacks.onOpeningGex?.(parsed as unknown as CollectorOpeningGexMsg);
        } else if (type === 'straddle') {
          this.callbacks.onStraddle?.(parsed as unknown as CollectorStraddleMsg);
        } else if (type === 'collector_status' && parsed.status) {
          this.callbacks.onStatus?.(parsed.status as CollectorStatusResponse);
        }
      });

      ws.addEventListener('close', () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.clearTimers();
        this.setState('disconnected');
        this.scheduleReconnect();
      });

      ws.addEventListener('error', () => {
        if (this.ws !== ws) return;
        this.setState('disconnected');
      });
    } catch {
      this.ws = null;
      this.setState('disconnected');
      this.scheduleReconnect();
    }
  }
}

import type {
  CandleBar,
  ChartSymbol,
  GammaRegime,
  HeatmapTicker,
  OpeningDealerGexRecord,
  TrackedSymbol,
  YehangsheQuotaInfo,
  YehangsheStreamTokenResponse,
} from '../shared/types.ts';
import { isStockSymbol, normalizeStockTicker } from '../shared/types.ts';

const API_BASE = 'https://api.yehangshe.com';

const SYMBOL_TO_TICKER: Partial<Record<TrackedSymbol, 'SPX' | 'SPY' | 'QQQ'>> = {
  'US..SPX': 'SPX',
  'US.SPY': 'SPY',
  'US.QQQ': 'QQQ',
};

const etDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

const etPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

const etTimeFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

export function formatEtTimeHms(ms: number): string {
  const s = etTimeFmt.format(new Date(ms));
  return s.startsWith('24:') ? `00:${s.slice(3)}` : s;
}

export function classifyGammaRegime(totalGexUsd: number | null | undefined): GammaRegime {
  if (typeof totalGexUsd !== 'number' || !Number.isFinite(totalGexUsd) || totalGexUsd === 0) {
    return 'UNKNOWN';
  }
  return totalGexUsd > 0 ? 'POS_GAMMA' : 'NEG_GAMMA';
}

export function isYehangsheSupportedSymbol(sym: string): boolean {
  return sym === 'US..SPX' || sym === 'US.SPY' || sym === 'US.QQQ' || isStockSymbol(sym);
}

export function coerceYehangsheSymbol(sym: TrackedSymbol): TrackedSymbol;
export function coerceYehangsheSymbol(sym: ChartSymbol): ChartSymbol;
export function coerceYehangsheSymbol(sym: ChartSymbol): ChartSymbol {
  if (isYehangsheSupportedSymbol(sym)) return sym;
  if (sym === 'US..NDX' || sym === 'US.NQmain') return 'US.QQQ';
  return 'US..SPX';
}

export function toYehangsheTicker(sym: ChartSymbol | string): string {
  const direct = SYMBOL_TO_TICKER[sym as TrackedSymbol];
  if (direct) return direct;
  if (isStockSymbol(sym)) {
    const bare = normalizeStockTicker(sym);
    if (bare) return bare;
  }
  throw new YehangsheApiError(`Yehangshe does not support symbol ${sym}`, 400, 'UNSUPPORTED_SYMBOL');
}

/**
 * Converts a US Eastern date string (YYYY-MM-DD) to exact US Eastern midnight (00:00:00 ET) UTC epoch seconds.
 * Matches Futu's `ktype=2` daily bar timestamp convention so SQLite `(symbol, ktype, time_sec)` deduplicates seamlessly!
 */
export function etDateToMidnightEpochSec(dateStr: string): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return 0;
  // Probe 05:00 UTC (EST midnight) vs 04:00 UTC (EDT midnight)
  for (const utcHour of [4, 5]) {
    const ms = Date.UTC(y, m - 1, d, utcHour, 0, 0);
    const parts = etPartsFmt.formatToParts(new Date(ms));
    const py = Number(parts.find((p) => p.type === 'year')?.value);
    const pm = Number(parts.find((p) => p.type === 'month')?.value);
    const pd = Number(parts.find((p) => p.type === 'day')?.value);
    const ph = Number(parts.find((p) => p.type === 'hour')?.value) % 24;
    if (py === y && pm === m && pd === d && ph === 0) {
      return Math.floor(ms / 1000);
    }
  }
  return Math.floor(Date.UTC(y, m - 1, d, 5, 0, 0) / 1000);
}

export function formatEtDate(ms: number): string {
  return etDateFmt.format(new Date(ms));
}

function addCalendarDays(dateStr: string, deltaDays: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class YehangsheApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly quotaExhausted: boolean;
  readonly rateLimited: boolean;
  readonly unauthorized: boolean;
  readonly notFound: boolean;
  readonly rangeTooDeep: boolean;

  constructor(message: string, status = 500, code = 'API_ERROR') {
    super(message);
    this.name = 'YehangsheApiError';
    this.status = status;
    this.code = code;
    this.quotaExhausted = code === 'QUOTA_EXHAUSTED';
    this.rateLimited = status === 429 && !this.quotaExhausted;
    this.unauthorized = status === 401 || status === 402 || status === 403;
    this.notFound = status === 404 && code !== 'RANGE_TOO_DEEP';
    this.rangeTooDeep = code === 'RANGE_TOO_DEEP';
  }
}

interface RawDiscoverQuota {
  monthly_limit?: number | null;
  monthly_remaining?: number | null;
  monthly_reset_at?: string | null;
  rpm_limit?: number | null;
  in_flight_max?: number | null;
}

interface RawYehangsheBar {
  bar_at?: string;
  open_usd?: number;
  high_usd?: number;
  low_usd?: number;
  close_usd?: number;
  volume_shares?: number | null;
}

interface RawEnvelope<T> {
  data?: T;
  _meta?: {
    request_id?: string | null;
    next_cursor?: string | null;
    quota_remaining_pct?: number | null;
    status?: string;
    retry_after_seconds?: number;
  };
  error?: {
    code?: string;
    message?: string;
    hint?: string;
    retry_after_seconds?: number;
  };
  retry_after_seconds?: number;
}

interface RawOhlcBar {
  bar_start?: string;
  bar_at?: string;
  open_usd?: number;
  high_usd?: number;
  low_usd?: number;
  close_usd?: number;
  volume_shares?: number | null;
}

/**
 * Pure Web-Standards stateless Yehangshe (Nightwatch) REST client.
 * Security invariant: API key is passed per call and NEVER persisted to disk, SQLite, or long-lived memory.
 */
export class YehangsheRestClient {
  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    apiKey: string,
    query?: Record<string, string | number | undefined>,
    maxRetries = 3,
  ): Promise<{ data: T; meta?: RawEnvelope<T>['_meta']; headers: Headers }> {
    const key = apiKey.trim();
    if (!key) {
      throw new YehangsheApiError('请先配置夜航社 API Key', 401, 'MISSING_API_KEY');
    }

    const url = new URL(path, API_BASE);
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== '') {
          url.searchParams.set(k, String(v));
        }
      }
    }

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const res = await fetch(url, {
        method,
        headers: {
          Authorization: `Bearer ${key}`,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(15_000),
      });

      const text = await res.text();
      let parsed: RawEnvelope<T> = {};
      try {
        parsed = text ? (JSON.parse(text) as RawEnvelope<T>) : {};
      } catch {
        throw new YehangsheApiError(
          `HTTP ${res.status}: ${text.slice(0, 180)}`,
          res.status,
          `HTTP_${res.status}`,
        );
      }

      // Cold symbol materialization (202, 0 credits) or transient 429 RATE_LIMITED / 503 retry
      const errCode = parsed.error?.code ?? `HTTP_${res.status}`;
      const isMaterializing = res.status === 202 || parsed._meta?.status === 'materializing';
      const isRetryable =
        isMaterializing ||
        res.status === 503 ||
        (res.status === 429 && errCode !== 'QUOTA_EXHAUSTED');

      if (isRetryable && attempt < maxRetries) {
        const retryHeader = res.headers.get('retry-after');
        const retrySec =
          parsed._meta?.retry_after_seconds ??
          parsed.retry_after_seconds ??
          parsed.error?.retry_after_seconds ??
          (retryHeader ? Number(retryHeader) : isMaterializing ? 3 : 2);
        const waitMs = Math.min(Math.max(Number.isFinite(retrySec) ? retrySec : 2, 1), 10) * 1000;
        await sleep(waitMs);
        continue;
      }

      // CRITICAL: HTTP 202 has res.ok === true in Fetch API! Never treat unfinished 202 materialization as empty 200.
      if (isMaterializing) {
        throw new YehangsheApiError(
          `[202 MATERIALIZING] 数据仍在后台物化准备中，请数秒后重试`,
          202,
          'MATERIALIZING',
        );
      }

      if (!res.ok) {
        const msg = parsed.error?.message ?? res.statusText ?? 'Yehangshe API error';
        const hint = parsed.error?.hint ? ` (${parsed.error.hint})` : '';
        throw new YehangsheApiError(`[${res.status} ${errCode}] ${msg}${hint}`, res.status, errCode);
      }

      return {
        data: (parsed.data ?? (parsed as unknown as T)) as T,
        meta: parsed._meta,
        headers: res.headers,
      };
    }

    throw new YehangsheApiError('Yehangshe API retries exhausted', 503, 'RETRY_EXHAUSTED');
  }

  /**
   * Free (0 credits / 0 units) quota & capability check via GET /v1/discover.
   */
  async fetchDiscoverQuota(apiKey: string): Promise<YehangsheQuotaInfo> {
    const { data } = await this.request<{ quota?: RawDiscoverQuota }>('GET', '/v1/discover', apiKey, undefined, 1);
    const q = data.quota ?? {};
    const monthlyLimit = typeof q.monthly_limit === 'number' ? q.monthly_limit : null;
    const monthlyRemaining = typeof q.monthly_remaining === 'number' ? q.monthly_remaining : null;
    return {
      monthlyLimit,
      monthlyRemaining,
      monthlyResetAt: typeof q.monthly_reset_at === 'string' ? q.monthly_reset_at : null,
      rpmLimit: typeof q.rpm_limit === 'number' ? q.rpm_limit : null,
      inFlightMax: typeof q.in_flight_max === 'number' ? q.in_flight_max : null,
      checkedAtMs: Date.now(),
      unlimited: monthlyLimit === null && monthlyRemaining === null,
    };
  }

  /**
   * Free (0 credits / 0 units) 10-minute WebSocket stream token exchange via POST /v1/stream/token.
   */
  async fetchStreamToken(apiKey: string): Promise<YehangsheStreamTokenResponse> {
    const { data } = await this.request<{
      token: string;
      expires_at: string;
      url: string;
      flow_url?: string;
    }>('POST', '/v1/stream/token', apiKey, undefined, 1);
    return {
      token: data.token,
      expiresAt: data.expires_at,
      url: data.url || 'wss://stream.yehangshe.com/v1/stream',
      flowUrl: data.flow_url,
    };
  }

  /**
   * Free / lightweight cash index price check (1 unit) via GET /v1/stocks/index-price-now/{ticker}.
   */
  async fetchIndexPriceNow(
    apiKey: string,
    ticker: 'SPX' | 'VIX' | 'RUT' | 'XSP' = 'SPX',
  ): Promise<{ price: number; eventTsMs: number; recvTsMs: number } | null> {
    const { data } = await this.request<{
      index_points?: number;
      price?: number;
      as_of?: string;
    }>('GET', `/v1/stocks/index-price-now/${encodeURIComponent(ticker)}`, apiKey, undefined, 1);
    const recvTsMs = Date.now();
    const px = typeof data.index_points === 'number' ? data.index_points : data.price;
    if (typeof px !== 'number' || !Number.isFinite(px) || px <= 0) return null;
    const parsed = data.as_of ? Date.parse(data.as_of) : NaN;
    return {
      price: px,
      eventTsMs: Number.isFinite(parsed) ? parsed : recvTsMs,
      recvTsMs,
    };
  }

  /**
   * Fetches up to 400 most-recent 1m candles via GET /v1/stocks/ohlc/{ticker}?candle_size=1m.
   * Only costs 1 unit total AND includes premarket + regular + postmarket sessions for SPY/QQQ/stocks!
   */
  async fetchLatestOhlc1m(
    apiKey: string,
    symbol: ChartSymbol,
    maxRetries = 5,
  ): Promise<CandleBar[]> {
    if (symbol === 'US..SPX') return [];
    const ticker = toYehangsheTicker(symbol);
    const { data } = await this.request<{ bars?: RawOhlcBar[] }>(
      'GET',
      `/v1/stocks/ohlc/${encodeURIComponent(ticker)}`,
      apiKey,
      { candle_size: '1m' },
      maxRetries,
    );
    const recvTsMs = Date.now();
    const byTime = new Map<number, CandleBar>();
    for (const row of data.bars ?? []) {
      const tsRaw = row.bar_start ?? row.bar_at;
      if (!tsRaw || typeof row.close_usd !== 'number') continue;
      const parsedMs = Date.parse(tsRaw);
      if (!Number.isFinite(parsedMs)) continue;
      const timeSec = Math.floor(parsedMs / 1000);
      byTime.set(timeSec, {
        time: timeSec,
        open: typeof row.open_usd === 'number' ? row.open_usd : row.close_usd,
        high: typeof row.high_usd === 'number' ? row.high_usd : row.close_usd,
        low: typeof row.low_usd === 'number' ? row.low_usd : row.close_usd,
        close: row.close_usd,
        volume: typeof row.volume_shares === 'number' ? row.volume_shares : 0,
        recvTsMs,
      });
    }
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  }

  /**
   * Fetches official historical OHLCV bars (`1m` or `1d`) from GET /v1/stocks/bars/{ticker}.
   * Automatically chunks date ranges within Yehangshe limits (1m <= 31d, 1d <= 366d)
   * and normalizes daily timestamps to exact ET midnight for seamless SQLite compatibility with Futu.
   */
  async fetchBarsRange(
    apiKey: string,
    symbol: ChartSymbol,
    interval: '1m' | '1d',
    fromDate: string,
    toDate: string,
    maxPagesPerChunk = 12,
    requestMaxRetries = 6,
  ): Promise<{ bars: CandleBar[]; rangeTooDeep: boolean }> {
    const ticker = toYehangsheTicker(symbol);
    const todayEt = formatEtDate(Date.now());
    const clampedTo = toDate > todayEt ? todayEt : toDate;
    if (fromDate > clampedTo) {
      return { bars: [], rangeTooDeep: false };
    }

    const maxSpanDays = interval === '1m' ? 30 : 365;
    const chunks: Array<{ from: string; to: string }> = [];
    let curFrom = fromDate;
    while (curFrom <= clampedTo) {
      const candidateTo = addCalendarDays(curFrom, maxSpanDays - 1);
      const curTo = candidateTo < clampedTo ? candidateTo : clampedTo;
      chunks.push({ from: curFrom, to: curTo });
      curFrom = addCalendarDays(curTo, 1);
    }

    const byTime = new Map<number, CandleBar>();
    let rangeTooDeep = false;

    for (const chunk of chunks) {
      let cursor: string | undefined;
      for (let page = 0; page < maxPagesPerChunk; page++) {
        try {
          const { data, meta } = await this.request<{ bars?: RawYehangsheBar[] }>(
            'GET',
            `/v1/stocks/bars/${encodeURIComponent(ticker)}`,
            apiKey,
            {
              interval,
              from: chunk.from,
              to: chunk.to,
              limit: 1000,
              cursor,
            },
            requestMaxRetries,
          );
          const recvTsMs = Date.now();
          const rows = data.bars ?? [];
          for (const row of rows) {
            if (!row.bar_at || typeof row.close_usd !== 'number') continue;
            const parsedMs = Date.parse(row.bar_at);
            if (!Number.isFinite(parsedMs)) continue;
            const timeSec =
              interval === '1d'
                ? etDateToMidnightEpochSec(formatEtDate(parsedMs))
                : Math.floor(parsedMs / 1000);
            byTime.set(timeSec, {
              time: timeSec,
              open: typeof row.open_usd === 'number' ? row.open_usd : row.close_usd,
              high: typeof row.high_usd === 'number' ? row.high_usd : row.close_usd,
              low: typeof row.low_usd === 'number' ? row.low_usd : row.close_usd,
              close: row.close_usd,
              volume: typeof row.volume_shares === 'number' ? row.volume_shares : 0,
              recvTsMs,
            });
          }

          const nextCursor = meta?.next_cursor ?? null;
          if (!nextCursor || rows.length === 0) break;
          cursor = nextCursor;
          await sleep(140);
        } catch (err) {
          if (err instanceof YehangsheApiError) {
            if (err.notFound) {
              // Holiday / weekend-only range: 0 credits, empty bars
              break;
            }
            if (err.rangeTooDeep) {
              rangeTooDeep = true;
              break;
            }
          }
          throw err;
        }
      }
      if (chunks.length > 1) {
        await sleep(160);
      }
    }

    return {
      bars: Array.from(byTime.values()).sort((a, b) => a.time - b.time),
      rangeTooDeep,
    };
  }

  /**
   * Fetches latest completed 5-minute Top-20 Dealer Heatmap snapshot (1 unit when 200 OK; 0 when 304 / 503).
   * Respects `ETag` / `If-None-Match` so re-validating an un-updated bucket consumes 0 credits.
   */
  async fetchHeatmapSnapshot(
    apiKey: string,
    ticker: HeatmapTicker,
    etag?: string | null,
  ): Promise<
    | { status: 'not-modified'; creditsUsed: 0; etag: string | null }
    | { status: 'unavailable'; creditsUsed: 0; retryAfterSec: number; etag: string | null }
    | {
        status: 'fetched';
        creditsUsed: 1;
        etag: string | null;
        generatedAt: string;
        recvTsMs: number;
        sessionDate: string;
        spotUsd: number | null;
        expirations: string[];
        cells: Array<{ expiration: string; strike: number; gex: number }>;
      }
  > {
    const key = apiKey.trim();
    if (!key) {
      throw new YehangsheApiError('请先配置 Heatmap API Key', 401, 'MISSING_API_KEY');
    }
    const url = new URL(`/v1/derived/heatmap/${encodeURIComponent(ticker)}/snapshot`, API_BASE);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${key}`,
      Accept: 'application/json',
    };
    if (etag && etag.trim()) {
      headers['If-None-Match'] = etag.trim();
    }

    const res = await fetch(url, {
      method: 'GET',
      headers,
      signal: AbortSignal.timeout(15_000),
    });
    const recvTsMs = Date.now();

    const respEtag = res.headers.get('etag') ?? (etag ?? null);
    if (res.status === 304) {
      return { status: 'not-modified', creditsUsed: 0, etag: respEtag };
    }

    const text = await res.text();
    let parsed: RawEnvelope<{
      ticker?: string;
      generated_at?: string;
      session_date_et?: string;
      spot_usd?: number | null;
      expirations?: string[];
      cells?: Array<{ expiration?: string; strike_usd?: number; net_dealer_gex_usd?: number }>;
    }> = {};
    try {
      parsed = text ? (JSON.parse(text) as typeof parsed) : {};
    } catch {
      throw new YehangsheApiError(`HTTP ${res.status}: ${text.slice(0, 180)}`, res.status, `HTTP_${res.status}`);
    }

    const errCode = parsed.error?.code ?? `HTTP_${res.status}`;
    if (res.status === 503 || res.status === 202 || parsed._meta?.status === 'materializing') {
      const retrySec =
        parsed.error?.retry_after_seconds ??
        parsed._meta?.retry_after_seconds ??
        parsed.retry_after_seconds ??
        4;
      return {
        status: 'unavailable',
        creditsUsed: 0,
        retryAfterSec: Math.max(2, Math.min(20, Number.isFinite(retrySec) ? Number(retrySec) : 4)),
        etag: respEtag,
      };
    }

    if (!res.ok) {
      const msg = parsed.error?.message ?? res.statusText ?? 'Yehangshe Heatmap API error';
      throw new YehangsheApiError(`[${res.status} ${errCode}] ${msg}`, res.status, errCode);
    }

    const payload = parsed.data;
    const generatedAt = payload?.generated_at ?? '';
    const sessionDate = payload?.session_date_et ?? formatEtDate(Date.parse(generatedAt) || Date.now());
    const spotUsd = typeof payload?.spot_usd === 'number' ? payload.spot_usd : null;
    const expirations = Array.isArray(payload?.expirations) ? payload.expirations : [];
    const cells: Array<{ expiration: string; strike: number; gex: number }> = [];
    for (const c of payload?.cells ?? []) {
      if (
        typeof c.expiration === 'string' &&
        typeof c.strike_usd === 'number' &&
        typeof c.net_dealer_gex_usd === 'number' &&
        c.net_dealer_gex_usd !== 0
      ) {
        cells.push({
          expiration: c.expiration,
          strike: c.strike_usd,
          gex: c.net_dealer_gex_usd,
        });
      }
    }

    return {
      status: 'fetched',
      creditsUsed: 1,
      etag: respEtag,
      generatedAt,
      recvTsMs,
      sessionDate,
      spotUsd,
      expirations,
      cells,
    };
  }

  /**
   * Paginates GET /v1/derived/heatmap/{ticker}/history over a bounded [fromIso, toIso) expiration window.
   * Non-empty pages consume 10 units each; empty pages (even with next_cursor) consume 0 units.
   */
  async fetchHeatmapHistoryWindow(
    apiKey: string,
    ticker: HeatmapTicker,
    expiration: string,
    fromIso: string,
    toIso: string,
    maxPages = 16,
    startCursor?: string,
  ): Promise<{
    rows: Array<{
      minuteAt: string;
      expiration: string;
      spotUsd: number | null;
      cells: Array<{ strike: number; gex: number }>;
    }>;
    nonEmptyPages: number;
    creditsUsed: number;
    nextCursor: string | null;
  }> {
    const outRows: Array<{
      minuteAt: string;
      expiration: string;
      spotUsd: number | null;
      cells: Array<{ strike: number; gex: number }>;
    }> = [];
    let cursor: string | undefined = startCursor;
    let nextCursorOut: string | null = null;
    let nonEmptyPages = 0;

    for (let page = 0; page < maxPages; page++) {
      try {
        const { data, meta } = await this.request<
          Array<{
            minute_at?: string;
            expiration?: string;
            spot_usd?: number | null;
            cells?: Array<{ strike_usd?: number; net_dealer_gex_usd?: number }>;
          }>
        >(
          'GET',
          `/v1/derived/heatmap/${encodeURIComponent(ticker)}/history`,
          apiKey,
          {
            expiration,
            from: fromIso,
            to: toIso,
            limit: 24,
            cursor,
          },
          6,
        );

        const batch = Array.isArray(data) ? data : [];
        if (batch.length > 0) {
          nonEmptyPages += 1;
          for (const item of batch) {
            if (!item.minute_at || !item.expiration) continue;
            const cells: Array<{ strike: number; gex: number }> = [];
            for (const c of item.cells ?? []) {
              if (
                typeof c.strike_usd === 'number' &&
                typeof c.net_dealer_gex_usd === 'number' &&
                c.net_dealer_gex_usd !== 0
              ) {
                cells.push({ strike: c.strike_usd, gex: c.net_dealer_gex_usd });
              }
            }
            outRows.push({
              minuteAt: item.minute_at,
              expiration: item.expiration,
              spotUsd: typeof item.spot_usd === 'number' ? item.spot_usd : null,
              cells,
            });
          }
        }

        const nextCursor = meta?.next_cursor ?? null;
        if (!nextCursor) {
          nextCursorOut = null;
          break;
        }
        nextCursorOut = nextCursor;
        cursor = nextCursor;
        if (page + 1 < maxPages) {
          await sleep(160);
        }
      } catch (err) {
        if (err instanceof YehangsheApiError && err.notFound) {
          nextCursorOut = null;
          break;
        }
        throw err;
      }
    }

    return {
      rows: outRows,
      nonEmptyPages,
      creditsUsed: nonEmptyPages * 10,
      nextCursor: nextCursorOut,
    };
  }

  /**
   * Fetches latest 0DTE Dealer GEX live frame via GET /v1/derived/dealer-gex/{ticker}/live (1 credit).
   */
  async fetchDealerGexLive(
    apiKey: string,
    ticker: HeatmapTicker,
  ): Promise<{
    status: 'fetched' | 'unavailable' | 'not-found';
    creditsUsed: number;
    retryAfterSec?: number;
    sessionDate?: string;
    snapshotAt?: string;
    snapshotTimeEt?: string;
    totalGexUsd?: number;
    spotUsd?: number | null;
    gammaFlipUsd?: number | null;
    kingStrikeUsd?: number | null;
    callWallStrikeUsd?: number | null;
    putWallStrikeUsd?: number | null;
    regime?: GammaRegime;
    state?: string | null;
  }> {
    const key = apiKey.trim();
    if (!key) {
      throw new YehangsheApiError('请先配置夜航社 API Key', 401, 'MISSING_API_KEY');
    }

    const url = new URL(`/v1/derived/dealer-gex/${encodeURIComponent(ticker)}/live`, API_BASE);
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    });
    const recvTsMs = Date.now();

    const text = await res.text();
    let parsed: RawEnvelope<{
      ticker?: string;
      snapshot_at?: string;
      session_date_et?: string | null;
      state?: string | null;
      spot_usd?: number | null;
      summary?: {
        total_gex_usd?: number | null;
        king_strike_usd?: number | null;
        gamma_flip_usd?: number | null;
        call_wall_strike_usd?: number | null;
        put_wall_strike_usd?: number | null;
      };
    }> = {};
    try {
      parsed = text ? (JSON.parse(text) as typeof parsed) : {};
    } catch {
      throw new YehangsheApiError(`HTTP ${res.status}: ${text.slice(0, 180)}`, res.status, `HTTP_${res.status}`);
    }

    if (res.status === 404) {
      return { status: 'not-found', creditsUsed: 0 };
    }

    const errCode = parsed.error?.code ?? `HTTP_${res.status}`;
    if (res.status === 503 || res.status === 202 || parsed._meta?.status === 'materializing') {
      const retrySec =
        parsed.error?.retry_after_seconds ??
        parsed._meta?.retry_after_seconds ??
        parsed.retry_after_seconds ??
        5;
      return {
        status: 'unavailable',
        creditsUsed: 0,
        retryAfterSec: Math.max(2, Math.min(20, Number.isFinite(retrySec) ? Number(retrySec) : 5)),
      };
    }

    if (!res.ok) {
      const msg = parsed.error?.message ?? res.statusText ?? 'Yehangshe Dealer GEX Live error';
      throw new YehangsheApiError(`[${res.status} ${errCode}] ${msg}`, res.status, errCode);
    }

    const d = parsed.data;
    const snapshotAt = d?.snapshot_at ?? '';
    const ms = Date.parse(snapshotAt);
    const totalGex = d?.summary?.total_gex_usd;
    if (!Number.isFinite(ms) || typeof totalGex !== 'number' || !Number.isFinite(totalGex)) {
      return { status: 'unavailable', creditsUsed: 1, retryAfterSec: 10 };
    }

    const sessionDate = d?.session_date_et || formatEtDate(ms);
    const snapshotTimeEt = formatEtTimeHms(ms);
    return {
      status: 'fetched',
      creditsUsed: 1,
      sessionDate,
      snapshotAt,
      snapshotTimeEt,
      totalGexUsd: totalGex,
      spotUsd: typeof d?.spot_usd === 'number' && Number.isFinite(d.spot_usd) ? d.spot_usd : null,
      gammaFlipUsd:
        typeof d?.summary?.gamma_flip_usd === 'number' && Number.isFinite(d.summary.gamma_flip_usd)
          ? d.summary.gamma_flip_usd
          : null,
      kingStrikeUsd:
        typeof d?.summary?.king_strike_usd === 'number' && Number.isFinite(d.summary.king_strike_usd)
          ? d.summary.king_strike_usd
          : null,
      callWallStrikeUsd:
        typeof d?.summary?.call_wall_strike_usd === 'number' &&
        Number.isFinite(d.summary.call_wall_strike_usd)
          ? d.summary.call_wall_strike_usd
          : null,
      putWallStrikeUsd:
        typeof d?.summary?.put_wall_strike_usd === 'number' &&
        Number.isFinite(d.summary.put_wall_strike_usd)
          ? d.summary.put_wall_strike_usd
          : null,
      regime: classifyGammaRegime(totalGex),
      state: typeof d?.state === 'string' ? d.state : null,
    };
  }

  /**
   * Fetches page 1 ONLY of GET /v1/derived/dealer-gex/{ticker}/history-1m?session_date=YYYY-MM-DD (10 credits)
   * and extracts the opening-minute 09:31 ET 0DTE Dealer GEX bucket (never paginates further).
   */
  async fetchOpeningDealerGex1m(
    apiKey: string,
    ticker: HeatmapTicker,
    sessionDate: string,
    nowMs?: number,
  ): Promise<{
    status: 'fetched' | 'unavailable' | 'not-found';
    record: OpeningDealerGexRecord | null;
    creditsUsed: number;
    retryAfterSec?: number;
  }> {
    const key = apiKey.trim();
    if (!key) {
      throw new YehangsheApiError('请先配置夜航社 API Key', 401, 'MISSING_API_KEY');
    }

    const url = new URL(`/v1/derived/dealer-gex/${encodeURIComponent(ticker)}/history-1m`, API_BASE);
    url.searchParams.set('session_date', sessionDate);

    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${key}`,
        Accept: 'application/json',
      },
      signal: AbortSignal.timeout(15_000),
    });
    const recvTsMs = Date.now();

    const text = await res.text();
    type Raw1mRow = {
      minute_at?: string;
      snapshot_at?: string;
      session_date_et?: string | null;
      state?: string | null;
      spot_usd?: number | null;
      summary?: {
        total_gex_usd?: number | null;
        king_strike_usd?: number | null;
        gamma_flip_usd?: number | null;
        call_wall_strike_usd?: number | null;
        put_wall_strike_usd?: number | null;
      };
    };
    let parsed: RawEnvelope<Raw1mRow[]> = {};
    try {
      parsed = text ? (JSON.parse(text) as typeof parsed) : {};
    } catch {
      throw new YehangsheApiError(`HTTP ${res.status}: ${text.slice(0, 180)}`, res.status, `HTTP_${res.status}`);
    }

    if (res.status === 404) {
      return { status: 'not-found', record: null, creditsUsed: 0 };
    }

    const errCode = parsed.error?.code ?? `HTTP_${res.status}`;
    if (res.status === 503 || res.status === 202 || parsed._meta?.status === 'materializing') {
      const retrySec =
        parsed.error?.retry_after_seconds ??
        parsed._meta?.retry_after_seconds ??
        parsed.retry_after_seconds ??
        5;
      return {
        status: 'unavailable',
        record: null,
        creditsUsed: 0,
        retryAfterSec: Math.max(2, Math.min(20, Number.isFinite(retrySec) ? Number(retrySec) : 5)),
      };
    }

    if (!res.ok) {
      const msg = parsed.error?.message ?? res.statusText ?? 'Yehangshe Dealer GEX 1m error';
      throw new YehangsheApiError(`[${res.status} ${errCode}] ${msg}`, res.status, errCode);
    }

    const rows = Array.isArray(parsed.data) ? parsed.data : [];
    const creditsUsed = rows.length > 0 ? 10 : 0;
    if (rows.length === 0) {
      return { status: 'not-found', record: null, creditsUsed: 0 };
    }

    const normalized = rows
      .map((r) => {
        const ts = r.minute_at ?? r.snapshot_at ?? '';
        const ms = Date.parse(ts);
        const total = r.summary?.total_gex_usd;
        if (!Number.isFinite(ms) || typeof total !== 'number' || !Number.isFinite(total)) return null;
        return {
          row: r,
          ts,
          ms,
          timeEt: formatEtTimeHms(ms),
          total,
          state: typeof r.state === 'string' ? r.state : null,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => a.ms - b.ms);

    const exact0931 = normalized.find((x) => x.timeEt.startsWith('09:31'));
    const fallbackEarly = normalized.find(
      (x) => x.timeEt >= '09:32:00' && x.timeEt <= '09:45:59' && x.total !== 0,
    );
    let chosen = exact0931 ?? fallbackEarly;
    if (!chosen) {
      const allNo0dteOrZero =
        normalized.length > 0 && normalized.every((x) => x.state === 'no-0dte' || x.total === 0);
      const hasExplicitNo0dte = normalized.some((x) => x.state === 'no-0dte');
      const evalNowMs = nowMs ?? recvTsMs;
      const evalEtDate = formatEtDate(evalNowMs);
      const evalEtTime = formatEtTimeHms(evalNowMs);
      const pastOpeningWindow =
        normalized.some((x) => x.timeEt >= '09:46:00') ||
        sessionDate < evalEtDate ||
        (sessionDate === evalEtDate && evalEtTime >= '09:46:00');
      if (hasExplicitNo0dte || (allNo0dteOrZero && pastOpeningWindow)) {
        chosen =
          normalized.find((x) => x.timeEt >= '09:31:00' && x.timeEt <= '09:45:59') ??
          normalized[0];
      } else if (pastOpeningWindow || normalized.length === 0) {
        return { status: 'not-found', record: null, creditsUsed };
      } else {
        return { status: 'unavailable', record: null, creditsUsed, retryAfterSec: 15 };
      }
    }
    if (!chosen) {
      return { status: 'not-found', record: null, creditsUsed };
    }

    const d = chosen.row;
    const record: OpeningDealerGexRecord = {
      ticker,
      sessionDate: d.session_date_et || sessionDate,
      snapshotAt: chosen.ts,
      snapshotTimeEt: chosen.timeEt,
      totalGexUsd: chosen.total,
      spotUsd: typeof d.spot_usd === 'number' && Number.isFinite(d.spot_usd) ? d.spot_usd : null,
      gammaFlipUsd:
        typeof d.summary?.gamma_flip_usd === 'number' && Number.isFinite(d.summary.gamma_flip_usd)
          ? d.summary.gamma_flip_usd
          : null,
      kingStrikeUsd:
        typeof d.summary?.king_strike_usd === 'number' && Number.isFinite(d.summary.king_strike_usd)
          ? d.summary.king_strike_usd
          : null,
      callWallStrikeUsd:
        typeof d.summary?.call_wall_strike_usd === 'number' &&
        Number.isFinite(d.summary.call_wall_strike_usd)
          ? d.summary.call_wall_strike_usd
          : null,
      putWallStrikeUsd:
        typeof d.summary?.put_wall_strike_usd === 'number' &&
        Number.isFinite(d.summary.put_wall_strike_usd)
          ? d.summary.put_wall_strike_usd
          : null,
      regime: classifyGammaRegime(chosen.total),
      source: 'yehangshe-1m',
      recvTsMs,
      closeSnapshotAt: null,
      closeSnapshotTimeEt: null,
      closeTotalGexUsd: null,
      closeSpotUsd: null,
      closeRegime: null,
      closeSource: null,
      closeRecvTsMs: null,
    };

    return {
      status: 'fetched',
      record,
      creditsUsed,
    };
  }
}

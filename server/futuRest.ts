import type {
  CandleBar,
  ExtendedSessionPrice,
  QuoteData,
  SkewbotExpirationInfo,
} from '../shared/types.ts';

const API_BASE = 'https://webapi.futunn.com';

const ACTIVE_MARKET_STATES = new Set([
  'MORNING',
  'AFTERNOON',
  'PRE_MARKET_BEGIN',
  'AFTER_HOURS_BEGIN',
  'OVERNIGHT',
  'NIGHT_OPEN',
  'HK_CAS',
  'HK_VCM',
  'US_PRE',
  'US_AFTER',
]);

export class FutuApiError extends Error {
  readonly permissionDenied: boolean;
  readonly rateLimited: boolean;
  readonly unauthorized: boolean;

  constructor(message: string) {
    super(message);
    this.name = 'FutuApiError';
    this.permissionDenied = /PERMISSION_DENIED|delayed quote permission/i.test(message);
    this.rateLimited = /-12011|-12009|rate limit|too many requests/i.test(message);
    this.unauthorized = /not authorized|unauthorized|401/i.test(message);
  }
}

export interface DailySummary {
  name: string;
  scName: string;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  prevClosePrice: number;
  volume: number;
  dataDate: string;
}

interface BffEnvelope<T> {
  ret_code?: number;
  ret_msg?: string;
  code?: number;
  data?: T;
  pagination?: {
    has_more?: boolean;
  };
  error?: {
    code?: string;
    message?: string;
  };
}

interface RawSessionPrice {
  price?: number;
  high_price?: number;
  low_price?: number;
  volume?: number;
  change_val?: number;
  change_rate?: number;
  data_time_ms?: number;
  data_time?: number;
}

interface RawStockQuote {
  code: string;
  name?: string;
  sc_name?: string;
  last_price: number;
  open_price?: number;
  high_price?: number;
  low_price?: number;
  prev_close_price?: number;
  amplitude?: number;
  volume?: number;
  data_date?: string;
  data_time?: number;
  sec_status?: string;
  pre_market?: RawSessionPrice;
  after_market?: RawSessionPrice;
  overnight?: RawSessionPrice;
  option_ex_data?: {
    implied_volatility?: number;
    strike_price?: number;
    option_type?: string;
  };
}

interface RawHistoryRow {
  time_key?: number;
  date?: number;
  open?: number;
  high?: number;
  low?: number;
  close?: number;
  last_close?: number;
  volume?: number;
  implied_volatility?: number;
  name?: string;
  sc_name?: string;
}

function mapSessionPrice(s?: RawSessionPrice): ExtendedSessionPrice | undefined {
  if (!s || typeof s.price !== 'number' || s.price <= 0) return undefined;
  const rawTs = s.data_time_ms ?? s.data_time;
  const dataTimeMs =
    typeof rawTs === 'number' && rawTs > 0
      ? rawTs > 1e11
        ? rawTs
        : rawTs * 1000
      : undefined;
  return {
    price: s.price,
    highPrice: s.high_price ?? s.price,
    lowPrice: s.low_price ?? s.price,
    volume: s.volume ?? 0,
    changeVal: s.change_val ?? 0,
    changeRate: s.change_rate ?? 0,
    dataTimeMs,
  };
}

const FUTU_INTRADAY_BAR_DURATION_SEC: Record<number, number> = {
  101: 1,
  105: 5,
  110: 10,
  115: 15,
  130: 30,
  145: 45,
  1: 60,
  10: 180,
  6: 300,
  26: 600,
  7: 900,
  8: 1800,
  9: 3600,
  14: 7200,
  29: 10800,
  15: 14400,
};

/**
 * Futu timestamps intraday bars by their right endpoint (bar close time), whereas Yehangshe
 * and `WsBarAggregator` use the left endpoint (bar start time). Subtract bar duration for
 * intraday ktypes; leave daily/weekly/monthly/yearly ktypes untouched.
 */
export function normalizeFutuKlineTimeSec(rawTimeKey: number, ktype: number): number {
  const rawSec = rawTimeKey > 1e11 ? Math.floor(rawTimeKey / 1000) : Math.floor(rawTimeKey);
  return rawSec - (FUTU_INTRADAY_BAR_DURATION_SEC[ktype] ?? 0);
}

function formatCompactDate(numDate?: number): string {
  if (!numDate) return '';
  const s = String(numDate);
  if (s.length !== 8) return s;
  return `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
}

/**
 * Pure Web-Standards Futu Cloud REST client (`https://webapi.futunn.com`).
 * Zero local Futu client / CLI dependencies; runs identically on Cloudflare Workers and Node 26 VPS.
 */
export class FutuCloudRestClient {
  private readonly getAccessToken: () => Promise<string | null>;

  constructor(getAccessToken: () => Promise<string | null>) {
    this.getAccessToken = getAccessToken;
  }

  private async call<T>(
    method: 'GET' | 'POST',
    path: string,
    options?: { query?: Record<string, string | number>; body?: unknown },
  ): Promise<{ data: T; pagination?: { has_more?: boolean }; latencyMs: number }> {
    const token = await this.getAccessToken();
    if (!token) {
      throw new FutuApiError('Futu OAuth not authorized (please authorize quote:read)');
    }
    const url = new URL(path, API_BASE);
    if (options?.query) {
      for (const [k, v] of Object.entries(options.query)) {
        url.searchParams.set(k, String(v));
      }
    }

    const started = performance.now();
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
        ...(options?.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: options?.body !== undefined ? JSON.stringify(options.body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const latencyMs = Math.round(performance.now() - started);
    const text = await res.text();

    let env: BffEnvelope<T>;
    try {
      env = JSON.parse(text) as BffEnvelope<T>;
    } catch {
      throw new FutuApiError(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    if (env.error?.code || env.error?.message) {
      const code = env.error.code ?? 'API_ERROR';
      const msg = env.error.message ?? '';
      throw new FutuApiError(`[${code}] ${msg}`.trim());
    }
    if (typeof env.ret_code === 'number' && env.ret_code !== 0) {
      throw new FutuApiError(`code ${env.ret_code}: ${env.ret_msg ?? 'API error'}`);
    }
    if (typeof env.code === 'number' && env.code !== 0) {
      throw new FutuApiError(`code ${env.code}: ${text.slice(0, 160)}`);
    }
    if (!res.ok) {
      throw new FutuApiError(`HTTP ${res.status}: ${text.slice(0, 200)}`);
    }

    return {
      data: (env.data ?? (env as unknown as T)) as T,
      pagination: env.pagination,
      latencyMs,
    };
  }

  async fetchQuote(symbol: string): Promise<{ quote: QuoteData; latencyMs: number }> {
    const { data, latencyMs } = await this.call<{ quote_list?: RawStockQuote[] }>(
      'POST',
      '/api/v1.0/quote/stock-quote',
      { body: { code_list: [symbol] } },
    );
    const item = (data.quote_list ?? []).find((q) => q.code === symbol) ?? data.quote_list?.[0];
    if (!item || typeof item.last_price !== 'number') {
      throw new FutuApiError(`No quote returned for ${symbol}`);
    }
    const prevClose = item.prev_close_price ?? 0;
    const changeVal = prevClose > 0 ? +(item.last_price - prevClose).toFixed(4) : 0;
    const changeRate = prevClose > 0 ? +((changeVal / prevClose) * 100).toFixed(4) : 0;
    const rawDataTime = Number(item.data_time ?? 0);
    const dataTimeMs =
      Number.isFinite(rawDataTime) && rawDataTime > 0
        ? rawDataTime > 1e11
          ? rawDataTime
          : rawDataTime * 1000
        : Date.now();
    return {
      latencyMs,
      quote: {
        code: item.code,
        name: item.name ?? symbol,
        scName: item.sc_name ?? item.name ?? symbol,
        lastPrice: item.last_price,
        openPrice: item.open_price ?? item.last_price,
        highPrice: item.high_price ?? item.last_price,
        lowPrice: item.low_price ?? item.last_price,
        prevClosePrice: prevClose,
        changeVal,
        changeRate,
        amplitude: item.amplitude ?? 0,
        volume: item.volume ?? 0,
        dataDate: item.data_date ?? '',
        dataTimeMs,
        secStatus: item.sec_status ?? 'NORMAL',
        preMarket: mapSessionPrice(item.pre_market),
        afterMarket: mapSessionPrice(item.after_market),
        overnight: mapSessionPrice(item.overnight),
      },
    };
  }

  async fetchIntradayKlines(symbol: string, num = 360, extendedTime = 0): Promise<CandleBar[]> {
    const { data } = await this.call<{
      kline_list?: Array<{
        time_key: number;
        open_price: number;
        high_price: number;
        low_price: number;
        close_price: number;
        volume?: number;
      }>;
    }>('GET', `/api/v1.0/quote/${encodeURIComponent(symbol)}/cur-kline`, {
      query: { num, ktype: 1, autype: 1, extended_time: extendedTime, pred_side: 0 },
    });
    const byTime = new Map<number, CandleBar>();
    for (const row of data.kline_list ?? []) {
      if (typeof row.time_key !== 'number' || typeof row.close_price !== 'number') continue;
      const sec = normalizeFutuKlineTimeSec(row.time_key, 1);
      byTime.set(sec, {
        time: sec,
        open: row.open_price,
        high: row.high_price,
        low: row.low_price,
        close: row.close_price,
        volume: row.volume ?? 0,
      });
    }
    return Array.from(byTime.values()).sort((a, b) => a.time - b.time);
  }

  async fetchHistoryKlines(
    symbol: string,
    ktype: number,
    num = 360,
    nextTimeMs = Date.now(),
    extendedTime = 0,
  ): Promise<{
    bars: CandleBar[];
    rows: RawHistoryRow[];
    hasMore: boolean;
    nextTimeMs: number | null;
    latencyMs: number;
  }> {
    const { data, pagination, latencyMs } = await this.call<{
      kline_list?: RawHistoryRow[];
      next_time?: number;
    }>('GET', `/api/v1.0/quote/${encodeURIComponent(symbol)}/history-kline`, {
      query: {
        next_time: Math.floor(nextTimeMs),
        ktype,
        autype: 1,
        num,
        extended_time: extendedTime,
        pred_side: 0,
      },
    });

    const rawList = (data.kline_list ?? []).filter(
      (row): row is RawHistoryRow & { time_key: number; close: number } =>
        typeof row.time_key === 'number' && typeof row.close === 'number',
    );
    const byTime = new Map<number, CandleBar>();
    for (const row of rawList) {
      const sec = normalizeFutuKlineTimeSec(row.time_key, ktype);
      byTime.set(sec, {
        time: sec,
        open: row.open ?? row.close,
        high: row.high ?? row.close,
        low: row.low ?? row.close,
        close: row.close,
        volume: row.volume ?? 0,
      });
    }
    const bars = Array.from(byTime.values()).sort((a, b) => a.time - b.time);
    const nextCursor = typeof data.next_time === 'number' ? data.next_time : null;
    const hasMore = Boolean(pagination?.has_more ?? (bars.length > 0 && nextCursor !== null));
    return {
      bars,
      rows: rawList,
      hasMore,
      nextTimeMs: nextCursor,
      latencyMs,
    };
  }

  async fetchDailySummary(symbol: string): Promise<DailySummary | null> {
    const { rows } = await this.fetchHistoryKlines(symbol, 2, 3, Date.now(), 0);
    const latest = rows[rows.length - 1];
    if (!latest || typeof latest.close !== 'number') return null;
    const prev = rows.length >= 2 ? rows[rows.length - 2] : undefined;
    const prevClose = latest.last_close ?? prev?.close ?? 0;
    return {
      name: latest.name ?? symbol,
      scName: latest.sc_name ?? latest.name ?? symbol,
      openPrice: latest.open ?? latest.close,
      highPrice: latest.high ?? latest.close,
      lowPrice: latest.low ?? latest.close,
      prevClosePrice: prevClose,
      volume: latest.volume ?? 0,
      dataDate: formatCompactDate(latest.date),
    };
  }

  async fetchDelayedQuoteFromHistory(
    symbol: string,
    daily: DailySummary | null,
  ): Promise<{ quote: QuoteData; latencyMs: number }> {
    let result = await this.fetchHistoryKlines(symbol, 101, 5, Date.now(), 0);
    if (result.rows.length === 0) {
      result = await this.fetchHistoryKlines(symbol, 1, 5, Date.now(), 0);
    }
    const latest = result.rows[result.rows.length - 1];
    if (!latest || typeof latest.close !== 'number' || typeof latest.time_key !== 'number') {
      throw new FutuApiError(`No delayed history-kline data returned for ${symbol}`);
    }
    const lastPrice = latest.close;
    const prevClose = daily?.prevClosePrice ?? latest.last_close ?? 0;
    const highPrice = Math.max(daily?.highPrice ?? lastPrice, latest.high ?? lastPrice);
    const lowPrice = Math.min(daily?.lowPrice ?? lastPrice, latest.low ?? lastPrice);
    const openPrice = daily?.openPrice ?? latest.open ?? lastPrice;
    const changeVal = prevClose > 0 ? +(lastPrice - prevClose).toFixed(4) : 0;
    const changeRate = prevClose > 0 ? +((changeVal / prevClose) * 100).toFixed(4) : 0;
    const amplitude = prevClose > 0 ? +(((highPrice - lowPrice) / prevClose) * 100).toFixed(3) : 0;

    return {
      latencyMs: result.latencyMs,
      quote: {
        code: symbol,
        name: daily?.name ?? latest.name ?? symbol,
        scName: daily?.scName ?? latest.sc_name ?? latest.name ?? symbol,
        lastPrice,
        openPrice,
        highPrice,
        lowPrice,
        prevClosePrice: prevClose,
        changeVal,
        changeRate,
        amplitude,
        volume: daily?.volume ?? latest.volume ?? 0,
        dataDate: daily?.dataDate || formatCompactDate(latest.date),
        dataTimeMs: latest.time_key > 1e11 ? latest.time_key : latest.time_key * 1000,
        secStatus: 'DELAYED_COMPAT',
      },
    };
  }

  async fetchMarketStates(
    symbols: string[],
  ): Promise<Record<string, { state: string; active: boolean }>> {
    const { data } = await this.call<{
      market_state_list?: Array<{ code: string; market_state: string }>;
    }>('POST', '/api/v1.0/quote/market-state', {
      body: { code_list: symbols, is_contain_overnight: true },
    });
    const out: Record<string, { state: string; active: boolean }> = {};
    for (const item of data.market_state_list ?? []) {
      const upper = (item.market_state || 'UNKNOWN').toUpperCase();
      out[item.code] = { state: upper, active: ACTIVE_MARKET_STATES.has(upper) };
    }
    return out;
  }

  async fetchOptionQuotes(
    symbols: string[],
  ): Promise<Map<string, { lastPrice: number; impliedVolatility: number | null; dataTimeMs: number }>> {
    const out = new Map<
      string,
      { lastPrice: number; impliedVolatility: number | null; dataTimeMs: number }
    >();
    if (symbols.length === 0) return out;
    const { data } = await this.call<{ quote_list?: RawStockQuote[] }>(
      'POST',
      '/api/v1.0/quote/stock-quote',
      { body: { code_list: symbols } },
    );
    for (const item of data.quote_list ?? []) {
      if (!item.code || typeof item.last_price !== 'number' || item.last_price <= 0) continue;
      const rawDataTime = Number(item.data_time ?? 0);
      const dataTimeMs =
        Number.isFinite(rawDataTime) && rawDataTime > 0
          ? rawDataTime > 1e11
            ? rawDataTime
            : rawDataTime * 1000
          : Date.now();
      const ivRaw = item.option_ex_data?.implied_volatility;
      const impliedVolatility =
        typeof ivRaw === 'number' && Number.isFinite(ivRaw) && ivRaw > 0 ? ivRaw : null;
      out.set(item.code, {
        lastPrice: item.last_price,
        impliedVolatility,
        dataTimeMs,
      });
    }
    return out;
  }

  async fetchOptionExpirations(symbol: string): Promise<SkewbotExpirationInfo[]> {
    interface RawExpirationRow {
      strike_time?: string;
      expiration_cycle?: string;
      option_expiry_date_distance?: number;
    }
    const { data } = await this.call<{ expiration_list?: RawExpirationRow[] }>(
      'GET',
      `/api/v1.0/quote/${encodeURIComponent(symbol)}/option-expiration`,
    );
    const cyclePriority = (cycle: string): number => {
      const c = cycle.toUpperCase();
      if (c === 'QUARTERLY') return 3;
      if (c === 'MONTH') return 2;
      if (c === 'END_OF_MONTH') return 1;
      return 0;
    };
    const byDate = new Map<string, SkewbotExpirationInfo>();
    for (const row of data.expiration_list ?? []) {
      const strikeTime = typeof row.strike_time === 'string' ? row.strike_time.trim() : '';
      if (!strikeTime) continue;
      const cycle = typeof row.expiration_cycle === 'string' ? row.expiration_cycle : 'WEEK';
      const dteDays =
        typeof row.option_expiry_date_distance === 'number' &&
        Number.isFinite(row.option_expiry_date_distance)
          ? Math.max(0, Math.round(row.option_expiry_date_distance))
          : 0;
      const existing = byDate.get(strikeTime);
      if (!existing || cyclePriority(cycle) > cyclePriority(existing.cycle)) {
        byDate.set(strikeTime, { strikeTime, cycle, dteDays });
      }
    }
    return Array.from(byDate.values()).sort((a, b) => a.strikeTime.localeCompare(b.strikeTime));
  }

  async fetchOptionChain(
    symbol: string,
    startDate: string,
    endDate: string,
  ): Promise<
    Array<{
      code: string;
      strikePrice: number;
      strikeTime: string;
      optionType: 'CALL' | 'PUT';
      expirationCycle: string;
    }>
  > {
    interface RawChainRow {
      code?: string;
      strike_price?: number;
      strike_time?: string;
      option_type?: string;
      expiration_cycle?: string;
    }
    const callChain = async (query: Record<string, string>) => {
      const { data } = await this.call<{
        option_chain?: RawChainRow[];
        option_chain_list?: RawChainRow[];
      }>('GET', `/api/v1.0/quote/${encodeURIComponent(symbol)}/option-chain`, { query });
      return data.option_chain ?? data.option_chain_list ?? [];
    };

    let rows = await callChain({ start: startDate, end: endDate });
    if (rows.length === 0) {
      rows = await callChain({ begin_time: startDate, end_time: endDate });
    }

    const out: Array<{
      code: string;
      strikePrice: number;
      strikeTime: string;
      optionType: 'CALL' | 'PUT';
      expirationCycle: string;
    }> = [];
    for (const row of rows) {
      if (
        typeof row.code !== 'string' ||
        typeof row.strike_price !== 'number' ||
        !Number.isFinite(row.strike_price) ||
        typeof row.strike_time !== 'string'
      ) {
        continue;
      }
      const right =
        row.option_type === 'CALL' || row.option_type === 'PUT'
          ? row.option_type
          : row.code.includes('C')
            ? 'CALL'
            : 'PUT';
      out.push({
        code: row.code,
        strikePrice: row.strike_price,
        strikeTime: row.strike_time,
        optionType: right,
        expirationCycle: row.expiration_cycle ?? 'WEEK',
      });
    }
    return out;
  }

  async fetchSnapshots(codeList: string[]): Promise<
    Map<
      string,
      {
        code: string;
        lastPrice: number;
        prevClosePrice: number;
        bidPrice: number;
        askPrice: number;
        bidVol: number;
        askVol: number;
        volume: number;
        openInterest: number;
        impliedVolatility: number | null;
        delta: number | null;
        gamma: number | null;
        vega: number | null;
        theta: number | null;
        strikePrice: number | null;
        optionType: 'CALL' | 'PUT' | null;
        dteDays: number | null;
        updateTimeMs: number;
      }
    >
  > {
    interface RawSnapshotRow {
      code?: string;
      last_price?: number;
      prev_close_price?: number;
      bid_price?: number;
      ask_price?: number;
      bid_vol?: number;
      ask_vol?: number;
      volume?: number;
      option_open_interest?: number;
      option_implied_volatility?: number;
      delta?: number;
      gamma?: number;
      vega?: number;
      theta?: number;
      option_strike_price?: number;
      option_type?: string;
      option_expiry_date_distance?: number;
      update_time?: number;
    }

    const out = new Map<
      string,
      {
        code: string;
        lastPrice: number;
        prevClosePrice: number;
        bidPrice: number;
        askPrice: number;
        bidVol: number;
        askVol: number;
        volume: number;
        openInterest: number;
        impliedVolatility: number | null;
        delta: number | null;
        gamma: number | null;
        vega: number | null;
        theta: number | null;
        strikePrice: number | null;
        optionType: 'CALL' | 'PUT' | null;
        dteDays: number | null;
        updateTimeMs: number;
      }
    >();
    const uniqueCodes = Array.from(new Set(codeList.filter((c) => typeof c === 'string' && c.length > 0)));
    const BATCH_SIZE = 180;
    for (let i = 0; i < uniqueCodes.length; i += BATCH_SIZE) {
      if (i > 0) {
        await new Promise((r) => setTimeout(r, 250));
      }
      const chunk = uniqueCodes.slice(i, i + BATCH_SIZE);
      const { data } = await this.call<{ snapshot_list?: RawSnapshotRow[] }>(
        'POST',
        '/api/v1.0/quote/snapshot',
        { body: { code_list: chunk } },
      );
      for (const item of data.snapshot_list ?? []) {
        if (!item.code) continue;
        const ivRaw = item.option_implied_volatility;
        const impliedVolatility =
          typeof ivRaw === 'number' && Number.isFinite(ivRaw) && ivRaw > 0
            ? ivRaw / 100
            : null;
        const rawTs = Number(item.update_time ?? 0);
        const updateTimeMs =
          Number.isFinite(rawTs) && rawTs > 0 ? (rawTs > 1e11 ? rawTs : rawTs * 1000) : Date.now();
        out.set(item.code, {
          code: item.code,
          lastPrice: typeof item.last_price === 'number' && Number.isFinite(item.last_price) ? item.last_price : 0,
          prevClosePrice:
            typeof item.prev_close_price === 'number' && Number.isFinite(item.prev_close_price)
              ? item.prev_close_price
              : 0,
          bidPrice: typeof item.bid_price === 'number' && Number.isFinite(item.bid_price) ? item.bid_price : 0,
          askPrice: typeof item.ask_price === 'number' && Number.isFinite(item.ask_price) ? item.ask_price : 0,
          bidVol: typeof item.bid_vol === 'number' && Number.isFinite(item.bid_vol) ? item.bid_vol : 0,
          askVol: typeof item.ask_vol === 'number' && Number.isFinite(item.ask_vol) ? item.ask_vol : 0,
          volume: typeof item.volume === 'number' && Number.isFinite(item.volume) ? item.volume : 0,
          openInterest:
            typeof item.option_open_interest === 'number' && Number.isFinite(item.option_open_interest)
              ? item.option_open_interest
              : 0,
          impliedVolatility,
          delta: typeof item.delta === 'number' && Number.isFinite(item.delta) ? item.delta : null,
          gamma: typeof item.gamma === 'number' && Number.isFinite(item.gamma) ? item.gamma : null,
          vega: typeof item.vega === 'number' && Number.isFinite(item.vega) ? item.vega : null,
          theta: typeof item.theta === 'number' && Number.isFinite(item.theta) ? item.theta : null,
          strikePrice:
            typeof item.option_strike_price === 'number' && Number.isFinite(item.option_strike_price)
              ? item.option_strike_price
              : null,
          optionType:
            item.option_type === 'CALL' || item.option_type === 'PUT' ? item.option_type : null,
          dteDays:
            typeof item.option_expiry_date_distance === 'number' &&
            Number.isFinite(item.option_expiry_date_distance)
              ? item.option_expiry_date_distance
              : null,
          updateTimeMs,
        });
      }
    }
    return out;
  }
}

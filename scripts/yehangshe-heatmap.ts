/**
 * Standalone Nightwatch (夜航社) Data API quickstart & Dealer Heatmap test script.
 *
 * Usage:
 *   # 1. Public smoke test (no API key needed: checks /v1/health & /v1/openapi.json)
 *   node scripts/yehangshe-heatmap.ts
 *
 *   # 2. Full authenticated test (discover + Dealer Heatmap snapshot)
 *   $env:YEHANGSHE_API_KEY="sk_live_xxxxxxxx"
 *   node scripts/yehangshe-heatmap.ts --ticker SPY
 *
 *   # 3. Query specific mode: snapshot | history | history-1m | live
 *   node scripts/yehangshe-heatmap.ts --ticker SPX --mode history --expiration 2026-11-27
 *   node scripts/yehangshe-heatmap.ts --ticker SPX --mode history-1m --date 2026-11-25 --metric gex
 */

const BASE_URL = 'https://api.yehangshe.com';

interface ApiMeta {
  request_id?: string;
  next_cursor?: string | null;
  resume_cursor?: string | null;
  truncated?: boolean;
  [key: string]: unknown;
}

interface ApiErrorPayload {
  error?: {
    code?: string;
    message?: string;
    hint?: string;
    docs_url?: string;
    recoverable?: boolean;
    retry_after_seconds?: number;
    [key: string]: unknown;
  };
  retry_after_seconds?: number;
  [key: string]: unknown;
}

interface DiscoverData {
  api_version?: string;
  quota?: {
    monthly_limit?: number;
    monthly_remaining?: number;
    monthly_reset_at?: string;
    rpm_limit?: number;
    in_flight_max?: number;
  };
  capabilities?: unknown[];
  capabilities_detail?: Record<
    string,
    {
      tier?: string;
      scope?: string;
      available?: boolean;
      [key: string]: unknown;
    }
  >;
}

interface HeatmapCell {
  expiration: string;
  strike_usd: number;
  net_dealer_gex_usd?: number;
  net_dealer_vex_usd?: number;
  [key: string]: unknown;
}

interface HeatmapSnapshotData {
  ticker: string;
  generated_at?: string;
  session_date_et?: string;
  spot_usd?: number;
  expirations?: string[];
  cells?: HeatmapCell[];
  [key: string]: unknown;
}

interface CliOptions {
  apiKey: string;
  ticker: string;
  mode: 'snapshot' | 'history' | 'history-1m' | 'live';
  expiration?: string;
  sessionDate?: string;
  metric: 'gex' | 'vex';
  from?: string;
  to?: string;
  limit?: string;
  cursor?: string;
  maxRetries: number;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    apiKey: process.env.YEHANGSHE_API_KEY ?? process.env.NIGHTWATCH_API_KEY ?? '',
    ticker: 'SPY',
    mode: 'snapshot',
    metric: 'gex',
    maxRetries: 2,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--key':
      case '-k':
        if (next) {
          opts.apiKey = next;
          i++;
        }
        break;
      case '--ticker':
      case '-t':
        if (next) {
          opts.ticker = next.toUpperCase();
          i++;
        }
        break;
      case '--mode':
      case '-m':
        if (next === 'snapshot' || next === 'history' || next === 'history-1m' || next === 'live') {
          opts.mode = next;
          i++;
        }
        break;
      case '--expiration':
      case '-e':
        if (next) {
          opts.expiration = next;
          i++;
        }
        break;
      case '--date':
      case '-d':
        if (next) {
          opts.sessionDate = next;
          i++;
        }
        break;
      case '--metric':
        if (next === 'gex' || next === 'vex') {
          opts.metric = next;
          i++;
        }
        break;
      case '--from':
        if (next) {
          opts.from = next;
          i++;
        }
        break;
      case '--to':
        if (next) {
          opts.to = next;
          i++;
        }
        break;
      case '--limit':
        if (next) {
          opts.limit = next;
          i++;
        }
        break;
      case '--cursor':
        if (next) {
          opts.cursor = next;
          i++;
        }
        break;
    }
  }

  return opts;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function requestJson<T>(
  path: string,
  options: {
    apiKey?: string;
    query?: Record<string, string | undefined>;
    maxRetries?: number;
  } = {},
): Promise<{ status: number; body: T; meta?: ApiMeta }> {
  const url = new URL(path, BASE_URL);
  if (options.query) {
    for (const [key, val] of Object.entries(options.query)) {
      if (val !== undefined && val !== '') {
        url.searchParams.set(key, val);
      }
    }
  }

  const headers: Record<string, string> = {
    Accept: 'application/json',
  };
  if (options.apiKey) {
    headers.Authorization = `Bearer ${options.apiKey}`;
  }

  const maxRetries = options.maxRetries ?? 2;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const res = await fetch(url, { method: 'GET', headers });
    const text = await res.text();
    let parsed: Record<string, unknown>;
    try {
      parsed = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      throw new Error(`Non-JSON response (${res.status}) from ${url.toString()}: ${text.slice(0, 300)}`);
    }

    // Cold symbol warming (202 Accepted) or transient 429/503 retry
    if ((res.status === 202 || res.status === 429 || res.status === 503) && attempt < maxRetries) {
      const errBody = parsed as ApiErrorPayload;
      const retryHeader = res.headers.get('retry-after');
      const retrySec =
        errBody.retry_after_seconds ??
        errBody.error?.retry_after_seconds ??
        (retryHeader ? Number(retryHeader) : 2);
      const waitMs = Math.min(Math.max(Number.isFinite(retrySec) ? retrySec : 2, 1), 15) * 1000;
      console.log(`[retry] HTTP ${res.status} on ${url.pathname}, waiting ${waitMs}ms...`);
      await sleep(waitMs);
      continue;
    }

    if (!res.ok) {
      const errBody = parsed as ApiErrorPayload;
      const code = errBody.error?.code ?? `HTTP_${res.status}`;
      const msg = errBody.error?.message ?? res.statusText;
      const hint = errBody.error?.hint ? ` | Hint: ${errBody.error.hint}` : '';
      throw new Error(`[${res.status} ${code}] ${msg}${hint}`);
    }

    if ('data' in parsed) {
      return {
        status: res.status,
        body: parsed.data as T,
        meta: parsed._meta as ApiMeta | undefined,
      };
    }

    return {
      status: res.status,
      body: parsed as unknown as T,
    };
  }

  throw new Error(`Exhausted retries requesting ${url.toString()}`);
}

function summarizeHeatmapSnapshot(data: HeatmapSnapshotData): void {
  const cells = data.cells ?? [];
  const sortedByAbsGex = [...cells].sort(
    (a, b) => Math.abs(b.net_dealer_gex_usd ?? 0) - Math.abs(a.net_dealer_gex_usd ?? 0),
  );

  console.log('\n=== Dealer Heatmap Snapshot ===');
  console.log(`Ticker:          ${data.ticker}`);
  console.log(`Spot (USD):      ${data.spot_usd ?? 'N/A'}`);
  console.log(`Session Date ET: ${data.session_date_et ?? 'N/A'}`);
  console.log(`Generated At:    ${data.generated_at ?? 'N/A'}`);
  console.log(`Expirations:     ${(data.expirations ?? []).slice(0, 6).join(', ')}${(data.expirations?.length ?? 0) > 6 ? ' ...' : ''}`);
  console.log(`Total Cells:     ${cells.length}`);
  console.log('Top 10 Nodes by |net_dealer_gex_usd|:');
  for (const cell of sortedByAbsGex.slice(0, 10)) {
    console.log(
      `  exp=${cell.expiration}  strike=${cell.strike_usd}  net_gex_usd=${cell.net_dealer_gex_usd ?? 'N/A'}`,
    );
  }
}

async function run(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));

  // Step 1: Health check (public, no auth required)
  console.log(`[1/4] Checking ${BASE_URL}/v1/health ...`);
  const health = await requestJson<Record<string, unknown>>('/v1/health');
  console.log('      Health OK:', JSON.stringify(health.body));

  // Step 2: Check OpenAPI spec for heatmap endpoints (public, no auth required)
  console.log(`[2/4] Checking ${BASE_URL}/v1/openapi.json for heatmap endpoints ...`);
  const openapi = await requestJson<{ paths?: Record<string, unknown> }>('/v1/openapi.json');
  const heatmapPaths = Object.keys(openapi.body.paths ?? {}).filter((p) =>
    p.toLowerCase().includes('heatmap'),
  );
  console.log(`      Found ${heatmapPaths.length} heatmap endpoint(s):`);
  for (const p of heatmapPaths) {
    console.log(`        - ${p}`);
  }

  // Step 3: Auth & capability discovery
  if (!opts.apiKey) {
    console.log('\n[3/4] Skipped /v1/discover and heatmap query: no API key provided.');
    console.log('      Set YEHANGSHE_API_KEY="sk_live_..." or pass --key sk_live_... and re-run.');
    return;
  }

  console.log('[3/4] Calling /v1/discover to verify API key, quota & heatmap permissions ...');
  const discover = await requestJson<DiscoverData>('/v1/discover', { apiKey: opts.apiKey });
  const quota = discover.body.quota;
  if (quota) {
    console.log(
      `      Quota: remaining=${quota.monthly_remaining}/${quota.monthly_limit}, rpm_limit=${quota.rpm_limit}, in_flight_max=${quota.in_flight_max}`,
    );
  }
  const heatmapCaps = Object.entries(discover.body.capabilities_detail ?? {}).filter(([k]) =>
    k.toLowerCase().includes('heatmap'),
  );
  if (heatmapCaps.length > 0) {
    console.log('      Heatmap capabilities:');
    for (const [name, info] of heatmapCaps) {
      console.log(`        - ${name}: available=${info.available} (tier=${info.tier}, scope=${info.scope})`);
    }
  }

  // Step 4: Query Dealer Heatmap
  console.log(`[4/4] Querying Dealer Heatmap (${opts.mode}) for ${opts.ticker} ...`);
  if (opts.mode === 'snapshot') {
    const res = await requestJson<HeatmapSnapshotData>(`/v1/derived/heatmap/${opts.ticker}/snapshot`, {
      apiKey: opts.apiKey,
      maxRetries: opts.maxRetries,
    });
    summarizeHeatmapSnapshot(res.body);
    if (res.meta?.request_id) {
      console.log(`Request ID: ${res.meta.request_id}`);
    }
    return;
  }

  if (opts.mode === 'history') {
    if (!opts.expiration) {
      throw new Error('--expiration YYYY-MM-DD is required when --mode history');
    }
    const res = await requestJson<unknown>(`/v1/derived/heatmap/${opts.ticker}/history`, {
      apiKey: opts.apiKey,
      query: {
        expiration: opts.expiration,
        from: opts.from,
        to: opts.to,
        limit: opts.limit,
        cursor: opts.cursor,
      },
      maxRetries: opts.maxRetries,
    });
    console.log('Response:', JSON.stringify({ data: res.body, _meta: res.meta }, null, 2).slice(0, 3000));
    return;
  }

  if (opts.mode === 'history-1m') {
    if (!opts.sessionDate) {
      throw new Error('--date YYYY-MM-DD is required when --mode history-1m');
    }
    const res = await requestJson<unknown>(`/v1/derived/heatmap/${opts.ticker}/history-1m`, {
      apiKey: opts.apiKey,
      query: {
        session_date: opts.sessionDate,
        metric: opts.metric,
        cursor: opts.cursor,
      },
      maxRetries: opts.maxRetries,
    });
    console.log('Response:', JSON.stringify({ data: res.body, _meta: res.meta }, null, 2).slice(0, 3000));
    return;
  }

  const res = await requestJson<unknown>(`/v1/derived/heatmap/${opts.ticker}/live`, {
    apiKey: opts.apiKey,
    query: { metric: opts.metric },
    maxRetries: opts.maxRetries,
  });
  console.log('Response:', JSON.stringify({ data: res.body, _meta: res.meta }, null, 2).slice(0, 3000));
}

run().catch((err: unknown) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`\n[ERROR] ${message}`);
  process.exitCode = 1;
});

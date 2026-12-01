import type {
  VisitActionStat,
  VisitAgentStat,
  VisitCountryStat,
  VisitDailyStat,
  VisitHourlyStat,
  VisitOverviewStats,
  VisitStatsResponse,
} from '../../shared/types.ts';
import type { D1DatabaseLike, D1HttpConfig } from './d1Store.ts';
import {
  dayNumberToIsoDate,
  sanitizeCountry,
  sanitizeIp,
  sanitizeUa,
  toHourTs,
} from './visitsTypes.ts';
import type {
  AuthRateLimitRecord,
  VisitRecordInput,
  VisitStatsQuery,
  VisitStore,
} from './visitsTypes.ts';

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS visit_hourly (
  hour_ts INTEGER NOT NULL,
  ip TEXT NOT NULL,
  ua TEXT NOT NULL,
  country TEXT NOT NULL,
  action TEXT NOT NULL,
  cnt INTEGER NOT NULL DEFAULT 1,
  first_ts INTEGER NOT NULL,
  last_ts INTEGER NOT NULL,
  PRIMARY KEY (hour_ts, ip, ua, country, action)
) WITHOUT ROWID`;

const CREATE_AUTH_RATE_LIMIT_SQL = `CREATE TABLE IF NOT EXISTS auth_rate_limit (
  key TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  window_start_ms INTEGER NOT NULL,
  locked_until_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID`;

const SELECT_AUTH_RATE_LIMIT_SQL = `SELECT key, fail_count, window_start_ms, locked_until_ms, updated_at_ms
FROM auth_rate_limit
WHERE key = ?`;

const UPSERT_AUTH_RATE_LIMIT_SQL = `INSERT INTO auth_rate_limit (key, fail_count, window_start_ms, locked_until_ms, updated_at_ms)
VALUES (?, ?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET
  fail_count = excluded.fail_count,
  window_start_ms = excluded.window_start_ms,
  locked_until_ms = excluded.locked_until_ms,
  updated_at_ms = excluded.updated_at_ms`;

const DELETE_AUTH_RATE_LIMIT_SQL = `DELETE FROM auth_rate_limit WHERE key = ?`;

const UPSERT_SQL = `INSERT INTO visit_hourly (hour_ts, ip, ua, country, action, cnt, first_ts, last_ts)
VALUES (?, ?, ?, ?, ?, 1, ?, ?)
ON CONFLICT(hour_ts, ip, ua, country, action) DO UPDATE SET
  cnt = visit_hourly.cnt + 1,
  first_ts = MIN(visit_hourly.first_ts, excluded.first_ts),
  last_ts = MAX(visit_hourly.last_ts, excluded.last_ts)`;

interface SqlExecutor {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
}

class D1BindingExec implements SqlExecutor {
  private readonly db: D1DatabaseLike;

  constructor(db: D1DatabaseLike) {
    this.db = db;
  }

  async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.db.prepare(sql).bind(...params).all<T>();
    return res.results ?? [];
  }

  async run(sql: string, params: unknown[] = []): Promise<void> {
    await this.db.prepare(sql).bind(...params).run();
  }
}

class D1HttpExec implements SqlExecutor {
  private readonly endpoint: string;
  private readonly apiToken: string;

  constructor(cfg: D1HttpConfig) {
    this.endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfg.accountId)}/d1/database/${encodeURIComponent(cfg.databaseId)}/query`;
    this.apiToken = cfg.apiToken;
  }

  async queryAll<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    });
    const json = (await res.json()) as {
      success?: boolean;
      errors?: Array<{ message?: string }>;
      result?: Array<{ results?: T[] }>;
    };
    if (!res.ok || json.success === false) {
      const msg = json.errors?.map((e) => e.message).join('; ') || `HTTP ${res.status}`;
      throw new Error(`Cloudflare D1 HTTP error: ${msg}`);
    }
    return json.result?.[0]?.results ?? [];
  }

  async run(sql: string, params: unknown[] = []): Promise<void> {
    await this.queryAll(sql, params);
  }
}

function buildWhereClause(query: VisitStatsQuery): { whereSql: string; params: unknown[] } {
  const clauses: string[] = [];
  const params: unknown[] = [];

  if (query.rangeDays > 0) {
    const fromHourTs = toHourTs(Date.now() - query.rangeDays * 86_400_000);
    clauses.push('hour_ts >= ?');
    params.push(fromHourTs);
  }
  if (query.action) {
    clauses.push('action = ?');
    params.push(query.action);
  }
  if (query.country) {
    clauses.push('country = ?');
    params.push(query.country.toUpperCase());
  }

  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  return { whereSql, params };
}

class BaseD1VisitStore implements VisitStore {
  readonly backendName: string;
  readonly locationLabel: string;
  private readonly exec: SqlExecutor;
  private initialized = false;

  constructor(backendName: string, locationLabel: string, exec: SqlExecutor) {
    this.backendName = backendName;
    this.locationLabel = locationLabel;
    this.exec = exec;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    await this.exec.run(CREATE_TABLE_SQL);
    await this.exec.run(CREATE_AUTH_RATE_LIMIT_SQL);
    this.initialized = true;
  }

  async record(input: VisitRecordInput): Promise<void> {
    const tsMs = typeof input.tsMs === 'number' && Number.isFinite(input.tsMs) ? Math.round(input.tsMs) : Date.now();
    const hourTs = toHourTs(tsMs);
    const params = [
      hourTs,
      sanitizeIp(input.ip),
      sanitizeUa(input.ua),
      sanitizeCountry(input.country),
      input.action,
      tsMs,
      tsMs,
    ];
    try {
      await this.exec.run(UPSERT_SQL, params);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('no such table')) {
        await this.init();
        await this.exec.run(UPSERT_SQL, params);
      } else {
        throw err;
      }
    }
  }

  async getStats(query: VisitStatsQuery): Promise<VisitStatsResponse> {
    await this.init();
    const { whereSql, params } = buildWhereClause(query);
    const tzOffsetMin = Number.isFinite(query.tzOffsetMin)
      ? Math.max(-720, Math.min(840, Math.round(query.tzOffsetMin)))
      : 480;
    const tzOffsetMs = tzOffsetMin * 60_000;

    // Visitor identity = <ip, ua>; raw IP is NEVER selected or returned.
    const personExpr = `ip || char(31) || ua`;

    const [overviewRows, hourlyRows, dailyRows, countryRows, agentRows, actionRows] = await Promise.all([
      this.exec.queryAll<{
        total_actions: number | null;
        unique_visitors: number | null;
        site_visits: number | null;
        site_visit_visitors: number | null;
        countries_count: number | null;
        agents_count: number | null;
        first_ts: number | null;
        last_ts: number | null;
      }>(
        `SELECT
           COALESCE(SUM(cnt), 0) AS total_actions,
           COUNT(DISTINCT ${personExpr}) AS unique_visitors,
           COALESCE(SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END), 0) AS site_visits,
           COUNT(DISTINCT CASE WHEN action = 'visit_site' THEN ${personExpr} END) AS site_visit_visitors,
           COUNT(DISTINCT country) AS countries_count,
           COUNT(DISTINCT ua) AS agents_count,
           MIN(first_ts) AS first_ts,
           MAX(last_ts) AS last_ts
         FROM visit_hourly
         ${whereSql}`,
        params,
      ),
      this.exec.queryAll<{
        hour_ts: number;
        unique_visitors: number;
        total_actions: number;
        site_visits: number;
      }>(
        `SELECT
           hour_ts,
           COUNT(DISTINCT ${personExpr}) AS unique_visitors,
           SUM(cnt) AS total_actions,
           SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits
         FROM visit_hourly
         ${whereSql}
         GROUP BY hour_ts
         ORDER BY hour_ts DESC
         LIMIT 336`,
        params,
      ),
      this.exec.queryAll<{
        day_num: number;
        unique_visitors: number;
        total_actions: number;
        site_visits: number;
      }>(
        `SELECT
           CAST((hour_ts + ?) / 86400000 AS INTEGER) AS day_num,
           COUNT(DISTINCT ${personExpr}) AS unique_visitors,
           SUM(cnt) AS total_actions,
           SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits
         FROM visit_hourly
         ${whereSql}
         GROUP BY day_num
         ORDER BY day_num DESC
         LIMIT 180`,
        [tzOffsetMs, ...params],
      ),
      this.exec.queryAll<{
        country: string;
        unique_visitors: number;
        total_actions: number;
        site_visits: number;
        last_ts: number;
      }>(
        `SELECT
           country,
           COUNT(DISTINCT ${personExpr}) AS unique_visitors,
           SUM(cnt) AS total_actions,
           SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits,
           MAX(last_ts) AS last_ts
         FROM visit_hourly
         ${whereSql}
         GROUP BY country
         ORDER BY unique_visitors DESC, total_actions DESC
         LIMIT 100`,
        params,
      ),
      this.exec.queryAll<{
        ua: string;
        unique_visitors: number;
        total_actions: number;
        site_visits: number;
        last_ts: number;
      }>(
        `SELECT
           ua,
           COUNT(DISTINCT ${personExpr}) AS unique_visitors,
           SUM(cnt) AS total_actions,
           SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits,
           MAX(last_ts) AS last_ts
         FROM visit_hourly
         ${whereSql}
         GROUP BY ua
         ORDER BY unique_visitors DESC, total_actions DESC
         LIMIT 100`,
        params,
      ),
      this.exec.queryAll<{
        action: string;
        unique_visitors: number;
        total_actions: number;
        first_ts: number;
        last_ts: number;
      }>(
        `SELECT
           action,
           COUNT(DISTINCT ${personExpr}) AS unique_visitors,
           SUM(cnt) AS total_actions,
           MIN(first_ts) AS first_ts,
           MAX(last_ts) AS last_ts
         FROM visit_hourly
         ${whereSql}
         GROUP BY action
         ORDER BY total_actions DESC`,
        params,
      ),
    ]);

    const ov = overviewRows[0];
    const overview: VisitOverviewStats = {
      totalActions: Number(ov?.total_actions ?? 0),
      uniqueVisitors: Number(ov?.unique_visitors ?? 0),
      siteVisits: Number(ov?.site_visits ?? 0),
      siteVisitVisitors: Number(ov?.site_visit_visitors ?? 0),
      countriesCount: Number(ov?.countries_count ?? 0),
      agentsCount: Number(ov?.agents_count ?? 0),
      firstTs: ov?.first_ts != null ? Number(ov.first_ts) : null,
      lastTs: ov?.last_ts != null ? Number(ov.last_ts) : null,
    };

    const hourly: VisitHourlyStat[] = hourlyRows.map((r) => ({
      hourTs: Number(r.hour_ts),
      uniqueVisitors: Number(r.unique_visitors),
      totalActions: Number(r.total_actions),
      siteVisits: Number(r.site_visits),
    }));

    const daily: VisitDailyStat[] = dailyRows.map((r) => ({
      day: dayNumberToIsoDate(Number(r.day_num)),
      uniqueVisitors: Number(r.unique_visitors),
      totalActions: Number(r.total_actions),
      siteVisits: Number(r.site_visits),
    }));

    const byCountry: VisitCountryStat[] = countryRows.map((r) => ({
      country: r.country,
      uniqueVisitors: Number(r.unique_visitors),
      totalActions: Number(r.total_actions),
      siteVisits: Number(r.site_visits),
      lastTs: Number(r.last_ts),
    }));

    const byAgent: VisitAgentStat[] = agentRows.map((r) => ({
      ua: r.ua,
      uniqueVisitors: Number(r.unique_visitors),
      totalActions: Number(r.total_actions),
      siteVisits: Number(r.site_visits),
      lastTs: Number(r.last_ts),
    }));

    const byAction: VisitActionStat[] = actionRows.map((r) => ({
      action: r.action,
      uniqueVisitors: Number(r.unique_visitors),
      totalActions: Number(r.total_actions),
      firstTs: Number(r.first_ts),
      lastTs: Number(r.last_ts),
    }));

    return {
      rangeDays: query.rangeDays,
      tzOffsetMin,
      actionFilter: query.action ?? null,
      countryFilter: query.country ? query.country.toUpperCase() : null,
      generatedAtMs: Date.now(),
      backendName: this.backendName,
      overview,
      hourly,
      daily,
      byCountry,
      byAgent,
      byAction,
    };
  }

  private async runWithAutoInit<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('no such table')) {
        this.initialized = false;
        await this.init();
        return await fn();
      }
      throw err;
    }
  }

  async getAuthRateLimit(key: string): Promise<AuthRateLimitRecord | null> {
    const rows = await this.runWithAutoInit(() =>
      this.exec.queryAll<{
        key: string;
        fail_count: number;
        window_start_ms: number;
        locked_until_ms: number;
        updated_at_ms: number;
      }>(SELECT_AUTH_RATE_LIMIT_SQL, [key]),
    );
    const row = rows[0];
    if (!row) return null;
    return {
      key: String(row.key),
      failCount: Number(row.fail_count),
      windowStartMs: Number(row.window_start_ms),
      lockedUntilMs: Number(row.locked_until_ms),
      updatedAtMs: Number(row.updated_at_ms),
    };
  }

  async upsertAuthRateLimit(record: AuthRateLimitRecord): Promise<void> {
    await this.runWithAutoInit(() =>
      this.exec.run(UPSERT_AUTH_RATE_LIMIT_SQL, [
        record.key,
        record.failCount,
        record.windowStartMs,
        record.lockedUntilMs,
        record.updatedAtMs,
      ]),
    );
  }

  async deleteAuthRateLimit(key: string): Promise<void> {
    await this.runWithAutoInit(() => this.exec.run(DELETE_AUTH_RATE_LIMIT_SQL, [key]));
  }
}

export function createD1BindingVisitStore(
  db: D1DatabaseLike,
  name = 'spx-visits-db',
): VisitStore {
  return new BaseD1VisitStore('cloudflare-d1', name, new D1BindingExec(db));
}

export function createD1HttpVisitStore(cfg: D1HttpConfig): VisitStore {
  return new BaseD1VisitStore(
    'cloudflare-d1-http',
    `D1(${cfg.databaseId.slice(0, 8)}...)`,
    new D1HttpExec(cfg),
  );
}

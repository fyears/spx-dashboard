import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  VisitActionStat,
  VisitAgentStat,
  VisitCountryStat,
  VisitDailyStat,
  VisitHourlyStat,
  VisitOverviewStats,
  VisitStatsResponse,
} from '../../shared/types.ts';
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

export class SqliteVisitStore implements VisitStore {
  readonly backendName = 'node:sqlite (visits.db)';
  readonly locationLabel: string;
  private readonly db: DatabaseSync;

  constructor(dbPath = resolve(process.cwd(), 'data', 'visits.db')) {
    this.locationLabel = dbPath;
    const dir = dirname(dbPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
  }

  async init(): Promise<void> {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS visit_hourly (
        hour_ts INTEGER NOT NULL,
        ip TEXT NOT NULL,
        ua TEXT NOT NULL,
        country TEXT NOT NULL,
        action TEXT NOT NULL,
        cnt INTEGER NOT NULL DEFAULT 1,
        first_ts INTEGER NOT NULL,
        last_ts INTEGER NOT NULL,
        PRIMARY KEY (hour_ts, ip, ua, country, action)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS auth_rate_limit (
        key TEXT PRIMARY KEY,
        fail_count INTEGER NOT NULL DEFAULT 0,
        window_start_ms INTEGER NOT NULL,
        locked_until_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
  }

  async record(input: VisitRecordInput): Promise<void> {
    const tsMs = typeof input.tsMs === 'number' && Number.isFinite(input.tsMs) ? Math.round(input.tsMs) : Date.now();
    const hourTs = toHourTs(tsMs);
    this.db
      .prepare(
        `INSERT INTO visit_hourly (hour_ts, ip, ua, country, action, cnt, first_ts, last_ts)
         VALUES (?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(hour_ts, ip, ua, country, action) DO UPDATE SET
           cnt = visit_hourly.cnt + 1,
           first_ts = MIN(visit_hourly.first_ts, excluded.first_ts),
           last_ts = MAX(visit_hourly.last_ts, excluded.last_ts)`,
      )
      .run(
        hourTs,
        sanitizeIp(input.ip),
        sanitizeUa(input.ua),
        sanitizeCountry(input.country),
        input.action,
        tsMs,
        tsMs,
      );
  }

  async getStats(query: VisitStatsQuery): Promise<VisitStatsResponse> {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (query.rangeDays > 0) {
      clauses.push('hour_ts >= ?');
      params.push(toHourTs(Date.now() - query.rangeDays * 86_400_000));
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
    const tzOffsetMin = Number.isFinite(query.tzOffsetMin)
      ? Math.max(-720, Math.min(840, Math.round(query.tzOffsetMin)))
      : 480;
    const tzOffsetMs = tzOffsetMin * 60_000;
    const personExpr = `ip || char(31) || ua`;

    const ov = this.db
      .prepare(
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
      )
      .get(...params) as {
      total_actions: number | null;
      unique_visitors: number | null;
      site_visits: number | null;
      site_visit_visitors: number | null;
      countries_count: number | null;
      agents_count: number | null;
      first_ts: number | null;
      last_ts: number | null;
    } | undefined;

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

    const hourlyRows = this.db
      .prepare(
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
      )
      .all(...params) as Array<{
      hour_ts: number;
      unique_visitors: number;
      total_actions: number;
      site_visits: number;
    }>;

    const dailyRows = this.db
      .prepare(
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
      )
      .all(tzOffsetMs, ...params) as Array<{
      day_num: number;
      unique_visitors: number;
      total_actions: number;
      site_visits: number;
    }>;

    const countryRows = this.db
      .prepare(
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
      )
      .all(...params) as Array<{
      country: string;
      unique_visitors: number;
      total_actions: number;
      site_visits: number;
      last_ts: number;
    }>;

    const agentRows = this.db
      .prepare(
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
      )
      .all(...params) as Array<{
      ua: string;
      unique_visitors: number;
      total_actions: number;
      site_visits: number;
      last_ts: number;
    }>;

    const actionRows = this.db
      .prepare(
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
      )
      .all(...params) as Array<{
      action: string;
      unique_visitors: number;
      total_actions: number;
      first_ts: number;
      last_ts: number;
    }>;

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

  async getAuthRateLimit(key: string): Promise<AuthRateLimitRecord | null> {
    const row = this.db
      .prepare(
        `SELECT key, fail_count, window_start_ms, locked_until_ms, updated_at_ms
         FROM auth_rate_limit
         WHERE key = ?`,
      )
      .get(key) as
      | {
          key: string;
          fail_count: number;
          window_start_ms: number;
          locked_until_ms: number;
          updated_at_ms: number;
        }
      | undefined;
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
    this.db
      .prepare(
        `INSERT INTO auth_rate_limit (key, fail_count, window_start_ms, locked_until_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           fail_count = excluded.fail_count,
           window_start_ms = excluded.window_start_ms,
           locked_until_ms = excluded.locked_until_ms,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .run(
        record.key,
        record.failCount,
        record.windowStartMs,
        record.lockedUntilMs,
        record.updatedAtMs,
      );
  }

  async deleteAuthRateLimit(key: string): Promise<void> {
    this.db.prepare('DELETE FROM auth_rate_limit WHERE key = ?').run(key);
  }
}

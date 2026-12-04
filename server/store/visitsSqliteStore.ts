import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { VisitStatsResponse } from '../../shared/types.ts';
import {
  assembleVisitStatsResponse,
  buildVisitStatsQueries,
  buildVisitWhereClause,
  sanitizeCountry,
  sanitizeIp,
  sanitizeUa,
  sanitizeUsername,
  toHourTs,
} from './visitsTypes.ts';
import type {
  AuthRateLimitRecord,
  RawVisitActionRow,
  RawVisitAgentRow,
  RawVisitCountryRow,
  RawVisitDailyRow,
  RawVisitHourlyRow,
  RawVisitOverviewRow,
  RawVisitUserActionRow,
  RawVisitUserRow,
  VisitRecordInput,
  VisitStatsQuery,
  VisitStore,
} from './visitsTypes.ts';

export class SqliteVisitStore implements VisitStore {
  readonly backendName = 'node:sqlite (visits.db)';
  readonly locationLabel: string;
  private readonly db: DatabaseSync;
  private initialized = false;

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
    if (this.initialized) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS visit_hourly (
        hour_ts INTEGER NOT NULL,
        ip TEXT NOT NULL,
        ua TEXT NOT NULL,
        country TEXT NOT NULL,
        action TEXT NOT NULL,
        username TEXT NOT NULL DEFAULT '',
        cnt INTEGER NOT NULL DEFAULT 1,
        first_ts INTEGER NOT NULL,
        last_ts INTEGER NOT NULL,
        PRIMARY KEY (hour_ts, ip, ua, country, action, username)
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS auth_rate_limit (
        key TEXT PRIMARY KEY,
        fail_count INTEGER NOT NULL DEFAULT 0,
        window_start_ms INTEGER NOT NULL,
        locked_until_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);

    const cols = this.db.prepare('PRAGMA table_info(visit_hourly)').all() as Array<{ name: string }>;
    const hasUsername = cols.some((c) => String(c.name).toLowerCase() === 'username');
    if (!hasUsername) {
      this.db.exec('BEGIN IMMEDIATE;');
      try {
        this.db.exec(`
          DROP TABLE IF EXISTS visit_hourly_v2;
          CREATE TABLE visit_hourly_v2 (
            hour_ts INTEGER NOT NULL,
            ip TEXT NOT NULL,
            ua TEXT NOT NULL,
            country TEXT NOT NULL,
            action TEXT NOT NULL,
            username TEXT NOT NULL DEFAULT '',
            cnt INTEGER NOT NULL DEFAULT 1,
            first_ts INTEGER NOT NULL,
            last_ts INTEGER NOT NULL,
            PRIMARY KEY (hour_ts, ip, ua, country, action, username)
          ) WITHOUT ROWID;
          INSERT INTO visit_hourly_v2 (hour_ts, ip, ua, country, action, username, cnt, first_ts, last_ts)
          SELECT hour_ts, ip, ua, country, action, '', cnt, first_ts, last_ts FROM visit_hourly;
          DROP TABLE visit_hourly;
          ALTER TABLE visit_hourly_v2 RENAME TO visit_hourly;
          COMMIT;
        `);
      } catch (err) {
        this.db.exec('ROLLBACK;');
        throw err;
      }
    }

    this.initialized = true;
  }

  async record(input: VisitRecordInput): Promise<void> {
    await this.init();
    const tsMs = typeof input.tsMs === 'number' && Number.isFinite(input.tsMs) ? Math.round(input.tsMs) : Date.now();
    const hourTs = toHourTs(tsMs);
    this.db
      .prepare(
        `INSERT INTO visit_hourly (hour_ts, ip, ua, country, action, username, cnt, first_ts, last_ts)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
         ON CONFLICT(hour_ts, ip, ua, country, action, username) DO UPDATE SET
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
        sanitizeUsername(input.username),
        tsMs,
        tsMs,
      );
  }

  async getStats(query: VisitStatsQuery): Promise<VisitStatsResponse> {
    await this.init();
    const { whereSql, params, tzOffsetMin, tzOffsetMs, normalizedUserFilter } =
      buildVisitWhereClause(query);
    const sqls = buildVisitStatsQueries(whereSql);

    const queryAll = <T>(sql: string, ...args: Array<string | number>): T[] =>
      this.db.prepare(sql).all(...args) as unknown as T[];

    const ov = this.db.prepare(sqls.overviewSql).get(...params) as unknown as
      | RawVisitOverviewRow
      | undefined;
    const hourlyRows = queryAll<RawVisitHourlyRow>(sqls.hourlySql, ...params);
    const dailyRows = queryAll<RawVisitDailyRow>(sqls.dailySql, tzOffsetMs, ...params);
    const countryRows = queryAll<RawVisitCountryRow>(sqls.countrySql, ...params);
    const agentRows = queryAll<RawVisitAgentRow>(sqls.agentSql, ...params);
    const actionRows = queryAll<RawVisitActionRow>(sqls.actionSql, ...params);
    const userRows = queryAll<RawVisitUserRow>(sqls.userSql, ...params);
    const userActionRows = queryAll<RawVisitUserActionRow>(sqls.userActionSql, ...params);

    return assembleVisitStatsResponse({
      query,
      tzOffsetMin,
      normalizedUserFilter,
      backendName: this.backendName,
      overviewRow: ov,
      hourlyRows,
      dailyRows,
      countryRows,
      agentRows,
      actionRows,
      userRows,
      userActionRows,
    });
  }

  async getAuthRateLimit(key: string): Promise<AuthRateLimitRecord | null> {
    await this.init();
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
    await this.init();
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
    await this.init();
    this.db.prepare('DELETE FROM auth_rate_limit WHERE key = ?').run(key);
  }
}

import type { VisitStatsResponse } from '../../shared/types.ts';
import type { D1DatabaseLike, D1HttpConfig } from './d1Store.ts';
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

const CREATE_TABLE_SQL = `CREATE TABLE IF NOT EXISTS visit_hourly (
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
) WITHOUT ROWID`;

const MIGRATE_VISIT_HOURLY_STMTS = [
  'DROP TABLE IF EXISTS visit_hourly_v2',
  `CREATE TABLE visit_hourly_v2 (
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
  ) WITHOUT ROWID`,
  `INSERT INTO visit_hourly_v2 (hour_ts, ip, ua, country, action, username, cnt, first_ts, last_ts)
   SELECT hour_ts, ip, ua, country, action, '', cnt, first_ts, last_ts
   FROM visit_hourly`,
  'DROP TABLE visit_hourly',
  'ALTER TABLE visit_hourly_v2 RENAME TO visit_hourly',
];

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

const UPSERT_SQL = `INSERT INTO visit_hourly (hour_ts, ip, ua, country, action, username, cnt, first_ts, last_ts)
VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
ON CONFLICT(hour_ts, ip, ua, country, action, username) DO UPDATE SET
  cnt = visit_hourly.cnt + 1,
  first_ts = MIN(visit_hourly.first_ts, excluded.first_ts),
  last_ts = MAX(visit_hourly.last_ts, excluded.last_ts)`;

function isRecoverableSchemaError(err: unknown): boolean {
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    msg.includes('no such table') ||
    msg.includes('no column named') ||
    msg.includes('no such column') ||
    msg.includes('on conflict')
  );
}

interface SqlExecutor {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<void>;
  batch(stmts: string[]): Promise<void>;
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

  async batch(stmts: string[]): Promise<void> {
    if (stmts.length === 0) return;
    await this.db.batch(stmts.map((s) => this.db.prepare(s)));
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

  async batch(stmts: string[]): Promise<void> {
    for (const s of stmts) {
      await this.run(s);
    }
  }
}

class BaseD1VisitStore implements VisitStore {
  readonly backendName: string;
  readonly locationLabel: string;
  private readonly exec: SqlExecutor;
  private initialized = false;
  private initPromise: Promise<void> | null = null;

  constructor(backendName: string, locationLabel: string, exec: SqlExecutor) {
    this.backendName = backendName;
    this.locationLabel = locationLabel;
    this.exec = exec;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    if (this.initPromise) return this.initPromise;

    this.initPromise = (async () => {
      await this.exec.run(CREATE_TABLE_SQL);
      await this.exec.run(CREATE_AUTH_RATE_LIMIT_SQL);
      const cols = await this.exec.queryAll<{ name: string }>('PRAGMA table_info(visit_hourly)');
      const hasUsername = cols.some((c) => String(c.name).toLowerCase() === 'username');
      if (!hasUsername) {
        // Rebuild WITHOUT ROWID table atomically so historical rows keep username=''
        await this.exec.batch(MIGRATE_VISIT_HOURLY_STMTS);
      }
      this.initialized = true;
    })().finally(() => {
      this.initPromise = null;
    });

    return this.initPromise;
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
      sanitizeUsername(input.username),
      tsMs,
      tsMs,
    ];
    try {
      await this.exec.run(UPSERT_SQL, params);
    } catch (err) {
      if (isRecoverableSchemaError(err)) {
        this.initialized = false;
        await this.init();
        await this.exec.run(UPSERT_SQL, params);
      } else {
        throw err;
      }
    }
  }

  async getStats(query: VisitStatsQuery): Promise<VisitStatsResponse> {
    await this.init();
    const { whereSql, params, tzOffsetMin, tzOffsetMs, normalizedUserFilter } =
      buildVisitWhereClause(query);
    const sqls = buildVisitStatsQueries(whereSql);

    const [
      overviewRows,
      hourlyRows,
      dailyRows,
      countryRows,
      agentRows,
      actionRows,
      userRows,
      userActionRows,
    ] = await Promise.all([
      this.exec.queryAll<RawVisitOverviewRow>(sqls.overviewSql, params),
      this.exec.queryAll<RawVisitHourlyRow>(sqls.hourlySql, params),
      this.exec.queryAll<RawVisitDailyRow>(sqls.dailySql, [tzOffsetMs, ...params]),
      this.exec.queryAll<RawVisitCountryRow>(sqls.countrySql, params),
      this.exec.queryAll<RawVisitAgentRow>(sqls.agentSql, params),
      this.exec.queryAll<RawVisitActionRow>(sqls.actionSql, params),
      this.exec.queryAll<RawVisitUserRow>(sqls.userSql, params),
      this.exec.queryAll<RawVisitUserActionRow>(sqls.userActionSql, params),
    ]);

    return assembleVisitStatsResponse({
      query,
      tzOffsetMin,
      normalizedUserFilter,
      backendName: this.backendName,
      overviewRow: overviewRows[0],
      hourlyRows,
      dailyRows,
      countryRows,
      agentRows,
      actionRows,
      userRows,
      userActionRows,
    });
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

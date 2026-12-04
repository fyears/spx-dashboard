import type {
  VisitAction,
  VisitActionStat,
  VisitAgentStat,
  VisitCountryStat,
  VisitDailyStat,
  VisitHourlyStat,
  VisitOverviewStats,
  VisitStatsResponse,
  VisitUserActionStat,
  VisitUserStat,
} from '../../shared/types.ts';

export const ANONYMOUS_USER_FILTER = '__anonymous__';
export const PERSON_IDENTITY_EXPR = `ip || char(31) || ua`;

export interface VisitRecordInput {
  ip: string;
  ua: string;
  country: string;
  action: VisitAction;
  username?: string | null;
  tsMs?: number;
}

export interface VisitStatsQuery {
  /** Number of days to look back (e.g. 1, 7, 30, 90); 0 means all time. */
  rangeDays: number;
  /** Timezone offset in minutes from UTC (e.g. 480 for UTC+8, -240 for EDT). */
  tzOffsetMin: number;
  /** Optional filter by action. */
  action?: string | null;
  /** Optional filter by country code. */
  country?: string | null;
  /** Optional filter by username (`ANONYMOUS_USER_FILTER` for anonymous/legacy rows). */
  user?: string | null;
}

export interface AuthRateLimitRecord {
  key: string;
  failCount: number;
  windowStartMs: number;
  lockedUntilMs: number;
  updatedAtMs: number;
}

export interface AuthRateLimitStore {
  getAuthRateLimit(key: string): Promise<AuthRateLimitRecord | null>;
  upsertAuthRateLimit(record: AuthRateLimitRecord): Promise<void>;
  deleteAuthRateLimit(key: string): Promise<void>;
}

export interface VisitStore extends AuthRateLimitStore {
  readonly backendName: string;
  readonly locationLabel: string;
  init(): Promise<void>;
  record(input: VisitRecordInput): Promise<void>;
  getStats(query: VisitStatsQuery): Promise<VisitStatsResponse>;
}

const HOUR_MS = 3_600_000;

export function toHourTs(tsMs: number): number {
  return Math.floor(tsMs / HOUR_MS) * HOUR_MS;
}

export function sanitizeIp(raw: string | null | undefined): string {
  const s = (raw ?? '').trim();
  if (!s) return 'unknown';
  return s.slice(0, 64);
}

export function sanitizeUa(raw: string | null | undefined): string {
  const s = (raw ?? '').trim().replace(/\s+/g, ' ');
  if (!s) return 'unknown';
  return s.slice(0, 256);
}

export function sanitizeCountry(raw: string | null | undefined): string {
  const s = (raw ?? '').trim().toUpperCase();
  if (!s || s.length > 8) return 'XX';
  return s;
}

export function sanitizeUsername(raw: string | null | undefined): string {
  const s = (raw ?? '')
    .trim()
    .replace(/[\r\n\t\x00-\x1f\x7f]/g, '');
  if (!s) return '';
  return s.slice(0, 64);
}

function buildClientHintsUa(headers: Headers): string {
  const chUa = headers.get('sec-ch-ua')?.trim();
  const chPlatform = headers.get('sec-ch-ua-platform')?.trim().replace(/^"|"$/g, '');
  const chMobile = headers.get('sec-ch-ua-mobile')?.trim();
  if (!chUa && !chPlatform) return '';
  const parts: string[] = [];
  if (chUa) parts.push(chUa);
  if (chPlatform) parts.push(chPlatform);
  if (chMobile === '?1') parts.push('Mobile');
  else if (chMobile === '?0') parts.push('Desktop');
  return parts.length > 0 ? `CH: ${parts.join(' | ')}` : '';
}

function resolveUserAgent(headers: Headers): string {
  const primary = headers.get('user-agent')?.trim();
  if (primary) return sanitizeUa(primary);

  const clientUa = headers.get('x-client-ua')?.trim();
  if (clientUa) return sanitizeUa(clientUa);

  const proxyUa =
    headers.get('x-original-user-agent')?.trim() ||
    headers.get('x-device-user-agent')?.trim();
  if (proxyUa) return sanitizeUa(proxyUa);

  const clientHints = buildClientHintsUa(headers);
  if (clientHints) return sanitizeUa(clientHints);

  return 'unknown';
}

export function extractRequestVisitorInfo(
  request: Request,
  fallbackIp?: string,
): { ip: string; ua: string; country: string } {
  const cfIp = request.headers.get('cf-connecting-ip');
  const xff = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip');
  const ip = sanitizeIp(cfIp || xff || realIp || fallbackIp);

  const ua = resolveUserAgent(request.headers);

  const cfObjCountry = (request as Request & { cf?: { country?: string } }).cf?.country;
  const headerCountry = request.headers.get('cf-ipcountry');
  const country = sanitizeCountry(headerCountry || cfObjCountry);

  return { ip, ua, country };
}

export function dayNumberToIsoDate(dayNum: number): string {
  const d = new Date(dayNum * 86_400_000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export interface VisitWhereClause {
  whereSql: string;
  params: Array<string | number>;
  tzOffsetMin: number;
  tzOffsetMs: number;
  normalizedUserFilter: string | null;
}

export function buildVisitWhereClause(query: VisitStatsQuery): VisitWhereClause {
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

  let normalizedUserFilter: string | null = null;
  if (query.user === ANONYMOUS_USER_FILTER) {
    clauses.push("username = ''");
    normalizedUserFilter = ANONYMOUS_USER_FILTER;
  } else if (query.user) {
    const cleanUser = sanitizeUsername(query.user);
    if (cleanUser) {
      clauses.push('username = ?');
      params.push(cleanUser);
      normalizedUserFilter = cleanUser;
    }
  }

  const tzOffsetMin = Number.isFinite(query.tzOffsetMin)
    ? Math.max(-720, Math.min(840, Math.round(query.tzOffsetMin)))
    : 480;
  return {
    whereSql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
    tzOffsetMin,
    tzOffsetMs: tzOffsetMin * 60_000,
    normalizedUserFilter,
  };
}

export interface RawVisitOverviewRow {
  total_actions: number | null;
  unique_visitors: number | null;
  site_visits: number | null;
  site_visit_visitors: number | null;
  countries_count: number | null;
  agents_count: number | null;
  users_count: number | null;
  first_ts: number | null;
  last_ts: number | null;
}

export interface RawVisitHourlyRow {
  hour_ts: number;
  unique_visitors: number;
  total_actions: number;
  site_visits: number;
}

export interface RawVisitDailyRow {
  day_num: number;
  unique_visitors: number;
  total_actions: number;
  site_visits: number;
}

export interface RawVisitCountryRow {
  country: string;
  unique_visitors: number;
  total_actions: number;
  site_visits: number;
  last_ts: number;
}

export interface RawVisitAgentRow {
  ua: string;
  unique_visitors: number;
  total_actions: number;
  site_visits: number;
  last_ts: number;
}

export interface RawVisitActionRow {
  action: string;
  unique_visitors: number;
  total_actions: number;
  first_ts: number;
  last_ts: number;
}

export interface RawVisitUserRow {
  username: string;
  unique_visitors: number;
  total_actions: number;
  site_visits: number;
  first_ts: number;
  last_ts: number;
}

export interface RawVisitUserActionRow {
  username: string;
  action: string;
  unique_visitors: number;
  total_actions: number;
  first_ts: number;
  last_ts: number;
}

export function buildVisitStatsQueries(whereSql: string): {
  overviewSql: string;
  hourlySql: string;
  dailySql: string;
  countrySql: string;
  agentSql: string;
  actionSql: string;
  userSql: string;
  userActionSql: string;
} {
  // Visitor identity = <ip, ua>; raw IP is NEVER selected or returned.
  const p = PERSON_IDENTITY_EXPR;
  return {
    overviewSql: `SELECT
      COALESCE(SUM(cnt), 0) AS total_actions,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      COALESCE(SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END), 0) AS site_visits,
      COUNT(DISTINCT CASE WHEN action = 'visit_site' THEN ${p} END) AS site_visit_visitors,
      COUNT(DISTINCT country) AS countries_count,
      COUNT(DISTINCT ua) AS agents_count,
      COUNT(DISTINCT CASE WHEN username <> '' THEN username END) AS users_count,
      MIN(first_ts) AS first_ts,
      MAX(last_ts) AS last_ts
    FROM visit_hourly
    ${whereSql}`,
    hourlySql: `SELECT
      hour_ts,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits
    FROM visit_hourly
    ${whereSql}
    GROUP BY hour_ts
    ORDER BY hour_ts DESC
    LIMIT 336`,
    dailySql: `SELECT
      CAST((hour_ts + ?) / 86400000 AS INTEGER) AS day_num,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits
    FROM visit_hourly
    ${whereSql}
    GROUP BY day_num
    ORDER BY day_num DESC
    LIMIT 180`,
    countrySql: `SELECT
      country,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits,
      MAX(last_ts) AS last_ts
    FROM visit_hourly
    ${whereSql}
    GROUP BY country
    ORDER BY unique_visitors DESC, total_actions DESC
    LIMIT 100`,
    agentSql: `SELECT
      ua,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits,
      MAX(last_ts) AS last_ts
    FROM visit_hourly
    ${whereSql}
    GROUP BY ua
    ORDER BY unique_visitors DESC, total_actions DESC
    LIMIT 100`,
    actionSql: `SELECT
      action,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      MIN(first_ts) AS first_ts,
      MAX(last_ts) AS last_ts
    FROM visit_hourly
    ${whereSql}
    GROUP BY action
    ORDER BY total_actions DESC`,
    userSql: `SELECT
      username,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      SUM(CASE WHEN action = 'visit_site' THEN cnt ELSE 0 END) AS site_visits,
      MIN(first_ts) AS first_ts,
      MAX(last_ts) AS last_ts
    FROM visit_hourly
    ${whereSql}
    GROUP BY username
    ORDER BY total_actions DESC, last_ts DESC
    LIMIT 100`,
    userActionSql: `SELECT
      username,
      action,
      COUNT(DISTINCT ${p}) AS unique_visitors,
      SUM(cnt) AS total_actions,
      MIN(first_ts) AS first_ts,
      MAX(last_ts) AS last_ts
    FROM visit_hourly
    ${whereSql}
    GROUP BY username, action
    ORDER BY last_ts DESC, total_actions DESC
    LIMIT 200`,
  };
}

export function assembleVisitStatsResponse(input: {
  query: VisitStatsQuery;
  tzOffsetMin: number;
  normalizedUserFilter: string | null;
  backendName: string;
  overviewRow: RawVisitOverviewRow | undefined;
  hourlyRows: RawVisitHourlyRow[];
  dailyRows: RawVisitDailyRow[];
  countryRows: RawVisitCountryRow[];
  agentRows: RawVisitAgentRow[];
  actionRows: RawVisitActionRow[];
  userRows: RawVisitUserRow[];
  userActionRows: RawVisitUserActionRow[];
}): VisitStatsResponse {
  const ov = input.overviewRow;
  const overview: VisitOverviewStats = {
    totalActions: Number(ov?.total_actions ?? 0),
    uniqueVisitors: Number(ov?.unique_visitors ?? 0),
    siteVisits: Number(ov?.site_visits ?? 0),
    siteVisitVisitors: Number(ov?.site_visit_visitors ?? 0),
    countriesCount: Number(ov?.countries_count ?? 0),
    agentsCount: Number(ov?.agents_count ?? 0),
    usersCount: Number(ov?.users_count ?? 0),
    firstTs: ov?.first_ts != null ? Number(ov.first_ts) : null,
    lastTs: ov?.last_ts != null ? Number(ov.last_ts) : null,
  };

  const hourly: VisitHourlyStat[] = input.hourlyRows.map((r) => ({
    hourTs: Number(r.hour_ts),
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    siteVisits: Number(r.site_visits),
  }));

  const daily: VisitDailyStat[] = input.dailyRows.map((r) => ({
    day: dayNumberToIsoDate(Number(r.day_num)),
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    siteVisits: Number(r.site_visits),
  }));

  const byCountry: VisitCountryStat[] = input.countryRows.map((r) => ({
    country: r.country,
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    siteVisits: Number(r.site_visits),
    lastTs: Number(r.last_ts),
  }));

  const byAgent: VisitAgentStat[] = input.agentRows.map((r) => ({
    ua: r.ua,
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    siteVisits: Number(r.site_visits),
    lastTs: Number(r.last_ts),
  }));

  const byAction: VisitActionStat[] = input.actionRows.map((r) => ({
    action: r.action,
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    firstTs: Number(r.first_ts),
    lastTs: Number(r.last_ts),
  }));

  const byUser: VisitUserStat[] = input.userRows.map((r) => ({
    username: String(r.username ?? ''),
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    siteVisits: Number(r.site_visits),
    firstTs: Number(r.first_ts),
    lastTs: Number(r.last_ts),
  }));

  const byUserAction: VisitUserActionStat[] = input.userActionRows.map((r) => ({
    username: String(r.username ?? ''),
    action: r.action,
    uniqueVisitors: Number(r.unique_visitors),
    totalActions: Number(r.total_actions),
    firstTs: Number(r.first_ts),
    lastTs: Number(r.last_ts),
  }));

  return {
    rangeDays: input.query.rangeDays,
    tzOffsetMin: input.tzOffsetMin,
    actionFilter: input.query.action ?? null,
    countryFilter: input.query.country ? input.query.country.toUpperCase() : null,
    userFilter: input.normalizedUserFilter,
    viewerUsername: null,
    generatedAtMs: Date.now(),
    backendName: input.backendName,
    overview,
    hourly,
    daily,
    byCountry,
    byAgent,
    byAction,
    byUser,
    byUserAction,
  };
}

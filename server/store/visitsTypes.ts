import type { VisitAction, VisitStatsResponse } from '../../shared/types.ts';

export interface VisitRecordInput {
  ip: string;
  ua: string;
  country: string;
  action: VisitAction;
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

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

export interface VisitStore {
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

export function extractRequestVisitorInfo(
  request: Request,
  fallbackIp?: string,
): { ip: string; ua: string; country: string } {
  const cfIp = request.headers.get('cf-connecting-ip');
  const xff = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const realIp = request.headers.get('x-real-ip');
  const ip = sanitizeIp(cfIp || xff || realIp || fallbackIp);

  const ua = sanitizeUa(request.headers.get('user-agent'));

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

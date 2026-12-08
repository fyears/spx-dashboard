import { isUsTradingDayStr } from '../shared/usHolidays.ts';

export type UsMarketWindowKind = 'RTH' | 'EXTENDED' | 'OVERNIGHT' | 'CLOSED';

export interface EtClockSnapshot {
  dateStr: string;
  prevDateStr: string;
  nextDateStr: string;
  weekday: string;
  hour: number;
  minute: number;
  second: number;
  mins: number;
  hms: string;
  isTradingDay: boolean;
  isNextTradingDay: boolean;
}

export interface UsMarketWindowState {
  clock: EtClockSnapshot;
  window: UsMarketWindowKind;
  /** Yehangshe SIP extended + regular hours: Mon-Fri 04:00..20:05 ET */
  isYehangsheHours: boolean;
  /** US regular cash & SPXW 0DTE option session: Mon-Fri 09:28..16:02 ET */
  isRth: boolean;
  /** Yehangshe 5m Heatmap & Opening/Closing Dealer GEX window: Mon-Fri 09:31..16:15 ET */
  isHeatmapWindow: boolean;
  /** Blue Ocean / Futu overnight session: Sun 19:58..Mon 04:02 .. Fri 04:02 ET (skip holidays) */
  isFutuOvernight: boolean;
  shouldBeAwake: boolean;
}

const etPartsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  weekday: 'short',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});

function addCalendarDays(dateStr: string, delta: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d!));
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

export function getEtClockSnapshot(nowMs = Date.now()): EtClockSnapshot {
  const parts = etPartsFmt.formatToParts(new Date(nowMs));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  const dateStr = `${get('year')}-${get('month')}-${get('day')}`;
  const weekday = get('weekday');
  const hour = Number(get('hour')) % 24;
  const minute = Number(get('minute'));
  const second = Number(get('second'));
  const mins = hour * 60 + minute;
  const hms = `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:${String(second).padStart(2, '0')}`;
  const prevDateStr = addCalendarDays(dateStr, -1);
  const nextDateStr = addCalendarDays(dateStr, 1);
  return {
    dateStr,
    prevDateStr,
    nextDateStr,
    weekday,
    hour,
    minute,
    second,
    mins,
    hms,
    isTradingDay: isUsTradingDayStr(dateStr),
    isNextTradingDay: isUsTradingDayStr(nextDateStr),
  };
}

/**
 * Converts a wall-clock ET date + hour + minute into exact UTC epoch milliseconds (DST-aware).
 */
export function etWallTimeToEpochMs(dateStr: string, hour: number, minute: number): number {
  const [y, m, d] = dateStr.split('-').map(Number);
  if (!y || !m || !d) return Date.now();
  const targetH = String(hour).padStart(2, '0');
  const targetM = String(minute).padStart(2, '0');
  for (const utcOffsetH of [4, 5]) {
    const candidateMs = Date.UTC(y, m - 1, d, hour + utcOffsetH, minute, 0, 0);
    const snap = getEtClockSnapshot(candidateMs);
    if (
      snap.dateStr === dateStr &&
      String(snap.hour).padStart(2, '0') === targetH &&
      String(snap.minute).padStart(2, '0') === targetM
    ) {
      return candidateMs;
    }
  }
  return Date.UTC(y, m - 1, d, hour + 5, minute, 0, 0);
}

export function getUsMarketWindowState(
  nowMs = Date.now(),
  hasFutuOAuth = false,
  forceWakeUntilMs = 0,
): UsMarketWindowState {
  const clock = getEtClockSnapshot(nowMs);
  const { mins, isTradingDay, isNextTradingDay } = clock;

  const isYehangsheHours = isTradingDay && mins >= 4 * 60 && mins <= 20 * 60 + 5;
  const isRth = isTradingDay && mins >= 9 * 60 + 28 && mins <= 16 * 60 + 2;
  const isHeatmapWindow = isTradingDay && mins >= 9 * 60 + 31 && mins <= 16 * 60 + 15;
  const isOvernightMorning = isTradingDay && mins < 4 * 60 + 2;
  const isOvernightNight = isNextTradingDay && mins >= 19 * 60 + 58;
  const isFutuOvernight = !isYehangsheHours && (isOvernightMorning || isOvernightNight);

  let window: UsMarketWindowKind = 'CLOSED';
  if (isRth) window = 'RTH';
  else if (isYehangsheHours) window = 'EXTENDED';
  else if (isFutuOvernight) window = 'OVERNIGHT';

  const shouldBeAwake =
    isYehangsheHours || (isFutuOvernight && hasFutuOAuth) || nowMs < forceWakeUntilMs;

  return {
    clock,
    window,
    isYehangsheHours,
    isRth,
    isHeatmapWindow,
    isFutuOvernight,
    shouldBeAwake,
  };
}

/**
 * CME US equity index futures (ESmain / NQmain) active sync window:
 * Covers Mon-Fri 00:00-17:24 ET (including 25m delayed-quote catch-up buffer after 17:00 settle),
 * skips the 17:25-17:59 ET daily maintenance halt, and resumes Sun-Thu 18:00-23:59 ET
 * whenever the next calendar day is a US trading day.
 */
export function isCmeFuturesSyncWindow(clock: EtClockSnapshot): boolean {
  if (clock.mins < 17 * 60 + 25) return clock.isTradingDay;
  if (clock.mins < 18 * 60) return false;
  return clock.isNextTradingDay;
}

/**
 * Futu official constituent-volume cash index 1m sync window (09:31-16:10 ET on trading days).
 */
export function isFutuIndexSyncWindow(clock: EtClockSnapshot): boolean {
  return clock.isTradingDay && clock.mins >= 9 * 60 + 31 && clock.mins <= 16 * 60 + 10;
}

/**
 * End-of-day daily bars (ktype=2) + daily_mappings recomputation window (16:05-16:45 ET on trading days).
 */
export function isFutuEodSyncWindow(clock: EtClockSnapshot): boolean {
  return clock.isTradingDay && clock.mins >= 16 * 60 + 5 && clock.mins <= 16 * 60 + 45;
}

/**
 * Futu Blue Ocean overnight stock/ETF 1m sync window:
 * Active throughout Sun-Thu 19:58..04:00 ET (skipping holidays) plus a 15-minute
 * post-overnight wrap-up (04:00..04:15 ET on trading days) so the final 03:55..03:59 ET
 * bars upgrade cleanly to official `futu-cur-1m`.
 */
export function isFutuOvernightStocksSyncWindow(clock: EtClockSnapshot): boolean {
  const isOvernightMorning = clock.isTradingDay && clock.mins <= 4 * 60 + 15;
  const isOvernightNight = clock.isNextTradingDay && clock.mins >= 19 * 60 + 58;
  return isOvernightMorning || isOvernightNight;
}

/**
 * Computes the next scheduled wake time (epoch ms) when the DO enters hibernation:
 * - If Futu OAuth is present, wakes before next 19:58 ET overnight open or 03:58 ET pre-market open
 * - Otherwise wakes at 03:58 ET before the next Yehangshe trading day open
 */
export function computeNextCollectorWakeMs(nowMs: number, hasFutuOAuth: boolean): number {
  const clock = getEtClockSnapshot(nowMs);
  const candidates: number[] = [];

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    const d = addCalendarDays(clock.dateStr, offsetDays);
    if (isUsTradingDayStr(d)) {
      const preMs = etWallTimeToEpochMs(d, 3, 58);
      if (preMs > nowMs + 10_000) candidates.push(preMs);
    }
    if (hasFutuOAuth && isUsTradingDayStr(addCalendarDays(d, 1))) {
      const nightMs = etWallTimeToEpochMs(d, 19, 58);
      if (nightMs > nowMs + 10_000) candidates.push(nightMs);
    }
  }

  candidates.sort((a, b) => a - b);
  return candidates[0] ?? nowMs + 6 * 3600_000;
}

/**
 * Builds SPXW OCC option contract codes WITHOUT the `O:` prefix (required by Yehangshe `option-quotes` channel).
 * Subscribes paired Call+Put strikes in `[-15..+15]` (for Put-Call Parity + ITM Liquidity) and dense OTM wings
 * (`-85..-20` Puts, `+20..+70` Calls) for clean P10..C10 coverage without wasting slots on deep ITM quotes.
 */
const PAIRED_ATM_STRIKE_OFFSETS = [-15, -10, -5, 0, 5, 10, 15] as const;
const OTM_PUT_WING_OFFSETS = [-85, -70, -55, -45, -35, -30, -25, -20] as const;
const OTM_CALL_WING_OFFSETS = [20, 25, 30, 35, 45, 55, 70] as const;

export function buildSpxw0dteContracts(
  expiryDate: string,
  centerSpot: number,
  _halfSteps = 13,
): string[] {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryDate);
  if (!m || !(centerSpot > 0)) return [];
  const yymmdd = `${m[1]!.slice(2)}${m[2]!}${m[3]!}`;
  const centerStrike = Math.round(centerSpot / 5) * 5;
  const contracts: string[] = [];
  const encodeOcc = (k: number, right: 'C' | 'P') =>
    `SPXW${yymmdd}${right}${String(Math.round(k * 1000)).padStart(8, '0')}`;

  for (const offset of OTM_PUT_WING_OFFSETS) {
    const k = centerStrike + offset;
    if (k > 0) contracts.push(encodeOcc(k, 'P'));
  }
  for (const offset of PAIRED_ATM_STRIKE_OFFSETS) {
    const k = centerStrike + offset;
    if (k > 0) {
      contracts.push(encodeOcc(k, 'C'));
      contracts.push(encodeOcc(k, 'P'));
    }
  }
  for (const offset of OTM_CALL_WING_OFFSETS) {
    const k = centerStrike + offset;
    if (k > 0) contracts.push(encodeOcc(k, 'C'));
  }
  return contracts;
}

export function parseOccContract(raw: string): {
  root: string;
  expiry: string;
  right: 'CALL' | 'PUT';
  strike: number;
  occNoPrefix: string;
} | null {
  const clean = raw.startsWith('O:') ? raw.slice(2) : raw;
  const m = /^([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$/.exec(clean);
  if (!m) return null;
  const [, root, yy, mo, dd, cp, strikeRaw] = m;
  const strike = Number(strikeRaw) / 1000;
  if (!Number.isFinite(strike) || strike <= 0) return null;
  return {
    root: root!,
    expiry: `20${yy!}-${mo!}-${dd!}`,
    right: cp === 'C' ? 'CALL' : 'PUT',
    strike,
    occNoPrefix: clean,
  };
}

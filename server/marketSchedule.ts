import { isUsTradingDayStr } from '../shared/usHolidays.ts';

export type UsMarketWindowKind = 'RTH' | 'EXTENDED' | 'OVERNIGHT' | 'CLOSED';
export type CollectorFutuWsMode = 'overnight' | 'rth-index';

// Code-embedded single source of truth for Cloudflare Cron & Durable Object activation cadence.
// Keep aligned with `wrangler.example.toml` / local `wrangler.toml` (`crons = ["*/15 * * * *"]`)
// and `docs/03-data-pipeline-storage-cost.md`.
export const COLLECTOR_SCHEDULE_SPEC = {
  cloudflareCron: '*/15 * * * *',
  doWatchdogIntervalMs: 60_000,
  doWakeEtTimes: ['04:00', '07:28', '19:58', '20:06', '20:13'] as const,
  r2D1ExportCronUtcMinute: 15,
  r2D1EodFinalizeEtTime: '20:30',
  windowsEt: {
    yhsEquities: 'Mon-Fri 04:00-20:05 ET (stock-trades, index-price)',
    rth: 'Mon-Fri 09:28-16:02 ET (cash index + 0DTE SPXW + Flow Pulse)',
    spxGthMorning: 'Mon-Fri 00:00-09:16 ET (SPXW Cboe GTH NBBO + Skewbot + Straddle)',
    spxGthNight: 'Sun-Thu 20:13-23:59 ET pre-trading eve (SPXW Cboe GTH next-day expiry)',
    spxCurb: 'Mon-Fri 16:03-17:02 ET (Cboe Curb rolled next-day SPXW + SPX Flow HIRO)',
    yhsFlow: 'Mon-Fri 07:28-17:02 ET (/v1/flow/stream: 07:30 ETF pre, RTH, 16:00-17:00 Curb)',
    heatmap: 'Mon-Fri 09:31-16:15 ET (RTH-only 5m Heatmap & Open/Close GEX)',
    futuOvernight: 'Sun-Thu 19:58-04:02 ET (!isYehangsheHours, runs concurrently with SPXW GTH)',
    futuRthIndex: 'Mon-Fri 09:28-16:02 ET (US..SPX / US..NDX live WS constituent volume alongside YHS)',
    cmeFutures: 'Sun 18:00-Fri 17:24 ET (daily 17:25-17:59 ET maintenance halt)',
  },
} as const;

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
  /** Cboe GTH morning session: Mon-Fri 00:00..09:16 ET (trading days) */
  isSpxGthMorning: boolean;
  /** Cboe GTH night session: Sun-Thu 20:13..23:59 ET when next calendar day is a trading day */
  isSpxGthNight: boolean;
  /** True during Cboe GTH morning or night sessions */
  isSpxGthWindow: boolean;
  /** Cboe Curb post-close session: Mon-Fri 16:03..17:02 ET (uses next trading day expiry) */
  isSpxCurbWindow: boolean;
  /** True whenever SPXW option-quotes stream is active (GTH Morning + RTH + Curb + GTH Night) */
  isSpxOptionQuoteWindow: boolean;
  /** Active SPXW front expiry ISO date for option-quotes / Skewbot / SPX straddle, or null when closed */
  activeSpxOptionExpiry: string | null;
  /** Yehangshe /v1/flow/stream window: Mon-Fri 07:28..17:02 ET (ETF pre-market 07:30 + RTH + 17:00 Curb) */
  isYehangsheFlowWindow: boolean;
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

/**
 * Returns the next US equity/option trading day strictly after `dateStr` (skipping weekends and US holidays).
 */
export function getNextUsTradingDayStr(dateStr: string): string {
  for (let offset = 1; offset <= 10; offset++) {
    const candidate = addCalendarDays(dateStr, offset);
    if (isUsTradingDayStr(candidate)) return candidate;
  }
  return addCalendarDays(dateStr, 1);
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
  hasYehangsheKey = true,
): UsMarketWindowState {
  const clock = getEtClockSnapshot(nowMs);
  const { dateStr, nextDateStr, mins, isTradingDay, isNextTradingDay } = clock;

  const isYehangsheHours = isTradingDay && mins >= 4 * 60 && mins <= 20 * 60 + 5;
  const isRth = isTradingDay && mins >= 9 * 60 + 28 && mins <= 16 * 60 + 2;
  const isSpxGthMorning = isTradingDay && mins < 9 * 60 + 17;
  const isSpxGthNight = isNextTradingDay && mins >= 20 * 60 + 13;
  const isSpxGthWindow = isSpxGthMorning || isSpxGthNight;
  const isSpxCurbWindow = isTradingDay && mins >= 16 * 60 + 3 && mins <= 17 * 60 + 2;
  const isSpxOptionQuoteWindow = (isTradingDay && mins <= 17 * 60 + 2) || isSpxGthNight;
  const isYehangsheFlowWindow = isTradingDay && mins >= 7 * 60 + 28 && mins <= 17 * 60 + 2;
  const isHeatmapWindow = isTradingDay && mins >= 9 * 60 + 31 && mins <= 16 * 60 + 15;
  const isOvernightMorning = isTradingDay && mins < 4 * 60 + 2;
  const isOvernightNight = isNextTradingDay && mins >= 19 * 60 + 58;
  const isFutuOvernight = !isYehangsheHours && (isOvernightMorning || isOvernightNight);

  let activeSpxOptionExpiry: string | null = null;
  if (isTradingDay && mins <= 16 * 60 + 2) {
    activeSpxOptionExpiry = dateStr;
  } else if (isSpxCurbWindow) {
    activeSpxOptionExpiry = getNextUsTradingDayStr(dateStr);
  } else if (isSpxGthNight) {
    activeSpxOptionExpiry = nextDateStr;
  }

  let window: UsMarketWindowKind = 'CLOSED';
  if (isRth) window = 'RTH';
  else if (isYehangsheHours) window = 'EXTENDED';
  else if (isFutuOvernight || isSpxGthWindow) window = 'OVERNIGHT';

  const shouldBeAwake =
    isYehangsheHours ||
    (isSpxOptionQuoteWindow && hasYehangsheKey) ||
    (isYehangsheFlowWindow && hasYehangsheKey) ||
    (isFutuOvernight && hasFutuOAuth) ||
    nowMs < forceWakeUntilMs;

  return {
    clock,
    window,
    isYehangsheHours,
    isRth,
    isSpxGthMorning,
    isSpxGthNight,
    isSpxGthWindow,
    isSpxCurbWindow,
    isSpxOptionQuoteWindow,
    activeSpxOptionExpiry,
    isYehangsheFlowWindow,
    isHeatmapWindow,
    isFutuOvernight,
    shouldBeAwake,
  };
}

/**
 * Resolves which Futu WebSocket subscription mode the Durable Object collector should maintain:
 * - `'overnight'`: Blue Ocean overnight stocks/ETFs + CME futures (19:58-04:02 ET)
 * - `'rth-index'`: Cash index live constituent volume (`US..SPX`, `US..NDX`) during RTH (09:28-16:02 ET)
 * - `null`: Futu OAuth unavailable or outside active Futu WS windows
 */
export function resolveCollectorFutuWsMode(
  win: Pick<UsMarketWindowState, 'isFutuOvernight' | 'isRth'>,
  hasFutuOAuth: boolean,
): CollectorFutuWsMode | null {
  if (!hasFutuOAuth) return null;
  if (win.isFutuOvernight) return 'overnight';
  if (win.isRth) return 'rth-index';
  return null;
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
 * - Every trading day: wakes at `04:00 ET` (SIP premarket open) and `07:28 ET` (when Yehangshe Key is present)
 * - Every pre-trading evening (`Sun–Thu`, excluding holidays):
 *   - `19:58 ET` / `20:06 ET` if Futu OAuth is present (Blue Ocean overnight open / post-SIP handover)
 *   - `20:13 ET` if Yehangshe Key is present (Cboe GTH Night open for next trading day's SPXW)
 */
export function computeNextCollectorWakeMs(
  nowMs: number,
  hasFutuOAuth: boolean,
  hasYehangsheKey = true,
): number {
  const clock = getEtClockSnapshot(nowMs);
  const candidates: number[] = [];

  for (let offsetDays = 0; offsetDays <= 7; offsetDays++) {
    const d = addCalendarDays(clock.dateStr, offsetDays);
    if (isUsTradingDayStr(d)) {
      const preMs = etWallTimeToEpochMs(d, 4, 0);
      if (preMs > nowMs + 10_000) candidates.push(preMs);
      if (hasYehangsheKey) {
        const flowPreMs = etWallTimeToEpochMs(d, 7, 28);
        if (flowPreMs > nowMs + 10_000) candidates.push(flowPreMs);
      }
    }
    if (isUsTradingDayStr(addCalendarDays(d, 1))) {
      if (hasFutuOAuth) {
        const nightMs = etWallTimeToEpochMs(d, 19, 58);
        if (nightMs > nowMs + 10_000) candidates.push(nightMs);
        const handoverMs = etWallTimeToEpochMs(d, 20, 6);
        if (handoverMs > nowMs + 10_000) candidates.push(handoverMs);
      }
      if (hasYehangsheKey) {
        const gthNightMs = etWallTimeToEpochMs(d, 20, 13);
        if (gthNightMs > nowMs + 10_000) candidates.push(gthNightMs);
      }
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

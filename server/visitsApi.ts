import type { VisitAction } from '../shared/types.ts';
import { extractRequestVisitorInfo, sanitizeUsername } from './store/visitsTypes.ts';
import type { VisitStore } from './store/visitsTypes.ts';

/**
 * Strictly non-blocking, fail-safe visit logger.
 * Never throws, never delays or impacts the main response.
 */
export function recordVisitNonBlocking(
  visitStore: VisitStore | null | undefined,
  request: Request,
  action: VisitAction,
  waitUntil?: (promise: Promise<unknown>) => void,
  fallbackIp?: string,
  username?: string | null,
): void {
  if (!visitStore) return;
  try {
    const { ip, ua, country } = extractRequestVisitorInfo(request, fallbackIp);
    const cleanUser = sanitizeUsername(username);
    const task = visitStore
      .record({ ip, ua, country, action, username: cleanUser, tsMs: Date.now() })
      .catch(() => {
        // Swallow analytics storage errors so main dashboard is never affected
      });
    if (waitUntil) {
      waitUntil(task);
    }
  } catch {
    // Never propagate errors
  }
}

export async function handleVisitsStatsRequest(
  url: URL,
  visitStore: VisitStore | null | undefined,
  viewerUsername?: string | null,
): Promise<Response> {
  if (!visitStore) {
    return new Response(
      JSON.stringify({ error: 'VISITS_DB is not configured' }),
      {
        status: 503,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-store',
        },
      },
    );
  }

  const daysRaw = url.searchParams.get('days');
  let rangeDays = 7;
  if (daysRaw !== null && daysRaw.trim() !== '') {
    const parsed = Number(daysRaw);
    if (Number.isFinite(parsed) && parsed >= 0) {
      rangeDays = Math.min(365, Math.round(parsed));
    }
  }

  const tzRaw = url.searchParams.get('tzOffsetMin');
  let tzOffsetMin = 480; // default UTC+8
  if (tzRaw !== null && tzRaw.trim() !== '') {
    const parsed = Number(tzRaw);
    if (Number.isFinite(parsed)) {
      tzOffsetMin = Math.max(-720, Math.min(840, Math.round(parsed)));
    }
  }

  const actionParam = url.searchParams.get('action')?.trim() || null;
  const countryParam = url.searchParams.get('country')?.trim().toUpperCase() || null;
  const userParam = url.searchParams.get('user')?.trim() || null;
  const cleanViewer = sanitizeUsername(viewerUsername) || null;

  try {
    const stats = await visitStore.getStats({
      rangeDays,
      tzOffsetMin,
      action: actionParam,
      country: countryParam,
      user: userParam,
    });
    stats.viewerUsername = cleanViewer;
    return new Response(JSON.stringify(stats), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      },
    });
  } catch (err) {
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : String(err) }),
      {
        status: 500,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'private, no-store',
        },
      },
    );
  }
}

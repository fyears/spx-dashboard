const LEGACY_CREDENTIAL_STORAGE_KEYS = [
  'spx-dashboard.futuOAuth.v1',
  'spx-dashboard.futuOAuthPending.v1',
  'spx-dashboard.yehangsheApiKey.v1',
  'spx-dashboard.yehangsheHeatmapKey.v1',
  'spx-dashboard.yhsWsPendingBars.v1',
] as const;

interface StorageLike {
  removeItem(key: string): void;
}

/**
 * Removes any legacy third-party OAuth/API key entries left in `localStorage`
 * from earlier client-side versions so credentials stay exclusively server-side.
 */
export function purgeLegacyBrowserSecrets(storage?: StorageLike | null): void {
  const target =
    storage !== undefined
      ? storage
      : typeof localStorage !== 'undefined'
        ? localStorage
        : null;
  if (!target) return;
  for (const key of LEGACY_CREDENTIAL_STORAGE_KEYS) {
    try {
      target.removeItem(key);
    } catch {
      // ignore storage access errors
    }
  }
}

let interceptorInstalled = false;

/**
 * Wraps same-origin `/api/*` fetches to enforce `X-Client-UA` reporting and
 * automatic reload when the server responds with `401` (`X-Site-Auth-Required: 1`).
 * Never attaches or persists third-party API keys or OAuth tokens in browser storage.
 */
export function installApiAuthFetchInterceptor(): void {
  if (typeof window === 'undefined') return;
  purgeLegacyBrowserSecrets();
  if (interceptorInstalled) return;
  interceptorInstalled = true;
  const origFetch = window.fetch.bind(window);

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    const isSameOriginApi =
      urlStr.startsWith('/api/') ||
      urlStr.startsWith(`${window.location.origin}/api/`);

    if (!isSameOriginApi) {
      return origFetch(input, init);
    }

    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    if (
      !headers.has('X-Client-UA') &&
      typeof navigator !== 'undefined' &&
      typeof navigator.userAgent === 'string' &&
      navigator.userAgent.trim().length > 0
    ) {
      headers.set('X-Client-UA', navigator.userAgent.trim().slice(0, 256));
    }

    const res = await origFetch(input, { ...init, headers });
    if (res.status === 401 && res.headers.get('X-Site-Auth-Required') === '1') {
      window.location.reload();
      return res;
    }
    return res;
  };
}

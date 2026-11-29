const STORAGE_KEY_FUTU_OAUTH = 'spx-dashboard.futuOAuth.v1';
const STORAGE_KEY_FUTU_OAUTH_PENDING = 'spx-dashboard.futuOAuthPending.v1';

export function getStoredFutuOAuth(): string | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FUTU_OAUTH);
    return raw && raw.trim().length > 0 ? raw : null;
  } catch {
    return null;
  }
}

export function setStoredFutuOAuth(data: unknown): void {
  try {
    localStorage.setItem(STORAGE_KEY_FUTU_OAUTH, JSON.stringify(data));
  } catch {
    // ignore storage quota errors
  }
}

export function clearStoredFutuOAuth(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_FUTU_OAUTH);
    localStorage.removeItem(STORAGE_KEY_FUTU_OAUTH_PENDING);
  } catch {
    // ignore
  }
}

export function savePendingFutuOAuth(pending: unknown): void {
  try {
    localStorage.setItem(STORAGE_KEY_FUTU_OAUTH_PENDING, JSON.stringify(pending));
  } catch {
    // ignore
  }
}

export function loadPendingFutuOAuth(): unknown {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_FUTU_OAUTH_PENDING);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

export function clearPendingFutuOAuth(): void {
  try {
    localStorage.removeItem(STORAGE_KEY_FUTU_OAUTH_PENDING);
  } catch {
    // ignore
  }
}

let interceptorInstalled = false;

/**
 * Wraps `window.fetch` for same-origin `/api/*` requests so Futu OAuth tokens
 * are read solely from browser `localStorage` (`X-Futu-OAuth` header) and any
 * refreshed tokens returned via `X-Futu-OAuth-Refreshed` are saved back locally.
 */
export function installApiAuthFetchInterceptor(): void {
  if (interceptorInstalled || typeof window === 'undefined') return;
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
    const futuToken = getStoredFutuOAuth();
    if (futuToken && !headers.has('X-Futu-OAuth')) {
      headers.set('X-Futu-OAuth', futuToken);
    }

    const res = await origFetch(input, { ...init, headers });
    const refreshed = res.headers.get('X-Futu-OAuth-Refreshed');
    if (refreshed) {
      try {
        setStoredFutuOAuth(JSON.parse(refreshed));
      } catch {
        // ignore invalid refreshed header
      }
    }
    return res;
  };
}

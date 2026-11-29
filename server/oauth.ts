const OAUTH_BASE = 'https://webapi.futunn.com';
const READ_ONLY_SCOPE = 'quote:read';
const EXPIRY_BUFFER_MS = 60_000;

export interface StoredOAuthData {
  clientId: string;
  redirectUri: string;
  scope: string;
  accessToken: string;
  refreshToken: string;
  expiresAtMs: number;
  updatedAtMs: number;
}

export interface OAuthTokenPersistence {
  load(): Promise<StoredOAuthData | null>;
  save(data: StoredOAuthData): Promise<void>;
  clear(): Promise<void>;
}

interface PendingPkceFlow {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  createdAtMs: number;
}

interface TokenEndpointResp {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  scope?: string;
  error?: string;
  error_description?: string;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function randomBytes(length: number): Uint8Array {
  const arr = new Uint8Array(length);
  crypto.getRandomValues(arr);
  return arr;
}

function randomHex(length: number): string {
  return Array.from(randomBytes(length))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function sha256Base64Url(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return bytesToBase64Url(new Uint8Array(digest));
}

/**
 * Web-Standards OAuth 2.1 + PKCE read-only client (`scope=quote:read`).
 * Zero Node-only dependencies: runs identically on Cloudflare Workers and Node 26 VPS.
 */
export class FutuOAuthManager {
  private readonly persistence: OAuthTokenPersistence;
  private stored: StoredOAuthData | null = null;
  private loaded = false;
  private pendingFlow: PendingPkceFlow | null = null;
  private refreshInFlight: Promise<string | null> | null = null;

  constructor(persistence: OAuthTokenPersistence) {
    this.persistence = persistence;
  }

  async ensureLoaded(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const data = await this.persistence.load();
      if (data && typeof data.accessToken === 'string' && data.accessToken.length > 0) {
        this.stored = data;
      }
    } catch {
      this.stored = null;
    }
  }

  getState(): {
    authorized: boolean;
    scope: string;
    expiresAtMs: number | null;
  } {
    return {
      authorized: Boolean(this.stored?.accessToken),
      scope: this.stored?.scope || READ_ONLY_SCOPE,
      expiresAtMs: this.stored?.expiresAtMs ?? null,
    };
  }

  private async ensureRegisteredClient(redirectUri: string): Promise<string> {
    await this.ensureLoaded();
    if (this.stored?.clientId && this.stored.redirectUri === redirectUri) {
      return this.stored.clientId;
    }
    const res = await fetch(`${OAUTH_BASE}/oauth2/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        client_name: 'SPX Dashboard (Read-Only)',
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        scope: READ_ONLY_SCOPE,
      }),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`OAuth client register failed (HTTP ${res.status}): ${text}`);
    }
    const json = JSON.parse(text) as { client_id?: string };
    if (!json.client_id) {
      throw new Error(`OAuth register response missing client_id: ${text}`);
    }
    if (this.stored) {
      this.stored.clientId = json.client_id;
      this.stored.redirectUri = redirectUri;
    }
    return json.client_id;
  }

  async startReadOnlyFlow(callbackOrigin: string): Promise<{ authUrl: string }> {
    const redirectUri = `${callbackOrigin.replace(/\/$/, '')}/api/oauth/callback`;
    const clientId = await this.ensureRegisteredClient(redirectUri);

    const codeVerifier = bytesToBase64Url(randomBytes(32));
    const codeChallenge = await sha256Base64Url(codeVerifier);
    const state = randomHex(16);

    this.pendingFlow = {
      state,
      codeVerifier,
      redirectUri,
      createdAtMs: Date.now(),
    };

    if (!this.stored) {
      this.stored = {
        clientId,
        redirectUri,
        scope: READ_ONLY_SCOPE,
        accessToken: '',
        refreshToken: '',
        expiresAtMs: 0,
        updatedAtMs: Date.now(),
      };
    }

    const params = new URLSearchParams({
      client_id: clientId,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: READ_ONLY_SCOPE,
      state,
    });

    return {
      authUrl: `${OAUTH_BASE}/oauth2/authorize/confirm?${params.toString()}`,
    };
  }

  async handleCallback(code: string, state: string): Promise<void> {
    await this.ensureLoaded();
    if (!this.pendingFlow || this.pendingFlow.state !== state) {
      throw new Error('Invalid or expired OAuth state. Please click authorize again.');
    }
    if (!this.stored?.clientId) {
      throw new Error('Missing OAuth client_id. Please restart authorization.');
    }
    const flow = this.pendingFlow;
    this.pendingFlow = null;

    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: this.stored.clientId,
      code,
      redirect_uri: flow.redirectUri,
      code_verifier: flow.codeVerifier,
    });

    const res = await fetch(`${OAUTH_BASE}/oauth2/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Token exchange failed (HTTP ${res.status}): ${text}`);
    }
    const json = JSON.parse(text) as TokenEndpointResp;
    if (json.error || !json.access_token) {
      throw new Error(json.error_description || json.error || 'Missing access_token in response');
    }
    const expiresInSec =
      typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 7200;
    const nextData: StoredOAuthData = {
      clientId: this.stored.clientId,
      redirectUri: flow.redirectUri,
      scope: json.scope || READ_ONLY_SCOPE,
      accessToken: json.access_token,
      refreshToken: json.refresh_token || '',
      expiresAtMs: Date.now() + expiresInSec * 1000,
      updatedAtMs: Date.now(),
    };
    this.stored = nextData;
    await this.persistence.save(nextData);
  }

  async getValidAccessToken(): Promise<string | null> {
    await this.ensureLoaded();
    if (!this.stored || !this.stored.accessToken) return null;
    if (Date.now() < this.stored.expiresAtMs - EXPIRY_BUFFER_MS) {
      return this.stored.accessToken;
    }
    if (!this.stored.refreshToken || !this.stored.clientId) {
      return null;
    }
    if (this.refreshInFlight) return this.refreshInFlight;

    this.refreshInFlight = (async () => {
      try {
        const form = new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: this.stored!.clientId,
          refresh_token: this.stored!.refreshToken,
        });
        const res = await fetch(`${OAUTH_BASE}/oauth2/token`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: form.toString(),
        });
        if (!res.ok) {
          console.warn(`[oauth-refresh] HTTP ${res.status}`);
          return null;
        }
        const json = (await res.json()) as TokenEndpointResp;
        if (!json.access_token) return null;
        const expiresInSec =
          typeof json.expires_in === 'number' && json.expires_in > 0 ? json.expires_in : 7200;
        const nextData: StoredOAuthData = {
          clientId: this.stored!.clientId,
          redirectUri: this.stored!.redirectUri,
          scope: json.scope || this.stored!.scope || READ_ONLY_SCOPE,
          accessToken: json.access_token,
          refreshToken: json.refresh_token || this.stored!.refreshToken,
          expiresAtMs: Date.now() + expiresInSec * 1000,
          updatedAtMs: Date.now(),
        };
        this.stored = nextData;
        await this.persistence.save(nextData);
        return nextData.accessToken;
      } catch (err) {
        console.warn('[oauth-refresh]', err instanceof Error ? err.message : err);
        return null;
      } finally {
        this.refreshInFlight = null;
      }
    })();

    return this.refreshInFlight;
  }

  async clearToken(): Promise<void> {
    this.stored = null;
    this.pendingFlow = null;
    await this.persistence.clear();
  }
}

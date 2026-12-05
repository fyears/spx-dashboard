import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_HEATMAP_WATCHLIST, DEFAULT_SPOT_WATCHLIST } from '../shared/types.ts';
import { decryptSecret, encryptSecret, hashPassword } from '../server/accountCrypto.ts';
import { getYehangsheApiKey, handleApiRequest, type AccountContext } from '../server/apiCore.ts';
import { MarketEngine } from '../server/engine.ts';
import { FutuCloudRestClient } from '../server/futuRest.ts';
import { FutuOAuthManager, type OAuthTokenPersistence, type StoredOAuthData } from '../server/oauth.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import { purgeLegacyBrowserSecrets } from '../src/apiAuth.ts';

class TestAccountPersistence implements OAuthTokenPersistence {
  private readonly store: SqliteMarketStore;
  private readonly username: string;
  private readonly masterSecret: string;

  constructor(store: SqliteMarketStore, username: string, masterSecret: string) {
    this.store = store;
    this.username = username;
    this.masterSecret = masterSecret;
  }

  async load(): Promise<StoredOAuthData | null> {
    const acc = await this.store.getAccount(this.username);
    if (!acc?.futuOAuthEnc) return null;
    const plain = await decryptSecret(acc.futuOAuthEnc, this.masterSecret);
    return plain ? (JSON.parse(plain) as StoredOAuthData) : null;
  }

  async save(data: StoredOAuthData): Promise<void> {
    const enc = await encryptSecret(JSON.stringify(data), this.masterSecret);
    await this.store.updateAccountCredentials(this.username, { futuOAuthEnc: enc });
  }

  async clear(): Promise<void> {
    await this.store.updateAccountCredentials(this.username, { futuOAuthEnc: null });
  }
}

describe('backend-only credential storage & OAuth PKCE server flow', () => {
  it('stores PKCE pending state in kv_store, encrypts Futu OAuth in accounts, and never returns raw tokens to browser', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-backend-oauth-'));
    const origFetch = globalThis.fetch;
    try {
      const masterSecret = 'test-master-secret-value-1234';
      const store = new SqliteMarketStore(join(dir, 'market.db'));
      await store.init();
      await store.upsertAccount({
        username: 'trader',
        passwordHash: await hashPassword('test-pw-999999', 10_000),
        yehangsheKeyEnc: await encryptSecret('test-market-key-0001', masterSecret),
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: null,
        updatedAt: Date.now(),
      });

      const oauth = new FutuOAuthManager(new TestAccountPersistence(store, 'trader', masterSecret));
      const rest = new FutuCloudRestClient(() => oauth.getValidAccessToken());
      const engine = new MarketEngine({ store, heatmapStore: null, oauth, rest });
      await engine.init({ skipMarketHydrate: true });

      const fakeAccess = 'dummy-access-token-value-1234';
      const fakeRefresh = 'dummy-refresh-token-value-5678';
      globalThis.fetch = (async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.endsWith('/oauth2/register')) {
          return new Response(JSON.stringify({ client_id: 'test-client-id' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        if (url.endsWith('/oauth2/token')) {
          return new Response(
            JSON.stringify({
              access_token: fakeAccess,
              refresh_token: fakeRefresh,
              expires_in: 7200,
              scope: 'quote:read',
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      }) as typeof fetch;

      const accountCtx: AccountContext = {
        username: 'trader',
        yehangsheApiKey: 'test-market-key-0001',
        yehangsheHeatmapApiKey: null,
        hasFutuOAuth: false,
        futuExpiresAtMs: null,
        futuScope: null,
        settings: {
          spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
          heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
        },
        updatedAt: Date.now(),
        masterSecret,
      };

      const startRes = await handleApiRequest(
        new Request('https://example.com/api/oauth/start', { method: 'POST' }),
        engine,
        { account: accountCtx },
      );
      assert.ok(startRes);
      assert.equal(startRes.status, 200);
      const startText = await startRes.text();
      assert.equal(startText.includes('pending'), false, 'PKCE pending must stay in kv_store, not HTTP JSON');
      const startJson = JSON.parse(startText) as { ok: boolean; authUrl: string };
      assert.equal(startJson.ok, true);
      const state = new URL(startJson.authUrl).searchParams.get('state');
      assert.ok(state && state.length > 10);
      assert.ok(await store.getKv(`futu_oauth_pending:${state}`));

      const exRes = await handleApiRequest(
        new Request('https://example.com/api/oauth/exchange', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ code: 'auth-code-001', state }),
        }),
        engine,
        { account: accountCtx },
      );
      assert.ok(exRes);
      assert.equal(exRes.status, 200);
      assert.equal(exRes.headers.get('X-Futu-OAuth-Refreshed'), null);
      const exText = await exRes.text();
      assert.equal(exText.includes(fakeAccess), false, 'accessToken must never be sent to browser');
      assert.equal(exText.includes(fakeRefresh), false, 'refreshToken must never be sent to browser');
      assert.equal(exText.includes('oauthData'), false, 'oauthData must never be returned');
      const exJson = JSON.parse(exText) as { ok: boolean; scope?: string; expiresAtMs?: number };
      assert.equal(exJson.ok, true);
      assert.equal(exJson.scope, 'quote:read');
      assert.ok(typeof exJson.expiresAtMs === 'number' && exJson.expiresAtMs > Date.now());
      assert.equal(await store.getKv(`futu_oauth_pending:${state}`), null, 'pending state consumed');

      // Encrypted token stored in D1/SQLite account record
      const storedAcc = await store.getAccount('trader');
      assert.ok(storedAcc?.futuOAuthEnc);
      const decrypted = await decryptSecret(storedAcc.futuOAuthEnc, masterSecret);
      assert.ok(decrypted);
      const parsed = JSON.parse(decrypted) as StoredOAuthData;
      assert.equal(parsed.accessToken, fakeAccess);
      assert.equal(parsed.refreshToken, fakeRefresh);

      // Callback HTML must never write localStorage tokens
      const cbRes = await handleApiRequest(
        new Request('https://example.com/api/oauth/callback?code=c1&state=s1'),
        engine,
        { account: accountCtx },
      );
      assert.ok(cbRes);
      const cbHtml = await cbRes.text();
      assert.equal(cbHtml.includes('localStorage.setItem'), false);
    } finally {
      globalThis.fetch = origFetch;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ignores client X-Yehangshe-Api-Key header whenever account context is present', () => {
    const accountCtx: AccountContext = {
      username: 'trader',
      yehangsheApiKey: 'account-market-key',
      yehangsheHeatmapApiKey: 'account-hm-key',
      hasFutuOAuth: false,
      futuExpiresAtMs: null,
      futuScope: null,
      settings: {
        spotWatchlist: [...DEFAULT_SPOT_WATCHLIST],
        heatmapWatchlist: [...DEFAULT_HEATMAP_WATCHLIST],
      },
      updatedAt: Date.now(),
      masterSecret: 'secret',
    };

    const reqWithSpoofedHeader = new Request('https://example.com/api/snapshot', {
      headers: { 'X-Yehangshe-Api-Key': 'spoofed-browser-key' },
    });
    assert.equal(
      getYehangsheApiKey(reqWithSpoofedHeader, { account: accountCtx }, 'market'),
      'account-market-key',
    );
    assert.equal(
      getYehangsheApiKey(reqWithSpoofedHeader, { account: accountCtx }, 'heatmap'),
      'account-hm-key',
    );

    // Without account (open dev mode only), header works as fallback
    assert.equal(
      getYehangsheApiKey(reqWithSpoofedHeader, {}, 'market'),
      'spoofed-browser-key',
    );
  });

  it('purgeLegacyBrowserSecrets scrubs old credential keys while preserving UI prefs', () => {
    const map = new Map<string, string>([
      ['spx-dashboard.futuOAuth.v1', '{"accessToken":"a"}'],
      ['spx-dashboard.futuOAuthPending.v1', '{"state":"s"}'],
      ['spx-dashboard.yehangsheApiKey.v1', 'k1'],
      ['spx-dashboard.yehangsheHeatmapKey.v1', 'k2'],
      ['spx-dashboard.yhsWsPendingBars.v1', '[]'],
      ['spx-dashboard.symbol.v3', 'US..SPX'],
    ]);
    purgeLegacyBrowserSecrets({
      removeItem(key: string) {
        map.delete(key);
      },
    });
    assert.equal(map.has('spx-dashboard.futuOAuth.v1'), false);
    assert.equal(map.has('spx-dashboard.futuOAuthPending.v1'), false);
    assert.equal(map.has('spx-dashboard.yehangsheApiKey.v1'), false);
    assert.equal(map.has('spx-dashboard.yehangsheHeatmapKey.v1'), false);
    assert.equal(map.has('spx-dashboard.yhsWsPendingBars.v1'), false);
    assert.equal(map.get('spx-dashboard.symbol.v3'), 'US..SPX');
  });
});

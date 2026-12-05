import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { hashPassword } from '../server/accountCrypto.ts';
import { handleSiteAuthGate } from '../server/siteAuth.ts';
import type { D1DatabaseLike, D1PreparedStatementLike } from '../server/store/d1Store.ts';
import type { MarketStore, StoredAccountRecord } from '../server/store/types.ts';
import { createD1BindingVisitStore } from '../server/store/visitsD1Store.ts';
import { SqliteVisitStore } from '../server/store/visitsSqliteStore.ts';
import { ANONYMOUS_USER_FILTER } from '../server/store/visitsTypes.ts';
import { handleVisitsStatsRequest, recordVisitNonBlocking } from '../server/visitsApi.ts';

function createLegacyVisitDb(dbPath: string, rows: Array<{ hourTs: number; ip: string; ua: string; country: string; action: string; cnt: number; ts: number }>): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE visit_hourly (
      hour_ts INTEGER NOT NULL,
      ip TEXT NOT NULL,
      ua TEXT NOT NULL,
      country TEXT NOT NULL,
      action TEXT NOT NULL,
      cnt INTEGER NOT NULL DEFAULT 1,
      first_ts INTEGER NOT NULL,
      last_ts INTEGER NOT NULL,
      PRIMARY KEY (hour_ts, ip, ua, country, action)
    ) WITHOUT ROWID;
  `);
  const stmt = db.prepare(
    `INSERT INTO visit_hourly (hour_ts, ip, ua, country, action, cnt, first_ts, last_ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (const r of rows) {
    stmt.run(r.hourTs, r.ip, r.ua, r.country, r.action, r.cnt, r.ts, r.ts);
  }
  return db;
}

function wrapSqliteAsD1(db: DatabaseSync): D1DatabaseLike {
  const makeStmt = (sql: string, bound: unknown[] = []): D1PreparedStatementLike => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async all<T = Record<string, unknown>>() {
      const results = db.prepare(sql).all(...(bound as Array<string | number | null>)) as T[];
      return { results };
    },
    async first<T = Record<string, unknown>>() {
      const row = db.prepare(sql).get(...(bound as Array<string | number | null>)) as T | undefined;
      return row ?? null;
    },
    async run() {
      db.prepare(sql).run(...(bound as Array<string | number | null>));
      return {};
    },
  });

  return {
    prepare(sql: string) {
      return makeStmt(sql);
    },
    async batch(statements: D1PreparedStatementLike[]) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const out: unknown[] = [];
        for (const s of statements) {
          out.push(await s.run());
        }
        db.exec('COMMIT;');
        return out;
      } catch (err) {
        db.exec('ROLLBACK;');
        throw err;
      }
    },
  };
}

describe('visits store migration & actor attribution', () => {
  it('migrates legacy 5-column SqliteVisitStore without losing rows and attributes actors cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-visits-sqlite-'));
    try {
      const dbPath = join(dir, 'visits.db');
      const now = Date.now();
      const hourTs = Math.floor(now / 3_600_000) * 3_600_000;
      const seedDb = createLegacyVisitDb(dbPath, [
        { hourTs: hourTs - 3_600_000, ip: '203.0.113.1', ua: 'LegacyUA/1', country: 'US', action: 'visit_site', cnt: 3, ts: now - 3_600_000 },
        { hourTs: hourTs - 3_600_000, ip: '203.0.113.2', ua: 'LegacyUA/2', country: 'SG', action: 'refresh_ticker', cnt: 2, ts: now - 3_500_000 },
      ]);
      seedDb.close();

      const store = new SqliteVisitStore(dbPath);
      await store.init();
      await store.record({ ip: '198.51.100.10', ua: 'BrowserA', country: 'JP', action: 'visit_visits', username: 'trader', tsMs: now });
      await store.record({ ip: '198.51.100.11', ua: 'BrowserB', country: 'US', action: 'update_levels', username: 'alice', tsMs: now + 1000 });

      const allStats = await store.getStats({ rangeDays: 7, tzOffsetMin: 480 });
      assert.equal(allStats.overview.totalActions, 7);
      assert.equal(allStats.overview.usersCount, 2);
      assert.equal(allStats.byUser.find((u) => u.username === 'trader')?.totalActions, 1);
      assert.equal(allStats.byUser.find((u) => u.username === 'alice')?.totalActions, 1);
      assert.equal(allStats.byUser.find((u) => u.username === '')?.totalActions, 5);
      assert.ok(allStats.byUserAction.some((ua) => ua.username === 'trader' && ua.action === 'visit_visits' && ua.totalActions === 1));

      const traderOnly = await store.getStats({ rangeDays: 7, tzOffsetMin: 480, user: 'trader' });
      assert.equal(traderOnly.userFilter, 'trader');
      assert.equal(traderOnly.overview.totalActions, 1);
      assert.equal(traderOnly.overview.usersCount, 1);

      const anonOnly = await store.getStats({ rangeDays: 7, tzOffsetMin: 480, user: ANONYMOUS_USER_FILTER });
      assert.equal(anonOnly.userFilter, ANONYMOUS_USER_FILTER);
      assert.equal(anonOnly.overview.totalActions, 5);
      assert.equal(anonOnly.overview.usersCount, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-migrates legacy D1BindingVisitStore cleanly on record() and preserves historical rows', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-visits-d1-'));
    try {
      const dbPath = join(dir, 'd1.db');
      const now = Date.now();
      const hourTs = Math.floor(now / 3_600_000) * 3_600_000;
      const seedDb = createLegacyVisitDb(dbPath, [
        { hourTs: hourTs - 7_200_000, ip: '203.0.113.9', ua: 'LegacyD1UA', country: 'HK', action: 'visit_site', cnt: 4, ts: now - 7_200_000 },
      ]);
      const d1Store = createD1BindingVisitStore(wrapSqliteAsD1(seedDb), 'test-d1');

      // Simulate first request hitting record() before getStats()/init()
      await d1Store.record({
        ip: '198.51.100.77',
        ua: 'WorkerUA',
        country: 'US',
        action: 'visit_visits',
        username: 'trader',
        tsMs: now,
      });

      const stats = await d1Store.getStats({ rangeDays: 7, tzOffsetMin: 480 });
      assert.equal(stats.overview.totalActions, 5);
      assert.equal(stats.overview.usersCount, 1);
      assert.equal(stats.byUser.find((u) => u.username === 'trader')?.totalActions, 1);
      assert.equal(stats.byUser.find((u) => u.username === '')?.totalActions, 4);
      seedDb.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('/visits auth gate & actor recording end-to-end', () => {
  it('blocks unauthenticated /visits & /api/visits/stats, records actors on login/visits/logout, and excludes raw IP', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'spx-visits-auth-'));
    try {
      const store = new SqliteVisitStore(join(dir, 'visits.db'));
      await store.init();

      const pw = 'correct-test-password-12345';
      const pwHash = await hashPassword(pw, 10_000);
      const account: StoredAccountRecord = {
        username: 'testuser',
        passwordHash: pwHash,
        yehangsheKeyEnc: null,
        yehangsheHeatmapKeyEnc: null,
        futuOAuthEnc: null,
        settingsJson: null,
        updatedAt: Date.now(),
      };
      const accountStore: Pick<MarketStore, 'getAccount'> = {
        async getAccount(u: string) {
          return u === account.username ? account : null;
        },
      };

      const pendingTasks: Promise<unknown>[] = [];
      const recordVisit = (req: Request, action: Parameters<typeof recordVisitNonBlocking>[2], username?: string | null) =>
        recordVisitNonBlocking(store, req, action, (p) => pendingTasks.push(p), '198.51.100.42', username);

      const gateOpts = {
        sessionSecret: 'test-session-secret-0001',
        accountStore,
        failClosedIfUnset: true,
        rateLimitStore: store,
        recordVisit,
        failDelayMs: 0,
      };

      // 1. Unauthenticated /visits & /visits.html -> 401 login HTML
      for (const path of ['/visits', '/visits.html']) {
        const res = await handleSiteAuthGate(
          new Request(`https://example.com${path}`, {
            headers: { 'User-Agent': 'TestBrowser/1.0', 'CF-IPCountry': 'US' },
          }),
          gateOpts,
        );
        assert.ok(res.response);
        assert.equal(res.response.status, 401);
        assert.equal(res.username, null);
        assert.match(res.response.headers.get('content-type') ?? '', /text\/html/i);
        assert.equal(res.response.headers.get('cache-control'), 'no-store');
      }

      // 2. Unauthenticated /api/visits/stats -> 401 JSON with X-Site-Auth-Required: 1
      {
        const res = await handleSiteAuthGate(
          new Request('https://example.com/api/visits/stats', {
            headers: { 'User-Agent': 'TestBrowser/1.0' },
          }),
          gateOpts,
        );
        assert.ok(res.response);
        assert.equal(res.response.status, 401);
        assert.equal(res.response.headers.get('X-Site-Auth-Required'), '1');
        const body = (await res.response.json()) as { code?: string };
        assert.equal(body.code, 'SITE_AUTH_REQUIRED');
      }

      // 3. Wrong password attempt records submitted username
      {
        const res = await handleSiteAuthGate(
          new Request('https://example.com/api/auth/login', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'TestBrowser/1.0',
              'CF-IPCountry': 'US',
            },
            body: JSON.stringify({ username: 'testuser', password: 'wrong-password' }),
          }),
          gateOpts,
        );
        assert.ok(res.response);
        assert.equal(res.response.status, 401);
      }

      // 4. Valid login sets cookie and records auth_password_success with testuser
      let cookieHeader = '';
      {
        const res = await handleSiteAuthGate(
          new Request('https://example.com/api/auth/login', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'TestBrowser/1.0',
              'CF-IPCountry': 'US',
            },
            body: JSON.stringify({ username: 'testuser', password: pw }),
          }),
          gateOpts,
        );
        assert.ok(res.response);
        assert.equal(res.response.status, 200);
        assert.equal(res.username, 'testuser');
        const setCookie = res.response.headers.get('set-cookie') ?? '';
        cookieHeader = setCookie.split(';')[0] ?? '';
        assert.ok(cookieHeader.startsWith('spx_site_auth='));
      }

      // 5. Authenticated /visits passes gate and stats API attaches viewerUsername
      {
        const visitsReq = new Request('https://example.com/visits', {
          headers: { Cookie: cookieHeader, 'User-Agent': 'TestBrowser/1.0', 'CF-IPCountry': 'US' },
        });
        const gate = await handleSiteAuthGate(visitsReq, gateOpts);
        assert.equal(gate.response, null);
        assert.equal(gate.username, 'testuser');
        recordVisit(visitsReq, 'visit_visits', gate.username);
      }

      // 6. Logout clears cookie and records auth_logout for testuser
      {
        const logoutRes = await handleSiteAuthGate(
          new Request('https://example.com/api/auth/logout', {
            method: 'POST',
            headers: { Cookie: cookieHeader, 'User-Agent': 'TestBrowser/1.0', 'CF-IPCountry': 'US' },
          }),
          gateOpts,
        );
        assert.ok(logoutRes.response);
        assert.equal(logoutRes.response.status, 200);
        assert.match(logoutRes.response.headers.get('set-cookie') ?? '', /Max-Age=0/);
      }

      await Promise.all(pendingTasks);

      const statsRes = await handleVisitsStatsRequest(
        new URL('https://example.com/api/visits/stats?days=1'),
        store,
        'testuser',
      );
      assert.equal(statsRes.status, 200);
      assert.equal(statsRes.headers.get('cache-control'), 'private, no-store');
      const rawJson = await statsRes.text();
      assert.equal(rawJson.includes('198.51.100.42'), false, 'raw IP must never leak');
      const stats = JSON.parse(rawJson) as {
        viewerUsername: string | null;
        overview: { usersCount: number };
        byUser: Array<{ username: string; totalActions: number }>;
        byUserAction: Array<{ username: string; action: string; totalActions: number }>;
      };
      assert.equal(stats.viewerUsername, 'testuser');
      assert.equal(stats.overview.usersCount, 1);
      assert.ok(stats.byUser.some((u) => u.username === 'testuser' && u.totalActions >= 5));
      assert.ok(stats.byUserAction.some((ua) => ua.username === 'testuser' && ua.action === 'auth_password_attempt'));
      assert.ok(stats.byUserAction.some((ua) => ua.username === 'testuser' && ua.action === 'auth_password_fail'));
      assert.ok(stats.byUserAction.some((ua) => ua.username === 'testuser' && ua.action === 'auth_password_success'));
      assert.ok(stats.byUserAction.some((ua) => ua.username === 'testuser' && ua.action === 'visit_visits'));
      assert.ok(stats.byUserAction.some((ua) => ua.username === 'testuser' && ua.action === 'auth_logout'));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

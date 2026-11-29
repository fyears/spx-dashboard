import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { EXTENDED_TIME_MODES } from '../server/engine.ts';
import { FutuApiError, FutuCloudRestClient } from '../server/futuRest.ts';
import { FutuOAuthManager } from '../server/oauth.ts';
import type { OAuthTokenPersistence, StoredOAuthData } from '../server/oauth.ts';
import { createD1HttpStore } from '../server/store/d1Store.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';
import type { MarketStore } from '../server/store/types.ts';
import { computeDailyMappings } from '../server/synth.ts';

const AUTH_STORE_PATH = resolve(process.cwd(), '.futu-dashboard-auth.json');

function getArg(name: string, fallback: string): string {
  const idx = process.argv.indexOf(name);
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1]!;
  return fallback;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function createStore(): MarketStore {
  const accountId = process.env.CF_ACCOUNT_ID?.trim();
  const apiToken = process.env.CF_API_TOKEN?.trim();
  const databaseId = process.env.CF_D1_DATABASE_ID?.trim();
  if (accountId && apiToken && databaseId) {
    return createD1HttpStore({ accountId, apiToken, databaseId });
  }
  return new SqliteMarketStore();
}

class FileTokenPersistence implements OAuthTokenPersistence {
  async load(): Promise<StoredOAuthData | null> {
    if (!existsSync(AUTH_STORE_PATH)) return null;
    return JSON.parse(readFileSync(AUTH_STORE_PATH, 'utf8')) as StoredOAuthData;
  }
  async save(data: StoredOAuthData): Promise<void> {
    writeFileSync(AUTH_STORE_PATH, JSON.stringify(data, null, 2), { encoding: 'utf8', mode: 0o600 });
  }
  async clear(): Promise<void> {}
}

const etFmt = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

async function main(): Promise<void> {
  const startDateStr = getArg('--start', '2026-09-01');
  const symbols = getArg('--symbols', 'US..SPX,US.ESmain,US.SPY')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  // Start from previous day 18:00 ET (UTC-4 in Sep = 22:00 UTC) to include startDate's Asia session!
  const startDateMs = Date.parse(`${startDateStr}T00:00:00Z`) - 6 * 3600 * 1000;
  const targetCutoffSec = Math.floor(startDateMs / 1000);

  const store = createStore();
  await store.init();
  const oauth = new FutuOAuthManager(new FileTokenPersistence());
  await oauth.ensureLoaded();
  if (!oauth.getState().authorized) {
    throw new Error('OAuth not authorized (.futu-dashboard-auth.json missing)');
  }
  const rest = new FutuCloudRestClient(() => oauth.getValidAccessToken());

  console.log(
    `[backfill] Target start: ${startDateStr} (Asia cutoff ${etFmt.format(new Date(targetCutoffSec * 1000))} ET) | Symbols: ${symbols.join(', ')}`,
  );

  // 1. Fetch daily bars (ktype=2) covering >= 120 trading days
  for (const sym of symbols) {
    const res = await rest.fetchHistoryKlines(sym, 2, 120, Date.now(), 0);
    if (res.bars.length > 0) {
      await store.upsertBars(sym, 2, res.bars, 'backfill-1d');
      console.log(`[backfill:1d] ${sym}: upserted ${res.bars.length} daily bars`);
    }
    await sleep(150);
  }

  const extArg = getArg('--ext', '');
  const forceFull = process.argv.includes('--force') || extArg !== '';
  const forcedExtList =
    extArg !== ''
      ? extArg
          .split(',')
          .map((x) => Number(x.trim()))
          .filter((x) => Number.isInteger(x) && x >= 0 && x <= 2)
      : null;

  // 2. Fetch 1m bars backwards down to targetCutoffSec (iterating over all extended_time modes per symbol)
  const statsBefore = await store.getStats(false, null);
  const statMap = new Map(statsBefore.instruments.map((i) => [i.symbol, i]));

  for (const sym of symbols) {
    const extModes = forcedExtList ?? (EXTENDED_TIME_MODES[sym] ?? [0]);
    const existing = statMap.get(sym);

    if (!forceFull && existing?.earliest1mSec && existing.earliest1mSec <= targetCutoffSec) {
      console.log(
        `[backfill:1m] ${sym}: already reaches ${etFmt.format(new Date(existing.earliest1mSec * 1000))} ET (pass --force or --ext 2 to rescan)`,
      );
      continue;
    }

    for (const ext of extModes) {
      let cursorMs =
        !forceFull && existing?.earliest1mSec
          ? existing.earliest1mSec * 1000 + 60_000
          : Date.now();

      console.log(
        `[backfill:1m] ${sym} (ext=${ext}): starting backwards from ${etFmt.format(new Date(cursorMs))} ET...`,
      );

      let page = 0;
      let totalSaved = 0;
      let consecutiveErrors = 0;

      while (page < 450) {
        page += 1;
        try {
          const res = await rest.fetchHistoryKlines(sym, 1, 370, cursorMs, ext);
          consecutiveErrors = 0;
          if (res.bars.length === 0) {
            console.log(`[backfill:1m] ${sym} (ext=${ext}): reached end of available history at page ${page}`);
            break;
          }
          await store.upsertBars(sym, 1, res.bars, ext === 2 ? 'backfill-1m-on' : 'backfill-1m');
          totalSaved += res.bars.length;

          const earliestSec = res.bars[0]!.time;
          if (page % 15 === 0 || earliestSec <= targetCutoffSec) {
            console.log(
              `[backfill:1m] ${sym} (ext=${ext}): page ${page} | +${totalSaved} bars | reached ${etFmt.format(new Date(earliestSec * 1000))} ET`,
            );
          }
          if (earliestSec <= targetCutoffSec || !res.hasMore) {
            break;
          }
          const nextCursor =
            res.nextTimeMs !== null && res.nextTimeMs < cursorMs
              ? res.nextTimeMs
              : earliestSec * 1000 - 1000;
          if (nextCursor >= cursorMs) break;
          cursorMs = nextCursor;
          await sleep(160);
        } catch (err) {
          consecutiveErrors += 1;
          const msg = err instanceof Error ? err.message : String(err);
          const isThrottle =
            (err instanceof FutuApiError && err.rateLimited) || /-12009|-12011|rate limit/i.test(msg);
          if (isThrottle) {
            const waitMs = Math.min(12_000, 3000 * consecutiveErrors);
            console.warn(`[backfill:1m] ${sym} (ext=${ext}): throttled (${msg.slice(0, 60)}) at page ${page}, waiting ${waitMs}ms...`);
            await sleep(waitMs);
            page -= 1;
            if (consecutiveErrors <= 12) continue;
          }
          console.warn(`[backfill:1m] ${sym} (ext=${ext}): error at page ${page}: ${msg}`);
          if (consecutiveErrors >= 6) break;
          await sleep(2000);
        }
      }
      console.log(`[backfill:1m] ${sym} (ext=${ext}): DONE (+${totalSaved} bars in ${page} pages)`);
    }
  }

  // 3. Recompute daily_mappings for SPX trio and/or NDX trio
  const mappingPairs: Array<{ idx: string; fut: string; etf: string }> = [
    { idx: 'US..SPX', fut: 'US.ESmain', etf: 'US.SPY' },
    { idx: 'US..NDX', fut: 'US.NQmain', etf: 'US.QQQ' },
  ];
  let mappedDays = 0;

  for (const pair of mappingPairs) {
    if (!symbols.some((s) => s === pair.idx || s === pair.fut || s === pair.etf)) continue;
    const [idx1m, fut1m, etf1m, idxDaily, futDaily, etfDaily, existingMappings] = await Promise.all([
      store.getBarsRange(pair.idx, 1, { startDate: startDateStr, limit: 50_000 }),
      store.getBarsRange(pair.fut, 1, { startDate: startDateStr, limit: 50_000 }),
      store.getBarsRange(pair.etf, 1, { startDate: startDateStr, limit: 50_000 }),
      store.getBarsRange(pair.idx, 2, { startDate: startDateStr, limit: 500 }),
      store.getBarsRange(pair.fut, 2, { startDate: startDateStr, limit: 500 }),
      store.getBarsRange(pair.etf, 2, { startDate: startDateStr, limit: 500 }),
      store.getAllDailyMappings(pair.idx),
    ]);
    const computed = computeDailyMappings({
      spx1m: idx1m,
      es1m: fut1m,
      spy1m: etf1m,
      spxDaily: idxDaily,
      esDaily: futDaily,
      spyDaily: etfDaily,
      existing: existingMappings,
    });
    for (const m of Object.values(computed.mappings)) {
      if (m.basis !== null || m.ratio !== null) {
        await store.upsertDailyMapping(pair.idx, m, pair.fut, pair.etf);
        mappedDays += 1;
      }
    }
  }

  const finalStats = await store.getStats(false, null);
  console.log('\n=== FINAL STORAGE SUMMARY ===');
  console.log(
    `DB: ${finalStats.dbPath} (${(finalStats.dbSizeBytes / 1024 / 1024).toFixed(2)} MB) | daily_mappings: ${mappedDays} days`,
  );
  for (const inst of finalStats.instruments) {
    if (inst.bar1mCount === 0 && inst.bar1dCount === 0) continue;
    const range =
      inst.earliest1mSec && inst.latest1mSec
        ? `${etFmt.format(new Date(inst.earliest1mSec * 1000))} -> ${etFmt.format(new Date(inst.latest1mSec * 1000))} ET`
        : '--';
    console.log(
      `  ${inst.symbol.padEnd(10)} 1m=${String(inst.bar1mCount).padStart(6)}  1d=${String(inst.bar1dCount).padStart(3)}  ${range}`,
    );
  }

  // Trigger running local dashboard (if active) to refresh mappings from SQLite
  try {
    await fetch('http://127.0.0.1:3001/api/refresh', { method: 'POST', signal: AbortSignal.timeout(5000) });
    console.log('[backfill] Notified running dashboard at http://127.0.0.1:3001/api/refresh');
  } catch {
    // server may not be running
  }
}

void main().catch((err) => {
  console.error('[backfill] Fatal error:', err);
  process.exit(1);
});

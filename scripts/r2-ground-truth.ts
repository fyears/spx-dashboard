#!/usr/bin/env node
/**
 * Node.js CLI for R2 Ground-Truth management (`export` | `compact` | `reconcile` | `rehydrate` | `manifest`).
 * Works seamlessly against local SQLite (`data/market.db` + `data/heatmap.db`) OR remote D1 HTTP (`CF_*`),
 * paired with Cloudflare R2 S3 credentials (`R2_*`).
 */

import { exportD1ArchiveToR2 } from '../server/d1ArchiveExporter.ts';
import {
  CURATED_RAW_STREAMS,
  D1_ARCHIVE_STREAMS,
  type CuratedRawStreamName,
  type D1ArchiveStreamName,
} from '../server/r2Archive.ts';
import { compactRawStreamsToR2, writeGroundTruthManifest } from '../server/r2Compactor.ts';
import { reconcileD1WithR2, rehydrateD1FromR2 } from '../server/r2Rehydrator.ts';
import { createNodeR2BucketFromEnv } from '../server/r2S3Client.ts';
import { createD1HttpDatabaseLike, type D1DatabaseLike } from '../server/store/d1Store.ts';
import { SqliteHeatmapStore } from '../server/store/heatmapSqliteStore.ts';
import { SqliteMarketStore } from '../server/store/sqliteStore.ts';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

function printUsageAndExit(code = 1): never {
  console.log(`Usage: node scripts/r2-ground-truth.ts --cmd <export|compact|reconcile|rehydrate|manifest> [options]

Commands:
  export      Export local SQLite / remote D1 tables -> deterministic R2 ground-truth streams (10 streams)
  compact     Converge raw DO shards (nbbo/flow/ticks) -> curated/{stream}/{TICKER}/{DATE}/{HH}/
  reconcile   Compare partition counts, SHA-256 presence & finalization across SQLite/D1 and R2
  rehydrate   Losslessly restore SQLite/D1 tables from R2 deterministic objects (verifying SHA-256)
  manifest    Write _manifests/ground-truth-latest.json from kv_store state

Options:
  --mode <incremental|full>     For export (default: full)
  --streams <s1,s2,...>         Subset of streams
  --tickers <t1,t2,...>         Subset of tickers (for rehydrate)
  --from <YYYY-MM-DD>           Start date filter
  --to <YYYY-MM-DD>             End date filter
  --max-partitions <N>          Partition batch budget per pass
  --loop                        Loop export/compact/rehydrate passes until done=true
  --dry-run                     For rehydrate: validate & verify SHA-256 without mutating SQLite/D1
  --no-verify                   For rehydrate: skip SHA-256 digest check
  --force                       For compact: force recompute matching partitions
  --market-db <path>            Override local SQLite market.db path
  --heatmap-db <path>           Override local SQLite heatmap.db path
`);
  process.exit(code);
}

async function openDbAdapters(): Promise<{ db: D1DatabaseLike; heatmapDb: D1DatabaseLike }> {
  const cfAccountId = process.env.CF_ACCOUNT_ID?.trim();
  const cfApiToken = process.env.CF_API_TOKEN?.trim();
  const cfMainDbId = process.env.CF_D1_DATABASE_ID?.trim();
  const cfHmDbId = process.env.CF_HEATMAP_D1_DATABASE_ID?.trim() || cfMainDbId;

  if (cfAccountId && cfApiToken && cfMainDbId) {
    console.log('[db] Using Cloudflare D1 HTTP API backend.');
    return {
      db: createD1HttpDatabaseLike({
        accountId: cfAccountId,
        apiToken: cfApiToken,
        databaseId: cfMainDbId,
      }),
      heatmapDb: createD1HttpDatabaseLike({
        accountId: cfAccountId,
        apiToken: cfApiToken,
        databaseId: cfHmDbId!,
      }),
    };
  }

  const marketStore = new SqliteMarketStore(getArg('--market-db'));
  const heatmapStore = new SqliteHeatmapStore(getArg('--heatmap-db'));
  await marketStore.init();
  await heatmapStore.init();
  console.log(`[db] Using local SQLite: ${marketStore.locationLabel} & ${heatmapStore.locationLabel}`);
  return {
    db: marketStore.getD1Adapter(),
    heatmapDb: heatmapStore.getD1Adapter(),
  };
}

async function main(): Promise<void> {
  const cmd = getArg('--cmd');
  if (!cmd || !['export', 'compact', 'reconcile', 'rehydrate', 'manifest'].includes(cmd)) {
    printUsageAndExit(1);
  }

  const bucket = createNodeR2BucketFromEnv();
  if (!bucket) {
    console.error(
      'Missing R2 S3 credentials: set R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, and R2_ACCOUNT_ID (or CF_ACCOUNT_ID / R2_ENDPOINT).',
    );
    process.exit(1);
  }

  const { db, heatmapDb } = await openDbAdapters();
  const rawStreamsArg = getArg('--streams');
  const fromDate = getArg('--from');
  const toDate = getArg('--to');
  const maxPartRaw = getArg('--max-partitions');
  const maxPartitions = maxPartRaw ? Number(maxPartRaw) : undefined;
  const loop = hasFlag('--loop');

  if (cmd === 'export') {
    const mode = getArg('--mode') === 'incremental' ? 'incremental' : 'full';
    const streams = rawStreamsArg
      ? (rawStreamsArg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => (D1_ARCHIVE_STREAMS as readonly string[]).includes(s)) as D1ArchiveStreamName[])
      : undefined;

    let pass = 0;
    while (true) {
      pass += 1;
      const res = await exportD1ArchiveToR2(
        { db, heatmapDb, bucket },
        { mode: pass === 1 ? mode : 'incremental', streams, maxPartitions },
      );
      console.log(
        `[export pass ${pass}] written=${res.partitionsWritten} deleted=${res.partitionsDeleted} rows=${res.rowsWritten} done=${res.done}`,
      );
      if (res.done || !loop) break;
    }
    await writeGroundTruthManifest({ db, bucket });
    return;
  }

  if (cmd === 'compact') {
    const streams = rawStreamsArg
      ? (rawStreamsArg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => (CURATED_RAW_STREAMS as readonly string[]).includes(s)) as CuratedRawStreamName[])
      : undefined;
    const force = hasFlag('--force');
    let pass = 0;
    while (true) {
      pass += 1;
      const res = await compactRawStreamsToR2(
        { db, bucket },
        { streams, fromDate, toDate, maxPartitions, force: pass === 1 && force },
      );
      console.log(
        `[compact pass ${pass}] dirty=${res.dirtyPartitions} compacted=${res.partitionsCompacted} rows=${res.rowsCompacted} shards=${res.shardsRead} skippedOversized=${res.skippedOversized.length} done=${res.done}`,
      );
      if (res.done || !loop) break;
    }
    await writeGroundTruthManifest({ db, bucket });
    return;
  }

  if (cmd === 'reconcile') {
    const streams = rawStreamsArg
      ? (rawStreamsArg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => (D1_ARCHIVE_STREAMS as readonly string[]).includes(s)) as D1ArchiveStreamName[])
      : undefined;
    const res = await reconcileD1WithR2({ db, heatmapDb, bucket }, { streams, fromDate, toDate, persistState: true });
    await writeGroundTruthManifest({ db, bucket }, { nowMs: res.checkedAtMs });
    console.log(JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 2;
    return;
  }

  if (cmd === 'rehydrate') {
    const streams = rawStreamsArg
      ? (rawStreamsArg
          .split(',')
          .map((s) => s.trim())
          .filter((s) => (D1_ARCHIVE_STREAMS as readonly string[]).includes(s)) as D1ArchiveStreamName[])
      : undefined;
    const tickersArg = getArg('--tickers');
    const tickers = tickersArg
      ? tickersArg
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const res = await rehydrateD1FromR2(
      { db, heatmapDb, bucket },
      {
        streams,
        tickers,
        fromDate,
        toDate,
        maxPartitions,
        dryRun: hasFlag('--dry-run'),
        verifySha256: !hasFlag('--no-verify'),
      },
    );
    console.log(JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'manifest') {
    const res = await writeGroundTruthManifest({ db, bucket });
    console.log(JSON.stringify(res, null, 2));
  }
}

main().catch((err) => {
  console.error('[r2-ground-truth] Fatal error:', err instanceof Error ? err.stack || err.message : err);
  process.exit(1);
});

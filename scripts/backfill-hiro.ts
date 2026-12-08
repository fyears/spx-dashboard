#!/usr/bin/env node
/**
 * Historical R2 -> D1 Backfill & Research Cache Builder for SPX HIRO.
 *
 * Usage:
 *   node scripts/backfill-hiro.ts --wrangler --dry-run
 *   node scripts/backfill-hiro.ts --wrangler [--date 2026-12-07] [--step-sec 5] [--cache-dir /tmp/hiro-cache]
 *
 * Never embeds account IDs, database IDs, or API secrets; reads binding names from local wrangler.toml.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { HiroAccumulator, type HiroSeriesPoint } from '../shared/hiroMath.ts';
import { decodeHeatmapPayload } from '../shared/heatmapCodec.ts';
import { isRthEtTimestamp } from '../shared/skewbotMath.ts';
import type { StoredHiroPoint } from '../shared/types.ts';
import { etWallTimeToEpochMs } from '../server/marketSchedule.ts';
import { formatEtDate } from '../server/yehangsheRest.ts';

function getArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1 || idx + 1 >= process.argv.length) return undefined;
  return process.argv[idx + 1];
}

function hasFlag(flag: string): boolean {
  return process.argv.includes(flag);
}

interface WranglerNames {
  dbName: string;
  heatmapDbName: string;
  bucketName: string;
}

function resolveWranglerNames(): WranglerNames {
  let dbName = getArg('--db') ?? 'spx-dashboard-db';
  let heatmapDbName = getArg('--heatmap-db') ?? 'spx-heatmap-db';
  let bucketName = getArg('--bucket') ?? 'spx-market-archive';

  if (existsSync('wrangler.toml')) {
    const text = readFileSync('wrangler.toml', 'utf8');
    const blocks = text.split(/\[\[(?:d1_databases|r2_buckets)\]\]/);
    for (const blk of blocks) {
      const bindM = /^\s*binding\s*=\s*"([^"]+)"/m.exec(blk);
      const dbM = /^\s*database_name\s*=\s*"([^"]+)"/m.exec(blk);
      const bkM = /^\s*bucket_name\s*=\s*"([^"]+)"/m.exec(blk);
      if (bindM?.[1] === 'DB' && dbM?.[1] && !getArg('--db')) dbName = dbM[1];
      if (bindM?.[1] === 'HEATMAP_DB' && dbM?.[1] && !getArg('--heatmap-db')) heatmapDbName = dbM[1];
      if (bindM?.[1] === 'ARCHIVE_R2' && bkM?.[1] && !getArg('--bucket')) bucketName = bkM[1];
    }
  }
  return { dbName, heatmapDbName, bucketName };
}

function isGzipBytes(buf: Buffer): boolean {
  return buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b;
}

function fetchR2ObjectUtf8Cached(bucketName: string, r2Key: string, cacheDir: string): string | null {
  const cachePath = join(cacheDir, 'r2', r2Key);
  if (existsSync(cachePath)) {
    const cached = readFileSync(cachePath);
    return isGzipBytes(cached) ? gunzipSync(cached).toString('utf8') : cached.toString('utf8');
  }

  let raw: Buffer;
  try {
    raw = execFileSync(
      'npx',
      ['wrangler', 'r2', 'object', 'get', `${bucketName}/${r2Key}`, '--remote', '--pipe'],
      { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
    );
  } catch {
    return null;
  }

  mkdirSync(dirname(cachePath), { recursive: true });
  const text = isGzipBytes(raw) ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
  if (r2Key.endsWith('.gz')) {
    writeFileSync(cachePath, isGzipBytes(raw) ? raw : gzipSync(Buffer.from(text, 'utf8')));
  } else {
    writeFileSync(cachePath, raw);
  }
  return text;
}

function queryRemoteD1<T = Record<string, unknown>>(dbName: string, sql: string): T[] {
  const out = execFileSync(
    'npx',
    ['wrangler', 'd1', 'execute', dbName, '--remote', '--json', '--command', sql],
    { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const parsed = JSON.parse(out) as Array<{ results?: T[] }>;
  return parsed[0]?.results ?? [];
}

interface ManifestPartitionMeta {
  key: string;
  rows?: number;
  gzBytes?: number;
}

interface ManifestJson {
  curatedRaw?: {
    partitions?: Record<string, ManifestPartitionMeta>;
  };
}

interface TickSample {
  tsMs: number;
  price: number;
}

interface SkewbotRefSample {
  tsMs: number;
  spot: number;
  impliedForward: number | null;
  atmIv: number | null;
  netGexUsd: number | null;
}

interface Bar1mRefSample {
  startMs: number;
  endMs: number;
  open: number;
  close: number;
}

interface GexRefSample {
  tsMs: number;
  netGexUsd: number;
}

function upperBoundTs<T>(arr: readonly T[], getTs: (x: T) => number, targetTsMs: number): T | null {
  let lo = 0;
  let hi = arr.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (getTs(arr[mid]!) <= targetTsMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best >= 0 ? arr[best]! : null;
}

function resolveCausalBarSpot(bars: readonly Bar1mRefSample[], tsMs: number): number | null {
  if (bars.length === 0) return null;
  let lo = 0;
  let hi = bars.length - 1;
  let best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid]!.startMs <= tsMs) {
      best = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (best < 0) return bars[0]!.open;
  const b = bars[best]!;
  if (tsMs >= b.endMs) return b.close;
  return best > 0 ? bars[best - 1]!.close : b.open;
}

function parseFlowEventTsMs(row: Record<string, unknown>): number {
  const rawNum = Number(row.event_ts_ms);
  if (Number.isFinite(rawNum) && rawNum > 1e12) return rawNum;
  const iso = row.occurred_at ?? row.bucket_end_at ?? row.bucket_start_at;
  if (typeof iso === 'string') {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function sqlQuote(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

const CREATE_HIRO_DDL = `
CREATE TABLE IF NOT EXISTS hiro_points (
  ticker TEXT NOT NULL DEFAULT 'SPX',
  session_date TEXT NOT NULL,
  time_sec INTEGER NOT NULL,
  spot REAL NOT NULL,
  hiro_all REAL NOT NULL,
  hiro_0dte REAL NOT NULL,
  payload_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'do-flow',
  updated_at INTEGER NOT NULL,
  event_ts_ms INTEGER,
  recv_ts_ms INTEGER,
  PRIMARY KEY (ticker, session_date, time_sec)
);
CREATE INDEX IF NOT EXISTS idx_hiro_points_lookup
  ON hiro_points(ticker, session_date, time_sec);
CREATE INDEX IF NOT EXISTS idx_hiro_points_updated_at
  ON hiro_points(updated_at, ticker, session_date);
`.trim();

function executeHiroUpsertsViaWrangler(dbName: string, points: readonly StoredHiroPoint[], sqlDir: string): number {
  mkdirSync(sqlDir, { recursive: true });
  rmSync(sqlDir, { recursive: true, force: true });
  mkdirSync(sqlDir, { recursive: true });

  const nowMs = Date.now();
  const rowsPerStmt = 8; // <= 100 D1 param-limit convention
  const maxBytesPerFile = 280_000;
  let chunkIdx = 0;
  let buf = `${CREATE_HIRO_DDL}\n`;

  const flushFile = () => {
    const filePath = join(sqlDir, `hiro-batch-${String(chunkIdx).padStart(4, '0')}.sql`);
    writeFileSync(filePath, buf, 'utf8');
    execFileSync('npx', ['wrangler', 'd1', 'execute', dbName, '--remote', '--yes', '--file', filePath], {
      stdio: ['ignore', 'inherit', 'inherit'],
    });
    chunkIdx += 1;
    buf = '';
  };

  for (let i = 0; i < points.length; i += rowsPerStmt) {
    const slice = points.slice(i, i + rowsPerStmt);
    const valuesSql = slice
      .map((p) => {
        const timeSec = Math.floor(p.timeSec);
        const ticker = (p.ticker || 'SPX').trim().toUpperCase();
        const eventTs = p.eventTsMs ?? timeSec * 1000;
        const recvTs = p.recvTsMs ?? nowMs;
        return `(${sqlQuote(ticker)}, ${sqlQuote(p.sessionDate)}, ${timeSec}, ${Number(p.spot)}, ${Number(p.hiroAll)}, ${Number(p.hiro0dte)}, ${sqlQuote(p.payloadJson)}, ${sqlQuote(p.source || 'r2-backfill')}, ${nowMs}, ${Math.floor(eventTs)}, ${Math.floor(recvTs)})`;
      })
      .join(',\n  ');
    const stmt =
      `INSERT INTO hiro_points (ticker, session_date, time_sec, spot, hiro_all, hiro_0dte, payload_json, source, updated_at, event_ts_ms, recv_ts_ms)\nVALUES\n  ${valuesSql}\n` +
      `ON CONFLICT(ticker, session_date, time_sec) DO UPDATE SET\n` +
      `  spot = excluded.spot, hiro_all = excluded.hiro_all, hiro_0dte = excluded.hiro_0dte,\n` +
      `  payload_json = excluded.payload_json, source = excluded.source, updated_at = excluded.updated_at,\n` +
      `  event_ts_ms = excluded.event_ts_ms, recv_ts_ms = excluded.recv_ts_ms;\n`;

    if (buf.length > 0 && buf.length + stmt.length > maxBytesPerFile) {
      flushFile();
    }
    buf += stmt;
  }

  if (buf.length > 0) {
    flushFile();
  }
  return chunkIdx;
}

async function main(): Promise<void> {
  if (!hasFlag('--wrangler')) {
    console.error('Currently requires --wrangler (remote R2 + D1 execution via wrangler CLI).');
    process.exit(1);
  }

  const dryRun = hasFlag('--dry-run');
  const filterDate = getArg('--date')?.trim();
  const stepSec = Math.max(5, Math.min(60, Math.floor(Number(getArg('--step-sec') ?? 5) || 5)));
  const stepMs = stepSec * 1000;
  const cacheDir = getArg('--cache-dir')?.trim() || '/tmp/hiro-cache';
  const sqlDir = '/tmp/hiro-sql';
  const { dbName, heatmapDbName, bucketName } = resolveWranglerNames();

  console.log(`[backfill-hiro] bucket=${bucketName} db=${dbName} heatmapDb=${heatmapDbName} cache=${cacheDir} dryRun=${dryRun}`);

  const manText = fetchR2ObjectUtf8Cached(bucketName, '_manifests/ground-truth-latest.json', cacheDir);
  if (!manText) {
    throw new Error('Failed to fetch _manifests/ground-truth-latest.json from R2');
  }
  const manifest = JSON.parse(manText) as ManifestJson;
  const parts = manifest.curatedRaw?.partitions ?? {};

  // Organize curated partitions by stream|ticker|date -> sorted list of { hour, key, rows, gzBytes }
  const spxFlowByDate = new Map<string, Array<{ hour: string; key: string; rows: number; gzBytes: number }>>();
  const extraKeysToCache: string[] = [];

  for (const [pKey, meta] of Object.entries(parts)) {
    const [stream, ticker, dateStr, hourStr] = pKey.split('|');
    if (!stream || !ticker || !dateStr || !hourStr || !meta?.key) continue;
    if (filterDate && dateStr !== filterDate) continue;

    if (stream === 'flow' && ticker === 'SPX') {
      const list = spxFlowByDate.get(dateStr) ?? [];
      list.push({ hour: hourStr, key: meta.key, rows: meta.rows ?? 0, gzBytes: meta.gzBytes ?? 0 });
      spxFlowByDate.set(dateStr, list);
    }
    if (stream === 'ticks' && ticker === 'SPX') {
      extraKeysToCache.push(meta.key);
    }
    if (stream === 'flow' && (ticker === 'SPY' || ticker === 'QQQ')) {
      extraKeysToCache.push(meta.key);
    }
    // Cache manageable NBBO samples for audit (2026-12-04 small hours + first RTH hour 09 of 2026-12-07)
    if (stream === 'nbbo' && ticker === 'SPX') {
      if ((meta.gzBytes ?? 0) <= 2_500_000 || (dateStr === '2026-12-07' && hourStr === '09')) {
        extraKeysToCache.push(meta.key);
      }
    }
  }

  const targetDates = Array.from(spxFlowByDate.keys()).sort();
  if (targetDates.length === 0) {
    console.log('No SPX flow dates found in R2 manifest matching filter.');
    return;
  }

  // Ensure R2 extra streams (SPY/QQQ flow, SPX ticks, sampled SPX NBBO) are cached for research script
  console.log(`[backfill-hiro] Caching ${extraKeysToCache.length} companion R2 objects (ticks, SPY/QQQ flow, NBBO samples)...`);
  for (const key of extraKeysToCache) {
    fetchR2ObjectUtf8Cached(bucketName, key, cacheDir);
  }

  // Cache remote D1 tables needed for both strict-causal backfill & empirical backtest
  const d1Dir = join(cacheDir, 'd1');
  mkdirSync(d1Dir, { recursive: true });
  const dateInSql = targetDates.map(sqlQuote).join(', ');
  const minOpenSec = Math.floor(etWallTimeToEpochMs(targetDates[0]!, 9, 0) / 1000);
  const maxCloseSec = Math.floor(etWallTimeToEpochMs(targetDates[targetDates.length - 1]!, 16, 15) / 1000);

  const barsPath = join(d1Dir, 'bars_1m.json');
  const barsRows = existsSync(barsPath)
    ? (JSON.parse(readFileSync(barsPath, 'utf8')) as Array<Record<string, unknown>>)
    : queryRemoteD1(
        dbName,
        `SELECT symbol, ktype, time_sec, open, high, low, close, volume, source FROM bars WHERE ktype = 1 AND symbol IN ('US..SPX', 'US.SPY', 'US.QQQ') AND time_sec >= ${minOpenSec - 7200} AND time_sec <= ${maxCloseSec + 7200} ORDER BY symbol ASC, time_sec ASC`,
      );
  if (!existsSync(barsPath)) writeFileSync(barsPath, JSON.stringify(barsRows));

  const skewbotPath = join(d1Dir, 'skewbot_points.json');
  const skewbotRows = existsSync(skewbotPath)
    ? (JSON.parse(readFileSync(skewbotPath, 'utf8')) as Array<Record<string, unknown>>)
    : queryRemoteD1(
        dbName,
        `SELECT session_date, front_expiry, time_sec, spot, payload_json, event_ts_ms, recv_ts_ms FROM skewbot_points WHERE session_date IN (${dateInSql}) ORDER BY time_sec ASC`,
      );
  if (!existsSync(skewbotPath)) writeFileSync(skewbotPath, JSON.stringify(skewbotRows));

  const openGexPath = join(d1Dir, 'opening_dealer_gex.json');
  const openGexRows = existsSync(openGexPath)
    ? (JSON.parse(readFileSync(openGexPath, 'utf8')) as Array<Record<string, unknown>>)
    : queryRemoteD1(
        heatmapDbName,
        `SELECT ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd, spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd, put_wall_strike_usd, regime, close_total_gex_usd, close_spot_usd, close_regime FROM opening_dealer_gex WHERE ticker IN ('SPX', 'SPY', 'QQQ') AND session_date IN (${dateInSql}) ORDER BY session_date ASC, ticker ASC`,
      );
  if (!existsSync(openGexPath)) writeFileSync(openGexPath, JSON.stringify(openGexRows));

  const hmPath = join(d1Dir, 'heatmap_buckets.json');
  let hmDecodedRows: Array<Record<string, unknown>> = [];
  if (existsSync(hmPath)) {
    hmDecodedRows = JSON.parse(readFileSync(hmPath, 'utf8')) as Array<Record<string, unknown>>;
  } else {
    for (const d of targetDates) {
      const rawHm = queryRemoteD1<{
        ticker: string;
        interval_sec: number;
        time_sec: number;
        session_date: string;
        expiration: string;
        dte_td: number;
        spot_usd: number | null;
        cell_count: number;
        codec: number;
        payload: string;
      }>(
        heatmapDbName,
        `SELECT ticker, interval_sec, time_sec, session_date, expiration, dte_td, spot_usd, cell_count, codec, payload FROM heatmap_buckets WHERE ticker IN ('SPX', 'SPY', 'QQQ') AND session_date = ${sqlQuote(d)} AND interval_sec = 300 ORDER BY time_sec ASC`,
      );
      for (const r of rawHm) {
        const cells = r.payload ? await decodeHeatmapPayload(Number(r.codec), String(r.payload)) : [];
        hmDecodedRows.push({
          ticker: r.ticker,
          interval_sec: r.interval_sec,
          time_sec: r.time_sec,
          session_date: r.session_date,
          expiration: r.expiration,
          dte_td: r.dte_td,
          spot_usd: r.spot_usd,
          cells,
        });
      }
    }
    writeFileSync(hmPath, JSON.stringify(hmDecodedRows));
  }

  console.log(
    `[backfill-hiro] Cached D1 refs: bars=${barsRows.length}, skewbot=${skewbotRows.length}, openGex=${openGexRows.length}, hmBuckets=${hmDecodedRows.length}`,
  );

  // Build strict-causal SPX 5s HIRO series per target date
  const allToPersist: StoredHiroPoint[] = [];

  for (const sessionDate of targetDates) {
    const rthOpenMs = etWallTimeToEpochMs(sessionDate, 9, 30);
    const rthCloseMs = etWallTimeToEpochMs(sessionDate, 16, 0);

    const bars: Bar1mRefSample[] = barsRows
      .filter((b) => b.symbol === 'US..SPX' && formatEtDate(Number(b.time_sec) * 1000) === sessionDate)
      .map((b) => ({
        startMs: Number(b.time_sec) * 1000,
        endMs: (Number(b.time_sec) + 60) * 1000,
        open: Number(b.open),
        close: Number(b.close),
      }))
      .sort((a, b) => a.startMs - b.startMs);

    const skewbotRefs: SkewbotRefSample[] = [];
    for (const sp of skewbotRows) {
      if (sp.session_date !== sessionDate) continue;
      try {
        const parsed = JSON.parse(String(sp.payload_json)) as {
          timeMs?: number;
          spot?: number;
          impliedForward?: number | null;
          atmStraddleIv?: number | null;
          netGexUsd?: number | null;
        };
        const tsMs =
          typeof parsed.timeMs === 'number' && Number.isFinite(parsed.timeMs)
            ? parsed.timeMs
            : Number(sp.time_sec) * 1000;
        skewbotRefs.push({
          tsMs,
          spot: typeof parsed.spot === 'number' && parsed.spot > 0 ? parsed.spot : Number(sp.spot),
          impliedForward: typeof parsed.impliedForward === 'number' ? parsed.impliedForward : null,
          atmIv: typeof parsed.atmStraddleIv === 'number' ? parsed.atmStraddleIv : null,
          netGexUsd: typeof parsed.netGexUsd === 'number' && parsed.netGexUsd !== 0 ? parsed.netGexUsd : null,
        });
      } catch {
        // ignore invalid row
      }
    }
    skewbotRefs.sort((a, b) => a.tsMs - b.tsMs);

    const gexRefs: GexRefSample[] = [];
    const og = openGexRows.find((r) => r.ticker === 'SPX' && r.session_date === sessionDate);
    if (og && Number(og.total_gex_usd)) {
      gexRefs.push({ tsMs: rthOpenMs, netGexUsd: Number(og.total_gex_usd) });
    }
    for (const hb of hmDecodedRows) {
      if (hb.ticker !== 'SPX' || hb.session_date !== sessionDate || Number(hb.dte_td) !== 0) continue;
      const cells = (hb.cells as Array<{ strike: number; gex: number }>) ?? [];
      let sum = 0;
      for (const c of cells) sum += Number(c.gex) || 0;
      if (sum !== 0) {
        gexRefs.push({ tsMs: (Number(hb.time_sec) + 300) * 1000, netGexUsd: sum });
      }
    }
    gexRefs.sort((a, b) => a.tsMs - b.tsMs);

    const acc = new HiroAccumulator('SPX', sessionDate);
    const emitted: HiroSeriesPoint[] = [];
    let flowRowsCount = 0;
    let nextEmitMs = rthOpenMs;
    let lastFlowTsMs = 0;
    let lastTick: TickSample | null = null;

    const lookupContextAt = (tsMs: number, hourTicks: readonly TickSample[]) => {
      const curTick = upperBoundTs(hourTicks, (x) => x.tsMs, tsMs);
      const fallbackTick =
        !curTick && lastTick && tsMs >= lastTick.tsMs && tsMs - lastTick.tsMs <= 60_000
          ? lastTick
          : null;
      const tSample = curTick ?? fallbackTick;
      const sSample = upperBoundTs(skewbotRefs, (x) => x.tsMs, tsMs);
      const barSpot = resolveCausalBarSpot(bars, tsMs);
      let spot = barSpot ?? 0;
      if (tSample && sSample) {
        spot = tSample.tsMs >= sSample.tsMs ? tSample.price : sSample.spot;
      } else if (tSample) {
        spot = tSample.price;
      } else if (sSample) {
        spot = sSample.spot;
      }
      const gSample = upperBoundTs(gexRefs, (x) => x.tsMs, tsMs);
      return {
        spot,
        impliedForward: sSample?.impliedForward ?? null,
        atmIv: sSample?.atmIv ?? null,
        netGexUsd: sSample?.netGexUsd ?? gSample?.netGexUsd ?? null,
      };
    };

    const flowHours = (spxFlowByDate.get(sessionDate) ?? []).sort((a, b) => a.hour.localeCompare(b.hour));
    for (const fh of flowHours) {
      const tickMeta = parts[`ticks|SPX|${sessionDate}|${fh.hour}`];
      const hourTicks: TickSample[] = [];
      if (tickMeta?.key) {
        const tickText = fetchR2ObjectUtf8Cached(bucketName, tickMeta.key, cacheDir);
        if (tickText) {
          for (const line of tickText.split('\n')) {
            if (!line.trim()) continue;
            try {
              const row = JSON.parse(line) as Record<string, unknown>;
              if (row.outlier_filtered === true) continue;
              const price = Number(row.price ?? 0);
              const tsMs = Number(row.event_ts_ms ?? 0);
              if (price > 0 && Number.isFinite(tsMs) && tsMs > 1e12) {
                hourTicks.push({ tsMs, price });
              }
            } catch {
              // skip
            }
          }
          hourTicks.sort((a, b) => a.tsMs - b.tsMs);
        }
      }

      const flowText = fetchR2ObjectUtf8Cached(bucketName, fh.key, cacheDir);
      if (!flowText) continue;
      for (const line of flowText.split('\n')) {
        if (!line.trim()) continue;
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const eventTsMs = parseFlowEventTsMs(row);
        if (!(eventTsMs > 0) || !isRthEtTimestamp(eventTsMs)) continue;
        if (eventTsMs < rthOpenMs || eventTsMs > rthCloseMs) continue;

        while (eventTsMs >= nextEmitMs && nextEmitMs <= rthCloseMs) {
          if (acc.hasEvents()) {
            const ctx = lookupContextAt(nextEmitMs, hourTicks);
            if (ctx.spot > 0) {
              emitted.push(
                acc.snapshot(nextEmitMs, {
                  ...ctx,
                  eventTimeMs: lastFlowTsMs || nextEmitMs,
                }),
              );
            }
          }
          nextEmitMs += stepMs;
        }

        const ctx = lookupContextAt(eventTsMs, hourTicks);
        if (ctx.spot > 0) {
          flowRowsCount += 1;
          acc.ingestFlowRow(row, {
            spot: ctx.spot,
            impliedForward: ctx.impliedForward,
            atmIv: ctx.atmIv,
            eventTsMs,
          });
          if (eventTsMs > lastFlowTsMs) lastFlowTsMs = eventTsMs;
        }
      }

      if (hourTicks.length > 0) {
        lastTick = hourTicks[hourTicks.length - 1]!;
      }
    }

    if (acc.hasEvents() && lastFlowTsMs > 0) {
      const finalTsMs = Math.min(rthCloseMs, Math.max(nextEmitMs, Math.ceil(lastFlowTsMs / stepMs) * stepMs));
      if (emitted.length === 0 || emitted[emitted.length - 1]!.timeMs < finalTsMs) {
        const sSample = upperBoundTs(skewbotRefs, (x) => x.tsMs, finalTsMs);
        const tSample =
          lastTick && finalTsMs >= lastTick.tsMs && finalTsMs - lastTick.tsMs <= 60_000 ? lastTick : null;
        const barSpot = resolveCausalBarSpot(bars, finalTsMs);
        let spot = barSpot ?? (emitted[emitted.length - 1]?.spot ?? 0);
        if (tSample && sSample) {
          spot = tSample.tsMs >= sSample.tsMs ? tSample.price : sSample.spot;
        } else if (tSample) {
          spot = tSample.price;
        } else if (sSample) {
          spot = sSample.spot;
        }
        if (spot > 0) {
          const gSample = upperBoundTs(gexRefs, (x) => x.tsMs, finalTsMs);
          emitted.push(
            acc.snapshot(finalTsMs, {
              spot,
              impliedForward: sSample?.impliedForward ?? null,
              atmIv: sSample?.atmIv ?? null,
              netGexUsd: sSample?.netGexUsd ?? gSample?.netGexUsd ?? null,
              eventTimeMs: lastFlowTsMs,
            }),
          );
        }
      }
    }

    let minAll = Infinity;
    let maxAll = -Infinity;
    for (const p of emitted) {
      if (p.hiroAll < minAll) minAll = p.hiroAll;
      if (p.hiroAll > maxAll) maxAll = p.hiroAll;
      if (!Number.isFinite(p.hiroAll) || !Number.isFinite(p.hiro0dte)) {
        throw new Error(`Non-finite HIRO detected on ${sessionDate} at ${p.timeMs}`);
      }
    }
    const lastPt = emitted[emitted.length - 1];
    console.log(
      `[backfill-hiro] ${sessionDate}: pts=${emitted.length}, flowRows=${flowRowsCount}, ` +
        `rangeAll=[${(minAll / 1e6).toFixed(1)}M, ${(maxAll / 1e6).toFixed(1)}M], ` +
        `endAll=${lastPt ? (lastPt.hiroAll / 1e6).toFixed(2) : '--'}M, ` +
        `end0DTE=${lastPt ? (lastPt.hiro0dte / 1e6).toFixed(2) : '--'}M, ` +
        `endRest=${lastPt ? (lastPt.hiroRest / 1e6).toFixed(2) : '--'}M, ` +
        `pkgContracts=${lastPt?.cumPackageContracts ?? 0}, nbboFallback=${lastPt?.nbboFallbackCount ?? 0}`,
    );

    const nowMs = Date.now();
    for (const pt of emitted) {
      allToPersist.push({
        ticker: 'SPX',
        sessionDate,
        timeSec: Math.floor(pt.timeMs / 1000),
        spot: pt.spot,
        hiroAll: pt.hiroAll,
        hiro0dte: pt.hiro0dte,
        payloadJson: JSON.stringify(pt),
        source: 'r2-backfill',
        eventTsMs: pt.eventTimeMs,
        recvTsMs: nowMs,
      });
    }
  }

  if (dryRun) {
    console.log(`[backfill-hiro] Dry-run complete. Prepared ${allToPersist.length} points (no remote D1 mutations).`);
    return;
  }

  if (allToPersist.length === 0) {
    console.log('[backfill-hiro] No points to write.');
    return;
  }

  const sqlChunks = executeHiroUpsertsViaWrangler(dbName, allToPersist, sqlDir);
  console.log(`[backfill-hiro] Uploaded ${allToPersist.length} hiro_points rows across ${sqlChunks} D1 batch file(s).`);
}

main().catch((err) => {
  console.error('[backfill-hiro] Fatal error:', err);
  process.exit(1);
});

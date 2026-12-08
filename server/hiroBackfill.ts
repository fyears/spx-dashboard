/**
 * Streaming Worker-Safe R2 Historical Reconstruction for SPX HIRO.
 * Streams `curated/flow` (or raw `flow/` fallback) line-by-line via `forEachGunzipLine`
 * to stay well within Cloudflare Worker 128 MiB isolate memory limits while maintaining
 * strict causality (`spot`, `impliedForward`, `atmIv`, `netGexUsd` resolved <= `event_ts_ms`).
 */

import { HiroAccumulator, isSpxFlowSessionEtTimestamp, type HiroSeriesPoint } from '../shared/hiroMath.ts';
import type { HiroBackfillItemResult, StoredHiroPoint } from '../shared/types.ts';
import { etWallTimeToEpochMs } from './marketSchedule.ts';
import {
  GROUND_TRUTH_MANIFEST_KEY,
  buildCuratedRawKey,
  forEachGunzipLine,
  isValidCuratedRawKey,
  isValidPartitionedArchiveKey,
  sanitizeArchiveTicker,
  type R2BucketLike,
  type R2ObjectBodyLike,
} from './r2Archive.ts';
import type { HeatmapStore } from './store/heatmapTypes.ts';
import type { MarketStore } from './store/types.ts';

const SPX_FLOW_HOURS = ['09', '10', '11', '12', '13', '14', '15', '16', '17'] as const;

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

function upperBoundTs<T>(arr: readonly T[], getTs: (item: T) => number, targetTsMs: number): T | null {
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
  // During the open minute itself, use open price or previous minute close (zero lookahead of current minute close)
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

/**
 * Lists all ET trading dates (`YYYY-MM-DD`) in `ARCHIVE_R2` that have recorded flow data for `ticker`.
 */
export async function listR2FlowDatesForTicker(
  bucket: R2BucketLike,
  ticker = 'SPX',
): Promise<string[]> {
  const cleanTicker = sanitizeArchiveTicker(ticker);
  const dates = new Set<string>();

  // 1) Fast path: read ground truth manifest first if present
  try {
    const manObj = await bucket.get(GROUND_TRUTH_MANIFEST_KEY);
    if (manObj) {
      const text = new TextDecoder().decode(await manObj.arrayBuffer());
      const parsed = JSON.parse(text) as {
        curatedRaw?: { partitions?: Record<string, unknown> };
      };
      const parts = parsed.curatedRaw?.partitions;
      if (parts && typeof parts === 'object') {
        for (const k of Object.keys(parts)) {
          const segs = k.split('|');
          if (segs[0] === 'flow' && segs[1] === cleanTicker && /^\d{4}-\d{2}-\d{2}$/.test(segs[2] ?? '')) {
            dates.add(segs[2]!);
          }
        }
      }
    }
  } catch {
    // non-fatal manifest read
  }

  // 2) Scan `curated/flow/{TICKER}/` prefix (at most ~8 keys/day)
  try {
    let cursor: string | undefined;
    let pages = 0;
    while (pages < 5) {
      pages += 1;
      const page = await bucket.list({
        prefix: `curated/flow/${cleanTicker}/`,
        limit: 1000,
        cursor,
      });
      for (const obj of page.objects) {
        if (isValidCuratedRawKey(obj.key)) {
          const d = obj.key.split('/')[3];
          if (d) dates.add(d);
        }
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
  } catch {
    // ignore
  }

  // 3) Scan recent uncompacted raw `flow/{TICKER}/` prefix (bounded pages)
  try {
    let cursor: string | undefined;
    let pages = 0;
    while (pages < 3) {
      pages += 1;
      const page = await bucket.list({
        prefix: `flow/${cleanTicker}/`,
        limit: 1000,
        cursor,
      });
      for (const obj of page.objects) {
        if (isValidPartitionedArchiveKey(obj.key)) {
          const d = obj.key.split('/')[2];
          if (d) dates.add(d);
        }
      }
      if (!page.truncated || !page.cursor) break;
      cursor = page.cursor;
    }
  } catch {
    // ignore
  }

  return Array.from(dates).sort((a, b) => (a > b ? -1 : a < b ? 1 : 0));
}

async function listHourObjects(
  bucket: R2BucketLike,
  stream: 'flow' | 'ticks',
  ticker: string,
  sessionDate: string,
  hourStr: string,
): Promise<R2ObjectBodyLike[]> {
  const curatedKey = buildCuratedRawKey(stream, ticker, sessionDate, hourStr);
  const curatedObj = await bucket.get(curatedKey);
  if (curatedObj) {
    return [curatedObj];
  }

  const rawPrefix = `${stream}/${sanitizeArchiveTicker(ticker)}/${sessionDate}/${hourStr}/`;
  const shardKeys: string[] = [];
  let cursor: string | undefined;
  while (true) {
    const page = await bucket.list({ prefix: rawPrefix, limit: 1000, cursor });
    for (const obj of page.objects) {
      if (isValidPartitionedArchiveKey(obj.key)) {
        shardKeys.push(obj.key);
      }
    }
    if (!page.truncated || !page.cursor) break;
    cursor = page.cursor;
  }
  shardKeys.sort();
  const bodies: R2ObjectBodyLike[] = [];
  for (const key of shardKeys) {
    const obj = await bucket.get(key);
    if (obj) bodies.push(obj);
  }
  return bodies;
}

export interface ReconstructHiroDeps {
  bucket: R2BucketLike;
  store: MarketStore;
  heatmapStore?: HeatmapStore | null;
}

export interface ReconstructHiroOptions {
  ticker?: string;
  sessionDate: string;
  stepSec?: number;
  dryRun?: boolean;
}

/**
 * Reconstructs strict-causal HIRO 5s (or `stepSec`) series for a historical session from R2 `flow` + `ticks`
 * paired with D1 `skewbot_points`, `bars_1m`, and `HEATMAP_DB`, persisting directly into `hiro_points`.
 */
export async function reconstructHiroFromR2Date(
  deps: ReconstructHiroDeps,
  opts: ReconstructHiroOptions,
): Promise<HiroBackfillItemResult> {
  const cleanTicker = sanitizeArchiveTicker(opts.ticker ?? 'SPX');
  const sessionDate = opts.sessionDate.trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(sessionDate)) {
    throw new Error(`Invalid sessionDate: ${sessionDate}`);
  }
  const stepSec = Math.max(5, Math.min(60, Math.floor(opts.stepSec ?? 5)));
  const stepMs = stepSec * 1000;

  const rthOpenMs = etWallTimeToEpochMs(sessionDate, 9, 30);
  const rthCloseMs = etWallTimeToEpochMs(sessionDate, 16, 0);
  const flowCloseMs = etWallTimeToEpochMs(sessionDate, 17, 0);
  const rthOpenSec = Math.floor(rthOpenMs / 1000);
  const rthCloseSec = Math.floor(rthCloseMs / 1000);

  const barSym = cleanTicker === 'SPX' ? 'US..SPX' : cleanTicker === 'NDX' ? 'US..NDX' : `US.${cleanTicker}`;
  const [barsRaw, skewbotSession, openGex, hmBuckets] = await Promise.all([
    deps.store.getBarsRange(barSym, 1, { startDate: sessionDate, endDate: sessionDate }).catch(() => []),
    cleanTicker === 'SPX'
      ? deps.store.getSkewbotSession(sessionDate).catch(() => ({ frontExpiry: '', points: [] }))
      : Promise.resolve({ frontExpiry: '', points: [] }),
    deps.heatmapStore
      ? deps.heatmapStore.getOpeningDealerGex(cleanTicker as 'SPX', sessionDate).catch(() => null)
      : Promise.resolve(null),
    deps.heatmapStore
      ? deps.heatmapStore
          .getBucketsRange({
            ticker: cleanTicker as 'SPX',
            intervalSec: 300,
            fromSec: rthOpenSec - 300,
            toSec: rthCloseSec + 300,
            dteFilter: '0',
          })
          .catch(() => [])
      : Promise.resolve([]),
  ]);

  const bars: Bar1mRefSample[] = barsRaw
    .map((b) => ({
      startMs: b.time * 1000,
      endMs: (b.time + 60) * 1000,
      open: b.open,
      close: b.close,
    }))
    .sort((a, b) => a.startMs - b.startMs);

  const skewbotRefs: SkewbotRefSample[] = [];
  for (const sp of skewbotSession.points) {
    try {
      const parsed = JSON.parse(sp.payloadJson) as {
        timeMs?: number;
        spot?: number;
        impliedForward?: number | null;
        atmStraddleIv?: number | null;
        netGexUsd?: number | null;
      };
      const tsMs = typeof parsed.timeMs === 'number' && Number.isFinite(parsed.timeMs) ? parsed.timeMs : sp.timeSec * 1000;
      skewbotRefs.push({
        tsMs,
        spot: typeof parsed.spot === 'number' && parsed.spot > 0 ? parsed.spot : sp.spot,
        impliedForward: typeof parsed.impliedForward === 'number' ? parsed.impliedForward : null,
        atmIv: typeof parsed.atmStraddleIv === 'number' ? parsed.atmStraddleIv : null,
        netGexUsd: typeof parsed.netGexUsd === 'number' && parsed.netGexUsd !== 0 ? parsed.netGexUsd : null,
      });
    } catch {
      // ignore invalid JSON
    }
  }
  skewbotRefs.sort((a, b) => a.tsMs - b.tsMs);

  const gexRefs: GexRefSample[] = [];
  if (openGex?.totalGexUsd && Number.isFinite(openGex.totalGexUsd)) {
    gexRefs.push({ tsMs: rthOpenMs, netGexUsd: openGex.totalGexUsd });
  }
  for (const hb of hmBuckets) {
    let sum = 0;
    for (const c of hb.cells) sum += c.gex;
    if (sum !== 0) {
      gexRefs.push({ tsMs: (hb.timeSec + 300) * 1000, netGexUsd: sum });
    }
  }
  gexRefs.sort((a, b) => a.tsMs - b.tsMs);

  const acc = new HiroAccumulator(cleanTicker, sessionDate);
  const emitted: HiroSeriesPoint[] = [];
  let flowRows = 0;
  let nextEmitMs = rthOpenMs;
  let lastFlowTsMs = 0;
  let lastTick: TickSample | null = null;
  let lastCurbSpot: TickSample | null = null;

  const lookupContextAt = (
    tsMs: number,
    hourTicks: readonly TickSample[],
    fallbackBarSpot = 0,
  ) => {
    const curTick = upperBoundTs(hourTicks, (x) => x.tsMs, tsMs);
    const fallbackTick =
      !curTick && lastTick && tsMs >= lastTick.tsMs && tsMs - lastTick.tsMs <= 60_000
        ? lastTick
        : null;
    const tSample = curTick ?? fallbackTick;
    const sSample = upperBoundTs(skewbotRefs, (x) => x.tsMs, tsMs);
    const barSpot = resolveCausalBarSpot(bars, tsMs);
    let spot = barSpot ?? fallbackBarSpot;
    if (tSample && sSample) {
      spot = tSample.tsMs >= sSample.tsMs ? tSample.price : sSample.spot;
    } else if (tSample) {
      spot = tSample.price;
    } else if (sSample) {
      spot = sSample.spot;
    }
    if (tsMs > rthCloseMs && lastCurbSpot && lastCurbSpot.tsMs <= tsMs) {
      const hasFreshTick = Boolean(tSample && tsMs - tSample.tsMs <= 60_000);
      const curbNewerThanSamples =
        (!tSample || lastCurbSpot.tsMs > tSample.tsMs) &&
        (!sSample || lastCurbSpot.tsMs >= sSample.tsMs);
      if (!hasFreshTick && (curbNewerThanSamples || !(spot > 0))) {
        spot = lastCurbSpot.price;
      }
    }
    const gSample = upperBoundTs(gexRefs, (x) => x.tsMs, tsMs);
    return {
      spot,
      impliedForward: sSample?.impliedForward ?? null,
      atmIv: sSample?.atmIv ?? null,
      netGexUsd: sSample?.netGexUsd ?? gSample?.netGexUsd ?? null,
    };
  };

  for (const hh of SPX_FLOW_HOURS) {
    const flowObjects = await listHourObjects(deps.bucket, 'flow', cleanTicker, sessionDate, hh);
    if (flowObjects.length === 0) continue;

    // Load hourly spot ticks (small, typically < 10k rows/hour) for exact sub-second causal spot lookup
    const hourTicks: TickSample[] = [];
    const tickObjects = await listHourObjects(deps.bucket, 'ticks', cleanTicker, sessionDate, hh);
    for (const tObj of tickObjects) {
      await forEachGunzipLine(tObj, (line) => {
        if (!line) return;
        try {
          const row = JSON.parse(line) as Record<string, unknown>;
          if (row.outlier_filtered === true) return;
          const price = Number(row.price ?? 0);
          const tsMs = Number(row.event_ts_ms ?? 0);
          if (price > 0 && Number.isFinite(tsMs) && tsMs > 1e12) {
            hourTicks.push({ tsMs, price });
          }
        } catch {
          // ignore malformed line
        }
      });
    }
    hourTicks.sort((a, b) => a.tsMs - b.tsMs);

    for (const fObj of flowObjects) {
      await forEachGunzipLine(fObj, (line) => {
        if (!line) return;
        let row: Record<string, unknown>;
        try {
          row = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        const eventTsMs = parseFlowEventTsMs(row);
        if (!(eventTsMs > 0) || !isSpxFlowSessionEtTimestamp(eventTsMs)) return;
        if (eventTsMs < rthOpenMs || eventTsMs > flowCloseMs) return;

        while (eventTsMs >= nextEmitMs && nextEmitMs <= flowCloseMs) {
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
        const curbUnderlying = Number(row.underlying_price_usd ?? 0);
        const curTickRecent = upperBoundTs(hourTicks, (x) => x.tsMs, eventTsMs);
        const hasFreshTick = Boolean(curTickRecent && eventTsMs - curTickRecent.tsMs <= 60_000);
        const effectiveSpot =
          eventTsMs > rthCloseMs && !hasFreshTick && Number.isFinite(curbUnderlying) && curbUnderlying > 0
            ? curbUnderlying
            : ctx.spot;
        if (eventTsMs > rthCloseMs && Number.isFinite(curbUnderlying) && curbUnderlying > 0) {
          lastCurbSpot = { tsMs: eventTsMs, price: curbUnderlying };
        }
        if (effectiveSpot > 0) {
          flowRows += 1;
          acc.ingestFlowRow(row, {
            spot: effectiveSpot,
            impliedForward: ctx.impliedForward,
            atmIv: ctx.atmIv,
            eventTsMs,
          });
          if (eventTsMs > lastFlowTsMs) lastFlowTsMs = eventTsMs;
        }
      });
    }
    if (hourTicks.length > 0) {
      lastTick = hourTicks[hourTicks.length - 1]!;
    }
  }

  if (acc.hasEvents() && lastFlowTsMs > 0) {
    const finalTsMs = Math.min(flowCloseMs, Math.max(nextEmitMs, Math.ceil(lastFlowTsMs / stepMs) * stepMs));
    const alreadyEmitted = emitted.length > 0 && emitted[emitted.length - 1]!.timeMs >= finalTsMs;
    if (!alreadyEmitted) {
      const ctx = lookupContextAt(finalTsMs, [], emitted[emitted.length - 1]?.spot ?? 0);
      if (ctx.spot > 0) {
        emitted.push(
          acc.snapshot(finalTsMs, {
            ...ctx,
            eventTimeMs: lastFlowTsMs,
          }),
        );
      }
    }
  }

  if (opts.dryRun || emitted.length === 0) {
    return {
      date: sessionDate,
      written: 0,
      flowRows,
      nbboRows: skewbotRefs.length,
      ...(emitted.length === 0 ? { skipped: 'no-rth-flow-rows' } : {}),
    };
  }

  const nowMs = Date.now();
  const stored: StoredHiroPoint[] = emitted.map((pt) => ({
    ticker: cleanTicker,
    sessionDate,
    timeSec: Math.floor(pt.timeMs / 1000),
    spot: pt.spot,
    hiroAll: pt.hiroAll,
    hiro0dte: pt.hiro0dte,
    payloadJson: JSON.stringify(pt),
    source: 'r2-backfill',
    eventTsMs: pt.eventTimeMs,
    recvTsMs: nowMs,
  }));

  const written = await deps.store.upsertHiroPoints(stored);
  return {
    date: sessionDate,
    written,
    flowRows,
    nbboRows: skewbotRefs.length,
  };
}

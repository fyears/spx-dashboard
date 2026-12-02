#!/usr/bin/env python3
"""
Incremental SPY/QQQ 2026-11-30 updater + Front-Expiry backwards round-robin
5-minute Dealer Heatmap Top-20 downloader for watchlist tickers:
NVDA, MU, SNDK, GOOGL, AAPL, TSLA, VIX.

Usage:
  python scripts/download-heatmap-5m-watchlist.py --dry-run
  $env:YEHANGSHE_API_KEY="sk_live_..."
  python scripts/download-heatmap-5m-watchlist.py --rpm 55
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import time
from collections import defaultdict
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq


def _load_base_module():
    base_path = Path(__file__).with_name("download-heatmap-5m.py")
    spec = importlib.util.spec_from_file_location("download_heatmap_5m", base_path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"Unable to load {base_path}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules["download_heatmap_5m"] = mod
    spec.loader.exec_module(mod)
    return mod


BASE = _load_base_module()

HEATMAP_SCHEMA = BASE.HEATMAP_SCHEMA
YehangsheClient = BASE.YehangsheClient
FatalApiError = BASE.FatalApiError
is_us_trading_day = BASE.is_us_trading_day
et_wall_to_utc_iso = BASE.et_wall_to_utc_iso
rows_to_arrow_table = BASE.rows_to_arrow_table
atomic_write_parquet = BASE.atomic_write_parquet
atomic_write_bytes = BASE.atomic_write_bytes
build_trading_schedule = BASE.build_trading_schedule
consolidate_ticker_parquet = BASE.consolidate_ticker_parquet

DEFAULT_OUT_DIR = Path(__file__).resolve().parent.parent / "backtest" / "heatmap_5m"
INCREMENTAL_TICKERS = ("SPY", "QQQ")
INCREMENTAL_EXPIRATIONS = ("2026-11-30", "2026-12-01", "2026-12-02")
WATCHLIST_TICKERS = ("NVDA", "MU", "SNDK", "GOOGL", "AAPL", "TSLA", "VIX")
MWF_TICKERS = frozenset({"NVDA", "MU", "GOOGL", "AAPL", "TSLA"})


@dataclass(frozen=True)
class WatchlistTask:
    ticker: str
    expiration: str
    win_start: str
    win_end: str
    from_iso: str
    to_iso: str
    active_days: int
    iso_week: tuple[int, int]

    def est_pages(self) -> int:
        return (self.active_days * 78 + 23) // 24


def front_expiry_for_day(ticker: str, d_str: str) -> str:
    d = date.fromisoformat(d_str)
    if ticker in MWF_TICKERS:
        cur = d
        while True:
            if is_us_trading_day(cur) and cur.weekday() in (0, 2, 4):
                return cur.isoformat()
            cur += timedelta(days=1)
    if ticker == "SNDK":
        cur = d
        while True:
            if is_us_trading_day(cur):
                if cur.weekday() == 4:
                    return cur.isoformat()
                if cur.weekday() == 3 and not is_us_trading_day(cur + timedelta(days=1)):
                    return cur.isoformat()
            cur += timedelta(days=1)
    if ticker == "VIX":
        if d_str > "2026-11-25":
            return "2026-12-01"
        cur = d
        while True:
            if is_us_trading_day(cur) and cur.weekday() == 2:
                return cur.isoformat()
            cur += timedelta(days=1)
    raise ValueError(f"Unsupported ticker: {ticker}")


def build_watchlist_schedule(start_str: str, end_str: str) -> tuple[dict[str, int], dict[tuple[int, int], dict[str, list[WatchlistTask]]]]:
    trading_days, _, day_index = build_trading_schedule(start_str, end_str)
    # Add extra trading days into Dec 2026 so Dec expiries have valid indices
    extra = date.fromisoformat(trading_days[-1]) + timedelta(days=1)
    idx_counter = len(day_index)
    for _ in range(15):
        if is_us_trading_day(extra) and extra.isoformat() not in day_index:
            day_index[extra.isoformat()] = idx_counter
            idx_counter += 1
        extra += timedelta(days=1)

    grouped: dict[tuple[str, str], list[str]] = defaultdict(list)
    for ticker in WATCHLIST_TICKERS:
        for d in trading_days:
            exp = front_expiry_for_day(ticker, d)
            grouped[(ticker, exp)].append(d)

    by_week: dict[tuple[int, int], dict[str, list[WatchlistTask]]] = defaultdict(lambda: defaultdict(list))
    for (ticker, exp), days in grouped.items():
        days_sorted = sorted(days)
        win_start = days_sorted[0]
        win_end = days_sorted[-1]
        end_d = date.fromisoformat(win_end)
        iso = end_d.isocalendar()
        iso_week = (int(iso.year), int(iso.week))
        task = WatchlistTask(
            ticker=ticker,
            expiration=exp,
            win_start=win_start,
            win_end=win_end,
            from_iso=et_wall_to_utc_iso(win_start, 9, 25, 0),
            to_iso=et_wall_to_utc_iso(win_end, 16, 15, 0),
            active_days=len(days_sorted),
            iso_week=iso_week,
        )
        by_week[iso_week][ticker].append(task)

    for wk_map in by_week.values():
        for ticker in wk_map:
            wk_map[ticker].sort(key=lambda t: t.win_end, reverse=True)

    return day_index, by_week


def merge_and_dedup_tables(tables: list[pa.Table]) -> pa.Table:
    non_empty = [t for t in tables if t.num_rows > 0]
    if not non_empty:
        return pa.Table.from_pylist([], schema=HEATMAP_SCHEMA)
    combined = pa.concat_tables(non_empty, promote_options="none")
    df = combined.to_pandas()
    df = df.drop_duplicates(subset=["ticker", "minute_at", "expiration", "strike_usd"], keep="last")
    df = df.sort_values(["ticker", "minute_at", "expiration", "strike_usd"]).reset_index(drop=True)
    return pa.Table.from_pandas(df, schema=HEATMAP_SCHEMA, preserve_index=False)


def append_session_to_chunk(
    client: YehangsheClient,
    ticker: str,
    expiration: str,
    session_date: str,
    chunk_path: Path,
    day_index: dict[str, int],
) -> tuple[int, int]:
    if chunk_path.exists():
        existing = pq.read_table(chunk_path, schema=HEATMAP_SCHEMA)
        if existing.num_rows > 0:
            existing_dates = set(existing["session_date"].to_pylist())
            if session_date in existing_dates:
                return 0, 0
    else:
        existing = pa.Table.from_pylist([], schema=HEATMAP_SCHEMA)

    from_iso = et_wall_to_utc_iso(session_date, 9, 25, 0)
    to_iso = et_wall_to_utc_iso(session_date, 16, 15, 0)
    raw_rows: list[dict[str, Any]] = []
    cursor: str | None = None
    pages = 0

    try:
        while True:
            params: dict[str, Any] = {
                "expiration": expiration,
                "from": from_iso,
                "to": to_iso,
                "limit": 24,
            }
            if cursor:
                params["cursor"] = cursor
            status, payload = client.get_json(f"/v1/derived/heatmap/{ticker}/history", params=params)
            if status == 404:
                break
            pages += 1
            page_rows = payload.get("data") or []
            if isinstance(page_rows, list):
                raw_rows.extend(page_rows)
            meta = payload.get("_meta") or {}
            next_cursor = meta.get("next_cursor")
            if not next_cursor:
                break
            cursor = str(next_cursor)
    except FatalApiError:
        if raw_rows:
            new_tbl = rows_to_arrow_table(ticker, raw_rows, day_index, win_start=session_date, win_end=session_date)
            merged = merge_and_dedup_tables([existing, new_tbl])
            atomic_write_parquet(chunk_path, merged)
        raise

    new_tbl = rows_to_arrow_table(ticker, raw_rows, day_index, win_start=session_date, win_end=session_date)
    if new_tbl.num_rows > 0:
        merged = merge_and_dedup_tables([existing, new_tbl])
        atomic_write_parquet(chunk_path, merged)
    return pages, new_tbl.num_rows


def update_main_manifest(out_dir: Path, updated_tickers: dict[str, dict[str, Any]]) -> None:
    manifest_path = out_dir / "manifest.json"
    if manifest_path.exists():
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    else:
        manifest = {
            "source": "yehangshe:/v1/derived/heatmap/{ticker}/history",
            "range": {"start": "2026-08-31", "end": "2026-11-30"},
            "schema": [{"name": f.name, "type": str(f.type)} for f in HEATMAP_SCHEMA],
            "tickers": [],
        }

    existing_map = {t["ticker"]: t for t in manifest.get("tickers", []) if isinstance(t, dict) and "ticker" in t}
    for k, v in updated_tickers.items():
        existing_map[k] = v

    ordered = []
    for t in ("SPX", "SPY", "QQQ"):
        if t in existing_map:
            ordered.append(existing_map[t])
    max_dates = [t.get("maxSessionDate") for t in ordered if t.get("maxSessionDate")]
    if max_dates:
        manifest.setdefault("range", {})["end"] = max(max_dates)
    manifest["generatedAtUtc"] = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    manifest["tickers"] = ordered
    atomic_write_bytes(manifest_path, json.dumps(manifest, indent=2).encode("utf-8"))


def fetch_history_with_cursor(
    client: YehangsheClient,
    ticker: str,
    expiration: str,
    from_iso: str,
    to_iso: str,
    raw_rows: list[dict[str, Any]],
    cursor: str | None,
    partial_path: Path,
) -> tuple[int, int]:
    """Returns (pages_fetched, last_status). Saves partial state on every page."""
    pages = 0
    while True:
        params: dict[str, Any] = {
            "expiration": expiration,
            "from": from_iso,
            "to": to_iso,
            "limit": 24,
        }
        if cursor:
            params["cursor"] = cursor
        status, payload = client.get_json(f"/v1/derived/heatmap/{ticker}/history", params=params)
        if status == 404:
            return pages, 404
        pages += 1
        page_rows = payload.get("data") or []
        if isinstance(page_rows, list):
            raw_rows.extend(page_rows)
        meta = payload.get("_meta") or {}
        next_cursor = meta.get("next_cursor")
        if not next_cursor:
            return pages, 200
        cursor = str(next_cursor)
        partial_blob = json.dumps(
            {
                "ticker": ticker,
                "expiration": expiration,
                "next_cursor": cursor,
                "rows": raw_rows,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        atomic_write_bytes(partial_path, partial_blob)


def download_watchlist_task(
    client: YehangsheClient,
    task: WatchlistTask,
    chunk_path: Path,
    partial_path: Path,
    day_index: dict[str, int],
) -> tuple[int, int, str]:
    raw_rows: list[dict[str, Any]] = []
    cursor: str | None = None
    used_exp = task.expiration

    if partial_path.exists():
        try:
            saved = json.loads(partial_path.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("ticker") == task.ticker:
                raw_rows = list(saved.get("rows") or [])
                cursor = saved.get("next_cursor")
                used_exp = str(saved.get("expiration") or task.expiration)
                if raw_rows:
                    print(f"  [resume] {task.ticker} exp={used_exp}: {len(raw_rows)} buckets from partial", flush=True)
        except Exception:
            raw_rows = []
            cursor = None

    pages_total = 0
    try:
        pages, status = fetch_history_with_cursor(
            client, task.ticker, used_exp, task.from_iso, task.to_iso, raw_rows, cursor, partial_path
        )
        pages_total += pages
        if status == 404 and not raw_rows and task.ticker == "VIX":
            tue_exp = (date.fromisoformat(task.expiration) - timedelta(days=1)).isoformat()
            print(f"  [vix-fallback] {task.expiration} returned 404, trying Tuesday {tue_exp}", flush=True)
            used_exp = tue_exp
            pages2, _ = fetch_history_with_cursor(
                client, task.ticker, used_exp, task.from_iso, task.to_iso, raw_rows, None, partial_path
            )
            pages_total += pages2
    except FatalApiError:
        if raw_rows:
            tbl = rows_to_arrow_table(
                task.ticker, raw_rows, day_index, win_start=task.win_start, win_end=task.win_end
            )
            if chunk_path.exists():
                existing = pq.read_table(chunk_path, schema=HEATMAP_SCHEMA)
                tbl = merge_and_dedup_tables([existing, tbl])
            atomic_write_parquet(chunk_path, tbl)
        raise

    tbl = rows_to_arrow_table(task.ticker, raw_rows, day_index, win_start=task.win_start, win_end=task.win_end)
    if chunk_path.exists():
        existing = pq.read_table(chunk_path, schema=HEATMAP_SCHEMA)
        tbl = merge_and_dedup_tables([existing, tbl])
    atomic_write_parquet(chunk_path, tbl)
    if partial_path.exists():
        partial_path.unlink()
    return pages_total, tbl.num_rows, used_exp


def consolidate_watchlist_ticker(ticker: str, out_dir: Path) -> dict[str, Any]:
    chunks_dir = out_dir / "chunks" / ticker
    chunk_files = sorted(chunks_dir.glob("*.parquet")) if chunks_dir.exists() else []
    tables = [pq.read_table(p, schema=HEATMAP_SCHEMA) for p in chunk_files]
    deduped = merge_and_dedup_tables(tables)
    merged_path = out_dir / f"{ticker}_5m_top20_front.parquet"
    atomic_write_parquet(merged_path, deduped)
    if deduped.num_rows == 0:
        return {
            "ticker": ticker,
            "file": merged_path.name,
            "chunks": len(chunk_files),
            "rows": 0,
            "buckets": 0,
            "minSessionDate": None,
            "maxSessionDate": None,
            "sizeBytes": merged_path.stat().st_size,
        }
    df = deduped.to_pandas()
    return {
        "ticker": ticker,
        "file": merged_path.name,
        "chunks": len(chunk_files),
        "rows": deduped.num_rows,
        "buckets": int(df[["minute_at", "expiration"]].drop_duplicates().shape[0]),
        "minSessionDate": pc.min(deduped["session_date"]).as_py(),
        "maxSessionDate": pc.max(deduped["session_date"]).as_py(),
        "sizeBytes": merged_path.stat().st_size,
    }


def write_watchlist_manifest(out_dir: Path, summaries: list[dict[str, Any]]) -> None:
    manifest = {
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "yehangshe:/v1/derived/heatmap/{ticker}/history (front-expiry)",
        "schema": [{"name": f.name, "type": str(f.type)} for f in HEATMAP_SCHEMA],
        "tickers": summaries,
    }
    atomic_write_bytes(out_dir / "manifest_watchlist.json", json.dumps(manifest, indent=2).encode("utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser(description="Append SPY/QQQ 2026-11-30 and download watchlist front-expiry 5m heatmaps.")
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="Output directory")
    parser.add_argument("--start", default="2026-09-01", help="Earliest trading date to consider (default: 2026-09-01)")
    parser.add_argument("--end", default="2026-11-30", help="Latest trading date to fetch (default: 2026-11-30)")
    parser.add_argument("--rpm", type=float, default=55.0, help="Max requests per minute (default: 55)")
    parser.add_argument("--dry-run", action="store_true", help="Print schedule & estimates without calling API")
    args = parser.parse_args()

    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    day_index, by_week = build_watchlist_schedule(args.start, args.end)
    weeks_desc = sorted(by_week.keys(), reverse=True)

    # Check Phase A pending count
    phase_a_tasks: list[tuple[str, str]] = []
    for ticker in INCREMENTAL_TICKERS:
        for exp in INCREMENTAL_EXPIRATIONS:
            cp = out_dir / "chunks" / ticker / f"{exp}.parquet"
            already = False
            if cp.exists():
                tbl = pq.read_table(cp, schema=HEATMAP_SCHEMA)
                if tbl.num_rows > 0 and "2026-11-30" in set(tbl["session_date"].to_pylist()):
                    already = True
            if not already:
                phase_a_tasks.append((ticker, exp))

    if args.dry_run:
        print(f"=== Phase A (SPY/QQQ 2026-11-30 append): {len(phase_a_tasks)} expirations (~{len(phase_a_tasks) * 40} units) ===")
        for t, e in phase_a_tasks:
            print(f"  {t} exp={e}")
        print(f"\n=== Phase B (7 Watchlist Front-Expiry Round-Robin: {args.end} -> {args.start}) ===")
        cum_units = len(phase_a_tasks) * 40
        for wk in weeks_desc[:6]:
            wk_tasks = [t for tk in WATCHLIST_TICKERS for t in by_week[wk].get(tk, [])]
            wk_pages = sum(t.est_pages() for t in wk_tasks)
            cum_units += wk_pages * 10
            exp_preview = ", ".join(f"{t.ticker}:{t.expiration}({t.active_days}d)" for t in wk_tasks)
            print(f"  Week {wk[0]}-W{wk[1]:02d}: ~{wk_pages}p ({wk_pages*10}u) | cum~={cum_units:,}u | {exp_preview}")
        total_b_pages = sum(t.est_pages() for wk in weeks_desc for tk in WATCHLIST_TICKERS for t in by_week[wk].get(tk, []))
        print(f"Total full archive Phase B estimate: {total_b_pages} pages (~{total_b_pages * 10:,} units across {len(weeks_desc)} weeks)")
        return 0

    api_key = (
        os.environ.get("YEHANGSHE_API_KEY", "").strip()
        or os.environ.get("NIGHTWATCH_API_KEY", "").strip()
    )
    if not api_key:
        print("[ERROR] YEHANGSHE_API_KEY is not set.", file=sys.stderr)
        return 2

    client = YehangsheClient(api_key=api_key, rpm=args.rpm)
    disc = client.discover()
    quota = disc.get("quota") or {}
    print(
        f"[discover] monthly_remaining={quota.get('monthly_remaining')} / {quota.get('monthly_limit')} | "
        f"reset={quota.get('monthly_reset_at')}",
        flush=True,
    )

    stopped_reason: str | None = None
    total_pages = 0

    # Phase A
    updated_main: dict[str, dict[str, Any]] = {}
    try:
        if phase_a_tasks:
            print(f"\n=== Phase A: Appending {args.end} to SPY & QQQ ===", flush=True)
            for ticker, exp in phase_a_tasks:
                cp = out_dir / "chunks" / ticker / f"{exp}.parquet"
                pages, nrows = append_session_to_chunk(client, ticker, exp, args.end, cp, day_index)
                total_pages += pages
                print(f"  [Phase A] {ticker} exp={exp} -> {pages}p ({pages * 10}u), +{nrows:,} rows", flush=True)
    except FatalApiError as exc:
        stopped_reason = str(exc)
        print(f"\n[STOPPED in Phase A] {exc}", file=sys.stderr, flush=True)
    finally:
        for ticker in INCREMENTAL_TICKERS:
            if (out_dir / "chunks" / ticker).exists():
                s = consolidate_ticker_parquet(ticker, out_dir)
                updated_main[ticker] = s
                print(f"[merged] {ticker}: {s['rows']:,} rows, {s['buckets']:,} buckets (max={s['maxSessionDate']})", flush=True)
        if updated_main:
            update_main_manifest(out_dir, updated_main)

    # Phase B
    if stopped_reason is None:
        print(f"\n=== Phase B: Downloading Watchlist Front-Expiry (newest week -> oldest) ===", flush=True)
        try:
            for wk in weeks_desc:
                print(f"\n--- Week {wk[0]}-W{wk[1]:02d} ---", flush=True)
                for ticker in WATCHLIST_TICKERS:
                    chunks_dir = out_dir / "chunks" / ticker
                    chunks_dir.mkdir(parents=True, exist_ok=True)
                    for task in by_week[wk].get(ticker, []):
                        cp = chunks_dir / f"{task.expiration}.parquet"
                        pp = chunks_dir / f"{task.expiration}.partial.json"
                        if cp.exists() and not pp.exists():
                            existing_tbl = pq.read_table(cp, schema=HEATMAP_SCHEMA)
                            if existing_tbl.num_rows == 0:
                                continue
                            max_sess = pc.max(existing_tbl["session_date"]).as_py()
                            if max_sess and max_sess >= task.win_end:
                                continue
                        pages, nrows, used_exp = download_watchlist_task(client, task, cp, pp, day_index)
                        total_pages += pages
                        print(
                            f"  {ticker:5s} exp={used_exp} [{task.win_start}..{task.win_end}] "
                            f"({task.active_days}d) -> {pages}p ({pages * 10}u), {nrows:,} rows",
                            flush=True,
                        )
        except FatalApiError as exc:
            stopped_reason = str(exc)
            print(f"\n[STOPPED in Phase B] {exc}", file=sys.stderr, flush=True)

    # Always consolidate all 7 watchlist tickers cleanly
    print("\n=== Consolidating Watchlist Parquets ===", flush=True)
    wl_summaries: list[dict[str, Any]] = []
    for ticker in WATCHLIST_TICKERS:
        s = consolidate_watchlist_ticker(ticker, out_dir)
        wl_summaries.append(s)
        print(
            f"[done] {ticker:5s}: {s['rows']:7,} rows, {s['buckets']:5,} buckets | "
            f"{s['minSessionDate']} .. {s['maxSessionDate']} | {s['sizeBytes'] / 1024:.1f} KB",
            flush=True,
        )
    write_watchlist_manifest(out_dir, wl_summaries)
    print(f"\nSummary: session_pages={total_pages}, approx_units={total_pages * 10:,}, stopped={stopped_reason}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

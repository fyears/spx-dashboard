#!/usr/bin/env python3
"""
Credit-optimized, resumable Parquet downloader for Yehangshe 5-minute Dealer Heatmap Top-20.

Strategy:
  For each trading day in [start, end], we want the nearest 3 expirations (0DTE, 1DTE, 2DTE).
  Instead of querying each (day, expiration) separately (~12 pages across 3 days), we query
  each expiration E ONCE over its 3-day active window [D_{k-2} 09:25 ET, D_k 16:15 ET]
  (~10 pages), saving ~17% API credits.

Usage:
  python scripts/download-heatmap-5m.py --dry-run
  $env:YEHANGSHE_API_KEY="sk_live_..."
  python scripts/download-heatmap-5m.py
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.parquet as pq
import requests

BASE_URL = "https://api.yehangshe.com"
ET_TZ = ZoneInfo("America/New_York")
DEFAULT_START_DATE = "2026-08-31"
DEFAULT_TICKERS = ("SPX", "SPY", "QQQ")
DEFAULT_OUT_DIR = Path(__file__).resolve().parent.parent / "backtest" / "heatmap_5m"

# Verified NYSE / US Equity Options full-day holidays (2026-2027)
US_MARKET_HOLIDAYS: frozenset[str] = frozenset(
    {
        # 2026
        "2026-01-01",
        "2026-01-19",
        "2026-02-16",
        "2026-04-03",
        "2026-05-25",
        "2026-06-19",
        "2026-07-03",
        "2026-09-07",
        "2026-11-26",
        "2026-12-25",
        # 2027
        "2027-01-01",
        "2027-01-18",
        "2027-02-15",
        "2027-03-26",
        "2027-05-31",
        "2027-06-18",
        "2027-07-05",
        "2027-09-06",
        "2027-11-25",
        "2027-12-24",
    }
)

HEATMAP_SCHEMA = pa.schema(
    [
        pa.field("ticker", pa.string(), nullable=False),
        pa.field("session_date", pa.string(), nullable=False),
        pa.field("minute_at", pa.timestamp("ms", tz="UTC"), nullable=False),
        pa.field("expiration", pa.string(), nullable=False),
        pa.field("dte_trading_days", pa.int8(), nullable=False),
        pa.field("spot_usd", pa.float64(), nullable=True),
        pa.field("strike_usd", pa.float64(), nullable=False),
        pa.field("net_dealer_gex_usd", pa.float64(), nullable=False),
    ]
)


class FatalApiError(RuntimeError):
    """Raised on auth, subscription, or quota-exhausted errors where retrying won't help."""


@dataclass(frozen=True)
class ExpirationTask:
    expiration: str
    win_start: str
    win_end: str
    from_iso: str
    to_iso: str
    active_days: int


def is_us_trading_day(d: date) -> bool:
    return d.weekday() < 5 and d.isoformat() not in US_MARKET_HOLIDAYS


def default_end_date_et(now_utc: datetime | None = None) -> str:
    now_et = (now_utc or datetime.now(timezone.utc)).astimezone(ET_TZ)
    d = now_et.date()
    # If today is a trading day and market hasn't finished yet, step back to prior session
    if is_us_trading_day(d) and (now_et.hour, now_et.minute) < (16, 20):
        d -= timedelta(days=1)
    while not is_us_trading_day(d):
        d -= timedelta(days=1)
    return d.isoformat()


def et_wall_to_utc_iso(date_str: str, hour: int, minute: int, second: int = 0) -> str:
    d = date.fromisoformat(date_str)
    dt_et = datetime(d.year, d.month, d.day, hour, minute, second, tzinfo=ET_TZ)
    return dt_et.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def build_trading_schedule(start_str: str, end_str: str) -> tuple[list[str], list[ExpirationTask], dict[str, int]]:
    start_d = date.fromisoformat(start_str)
    end_d = date.fromisoformat(end_str)
    if start_d > end_d:
        raise ValueError(f"start ({start_str}) must be <= end ({end_str})")

    trading_days: list[str] = []
    cur = start_d
    while cur <= end_d:
        if is_us_trading_day(cur):
            trading_days.append(cur.isoformat())
        cur += timedelta(days=1)

    if not trading_days:
        raise ValueError(f"No US trading days in [{start_str}, {end_str}]")

    # Add next 2 trading days after end_d so end_d-1 and end_d still get 1DTE/2DTE expirations
    next_days: list[str] = []
    probe = date.fromisoformat(trading_days[-1]) + timedelta(days=1)
    while len(next_days) < 2:
        if is_us_trading_day(probe):
            next_days.append(probe.isoformat())
        probe += timedelta(days=1)

    all_days = trading_days + next_days
    day_index = {ds: idx for idx, ds in enumerate(all_days)}

    n_sessions = len(trading_days)
    tasks: list[ExpirationTask] = []
    for k, exp in enumerate(all_days):
        win_start_idx = max(0, k - 2)
        win_end_idx = min(n_sessions - 1, k)
        win_start = trading_days[win_start_idx]
        win_end = trading_days[win_end_idx]
        active_days = win_end_idx - win_start_idx + 1
        tasks.append(
            ExpirationTask(
                expiration=exp,
                win_start=win_start,
                win_end=win_end,
                from_iso=et_wall_to_utc_iso(win_start, 9, 25, 0),
                to_iso=et_wall_to_utc_iso(win_end, 16, 15, 0),
                active_days=active_days,
            )
        )

    return trading_days, tasks, day_index


def estimate_pages_for_task(task: ExpirationTask) -> int:
    # 78 completed 5-minute buckets per standard trading day; page limit = 24
    # 1 day -> ceil(78/24)=4, 2 days -> ceil(156/24)=7, 3 days -> ceil(234/24)=10
    buckets = task.active_days * 78
    return (buckets + 23) // 24


def atomic_write_bytes(target: Path, data: bytes) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    with open(tmp, "wb") as f:
        f.write(data)
    os.replace(tmp, target)


def atomic_write_parquet(target: Path, table: pa.Table) -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    pq.write_table(table, tmp, compression="zstd")
    os.replace(tmp, target)


def parse_utc_ms(iso_str: str) -> int:
    s = iso_str.strip()
    if s.endswith("Z"):
        s = s[:-1] + "+00:00"
    dt = datetime.fromisoformat(s)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return int(round(dt.timestamp() * 1000))


def et_session_date_from_ms(utc_ms: int) -> str:
    dt_et = datetime.fromtimestamp(utc_ms / 1000.0, tz=timezone.utc).astimezone(ET_TZ)
    return dt_et.date().isoformat()


def rows_to_arrow_table(
    ticker: str,
    raw_rows: list[dict[str, Any]],
    day_index: dict[str, int],
    win_start: str | None = None,
    win_end: str | None = None,
) -> pa.Table:
    tickers: list[str] = []
    session_dates: list[str] = []
    minute_ms_list: list[int] = []
    expirations: list[str] = []
    dtes: list[int] = []
    spots: list[float | None] = []
    strikes: list[float] = []
    gex_vals: list[float] = []

    seen: set[tuple[str, int, str, float]] = set()

    for row in raw_rows:
        minute_raw = row.get("minute_at")
        exp = str(row.get("expiration") or "").strip()
        if not minute_raw or not exp:
            continue
        utc_ms = parse_utc_ms(str(minute_raw))
        sess_date = et_session_date_from_ms(utc_ms)
        if win_start and sess_date < win_start:
            continue
        if win_end and sess_date > win_end:
            continue

        exp_idx = day_index.get(exp)
        sess_idx = day_index.get(sess_date)
        if exp_idx is not None and sess_idx is not None:
            dte_td = max(-128, min(127, exp_idx - sess_idx))
        else:
            dte_td = max(-128, min(127, (date.fromisoformat(exp) - date.fromisoformat(sess_date)).days))

        spot_raw = row.get("spot_usd")
        spot_val = float(spot_raw) if isinstance(spot_raw, (int, float)) else None

        for cell in row.get("cells") or []:
            strike_raw = cell.get("strike_usd")
            gex_raw = cell.get("net_dealer_gex_usd")
            if not isinstance(strike_raw, (int, float)) or not isinstance(gex_raw, (int, float)):
                continue
            strike_f = float(strike_raw)
            key = (ticker, utc_ms, exp, strike_f)
            if key in seen:
                continue
            seen.add(key)
            tickers.append(ticker)
            session_dates.append(sess_date)
            minute_ms_list.append(utc_ms)
            expirations.append(exp)
            dtes.append(dte_td)
            spots.append(spot_val)
            strikes.append(strike_f)
            gex_vals.append(float(gex_raw))

    if not tickers:
        return pa.Table.from_pylist([], schema=HEATMAP_SCHEMA)

    table = pa.table(
        {
            "ticker": pa.array(tickers, type=pa.string()),
            "session_date": pa.array(session_dates, type=pa.string()),
            "minute_at": pa.array(minute_ms_list, type=pa.timestamp("ms", tz="UTC")),
            "expiration": pa.array(expirations, type=pa.string()),
            "dte_trading_days": pa.array(dtes, type=pa.int8()),
            "spot_usd": pa.array(spots, type=pa.float64()),
            "strike_usd": pa.array(strikes, type=pa.float64()),
            "net_dealer_gex_usd": pa.array(gex_vals, type=pa.float64()),
        },
        schema=HEATMAP_SCHEMA,
    )
    return table.sort_by(
        [
            ("ticker", "ascending"),
            ("minute_at", "ascending"),
            ("expiration", "ascending"),
            ("strike_usd", "ascending"),
        ]
    )


class YehangsheClient:
    def __init__(self, api_key: str, rpm: float = 55.0, base_url: str = BASE_URL) -> None:
        self.api_key = api_key.strip()
        self.base_url = base_url.rstrip("/")
        self.min_interval = 60.0 / max(1.0, rpm)
        self.last_request_ts = 0.0
        self.session = requests.Session()
        self.session.headers.update(
            {
                "Authorization": f"Bearer {self.api_key}",
                "Accept": "application/json",
            }
        )

    def _pace(self) -> None:
        now = time.monotonic()
        elapsed = now - self.last_request_ts
        if elapsed < self.min_interval:
            time.sleep(self.min_interval - elapsed)
        self.last_request_ts = time.monotonic()

    def get_json(
        self,
        path: str,
        params: dict[str, Any] | None = None,
        max_retries: int = 5,
    ) -> tuple[int, dict[str, Any]]:
        url = f"{self.base_url}{path}"
        for attempt in range(max_retries + 1):
            self._pace()
            try:
                res = self.session.get(url, params=params, timeout=30)
            except requests.RequestException as exc:
                if attempt >= max_retries:
                    raise RuntimeError(f"Network error on {path}: {exc}") from exc
                wait_s = min(30.0, 2.0 * (2**attempt))
                print(f"  [retry] network error ({exc}), waiting {wait_s:.1f}s...", flush=True)
                time.sleep(wait_s)
                continue

            try:
                payload = res.json() if res.content else {}
            except ValueError as exc:
                if attempt >= max_retries:
                    raise RuntimeError(f"Non-JSON HTTP {res.status_code} on {path}") from exc
                wait_s = min(30.0, 2.0 * (2**attempt))
                time.sleep(wait_s)
                continue

            err_obj = payload.get("error") if isinstance(payload, dict) else None
            err_code = str(err_obj.get("code") or f"HTTP_{res.status_code}") if isinstance(err_obj, dict) else f"HTTP_{res.status_code}"
            err_msg = str(err_obj.get("message") or res.reason or "") if isinstance(err_obj, dict) else str(res.reason or "")

            if res.status_code in (401, 402, 403):
                raise FatalApiError(f"[{res.status_code} {err_code}] {err_msg}")
            if res.status_code == 429 and err_code == "QUOTA_EXHAUSTED":
                raise FatalApiError(f"[429 QUOTA_EXHAUSTED] {err_msg}")

            if res.status_code == 404:
                return 404, payload if isinstance(payload, dict) else {}

            if res.status_code in (202, 429, 502, 503, 504):
                if attempt >= max_retries:
                    raise RuntimeError(f"[{res.status_code} {err_code}] Retries exhausted on {path}: {err_msg}")
                retry_hdr = res.headers.get("retry-after")
                meta = payload.get("_meta") if isinstance(payload, dict) else None
                retry_sec = (
                    (meta.get("retry_after_seconds") if isinstance(meta, dict) else None)
                    or (payload.get("retry_after_seconds") if isinstance(payload, dict) else None)
                    or (err_obj.get("retry_after_seconds") if isinstance(err_obj, dict) else None)
                    or (float(retry_hdr) if retry_hdr and retry_hdr.replace(".", "", 1).isdigit() else None)
                    or min(30.0, 2.0 * (2**attempt))
                )
                wait_s = max(1.0, min(60.0, float(retry_sec)))
                print(f"  [retry] HTTP {res.status_code} ({err_code}) on {path}, waiting {wait_s:.1f}s...", flush=True)
                time.sleep(wait_s)
                continue

            if not res.ok:
                raise RuntimeError(f"[{res.status_code} {err_code}] {err_msg}")

            return res.status_code, payload if isinstance(payload, dict) else {}

        raise RuntimeError(f"Exhausted retries on {path}")

    def discover(self) -> dict[str, Any]:
        _, payload = self.get_json("/v1/discover", max_retries=2)
        return payload.get("data", {})


def download_expiration_chunk(
    client: YehangsheClient,
    ticker: str,
    task: ExpirationTask,
    chunk_path: Path,
    partial_path: Path,
    day_index: dict[str, int],
) -> tuple[int, int]:
    """
    Downloads one expiration's 3-day window into `chunk_path`.
    Returns (pages_fetched, row_count_written).
    """
    raw_rows: list[dict[str, Any]] = []
    cursor: str | None = None
    pages_fetched = 0

    if partial_path.exists():
        try:
            saved = json.loads(partial_path.read_text(encoding="utf-8"))
            if isinstance(saved, dict) and saved.get("expiration") == task.expiration:
                raw_rows = list(saved.get("rows") or [])
                cursor = saved.get("next_cursor")
                if raw_rows:
                    print(f"  [resume] {ticker} exp={task.expiration}: {len(raw_rows)} buckets from partial", flush=True)
        except Exception:
            raw_rows = []
            cursor = None

    while True:
        params: dict[str, Any] = {
            "expiration": task.expiration,
            "from": task.from_iso,
            "to": task.to_iso,
            "limit": 24,
        }
        if cursor:
            params["cursor"] = cursor

        status, payload = client.get_json(f"/v1/derived/heatmap/{ticker}/history", params=params)
        if status == 404:
            if not raw_rows:
                empty_tbl = rows_to_arrow_table(ticker, [], day_index)
                atomic_write_parquet(chunk_path, empty_tbl)
                if partial_path.exists():
                    partial_path.unlink()
                return pages_fetched, 0
            break

        pages_fetched += 1
        page_rows = payload.get("data") or []
        if isinstance(page_rows, list):
            raw_rows.extend(page_rows)

        meta = payload.get("_meta") or {}
        next_cursor = meta.get("next_cursor")
        if not next_cursor:
            break

        cursor = str(next_cursor)
        partial_blob = json.dumps(
            {
                "ticker": ticker,
                "expiration": task.expiration,
                "next_cursor": cursor,
                "rows": raw_rows,
            },
            separators=(",", ":"),
        ).encode("utf-8")
        atomic_write_bytes(partial_path, partial_blob)

    table = rows_to_arrow_table(
        ticker,
        raw_rows,
        day_index,
        win_start=task.win_start,
        win_end=task.win_end,
    )
    atomic_write_parquet(chunk_path, table)
    if partial_path.exists():
        partial_path.unlink()
    return pages_fetched, table.num_rows


def consolidate_ticker_parquet(
    ticker: str,
    out_dir: Path,
) -> dict[str, Any]:
    chunks_dir = out_dir / "chunks" / ticker
    chunk_files = sorted(chunks_dir.glob("*.parquet")) if chunks_dir.exists() else []
    tables = [pq.read_table(p, schema=HEATMAP_SCHEMA) for p in chunk_files]
    non_empty = [t for t in tables if t.num_rows > 0]

    merged_path = out_dir / f"{ticker}_5m_top20_nearest3.parquet"
    if not non_empty:
        empty_tbl = pa.Table.from_pylist([], schema=HEATMAP_SCHEMA)
        atomic_write_parquet(merged_path, empty_tbl)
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

    combined = pa.concat_tables(non_empty, promote_options="none").sort_by(
        [
            ("ticker", "ascending"),
            ("minute_at", "ascending"),
            ("expiration", "ascending"),
            ("strike_usd", "ascending"),
        ]
    )

    # Deduplicate across overlapping chunks on (minute_at, expiration, strike_usd)
    df = combined.to_pandas()
    df = df.drop_duplicates(subset=["ticker", "minute_at", "expiration", "strike_usd"], keep="last")
    df = df.sort_values(["ticker", "minute_at", "expiration", "strike_usd"]).reset_index(drop=True)
    deduped = pa.Table.from_pandas(df, schema=HEATMAP_SCHEMA, preserve_index=False)

    atomic_write_parquet(merged_path, deduped)

    min_sess = pc.min(deduped["session_date"]).as_py()
    max_sess = pc.max(deduped["session_date"]).as_py()
    bucket_count = int(df[["minute_at", "expiration"]].drop_duplicates().shape[0])

    return {
        "ticker": ticker,
        "file": merged_path.name,
        "chunks": len(chunk_files),
        "rows": deduped.num_rows,
        "buckets": bucket_count,
        "minSessionDate": min_sess,
        "maxSessionDate": max_sess,
        "sizeBytes": merged_path.stat().st_size,
    }


def write_manifest(out_dir: Path, start: str, end: str, summaries: list[dict[str, Any]]) -> None:
    manifest = {
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "yehangshe:/v1/derived/heatmap/{ticker}/history",
        "range": {"start": start, "end": end},
        "schema": [{"name": f.name, "type": str(f.type)} for f in HEATMAP_SCHEMA],
        "tickers": summaries,
    }
    atomic_write_bytes(out_dir / "manifest.json", json.dumps(manifest, indent=2).encode("utf-8"))


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="Credit-saving resumable Parquet downloader for Yehangshe 5m Dealer Heatmap (nearest 3 expirations)."
    )
    parser.add_argument("--tickers", default=",".join(DEFAULT_TICKERS), help="Comma-separated tickers (default: SPX,SPY,QQQ)")
    parser.add_argument("--start", default=DEFAULT_START_DATE, help=f"Start ET trading date (default: {DEFAULT_START_DATE})")
    parser.add_argument("--end", default=default_end_date_et(), help="End ET trading date (default: latest completed US session)")
    parser.add_argument("--out-dir", default=str(DEFAULT_OUT_DIR), help="Output directory")
    parser.add_argument("--rpm", type=float, default=55.0, help="Request rate cap per minute (default: 55)")
    parser.add_argument("--key", default="", help="Yehangshe API Key (or set YEHANGSHE_API_KEY / NIGHTWATCH_API_KEY)")
    parser.add_argument("--dry-run", action="store_true", help="Show schedule & credit estimate without API calls")
    parser.add_argument("--merge-only", action="store_true", help="Consolidate existing chunks into Parquet without API calls")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv if argv is not None else sys.argv[1:])
    tickers = [t.strip().upper() for t in args.tickers.split(",") if t.strip()]
    out_dir = Path(args.out_dir).resolve()
    out_dir.mkdir(parents=True, exist_ok=True)

    trading_days, tasks, day_index = build_trading_schedule(args.start, args.end)
    est_pages_per_ticker = sum(estimate_pages_for_task(t) for t in tasks)
    est_total_pages = est_pages_per_ticker * len(tickers)
    est_total_units = est_total_pages * 10

    if args.dry_run:
        print("=== Dry Run: Yehangshe 5m Heatmap Nearest-3 Downloader ===")
        print(f"Tickers:         {', '.join(tickers)}")
        print(f"Trading days:    {len(trading_days)} ({trading_days[0]} .. {trading_days[-1]})")
        print(f"Expirations/tkr: {len(tasks)} ({tasks[0].expiration} .. {tasks[-1].expiration})")
        print(f"Output dir:      {out_dir}")
        print(f"Rate pacing:     {args.rpm:.1f} RPM")
        print(f"Estimated calls: ~{est_total_pages} pages (~{est_total_units:,} units total, ~{est_total_pages / args.rpm:.1f} min)")
        print("\nSample expiration windows:")
        for sample in [tasks[0], tasks[1], tasks[2], tasks[len(tasks) // 2], tasks[-2], tasks[-1]]:
            print(
                f"  exp={sample.expiration}  window=[{sample.win_start} .. {sample.win_end}] ({sample.active_days}d)  "
                f"from={sample.from_iso}  to={sample.to_iso}  ~{estimate_pages_for_task(sample)}p"
            )
        return 0

    if args.merge_only:
        summaries = []
        for ticker in tickers:
            s = consolidate_ticker_parquet(ticker, out_dir)
            summaries.append(s)
            print(f"[merged] {ticker}: {s['rows']:,} rows, {s['buckets']:,} buckets -> {s['file']} ({s['sizeBytes'] / 1024 / 1024:.2f} MB)")
        write_manifest(out_dir, trading_days[0], trading_days[-1], summaries)
        return 0

    api_key = (
        args.key.strip()
        or os.environ.get("YEHANGSHE_API_KEY", "").strip()
        or os.environ.get("NIGHTWATCH_API_KEY", "").strip()
    )
    if not api_key:
        print(
            "[ERROR] Missing API key. Set YEHANGSHE_API_KEY (or NIGHTWATCH_API_KEY) or pass --key sk_live_...",
            file=sys.stderr,
        )
        return 2

    client = YehangsheClient(api_key=api_key, rpm=args.rpm)
    discover = client.discover()
    quota = discover.get("quota") or {}
    monthly_rem = quota.get("monthly_remaining")
    monthly_lim = quota.get("monthly_limit")

    # Compute remaining uncached pages for accurate estimate
    remaining_pages = 0
    for ticker in tickers:
        chunks_dir = out_dir / "chunks" / ticker
        for task in tasks:
            if not (chunks_dir / f"{task.expiration}.parquet").exists():
                remaining_pages += estimate_pages_for_task(task)
    remaining_units = remaining_pages * 10

    print(
        f"[discover] monthly_remaining={monthly_rem} / {monthly_lim} | "
        f"remaining_est={remaining_pages} pages (~{remaining_units:,} units)",
        flush=True,
    )
    if isinstance(monthly_rem, int) and monthly_rem < remaining_units:
        print(
            f"[warn] monthly_remaining ({monthly_rem:,}) < estimated needed ({remaining_units:,}); "
            "will download until quota runs out and save partial state cleanly.",
            flush=True,
        )

    summaries: list[dict[str, Any]] = []
    total_pages_used = 0
    try:
        for ticker in tickers:
            chunks_dir = out_dir / "chunks" / ticker
            chunks_dir.mkdir(parents=True, exist_ok=True)
            print(f"\n=== Downloading {ticker} ({len(tasks)} expirations) ===", flush=True)
            for idx, task in enumerate(tasks, start=1):
                chunk_path = chunks_dir / f"{task.expiration}.parquet"
                partial_path = chunks_dir / f"{task.expiration}.partial.json"
                if chunk_path.exists():
                    continue
                pages, row_count = download_expiration_chunk(
                    client, ticker, task, chunk_path, partial_path, day_index
                )
                total_pages_used += pages
                print(
                    f"  [{idx}/{len(tasks)}] {ticker} exp={task.expiration} "
                    f"[{task.win_start}..{task.win_end}] -> {pages}p ({pages * 10}u), {row_count:,} rows",
                    flush=True,
                )
            summary = consolidate_ticker_parquet(ticker, out_dir)
            summaries.append(summary)
            print(
                f"[done] {ticker}: {summary['rows']:,} rows, {summary['buckets']:,} buckets -> "
                f"{summary['file']} ({summary['sizeBytes'] / 1024 / 1024:.2f} MB)",
                flush=True,
            )
    except FatalApiError as exc:
        print(f"\n[STOPPED] {exc}", file=sys.stderr, flush=True)
        print("All completed chunks and in-progress cursor state were saved safely. Re-run the same command to resume.", file=sys.stderr)
        for ticker in tickers:
            if (out_dir / "chunks" / ticker).exists():
                summaries.append(consolidate_ticker_parquet(ticker, out_dir))
        if summaries:
            write_manifest(out_dir, trading_days[0], trading_days[-1], summaries)
        return 1

    write_manifest(out_dir, trading_days[0], trading_days[-1], summaries)
    print(f"\n=== ALL COMPLETE (session pages={total_pages_used}, ~{total_pages_used * 10:,} units) ===", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""
Resumable Parquet downloader for Yehangshe 5-minute Dealer GEX history.

Endpoint:
  GET /v1/derived/dealer-gex/{ticker}/history
  - Archive floor: 2026-01-02
  - Page size: max 78 buckets (~1 RTH session), 10 quota units per non-empty page.

Outputs (under backtest/dealer_gex_5m/ by default):
  - {TICKER}_5m_summary.parquet : 1 row per 5-minute snapshot (total_gex_usd, king, gamma_flip, walls, spot)
  - {TICKER}_5m_strikes.parquet : up to 5 ranked strike nodes per snapshot
  - chunks/{TICKER}/page_XXXX.json.gz + state.json : resumable raw page cache
  - manifest.json : dataset metadata & row counts

Usage:
  python scripts/download-dealer-gex.py --dry-run
  $env:YEHANGSHE_API_KEY="sk_live_..."
  python scripts/download-dealer-gex.py --tickers SPX SPY QQQ
"""

from __future__ import annotations

import argparse
import gzip
import json
import os
import sys
import time
from datetime import date, datetime, timezone
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import requests

BASE_URL = "https://api.yehangshe.com"
DEFAULT_START_DATE = "2026-01-02"
DEFAULT_TICKERS = ("SPX", "SPY", "QQQ")
DEFAULT_OUT_DIR = Path(__file__).resolve().parent.parent / "backtest" / "dealer_gex_5m"

SUMMARY_SCHEMA = pa.schema(
    [
        pa.field("ticker", pa.string(), nullable=False),
        pa.field("session_date_et", pa.string(), nullable=False),
        pa.field("snapshot_at", pa.timestamp("ms", tz="UTC"), nullable=False),
        pa.field("state", pa.string(), nullable=True),
        pa.field("spot_usd", pa.float64(), nullable=True),
        pa.field("total_gex_usd", pa.float64(), nullable=True),
        pa.field("king_strike_usd", pa.float64(), nullable=True),
        pa.field("gamma_flip_usd", pa.float64(), nullable=True),
        pa.field("call_wall_strike_usd", pa.float64(), nullable=True),
        pa.field("put_wall_strike_usd", pa.float64(), nullable=True),
        pa.field("major_positive_strike_usd", pa.float64(), nullable=True),
        pa.field("major_negative_strike_usd", pa.float64(), nullable=True),
    ]
)

STRIKES_SCHEMA = pa.schema(
    [
        pa.field("ticker", pa.string(), nullable=False),
        pa.field("session_date_et", pa.string(), nullable=False),
        pa.field("snapshot_at", pa.timestamp("ms", tz="UTC"), nullable=False),
        pa.field("rank", pa.int8(), nullable=False),
        pa.field("strike_usd", pa.float64(), nullable=False),
        pa.field("net_gex_usd", pa.float64(), nullable=False),
        pa.field("node_type", pa.string(), nullable=True),
        pa.field("relative_strength", pa.float64(), nullable=True),
    ]
)


class FatalApiError(RuntimeError):
    """Raised on auth, subscription, or quota-exhausted errors where retrying won't help."""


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


def to_float(val: Any) -> float | None:
    return float(val) if isinstance(val, (int, float)) else None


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
            err_code = (
                str(err_obj.get("code") or f"HTTP_{res.status_code}")
                if isinstance(err_obj, dict)
                else f"HTTP_{res.status_code}"
            )
            err_msg = (
                str(err_obj.get("message") or res.reason or "")
                if isinstance(err_obj, dict)
                else str(res.reason or "")
            )

            if res.status_code in (401, 402, 403):
                raise FatalApiError(f"[{res.status_code} {err_code}] {err_msg}")
            if res.status_code == 429 and err_code == "QUOTA_EXHAUSTED":
                raise FatalApiError(f"[429 QUOTA_EXHAUSTED] {err_msg}")

            if res.status_code == 404:
                return 404, payload if isinstance(payload, dict) else {}

            if res.status_code in (202, 429, 502, 503, 504):
                if attempt >= max_retries:
                    raise RuntimeError(f"[{res.status_code} {err_code}] {err_msg} after {max_retries} retries")
                retry_after = (
                    err_obj.get("retry_after_seconds")
                    if isinstance(err_obj, dict)
                    else None
                ) or (payload.get("retry_after_seconds") if isinstance(payload, dict) else None)
                if isinstance(retry_after, (int, float)) and retry_after > 0:
                    wait_s = float(retry_after) + 0.5
                else:
                    wait_s = min(30.0, 2.0 * (2**attempt))
                print(
                    f"  [retry] HTTP {res.status_code} ({err_code}), waiting {wait_s:.1f}s...",
                    flush=True,
                )
                time.sleep(wait_s)
                continue

            if res.status_code >= 400:
                raise RuntimeError(f"[{res.status_code} {err_code}] {err_msg}")

            return res.status_code, payload if isinstance(payload, dict) else {}

        raise RuntimeError(f"Unreachable retry loop exit on {path}")


def download_ticker(
    client: YehangsheClient,
    ticker: str,
    start_date: str,
    end_date: str,
    chunks_dir: Path,
) -> None:
    t_dir = chunks_dir / ticker
    t_dir.mkdir(parents=True, exist_ok=True)
    state_path = t_dir / "state.json"

    state: dict[str, Any] = {
        "ticker": ticker,
        "start_date": start_date,
        "end_date": end_date,
        "completed": False,
        "next_cursor": None,
        "pages": 0,
        "rows": 0,
    }
    if state_path.exists():
        loaded = json.loads(state_path.read_text(encoding="utf-8"))
        if loaded.get("start_date") == start_date and loaded.get("end_date") == end_date:
            state = loaded

    if state.get("completed"):
        print(f"[{ticker}] Already completed ({state['pages']} pages, {state['rows']} rows). Skipping.")
        return

    cursor = state.get("next_cursor")
    page_idx = int(state.get("pages", 0))
    total_rows = int(state.get("rows", 0))

    print(f"[{ticker}] Fetching dealer-gex history [{start_date} .. {end_date}] starting at page {page_idx + 1}...")

    while True:
        params: dict[str, Any] = {
            "from": start_date,
            "to": end_date,
            "limit": 78,
        }
        if cursor:
            params["cursor"] = cursor

        status, payload = client.get_json(f"/v1/derived/dealer-gex/{ticker}/history", params=params)
        if status == 404:
            print(f"[{ticker}] 404 NOT_FOUND (no data in range).")
            state["completed"] = True
            atomic_write_bytes(state_path, json.dumps(state, indent=2).encode("utf-8"))
            break

        rows = payload.get("data") or []
        meta = payload.get("_meta") or {}
        next_cursor = meta.get("next_cursor")

        if rows:
            page_idx += 1
            total_rows += len(rows)
            page_file = t_dir / f"page_{page_idx:04d}.json.gz"
            atomic_write_bytes(page_file, gzip.compress(json.dumps(rows).encode("utf-8")))

            first_d = rows[0].get("session_date_et", "?")
            last_d = rows[-1].get("session_date_et", "?")
            quota_pct = meta.get("quota_remaining_pct")
            q_str = f" | quota_rem={quota_pct}%" if quota_pct is not None else ""
            print(
                f"  [{ticker}] page {page_idx:03d}: +{len(rows)} rows ({last_d}..{first_d}) | total={total_rows}{q_str}",
                flush=True,
            )

        state["pages"] = page_idx
        state["rows"] = total_rows
        state["next_cursor"] = next_cursor
        state["completed"] = not bool(next_cursor)
        atomic_write_bytes(state_path, json.dumps(state, indent=2).encode("utf-8"))

        if not next_cursor:
            break
        cursor = next_cursor


def compile_ticker_parquets(
    ticker: str,
    chunks_dir: Path,
    out_dir: Path,
) -> dict[str, Any] | None:
    t_dir = chunks_dir / ticker
    page_files = sorted(t_dir.glob("page_*.json.gz"))
    if not page_files:
        return None

    seen_snaps: set[int] = set()
    sum_rows: list[dict[str, Any]] = []
    strike_rows: list[dict[str, Any]] = []

    for pf in page_files:
        rows = json.loads(gzip.decompress(pf.read_bytes()).decode("utf-8"))
        for row in rows:
            snap_raw = row.get("snapshot_at")
            sess = str(row.get("session_date_et") or "").strip()
            if not snap_raw or not sess:
                continue
            snap_ms = parse_utc_ms(str(snap_raw))
            if snap_ms in seen_snaps:
                continue
            seen_snaps.add(snap_ms)

            s = row.get("summary") or {}
            sum_rows.append(
                {
                    "ticker": ticker,
                    "session_date_et": sess,
                    "snapshot_at": snap_ms,
                    "state": row.get("state"),
                    "spot_usd": to_float(row.get("spot_usd")),
                    "total_gex_usd": to_float(s.get("total_gex_usd")),
                    "king_strike_usd": to_float(s.get("king_strike_usd")),
                    "gamma_flip_usd": to_float(s.get("gamma_flip_usd")),
                    "call_wall_strike_usd": to_float(s.get("call_wall_strike_usd")),
                    "put_wall_strike_usd": to_float(s.get("put_wall_strike_usd")),
                    "major_positive_strike_usd": to_float(s.get("major_positive_strike_usd")),
                    "major_negative_strike_usd": to_float(s.get("major_negative_strike_usd")),
                }
            )

            for st in row.get("strikes") or []:
                strike_f = to_float(st.get("strike_usd"))
                gex_f = to_float(st.get("net_gex_usd"))
                rank_v = st.get("rank")
                if strike_f is None or gex_f is None or not isinstance(rank_v, int):
                    continue
                strike_rows.append(
                    {
                        "ticker": ticker,
                        "session_date_et": sess,
                        "snapshot_at": snap_ms,
                        "rank": rank_v,
                        "strike_usd": strike_f,
                        "net_gex_usd": gex_f,
                        "node_type": st.get("node_type"),
                        "relative_strength": to_float(st.get("relative_strength")),
                    }
                )

    if not sum_rows:
        return None

    sum_rows.sort(key=lambda r: r["snapshot_at"])
    strike_rows.sort(key=lambda r: (r["snapshot_at"], r["rank"]))

    sum_table = pa.table(
        {
            "ticker": pa.array([r["ticker"] for r in sum_rows], type=pa.string()),
            "session_date_et": pa.array([r["session_date_et"] for r in sum_rows], type=pa.string()),
            "snapshot_at": pa.array([r["snapshot_at"] for r in sum_rows], type=pa.timestamp("ms", tz="UTC")),
            "state": pa.array([r["state"] for r in sum_rows], type=pa.string()),
            "spot_usd": pa.array([r["spot_usd"] for r in sum_rows], type=pa.float64()),
            "total_gex_usd": pa.array([r["total_gex_usd"] for r in sum_rows], type=pa.float64()),
            "king_strike_usd": pa.array([r["king_strike_usd"] for r in sum_rows], type=pa.float64()),
            "gamma_flip_usd": pa.array([r["gamma_flip_usd"] for r in sum_rows], type=pa.float64()),
            "call_wall_strike_usd": pa.array([r["call_wall_strike_usd"] for r in sum_rows], type=pa.float64()),
            "put_wall_strike_usd": pa.array([r["put_wall_strike_usd"] for r in sum_rows], type=pa.float64()),
            "major_positive_strike_usd": pa.array([r["major_positive_strike_usd"] for r in sum_rows], type=pa.float64()),
            "major_negative_strike_usd": pa.array([r["major_negative_strike_usd"] for r in sum_rows], type=pa.float64()),
        },
        schema=SUMMARY_SCHEMA,
    )

    strike_table = pa.table(
        {
            "ticker": pa.array([r["ticker"] for r in strike_rows], type=pa.string()),
            "session_date_et": pa.array([r["session_date_et"] for r in strike_rows], type=pa.string()),
            "snapshot_at": pa.array([r["snapshot_at"] for r in strike_rows], type=pa.timestamp("ms", tz="UTC")),
            "rank": pa.array([r["rank"] for r in strike_rows], type=pa.int8()),
            "strike_usd": pa.array([r["strike_usd"] for r in strike_rows], type=pa.float64()),
            "net_gex_usd": pa.array([r["net_gex_usd"] for r in strike_rows], type=pa.float64()),
            "node_type": pa.array([r["node_type"] for r in strike_rows], type=pa.string()),
            "relative_strength": pa.array([r["relative_strength"] for r in strike_rows], type=pa.float64()),
        },
        schema=STRIKES_SCHEMA,
    )

    sum_path = out_dir / f"{ticker}_5m_summary.parquet"
    strike_path = out_dir / f"{ticker}_5m_strikes.parquet"
    atomic_write_parquet(sum_path, sum_table)
    atomic_write_parquet(strike_path, strike_table)

    return {
        "ticker": ticker,
        "summaryFile": sum_path.name,
        "strikesFile": strike_path.name,
        "snapshots": len(sum_rows),
        "strikeRows": len(strike_rows),
        "minSessionDate": sum_rows[0]["session_date_et"],
        "maxSessionDate": sum_rows[-1]["session_date_et"],
        "summaryBytes": sum_path.stat().st_size,
        "strikesBytes": strike_path.stat().st_size,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Download Yehangshe 5m Dealer GEX history to Parquet.")
    parser.add_argument("--tickers", nargs="+", default=list(DEFAULT_TICKERS), help="Tickers to download")
    parser.add_argument("--start", default=DEFAULT_START_DATE, help="Start date YYYY-MM-DD (default: 2026-01-02)")
    parser.add_argument("--end", default=date.today().isoformat(), help="End date YYYY-MM-DD (default: today)")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR, help="Output directory")
    parser.add_argument("--rpm", type=float, default=55.0, help="Max requests per minute (default: 55)")
    parser.add_argument("--dry-run", action="store_true", help="Print plan and estimated quota without calling API")
    parser.add_argument("--rebuild-only", action="store_true", help="Only compile existing chunks into Parquet")
    args = parser.parse_args()

    tickers = [t.upper().strip() for t in args.tickers if t.strip()]
    out_dir: Path = args.out_dir
    chunks_dir = out_dir / "chunks"

    if args.dry_run:
        d0 = date.fromisoformat(args.start)
        d1 = date.fromisoformat(args.end)
        approx_days = max(1, int((d1 - d0).days * 5 / 7))
        est_units = approx_days * 10 * len(tickers)
        print(f"Dry run: tickers={tickers}, range=[{args.start} .. {args.end}] (~{approx_days} trading days)")
        print(f"Estimated quota: ~{est_units:,} units ({approx_days * 10:,} units/ticker @ 10 units/page)")
        print(f"Output dir: {out_dir}")
        return 0

    if not args.rebuild_only:
        api_key = os.environ.get("YEHANGSHE_API_KEY") or os.environ.get("NIGHTWATCH_API_KEY") or ""
        if not api_key.strip():
            print("ERROR: YEHANGSHE_API_KEY environment variable is not set.", file=sys.stderr)
            return 1
        client = YehangsheClient(api_key=api_key, rpm=args.rpm)
        for ticker in tickers:
            download_ticker(client, ticker, args.start, args.end, chunks_dir)

    manifest_tickers = []
    for ticker in tickers:
        info = compile_ticker_parquets(ticker, chunks_dir, out_dir)
        if info:
            manifest_tickers.append(info)
            print(
                f"[{ticker}] Compiled {info['snapshots']} snapshots & {info['strikeRows']} strike rows "
                f"[{info['minSessionDate']} .. {info['maxSessionDate']}]"
            )

    manifest = {
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "yehangshe:/v1/derived/dealer-gex/{ticker}/history",
        "range": {"start": args.start, "end": args.end},
        "tickers": manifest_tickers,
    }
    atomic_write_bytes(out_dir / "manifest.json", json.dumps(manifest, indent=2).encode("utf-8"))
    print(f"Done. Manifest written to {out_dir / 'manifest.json'}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

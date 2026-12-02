#!/usr/bin/env python3
"""
Resumable Parquet downloader for SPXW 0DTE 1-minute NBBO quotes
needed for the VolSignals Test-Straddle + Upper/Lower Balance 15-pt Butterfly strategy.

Strategy contract selection (per trade_date in market.db `key_levels`):
  - Find all `test` levels touched by [day_low, day_high] of US..SPX.
  - For each touched `test` T:
      * Test ATM Straddle: (T, C) and (T, P)
      * Upper nearest `balance` B_hi > T: Call Butterfly (B_hi-15, B_hi, B_hi+15, C)
      * Lower nearest `balance` B_lo < T: Put Butterfly  (B_lo-15, B_lo, B_lo+15, P)
  - Deduplicate (trade_date, strike, right) -> 837 unique SPXW 0DTE contracts.

Endpoint:
  GET /v1/options/contract-quote-history/{contract}?from=YYYY-MM-DD&to=YYYY-MM-DD&limit=1000
  - Fixed 391 minutes (09:30-16:00 ET) per trading day -> 79 quota units/contract.
  - Handles on-demand materialization (HTTP 202 or _meta.status == "materializing").

Outputs (under backtest/spxw_0dte_nbbo/):
  - spxw_0dte_nbbo_1m.parquet : combined 1m NBBO table across all contracts
  - chunks/{contract}.parquet : per-contract resumable cache
  - missing_contracts.json    : any 404/empty contracts
  - manifest.json             : dataset metadata & counts

Usage:
  python scripts/download-spxw-0dte-nbbo.py --dry-run
  $env:YEHANGSHE_API_KEY="sk_live_..."
  python scripts/download-spxw-0dte-nbbo.py
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import sys
import time
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

import pyarrow as pa
import pyarrow.parquet as pq
import requests

BASE_URL = "https://api.yehangshe.com"
DEFAULT_DB_PATH = Path(__file__).resolve().parent.parent / "data" / "market.db"
DEFAULT_OUT_DIR = Path(__file__).resolve().parent.parent / "backtest" / "spxw_0dte_nbbo"

NBBO_SCHEMA = pa.schema(
    [
        pa.field("trade_date", pa.string(), nullable=False),
        pa.field("contract", pa.string(), nullable=False),
        pa.field("strike_usd", pa.float64(), nullable=False),
        pa.field("right", pa.string(), nullable=False),
        pa.field("quoted_at", pa.string(), nullable=False),
        pa.field("bid_usd", pa.float64(), nullable=True),
        pa.field("ask_usd", pa.float64(), nullable=True),
        pa.field("mid_usd", pa.float64(), nullable=True),
    ]
)


class FatalApiError(RuntimeError):
    """Raised on auth, subscription, or quota-exhausted errors where retrying won't help."""


@dataclass(frozen=True)
class ContractTask:
    trade_date: str
    strike: float
    right: str
    contract: str


def to_float(val: Any) -> float | None:
    return float(val) if isinstance(val, (int, float)) else None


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


def make_spxw_occ(trade_date: str, right: str, strike: float) -> str:
    yy = trade_date[2:4]
    mm = trade_date[5:7]
    dd = trade_date[8:10]
    strike_int = int(round(strike * 1000))
    return f"SPXW{yy}{mm}{dd}{right}{strike_int:08d}"


def build_contract_tasks(db_path: Path) -> list[ContractTask]:
    conn = sqlite3.connect(str(db_path))
    cur = conn.cursor()
    dates = [
        r[0]
        for r in cur.execute(
            "SELECT DISTINCT trade_date FROM key_levels ORDER BY trade_date"
        ).fetchall()
    ]
    unique_keys: set[tuple[str, float, str]] = set()
    for d in dates:
        rows = cur.execute(
            "SELECT price, kind FROM key_levels WHERE trade_date=? ORDER BY price", (d,)
        ).fetchall()
        hl = cur.execute(
            "SELECT MIN(low), MAX(high) FROM bars WHERE symbol='US..SPX' AND trade_date=? AND ktype=1",
            (d,),
        ).fetchone()
        if not hl or hl[0] is None:
            continue
        day_low, day_high = hl[0], hl[1]
        tests = sorted({float(r[0]) for r in rows if r[1] == "test"})
        balances = sorted({float(r[0]) for r in rows if r[1] == "balance"})

        for tp in tests:
            if not (day_low <= tp <= day_high):
                continue
            unique_keys.add((d, tp, "C"))
            unique_keys.add((d, tp, "P"))

            above_b = [b for b in balances if b > tp]
            if above_b:
                b_hi = above_b[0]
                for w in (-15.0, 0.0, 15.0):
                    unique_keys.add((d, b_hi + w, "C"))

            below_b = [b for b in balances if b < tp]
            if below_b:
                b_lo = below_b[-1]
                for w in (-15.0, 0.0, 15.0):
                    unique_keys.add((d, b_lo + w, "P"))

    conn.close()
    tasks = [
        ContractTask(
            trade_date=d,
            strike=s,
            right=r,
            contract=make_spxw_occ(d, r, s),
        )
        for (d, s, r) in sorted(unique_keys)
    ]
    return tasks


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
        max_retries: int = 8,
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

            meta = payload.get("_meta") if isinstance(payload, dict) else None
            is_materializing = (
                res.status_code == 202
                or (isinstance(meta, dict) and meta.get("status") == "materializing")
            )
            if is_materializing or res.status_code in (429, 502, 503, 504):
                if attempt >= max_retries:
                    raise RuntimeError(
                        f"[{res.status_code} {err_code}] still materializing/retrying after {max_retries} attempts"
                    )
                retry_after = (
                    (meta.get("retry_after_seconds") if isinstance(meta, dict) else None)
                    or (err_obj.get("retry_after_seconds") if isinstance(err_obj, dict) else None)
                    or (payload.get("retry_after_seconds") if isinstance(payload, dict) else None)
                )
                if isinstance(retry_after, (int, float)) and retry_after > 0:
                    wait_s = float(retry_after) + 0.5
                else:
                    wait_s = min(30.0, 2.0 * (2**attempt))
                if not is_materializing:
                    print(f"  [retry] HTTP {res.status_code} ({err_code}), waiting {wait_s:.1f}s...", flush=True)
                time.sleep(wait_s)
                continue

            if res.status_code >= 400:
                raise RuntimeError(f"[{res.status_code} {err_code}] {err_msg}")

            return res.status_code, payload if isinstance(payload, dict) else {}

        raise RuntimeError(f"Unreachable retry loop exit on {path}")


def extract_quotes_from_payload(payload: dict[str, Any]) -> list[dict[str, Any]]:
    data = payload.get("data")
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        q = data.get("quotes")
        if isinstance(q, list):
            return q
    return []


def quotes_to_table(task: ContractTask, quotes: list[dict[str, Any]]) -> pa.Table:
    if not quotes:
        return pa.Table.from_pylist([], schema=NBBO_SCHEMA)

    seen_ts: set[str] = set()
    rows: list[dict[str, Any]] = []
    for q in quotes:
        ts = str(q.get("quoted_at") or "").strip()
        if not ts or ts in seen_ts:
            continue
        seen_ts.add(ts)
        rows.append(
            {
                "trade_date": task.trade_date,
                "contract": task.contract,
                "strike_usd": task.strike,
                "right": task.right,
                "quoted_at": ts,
                "bid_usd": to_float(q.get("bid_usd")),
                "ask_usd": to_float(q.get("ask_usd")),
                "mid_usd": to_float(q.get("mid_usd")),
            }
        )
    rows.sort(key=lambda r: r["quoted_at"])
    return pa.table(
        {
            "trade_date": pa.array([r["trade_date"] for r in rows], type=pa.string()),
            "contract": pa.array([r["contract"] for r in rows], type=pa.string()),
            "strike_usd": pa.array([r["strike_usd"] for r in rows], type=pa.float64()),
            "right": pa.array([r["right"] for r in rows], type=pa.string()),
            "quoted_at": pa.array([r["quoted_at"] for r in rows], type=pa.string()),
            "bid_usd": pa.array([r["bid_usd"] for r in rows], type=pa.float64()),
            "ask_usd": pa.array([r["ask_usd"] for r in rows], type=pa.float64()),
            "mid_usd": pa.array([r["mid_usd"] for r in rows], type=pa.float64()),
        },
        schema=NBBO_SCHEMA,
    )


def fetch_contract(
    client: YehangsheClient,
    task: ContractTask,
    chunk_path: Path,
) -> tuple[str, int, float | None]:
    all_quotes: list[dict[str, Any]] = []
    cursor: str | None = None
    quota_pct: float | None = None

    while True:
        params: dict[str, Any] = {
            "from": task.trade_date,
            "to": task.trade_date,
            "limit": 1000,
        }
        if cursor:
            params["cursor"] = cursor

        status, payload = client.get_json(
            f"/v1/options/contract-quote-history/{task.contract}",
            params=params,
        )
        if status == 404:
            return "404", 0, quota_pct

        meta = payload.get("_meta") or {}
        if isinstance(meta.get("quota_remaining_pct"), (int, float)):
            quota_pct = float(meta["quota_remaining_pct"])

        all_quotes.extend(extract_quotes_from_payload(payload))
        next_cursor = meta.get("next_cursor")
        if not next_cursor:
            break
        cursor = str(next_cursor)

    if not all_quotes:
        return "empty", 0, quota_pct

    table = quotes_to_table(task, all_quotes)
    atomic_write_parquet(chunk_path, table)
    return "ok", table.num_rows, quota_pct


def main() -> int:
    parser = argparse.ArgumentParser(description="Download SPXW 0DTE 1m NBBO quotes to Parquet.")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH, help="Path to market.db")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR, help="Output directory")
    parser.add_argument("--rpm", type=float, default=55.0, help="Max requests per minute (default: 55)")
    parser.add_argument("--dry-run", action="store_true", help="Print plan without calling API")
    parser.add_argument("--rebuild-only", action="store_true", help="Only merge existing chunks")
    args = parser.parse_args()

    tasks = build_contract_tasks(args.db)
    out_dir: Path = args.out_dir
    chunks_dir = out_dir / "chunks"
    chunks_dir.mkdir(parents=True, exist_ok=True)

    if args.dry_run:
        existing = sum(1 for t in tasks if (chunks_dir / f"{t.contract}.parquet").exists())
        remaining = len(tasks) - existing
        print(f"Dry run: {len(tasks)} total contracts, {existing} cached, {remaining} to fetch")
        print(f"Estimated remaining quota: {remaining * 79:,} units (@79 units/contract)")
        print(f"Output dir: {out_dir}")
        return 0

    missing: list[dict[str, Any]] = []
    if not args.rebuild_only:
        api_key = os.environ.get("YEHANGSHE_API_KEY") or os.environ.get("NIGHTWATCH_API_KEY") or ""
        if not api_key.strip():
            print("ERROR: YEHANGSHE_API_KEY environment variable is not set.", file=sys.stderr)
            return 1
        client = YehangsheClient(api_key=api_key, rpm=args.rpm)

        total = len(tasks)
        for idx, t in enumerate(tasks, 1):
            chunk_path = chunks_dir / f"{t.contract}.parquet"
            if chunk_path.exists():
                continue

            status, nrows, quota_pct = fetch_contract(client, t, chunk_path)
            q_str = f" | quota_rem={quota_pct}%" if quota_pct is not None else ""
            if status == "ok":
                print(
                    f"[{idx:03d}/{total}] {t.contract}: +{nrows} rows{q_str}",
                    flush=True,
                )
            else:
                print(
                    f"[{idx:03d}/{total}] {t.contract}: {status}{q_str}",
                    flush=True,
                )
                missing.append({"contract": t.contract, "trade_date": t.trade_date, "status": status})

    if missing:
        atomic_write_bytes(
            out_dir / "missing_contracts.json",
            json.dumps(missing, indent=2).encode("utf-8"),
        )

    tables: list[pa.Table] = []
    for t in tasks:
        cp = chunks_dir / f"{t.contract}.parquet"
        if cp.exists():
            tables.append(pq.read_table(cp))

    merged_path = out_dir / "spxw_0dte_nbbo_1m.parquet"
    if tables:
        combined = pa.concat_tables(tables).sort_by(
            [("trade_date", "ascending"), ("contract", "ascending"), ("quoted_at", "ascending")]
        )
        atomic_write_parquet(merged_path, combined)
        total_rows = combined.num_rows
        merged_bytes = merged_path.stat().st_size
    else:
        total_rows = 0
        merged_bytes = 0

    manifest = {
        "generatedAtUtc": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "source": "yehangshe:/v1/options/contract-quote-history/{contract}",
        "contractsPlanned": len(tasks),
        "contractsDownloaded": len(tables),
        "contractsMissing": len(missing),
        "totalRows": total_rows,
        "file": merged_path.name,
        "sizeBytes": merged_bytes,
    }
    atomic_write_bytes(out_dir / "manifest.json", json.dumps(manifest, indent=2).encode("utf-8"))
    print(f"Done. {len(tables)}/{len(tasks)} contracts, {total_rows:,} rows -> {merged_path}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

#!/usr/bin/env python3
"""
Seeds historical backtest opening 1-minute (09:31 ET) 0DTE Dealer GEX records from
`reports/volsignals-gex-regime/spx-opening-dealer-gex.json` into local `data/heatmap.db`
and optionally exports Cloudflare D1-compatible SQL (`--export-d1-sql path.sql`).
"""

from __future__ import annotations

import argparse
import json
import sqlite3
import time
from pathlib import Path

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS opening_dealer_gex (
  ticker TEXT NOT NULL,
  session_date TEXT NOT NULL,
  snapshot_at TEXT,
  snapshot_time_et TEXT,
  total_gex_usd REAL,
  spot_usd REAL,
  gamma_flip_usd REAL,
  king_strike_usd REAL,
  call_wall_strike_usd REAL,
  put_wall_strike_usd REAL,
  regime TEXT NOT NULL DEFAULT 'UNKNOWN',
  source TEXT NOT NULL DEFAULT 'yehangshe-1m',
  close_snapshot_at TEXT,
  close_snapshot_time_et TEXT,
  close_total_gex_usd REAL,
  close_spot_usd REAL,
  close_regime TEXT,
  close_source TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ticker, session_date)
);

CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_lookup
  ON opening_dealer_gex(ticker, session_date);
"""

UPSERT_SQL = """
INSERT INTO opening_dealer_gex (
  ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
  spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
  put_wall_strike_usd, regime, source,
  close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
  close_spot_usd, close_regime, close_source, updated_at
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, ?)
ON CONFLICT(ticker, session_date) DO UPDATE SET
  snapshot_at = COALESCE(excluded.snapshot_at, opening_dealer_gex.snapshot_at),
  snapshot_time_et = COALESCE(excluded.snapshot_time_et, opening_dealer_gex.snapshot_time_et),
  total_gex_usd = COALESCE(excluded.total_gex_usd, opening_dealer_gex.total_gex_usd),
  spot_usd = COALESCE(excluded.spot_usd, opening_dealer_gex.spot_usd),
  gamma_flip_usd = COALESCE(excluded.gamma_flip_usd, opening_dealer_gex.gamma_flip_usd),
  king_strike_usd = COALESCE(excluded.king_strike_usd, opening_dealer_gex.king_strike_usd),
  call_wall_strike_usd = COALESCE(excluded.call_wall_strike_usd, opening_dealer_gex.call_wall_strike_usd),
  put_wall_strike_usd = COALESCE(excluded.put_wall_strike_usd, opening_dealer_gex.put_wall_strike_usd),
  regime = CASE
    WHEN excluded.total_gex_usd IS NOT NULL THEN excluded.regime
    ELSE opening_dealer_gex.regime
  END,
  source = CASE
    WHEN excluded.total_gex_usd IS NOT NULL THEN excluded.source
    ELSE opening_dealer_gex.source
  END,
  updated_at = excluded.updated_at;
"""


def sql_literal(val: object) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, (int, float)):
        return repr(val)
    s = str(val).replace("'", "''")
    return f"'{s}'"


def classify_regime(total_gex_usd: float | None, raw_regime: str | None) -> str:
    if raw_regime in ("POS_GAMMA", "NEG_GAMMA", "UNKNOWN"):
        return raw_regime
    if total_gex_usd is None or total_gex_usd == 0:
        return "UNKNOWN"
    return "POS_GAMMA" if total_gex_usd > 0 else "NEG_GAMMA"


def main() -> int:
    root = Path(__file__).resolve().parent.parent
    parser = argparse.ArgumentParser(description="Import opening 1m Dealer GEX into heatmap.db / D1 SQL.")
    parser.add_argument(
        "--input",
        type=Path,
        default=root / "reports" / "volsignals-gex-regime" / "spx-opening-dealer-gex.json",
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=root / "data" / "heatmap.db",
    )
    parser.add_argument(
        "--export-d1-sql",
        type=Path,
        default=None,
        help="Optional path to write Cloudflare D1 SQL statements.",
    )
    args = parser.parse_args()

    payload = json.loads(args.input.read_text(encoding="utf-8"))
    ticker = str(payload.get("ticker") or "SPX").strip().upper()
    days = payload.get("days") or []
    now_ms = int(time.time() * 1000)

    records: list[tuple] = []
    for d in days:
        total_gex = d.get("totalGexUsd")
        if total_gex is None:
            continue
        regime = classify_regime(float(total_gex), d.get("regime"))
        records.append(
            (
                ticker,
                str(d["tradeDate"]),
                str(d["snapshotAt"]),
                str(d.get("snapshotTimeEt") or "09:31:00"),
                float(total_gex),
                float(d["spotUsd"]) if d.get("spotUsd") is not None else None,
                float(d["gammaFlipUsd"]) if d.get("gammaFlipUsd") is not None else None,
                float(d["kingStrikeUsd"]) if d.get("kingStrikeUsd") is not None else None,
                float(d["callWallStrikeUsd"]) if d.get("callWallStrikeUsd") is not None else None,
                float(d["putWallStrikeUsd"]) if d.get("putWallStrikeUsd") is not None else None,
                regime,
                "yehangshe-1m-backtest",
                now_ms,
            )
        )

    args.db.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(args.db))
    try:
        conn.executescript(SCHEMA_SQL)
        cols = {row[1] for row in conn.execute("PRAGMA table_info(opening_dealer_gex)").fetchall()}
        for col, col_type in (
            ("close_snapshot_at", "TEXT"),
            ("close_snapshot_time_et", "TEXT"),
            ("close_total_gex_usd", "REAL"),
            ("close_spot_usd", "REAL"),
            ("close_regime", "TEXT"),
            ("close_source", "TEXT"),
        ):
            if col not in cols:
                conn.execute(f"ALTER TABLE opening_dealer_gex ADD COLUMN {col} {col_type};")

        with conn:
            conn.executemany(UPSERT_SQL.strip().rstrip(";"), records)
        count = conn.execute(
            "SELECT COUNT(*), MIN(session_date), MAX(session_date) FROM opening_dealer_gex WHERE ticker = ?",
            (ticker,),
        ).fetchone()
        print(f"SQLite ({args.db}): {ticker} -> {count[0]} rows ({count[1]} .. {count[2]})")
    finally:
        conn.close()

    if args.export_d1_sql is not None:
        args.export_d1_sql.parent.mkdir(parents=True, exist_ok=True)
        lines: list[str] = [SCHEMA_SQL.strip(), ""]
        for r in records:
            open_vals = ", ".join(sql_literal(v) for v in r[:-1])
            lines.append(
                f"""INSERT INTO opening_dealer_gex (
  ticker, session_date, snapshot_at, snapshot_time_et, total_gex_usd,
  spot_usd, gamma_flip_usd, king_strike_usd, call_wall_strike_usd,
  put_wall_strike_usd, regime, source,
  close_snapshot_at, close_snapshot_time_et, close_total_gex_usd,
  close_spot_usd, close_regime, close_source, updated_at
) VALUES ({open_vals}, NULL, NULL, NULL, NULL, NULL, NULL, {now_ms})
ON CONFLICT(ticker, session_date) DO UPDATE SET
  snapshot_at = COALESCE(excluded.snapshot_at, opening_dealer_gex.snapshot_at),
  snapshot_time_et = COALESCE(excluded.snapshot_time_et, opening_dealer_gex.snapshot_time_et),
  total_gex_usd = COALESCE(excluded.total_gex_usd, opening_dealer_gex.total_gex_usd),
  spot_usd = COALESCE(excluded.spot_usd, opening_dealer_gex.spot_usd),
  gamma_flip_usd = COALESCE(excluded.gamma_flip_usd, opening_dealer_gex.gamma_flip_usd),
  king_strike_usd = COALESCE(excluded.king_strike_usd, opening_dealer_gex.king_strike_usd),
  call_wall_strike_usd = COALESCE(excluded.call_wall_strike_usd, opening_dealer_gex.call_wall_strike_usd),
  put_wall_strike_usd = COALESCE(excluded.put_wall_strike_usd, opening_dealer_gex.put_wall_strike_usd),
  regime = CASE
    WHEN excluded.total_gex_usd IS NOT NULL THEN excluded.regime
    ELSE opening_dealer_gex.regime
  END,
  source = CASE
    WHEN excluded.total_gex_usd IS NOT NULL THEN excluded.source
    ELSE opening_dealer_gex.source
  END,
  updated_at = excluded.updated_at;"""
            )
        args.export_d1_sql.write_text("\n".join(lines) + "\n", encoding="utf-8")
        print(f"Exported D1 SQL -> {args.export_d1_sql} ({len(records)} rows)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

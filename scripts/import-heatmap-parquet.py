#!/usr/bin/env python3
"""
Imports downloaded Yehangshe Parquet heatmap datasets (`backtest/heatmap_5m`) into the
dedicated compressed SQLite database (`data/heatmap.db`).
Also supports exporting D1-compatible SQL (`--export-d1-sql path.sql`).

Binary codec matches `shared/heatmapCodec.ts` byte-for-byte:
  codec=1 (raw):     [0x01][count_u16_le] + N * ([uLEB128 delta strike_cents] + [f32_le net_gex])
  codec=2 (deflate): [0x02] + raw deflate stream (wbits=-15) of codec=1 payload when N >= 44
"""

from __future__ import annotations

import argparse
import base64
import math
import sqlite3
import struct
import time
import zlib
from pathlib import Path

import pyarrow as pa
import pyarrow.parquet as pq

CODEC_RAW = 1
CODEC_DEFLATE = 2
DEFLATE_THRESHOLD_CELLS = 44

SCHEMA_SQL = """
CREATE TABLE IF NOT EXISTS heatmap_buckets (
  ticker TEXT NOT NULL,
  interval_sec INTEGER NOT NULL,
  time_sec INTEGER NOT NULL,
  session_date TEXT NOT NULL,
  expiration TEXT NOT NULL,
  dte_td INTEGER NOT NULL,
  spot_usd REAL,
  cell_count INTEGER NOT NULL DEFAULT 0,
  codec INTEGER NOT NULL DEFAULT 1,
  payload TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'yehangshe-5m',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ticker, interval_sec, time_sec, expiration)
);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_lookup
  ON heatmap_buckets(ticker, interval_sec, session_date, time_sec);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_dte
  ON heatmap_buckets(ticker, interval_sec, dte_td, time_sec);
"""


def write_uleb128(buf: bytearray, val: int) -> None:
    v = val & 0xFFFFFFFF
    while v >= 0x80:
        buf.append((v & 0x7F) | 0x80)
        v >>= 7
    buf.append(v)


def encode_cells(cells: list[tuple[float, float]]) -> tuple[int, int, str]:
    filtered = [
        (float(s), float(g))
        for (s, g) in cells
        if math.isfinite(s) and math.isfinite(g) and g != 0.0
    ]
    filtered.sort(key=lambda item: item[0])
    count = min(65535, len(filtered))

    raw = bytearray()
    raw.append(CODEC_RAW)
    raw.extend(struct.pack("<H", count))

    prev_cents = 0
    for idx in range(count):
        strike, gex = filtered[idx]
        cents = int(round(strike * 100.0))
        if idx == 0:
            delta = cents
            # ZigZag32 matching `((delta << 1) ^ (delta >> 31)) >>> 0`
            if delta >= 0:
                zz = (delta << 1) & 0xFFFFFFFF
            else:
                zz = (((-delta) << 1) - 1) & 0xFFFFFFFF
        else:
            zz = max(0, cents - prev_cents)
        prev_cents = cents
        write_uleb128(raw, zz)
        raw.extend(struct.pack("<f", gex))

    raw_bytes = bytes(raw)
    if count >= DEFLATE_THRESHOLD_CELLS:
        comp_obj = zlib.compressobj(level=6, wbits=-15)
        comp = comp_obj.compress(raw_bytes) + comp_obj.flush()
        if len(comp) + 1 < len(raw_bytes):
            wrapped = bytes([CODEC_DEFLATE]) + comp
            return CODEC_DEFLATE, count, base64.b64encode(wrapped).decode("ascii")

    return CODEC_RAW, count, base64.b64encode(raw_bytes).decode("ascii")


def iter_parquet_rows(parquet_dir: Path, tickers: tuple[str, ...]):
    for ticker in tickers:
        merged = parquet_dir / f"{ticker}_5m_top20_nearest3.parquet"
        files: list[Path] = []
        if merged.exists():
            files.append(merged)
        else:
            chunk_dir = parquet_dir / "chunks" / ticker
            if chunk_dir.exists():
                files.extend(sorted(chunk_dir.glob("*.parquet")))

        if not files:
            print(f"[{ticker}] No parquet files found in {parquet_dir}, skipping.")
            continue

        for fp in files:
            table = pq.read_table(fp)
            # Ensure UTC epoch seconds
            minute_col = table["minute_at"].cast(pa.timestamp("ms", tz="UTC")).cast(pa.int64())
            tickers_col = table["ticker"].to_pylist()
            sess_col = table["session_date"].to_pylist()
            ms_col = minute_col.to_pylist()
            exp_col = table["expiration"].to_pylist()
            dte_col = table["dte_trading_days"].to_pylist()
            spot_col = table["spot_usd"].to_pylist()
            strike_col = table["strike_usd"].to_pylist()
            gex_col = table["net_dealer_gex_usd"].to_pylist()

            # Group by (ticker, time_sec, expiration)
            grouped: dict[tuple[str, int, str], list] = {}
            for i in range(len(tickers_col)):
                tkr = tickers_col[i]
                time_sec = int(ms_col[i] // 1000)
                exp = exp_col[i]
                key = (tkr, time_sec, exp)
                entry = grouped.get(key)
                if entry is None:
                    entry = [sess_col[i], int(dte_col[i]), spot_col[i], []]
                    grouped[key] = entry
                elif entry[2] is None and spot_col[i] is not None:
                    entry[2] = spot_col[i]
                entry[3].append((float(strike_col[i]), float(gex_col[i])))

            yield fp, len(tickers_col), grouped


def main() -> None:
    parser = argparse.ArgumentParser(description="Import Parquet heatmap into data/heatmap.db")
    parser.add_argument(
        "--parquet-dir",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "backtest" / "heatmap_5m",
    )
    parser.add_argument(
        "--db",
        type=Path,
        default=Path(__file__).resolve().parent.parent / "data" / "heatmap.db",
    )
    parser.add_argument("--tickers", default="SPX,SPY,QQQ")
    parser.add_argument("--export-d1-sql", type=Path, default=None)
    args = parser.parse_args()

    tickers = tuple(t.strip().upper() for t in args.tickers.split(",") if t.strip())
    args.db.parent.mkdir(parents=True, exist_ok=True)

    conn = sqlite3.connect(str(args.db))
    conn.execute("PRAGMA journal_mode = WAL;")
    conn.execute("PRAGMA synchronous = NORMAL;")
    conn.executescript(SCHEMA_SQL)

    d1_fh = None
    if args.export_d1_sql:
        args.export_d1_sql.parent.mkdir(parents=True, exist_ok=True)
        d1_fh = open(args.export_d1_sql, "w", encoding="utf-8")

    now_ms = int(time.time() * 1000)
    total_raw_rows = 0
    total_buckets = 0

    try:
        for fp, raw_count, grouped in iter_parquet_rows(args.parquet_dir, tickers):
            t0 = time.perf_counter()
            batch: list[tuple] = []
            for (tkr, time_sec, exp), (sess_date, dte_td, spot_usd, cells) in grouped.items():
                codec, cell_count, payload = encode_cells(cells)
                batch.append(
                    (
                        tkr,
                        300,
                        time_sec,
                        sess_date,
                        exp,
                        dte_td,
                        float(spot_usd) if spot_usd is not None else None,
                        cell_count,
                        codec,
                        payload,
                        "yehangshe-5m-parquet",
                        now_ms,
                    )
                )

            with conn:
                conn.executemany(
                    """
                    INSERT INTO heatmap_buckets (
                      ticker, interval_sec, time_sec, session_date, expiration, dte_td,
                      spot_usd, cell_count, codec, payload, source, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(ticker, interval_sec, time_sec, expiration) DO UPDATE SET
                      session_date = excluded.session_date,
                      dte_td = excluded.dte_td,
                      spot_usd = COALESCE(excluded.spot_usd, heatmap_buckets.spot_usd),
                      cell_count = excluded.cell_count,
                      codec = excluded.codec,
                      payload = excluded.payload,
                      source = excluded.source,
                      updated_at = excluded.updated_at
                    """,
                    batch,
                )

            if d1_fh is not None and batch:
                for i in range(0, len(batch), 25):
                    chunk = batch[i : i + 25]
                    vals_sql = []
                    for r in chunk:
                        spot_s = "NULL" if r[6] is None else f"{r[6]:.6g}"
                        vals_sql.append(
                            f"('{r[0]}',{r[1]},{r[2]},'{r[3]}','{r[4]}',{r[5]},{spot_s},{r[7]},{r[8]},'{r[9]}','{r[10]}',{r[11]})"
                        )
                    d1_fh.write(
                        "INSERT INTO heatmap_buckets (ticker,interval_sec,time_sec,session_date,expiration,dte_td,spot_usd,cell_count,codec,payload,source,updated_at) VALUES "
                        + ",".join(vals_sql)
                        + " ON CONFLICT(ticker,interval_sec,time_sec,expiration) DO UPDATE SET "
                        + "session_date=excluded.session_date,dte_td=excluded.dte_td,spot_usd=COALESCE(excluded.spot_usd,heatmap_buckets.spot_usd),"
                        + "cell_count=excluded.cell_count,codec=excluded.codec,payload=excluded.payload,source=excluded.source,updated_at=excluded.updated_at;\n"
                    )

            dt = time.perf_counter() - t0
            total_raw_rows += raw_count
            total_buckets += len(batch)
            print(f"Imported {fp.name}: {raw_count:,} cells -> {len(batch):,} compressed buckets in {dt:.2f}s")

        # Checkpoint WAL cleanly into main DB file so size reflects single compressed file
        conn.execute("PRAGMA wal_checkpoint(TRUNCATE);")
    finally:
        if d1_fh is not None:
            d1_fh.close()
        conn.close()

    size_mb = args.db.stat().st_size / (1024 * 1024)
    print(f"DONE: {total_raw_rows:,} raw cells -> {total_buckets:,} buckets saved in {args.db} ({size_mb:.2f} MB)")


if __name__ == "__main__":
    main()

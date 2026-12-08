#!/usr/bin/env python3
"""
Strict-Causal Empirical Backtest & Microstructure Evaluation for HIRO (SPX / SPY / QQQ).
Pure Python 3 stdlib (zero third-party numeric deps required).
Reads cached R2 curated streams + D1 tables from `/tmp/hiro-cache` produced by `scripts/backfill-hiro.ts --wrangler --dry-run`.
"""

from __future__ import annotations

import bisect
import gzip
import json
import math
import re
from collections import defaultdict
from datetime import datetime, timezone
from pathlib import Path
from typing import Any
from zoneinfo import ZoneInfo

ET = ZoneInfo("America/New_York")
RISK_FREE_RATE = 0.045
INV_SQRT2 = 1.0 / math.sqrt(2.0)
INV_SQRT2PI = 1.0 / math.sqrt(2.0 * math.pi)
OCC_RE = re.compile(r"^(?:O:)?([A-Z]{1,6})(\d{2})(\d{2})(\d{2})([CP])(\d{8})$")


def norm_cdf(x: float) -> float:
    return 0.5 * math.erfc(-x * INV_SQRT2)


def et_wall_ms(date_str: str, h: int, m: int, s: int = 0) -> int:
    y, mo, d = map(int, date_str.split("-"))
    dt = datetime(y, mo, d, h, m, s, tzinfo=ET)
    return int(dt.timestamp() * 1000)


def et_hm(ts_ms: int) -> str:
    return datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).astimezone(ET).strftime("%H:%M:%S")


def expiry_to_years(exp_str: str, now_ms: int, dte_hint: float | None = None) -> float:
    exp_ms = None
    if exp_str and re.match(r"^\d{4}-\d{2}-\d{2}$", exp_str):
        try:
            exp_ms = et_wall_ms(exp_str, 16, 0, 0)
        except Exception:
            exp_ms = None
    if exp_ms is None and dte_hint is not None:
        exp_ms = now_ms + max(0.0, dte_hint) * 86400_000.0
    if exp_ms is None:
        exp_ms = now_ms + 7 * 86400_000.0
    sec = max(60.0, (exp_ms - now_ms) / 1000.0)
    return sec / (365.0 * 86400.0)


def bs_price_and_vega(spot: float, strike: float, t: float, vol: float, right: str) -> tuple[float, float]:
    sqrt_t = math.sqrt(t)
    srt = vol * sqrt_t
    if srt <= 1e-12:
        intrinsic = max(0.0, spot - strike) if right == "CALL" else max(0.0, strike - spot)
        return intrinsic, 0.0
    disc = math.exp(-RISK_FREE_RATE * t)
    d1 = (math.log(spot / strike) + (RISK_FREE_RATE + 0.5 * vol * vol) * t) / srt
    d2 = d1 - srt
    if right == "CALL":
        price = spot * norm_cdf(d1) - strike * disc * norm_cdf(d2)
    else:
        price = strike * disc * norm_cdf(-d2) - spot * norm_cdf(-d1)
    vega = spot * INV_SQRT2PI * math.exp(-0.5 * d1 * d1) * sqrt_t
    return price, vega


def solve_iv(price: float, spot: float, strike: float, t: float, right: str) -> float | None:
    if not (price > 0 and spot > 0 and strike > 0 and t > 0):
        return None
    disc = math.exp(-RISK_FREE_RATE * t)
    intrinsic = max(0.0, spot - strike * disc) if right == "CALL" else max(0.0, strike * disc - spot)
    if price < intrinsic - 1e-6:
        return None
    vol = 0.25
    lo, hi = 0.01, 4.0
    for _ in range(32):
        p, v = bs_price_and_vega(spot, strike, t, vol, right)
        diff = p - price
        if abs(diff) < 1e-4:
            return vol
        if diff > 0:
            hi = min(hi, vol)
        else:
            lo = max(lo, vol)
        if v > 1e-6:
            nxt = vol - diff / v
            vol = nxt if (lo < nxt < hi) else 0.5 * (lo + hi)
        else:
            vol = 0.5 * (lo + hi)
        if hi - lo < 1e-4:
            return vol
    return vol if 0.01 <= vol <= 4.0 else None


def safe_bs_delta(eff_spot: float, strike: float, t: float, vol: float, right: str) -> float:
    if not (eff_spot > 0 and strike > 0 and t > 0 and vol > 0):
        return 0.0
    srt = vol * math.sqrt(t)
    if srt <= 1e-9 or abs(math.log(eff_spot / strike)) > 4.0 * srt:
        if right == "CALL":
            return 1.0 if eff_spot > strike else 0.0
        return -1.0 if eff_spot < strike else 0.0
    d1 = (math.log(eff_spot / strike) + (RISK_FREE_RATE + 0.5 * vol * vol) * t) / srt
    return norm_cdf(d1) if right == "CALL" else norm_cdf(d1) - 1.0


def parse_occ(raw: str | None) -> tuple[str, str, str, float] | None:
    if not raw:
        return None
    m = OCC_RE.match(raw.strip().upper())
    if not m:
        return None
    root, yy, mm, dd, rc, sm = m.groups()
    strike = int(sm) / 1000.0
    if strike <= 0:
        return None
    exp = f"20{yy}-{mm}-{dd}"
    return root, exp, ("CALL" if rc == "C" else "PUT"), strike


def infer_direction(side: str, fill: float, bid: float, ask: float, prev_fill: float) -> float:
    s = (side or "").strip().lower()
    if s == "above_ask":
        return 1.0
    if s == "below_bid":
        return -1.0
    if bid > 0 and ask > bid and fill > 0:
        mid = 0.5 * (bid + ask)
        half = 0.5 * (ask - bid)
        raw = max(-1.0, min(1.0, (fill - mid) / half))
        if abs(raw) >= 0.05:
            return raw
        if prev_fill > 0:
            if fill > prev_fill:
                return 0.5
            if fill < prev_fill:
                return -0.5
        return 0.0
    if s == "at_ask":
        return 1.0
    if s == "at_bid":
        return -1.0
    if s == "above_mid":
        return 0.5
    if s == "below_mid":
        return -0.5
    if s == "mid" and fill > 0 and prev_fill > 0:
        if fill > prev_fill:
            return 0.5
        if fill < prev_fill:
            return -0.5
    return 0.0


def normalize_vol(raw: Any) -> float | None:
    if raw is None or raw == "":
        return None
    try:
        num = float(raw)
    except Exception:
        return None
    if not math.isfinite(num) or num <= 0:
        return None
    return num if 0.03 <= num <= 2.50 else None


def read_ndjson_gz(path: Path):
    with gzip.open(path, "rt", encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line:
                yield json.loads(line)


def upper_bound_pair(ts_list: list[int], vals: list[Any], target_ts: int) -> Any | None:
    idx = bisect.bisect_right(ts_list, target_ts) - 1
    return vals[idx] if idx >= 0 else None


def causal_bar_spot(bar_starts: list[int], bars: list[dict], ts_ms: int) -> float | None:
    if not bars:
        return None
    idx = bisect.bisect_right(bar_starts, ts_ms) - 1
    if idx < 0:
        return float(bars[0]["open"])
    b = bars[idx]
    if ts_ms >= b["end_ms"]:
        return float(b["close"])
    return float(bars[idx - 1]["close"]) if idx > 0 else float(b["open"])


def parse_flow_ts_ms(row: dict) -> int:
    raw = row.get("event_ts_ms")
    if isinstance(raw, (int, float)) and math.isfinite(raw) and raw > 1e12:
        return int(raw)
    for k in ("occurred_at", "bucket_end_at", "bucket_start_at"):
        v = row.get(k)
        if isinstance(v, str) and v:
            try:
                return int(datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp() * 1000)
            except Exception:
                pass
    return 0


def mean(xs: list[float]) -> float:
    return sum(xs) / len(xs) if xs else 0.0


def stdev(xs: list[float]) -> float:
    if len(xs) < 2:
        return 0.0
    m = mean(xs)
    return math.sqrt(sum((x - m) ** 2 for x in xs) / len(xs))


def pearson_corr(xs: list[float], ys: list[float]) -> float:
    n = len(xs)
    if n < 3:
        return float("nan")
    mx, my = mean(xs), mean(ys)
    num = sum((x - mx) * (y - my) for x, y in zip(xs, ys))
    dx = sum((x - mx) ** 2 for x in xs)
    dy = sum((y - my) ** 2 for y in ys)
    den = math.sqrt(dx * dy)
    return num / den if den > 1e-12 else float("nan")


def average_ranks(vals: list[float]) -> list[float]:
    n = len(vals)
    order = sorted(range(n), key=lambda i: vals[i])
    ranks = [0.0] * n
    i = 0
    while i < n:
        j = i + 1
        while j < n and vals[order[j]] == vals[order[i]]:
            j += 1
        avg_r = 0.5 * (i + j - 1) + 1.0
        for k in range(i, j):
            ranks[order[k]] = avg_r
        i = j
    return ranks


def spearman_corr(xs: list[float], ys: list[float]) -> float:
    if len(xs) < 3:
        return float("nan")
    return pearson_corr(average_ranks(xs), average_ranks(ys))


def newey_west_slope_tstat(xs: list[float], ys: list[float], max_lag: int) -> float:
    """OLS slope Newey-West HAC t-stat (Bartlett kernel) correcting overlapping horizon autocorrelation."""
    n = len(xs)
    if n < 10:
        return float("nan")
    mx, my = mean(xs), mean(ys)
    dx = [x - mx for x in xs]
    dy = [y - my for y in ys]
    sxx = sum(a * a for a in dx)
    if sxx <= 1e-18:
        return float("nan")
    beta = sum(a * b for a, b in zip(dx, dy)) / sxx
    alpha = my - beta * mx
    # u_t = dx_t * e_t
    u = [dx[i] * (ys[i] - alpha - beta * xs[i]) for i in range(n)]
    gamma0 = sum(v * v for v in u)
    lag_cap = min(max(1, max_lag), max(1, n // 4))
    nw = gamma0
    for lag in range(1, lag_cap + 1):
        w = 1.0 - lag / (lag_cap + 1.0)
        cov = sum(u[t] * u[t - lag] for t in range(lag, n))
        nw += 2.0 * w * cov
    var_beta = max(1e-24, nw / (sxx * sxx))
    return beta / math.sqrt(var_beta)


def binom_two_sided_p(k_wins: int, n: int) -> float:
    if n <= 0:
        return 1.0
    k = min(k_wins, n - k_wins)
    if n <= 1000:
        tail = sum(math.comb(n, i) for i in range(0, k + 1)) / (2.0 ** n)
        return min(1.0, 2.0 * tail)
    z = abs(k_wins - 0.5 * n) / math.sqrt(0.25 * n)
    return math.erfc(z * INV_SQRT2)


def run_ticker_day(
    cache_dir: Path,
    manifest_parts: dict,
    ticker: str,
    date_str: str,
    bars_rows: list[dict],
    skewbot_rows: list[dict],
    open_gex_rows: list[dict],
    hm_rows: list[dict],
) -> tuple[list[dict], dict]:
    bar_sym = "US..SPX" if ticker == "SPX" else f"US.{ticker}"
    day_bars = []
    for b in bars_rows:
        if b["symbol"] == bar_sym:
            ts_ms = int(b["time_sec"]) * 1000
            if datetime.fromtimestamp(ts_ms / 1000.0, tz=timezone.utc).astimezone(ET).strftime("%Y-%m-%d") == date_str:
                day_bars.append({
                    "start_ms": ts_ms,
                    "end_ms": ts_ms + 60_000,
                    "open": float(b["open"]),
                    "close": float(b["close"]),
                })
    day_bars.sort(key=lambda x: x["start_ms"])
    bar_starts = [b["start_ms"] for b in day_bars]

    sb_ts, sb_rows = [], []
    if ticker == "SPX":
        for sp in skewbot_rows:
            if sp["session_date"] != date_str:
                continue
            try:
                p = json.loads(sp["payload_json"])
            except Exception:
                continue
            t_ms = int(p["timeMs"]) if isinstance(p.get("timeMs"), (int, float)) else int(sp["time_sec"]) * 1000
            tilt_obj = p.get("tilt") if isinstance(p.get("tilt"), dict) else {}
            flex_obj = p.get("flex") if isinstance(p.get("flex"), dict) else {}
            c_tilt = tilt_obj.get("callDealer")
            p_tilt = tilt_obj.get("putDealer")
            sb_ts.append(t_ms)
            sb_rows.append({
                "ts_ms": t_ms,
                "spot": float(p.get("spot") or sp["spot"]),
                "fwd": p.get("impliedForward"),
                "atm_iv": p.get("atmStraddleIv"),
                "tilt_c_minus_p": (float(c_tilt) - float(p_tilt)) if (isinstance(c_tilt, (int, float)) and isinstance(p_tilt, (int, float))) else None,
                "flex": float(flex_obj["callDealer"]) if isinstance(flex_obj.get("callDealer"), (int, float)) else None,
                "net_gex": p.get("netGexUsd"),
            })
        pairs = sorted(zip(sb_ts, sb_rows), key=lambda x: x[0])
        sb_ts = [x[0] for x in pairs]
        sb_rows = [x[1] for x in pairs]

    og = next((r for r in open_gex_rows if r["ticker"] == ticker and r["session_date"] == date_str), None)
    gex_ts, gex_vals = [], []
    rth_open_ms = et_wall_ms(date_str, 9, 30, 0)
    rth_close_ms = et_wall_ms(date_str, 16, 0, 0)
    if og and og.get("total_gex_usd"):
        gex_ts.append(rth_open_ms)
        gex_vals.append(float(og["total_gex_usd"]))
    for hb in hm_rows:
        if hb["ticker"] != ticker or hb["session_date"] != date_str or int(hb["dte_td"]) != 0:
            continue
        s = sum(float(c.get("gex", 0.0)) for c in hb.get("cells", []))
        if s != 0:
            gex_ts.append((int(hb["time_sec"]) + 300) * 1000)
            gex_vals.append(s)
    if gex_ts:
        gp = sorted(zip(gex_ts, gex_vals), key=lambda x: x[0])
        gex_ts = [x[0] for x in gp]
        gex_vals = [x[1] for x in gp]

    flow_hours = []
    for k, meta in manifest_parts.items():
        segs = k.split("|")
        if len(segs) == 4 and segs[0] == "flow" and segs[1] == ticker and segs[2] == date_str:
            flow_hours.append((segs[3], meta["key"]))
    flow_hours.sort()

    # Accumulator state
    cum = {k: 0.0 for k in ("all", "0dte", "rest", "call", "put", "strict", "sweep")}
    stats = {
        "ticker": ticker,
        "date": date_str,
        "raw_rows": 0,
        "packages": 0,
        "single_leg": 0,
        "has_nbbo": 0,
        "side_counts": defaultdict(int),
        "iv_valid": 0,
        "iv_invalid_high": 0,
        "iv_bs_fallback": 0,
        "first_flow_ms": None,
        "last_flow_ms": None,
    }
    last_fill = {}
    seen_agg = {}
    ring: list[tuple[int, dict]] = []
    grid: list[dict] = []
    next_emit_ms = rth_open_ms
    step_ms = 5000
    last_tick = None

    def get_ctx(ts_ms: int, h_ts: list[int], h_pr: list[float]):
        cur_t = upper_bound_pair(h_ts, h_ts, ts_ms)
        cur_p = upper_bound_pair(h_ts, h_pr, ts_ms)
        fb_tick = None
        if cur_t is None and last_tick is not None and 0 <= ts_ms - last_tick[0] <= 60_000:
            cur_t, cur_p = last_tick
        sb = upper_bound_pair(sb_ts, sb_rows, ts_ms) if sb_ts else None
        bar_sp = causal_bar_spot(bar_starts, day_bars, ts_ms)
        spot = bar_sp or 0.0
        if cur_t is not None and sb is not None:
            spot = cur_p if cur_t >= sb["ts_ms"] else sb["spot"]
        elif cur_p is not None:
            spot = cur_p
        elif sb is not None:
            spot = sb["spot"]
        gx = sb["net_gex"] if (sb and sb["net_gex"] is not None) else (upper_bound_pair(gex_ts, gex_vals, ts_ms) if gex_ts else None)
        return spot, sb, gx

    def emit_snapshot(ts_ms: int, spot: float, sb: dict | None, gx: float | None):
        if spot <= 0:
            return
        # Find ring baseline strictly before or at ts_ms - delta
        def delta_from(win_ms: int, key: str) -> float:
            target = ts_ms - win_ms
            for i in range(len(ring) - 1, -1, -1):
                if ring[i][0] <= target:
                    return cum[key] - ring[i][1][key] if ts_ms - ring[i][0] >= win_ms // 3 else 0.0
            return 0.0

        pt = {
            "time_ms": ts_ms,
            "spot": spot,
            "all": cum["all"],
            "0dte": cum["0dte"],
            "rest": cum["rest"],
            "call": cum["call"],
            "put": cum["put"],
            "strict": cum["strict"],
            "sweep": cum["sweep"],
            "d1m_all": delta_from(60_000, "all"),
            "d5m_all": delta_from(300_000, "all"),
            "d15m_all": delta_from(900_000, "all"),
            "d5m_0dte": delta_from(300_000, "0dte"),
            "d5m_rest": delta_from(300_000, "rest"),
            "d5m_call": delta_from(300_000, "call"),
            "d5m_put": delta_from(300_000, "put"),
            "d5m_strict": delta_from(300_000, "strict"),
            "d5m_sweep": delta_from(300_000, "sweep"),
            "tilt": sb["tilt_c_minus_p"] if sb else None,
            "flex": sb["flex"] if sb else None,
            "atm_iv": sb["atm_iv"] if sb else None,
            "net_gex": gx,
        }
        grid.append(pt)
        ring.append((ts_ms, dict(cum)))
        while ring and ts_ms - ring[0][0] > 20 * 60_000:
            ring.pop(0)

    for hh, fkey in flow_hours:
        tick_meta = manifest_parts.get(f"ticks|{ticker}|{date_str}|{hh}")
        h_ts: list[int] = []
        h_pr: list[float] = []
        if tick_meta:
            tpath = cache_dir / "r2" / tick_meta["key"]
            if tpath.exists():
                pairs = []
                for tr in read_ndjson_gz(tpath):
                    if tr.get("outlier_filtered") is True:
                        continue
                    pr = tr.get("price") or 0
                    ts = tr.get("event_ts_ms") or 0
                    if isinstance(pr, (int, float)) and pr > 0 and isinstance(ts, (int, float)) and ts > 1e12:
                        pairs.append((int(ts), float(pr)))
                pairs.sort()
                h_ts = [x[0] for x in pairs]
                h_pr = [x[1] for x in pairs]

        fpath = cache_dir / "r2" / fkey
        if not fpath.exists():
            continue
        for row in read_ndjson_gz(fpath):
            ts_ms = parse_flow_ts_ms(row)
            if ts_ms < rth_open_ms or ts_ms > rth_close_ms:
                continue
            stats["raw_rows"] += 1
            if stats["first_flow_ms"] is None or ts_ms < stats["first_flow_ms"]:
                stats["first_flow_ms"] = ts_ms
            if stats["last_flow_ms"] is None or ts_ms > stats["last_flow_ms"]:
                stats["last_flow_ms"] = ts_ms

            while ts_ms >= next_emit_ms and next_emit_ms <= rth_close_ms:
                if stats["single_leg"] > 0:
                    sp, sb, gx = get_ctx(next_emit_ms, h_ts, h_pr)
                    emit_snapshot(next_emit_ms, sp, sb, gx)
                next_emit_ms += step_ms

            kind = str(row.get("kind") or "").strip().lower()
            strat = str(row.get("strategy") or "").strip().lower()
            is_pkg = (
                kind == "package"
                or int(row.get("leg_count") or 0) > 1
                or (strat != "" and strat != "single")
                or bool(row.get("contains_stock_leg"))
            )
            if is_pkg:
                stats["packages"] += 1
                continue

            contracts = float(row.get("contracts") or 0)
            prem = float(row.get("premium_usd") or 0)
            if not (contracts > 0 and prem > 0):
                continue

            csym = str(row.get("contract_symbol") or "").strip().upper()
            parsed = parse_occ(csym)
            rr = str(row.get("right") or "").strip().upper()
            right = "CALL" if rr in ("C", "CALL") else ("PUT" if rr in ("P", "PUT") else (parsed[2] if parsed else None))
            if not right:
                continue
            strike = float(row.get("max_strike_usd") or row.get("min_strike_usd") or 0)
            if strike <= 0 and parsed:
                strike = parsed[3]
            if strike <= 0:
                continue

            raw_exp = str(row.get("expiration") or "").strip()
            exp = raw_exp if re.match(r"^\d{4}-\d{2}-\d{2}$", raw_exp) else (parsed[1] if parsed else "")
            has_exp = bool(re.match(r"^\d{4}-\d{2}-\d{2}$", exp))
            raw_dte = row.get("max_dte") if row.get("max_dte") is not None else row.get("min_dte")
            has_dte = raw_dte is not None and raw_dte != ""
            is_0dte = (exp == date_str) if has_exp else (has_dte and float(raw_dte) == 0)

            spot, sb, _ = get_ctx(ts_ms, h_ts, h_pr)
            if spot <= 0:
                # Fallback if SPY/QQQ row includes underlying_price_usd
                up = row.get("underlying_price_usd")
                if isinstance(up, (int, float)) and up > 0:
                    spot = float(up)
            if spot <= 0:
                continue

            stats["single_leg"] += 1
            bid = float(row.get("nbbo_bid_usd") or 0)
            ask = float(row.get("nbbo_ask_usd") or 0)
            if bid > 0 and ask > bid:
                stats["has_nbbo"] += 1
            fill = float(row.get("avg_fill_usd") or row.get("last_fill_usd") or 0)
            if fill <= 0:
                fill = prem / (contracts * 100.0)
            side = str(row.get("side") or "").strip().lower()
            stats["side_counts"][side or "none"] += 1

            ckey = csym[2:] if csym.startswith("O:") else (csym or f"{exp}_{strike}_{right}")
            prev_f = last_fill.get(ckey, 0.0)
            d = infer_direction(side, fill, bid, ask, prev_f)
            if fill > 0:
                last_fill[ckey] = fill

            d_strict = 1.0 if side in ("at_ask", "above_ask") else (-1.0 if side in ("at_bid", "below_bid") else 0.0)

            dte_hint = float(raw_dte) if has_dte else (0.0 if is_0dte else 7.0)
            t_yrs = expiry_to_years(exp, ts_ms, dte_hint)
            eff_spot = spot
            if sb and isinstance(sb.get("fwd"), (int, float)) and abs(sb["fwd"] - spot) / spot <= 0.015:
                eff_spot = sb["fwd"] * math.exp(-RISK_FREE_RATE * t_yrs)

            iv_min = normalize_vol(row.get("min_iv_pct"))
            iv_max = normalize_vol(row.get("max_iv_pct"))
            raw_iv_check = row.get("min_iv_pct")
            if isinstance(raw_iv_check, (int, float)) and raw_iv_check > 2.5:
                stats["iv_invalid_high"] += 1

            if iv_min is not None and iv_max is not None:
                vol = 0.5 * (iv_min + iv_max)
                stats["iv_valid"] += 1
            elif iv_min is not None or iv_max is not None:
                vol = iv_min if iv_min is not None else iv_max
                stats["iv_valid"] += 1
            else:
                tgt = 0.5 * (bid + ask) if (bid > 0 and ask > bid) else fill
                solved = solve_iv(tgt, eff_spot, strike, t_yrs, right)
                if solved is not None and 0.03 <= solved <= 2.50:
                    vol = solved
                    stats["iv_bs_fallback"] += 1
                else:
                    vol = float(sb["atm_iv"]) if (sb and isinstance(sb.get("atm_iv"), (int, float)) and 0.05 <= sb["atm_iv"] <= 1.5) else 0.16

            delta = safe_bs_delta(eff_spot, strike, t_yrs, vol, right)
            hiro_u = d * delta * contracts * 100.0 * spot
            strict_u = d_strict * delta * contracts * 100.0 * spot
            sweep_u = hiro_u if row.get("has_sweep") else 0.0
            pcount = int(row.get("print_count") or 0)
            agg_id = str(row.get("aggregate_id") or "").strip()

            if agg_id:
                prev = seen_agg.get(agg_id)
                if prev:
                    if (pcount > 0 and prev["pc"] > 0 and pcount < prev["pc"]) or (pcount == prev["pc"] and contracts < prev["c"]):
                        continue
                    for k_key, val in prev["vals"].items():
                        cum[k_key] -= val
                    if len(seen_agg) > 25000:
                        seen_agg.clear()
                seen_agg[agg_id] = {
                    "pc": pcount,
                    "c": contracts,
                    "vals": {
                        "all": hiro_u,
                        "0dte": hiro_u if is_0dte else 0.0,
                        "rest": 0.0 if is_0dte else hiro_u,
                        "call": hiro_u if right == "CALL" else 0.0,
                        "put": hiro_u if right == "PUT" else 0.0,
                        "strict": strict_u,
                        "sweep": sweep_u,
                    },
                }

            cum["all"] += hiro_u
            if is_0dte:
                cum["0dte"] += hiro_u
            else:
                cum["rest"] += hiro_u
            if right == "CALL":
                cum["call"] += hiro_u
            else:
                cum["put"] += hiro_u
            cum["strict"] += strict_u
            cum["sweep"] += sweep_u

        if h_ts:
            last_tick = (h_ts[-1], h_pr[-1])

    stats["end_all_M"] = cum["all"] / 1e6
    stats["end_0dte_M"] = cum["0dte"] / 1e6
    stats["end_rest_M"] = cum["rest"] / 1e6
    stats["grid_len"] = len(grid)
    return grid, stats


def audit_nbbo_agreement(cache_dir: Path, date_str: str, hour_str: str) -> dict | None:
    nbbo_p = cache_dir / "r2" / f"curated/nbbo/SPX/{date_str}/{hour_str}/nbbo-SPX-{date_str.replace('-', '')}T{hour_str}.ndjson.gz"
    flow_p = cache_dir / "r2" / f"curated/flow/SPX/{date_str}/{hour_str}/flow-SPX-{date_str.replace('-', '')}T{hour_str}.ndjson.gz"
    if not nbbo_p.exists() or not flow_p.exists():
        return None
    # Load last quote strictly <= flow ts per contract
    quotes: dict[str, tuple[list[int], list[tuple[float, float]]]] = {}
    for row in read_ndjson_gz(nbbo_p):
        sym = str(row.get("contract_symbol") or row.get("contract") or "").upper()
        if sym.startswith("O:"):
            sym = sym[2:]
        ts = int(row.get("event_ts_ms") or 0)
        b = float(row.get("bid_usd") or row.get("bid") or 0)
        a = float(row.get("ask_usd") or row.get("ask") or 0)
        if sym and ts > 0 and b > 0 and a > b:
            if sym not in quotes:
                quotes[sym] = ([], [])
            quotes[sym][0].append(ts)
            quotes[sym][1].append((b, a))
    for sym in quotes:
        pairs = sorted(zip(quotes[sym][0], quotes[sym][1]), key=lambda x: x[0])
        quotes[sym] = ([x[0] for x in pairs], [x[1] for x in pairs])

    checked = 0
    matched = 0
    exact_mid_match = 0
    for row in read_ndjson_gz(flow_p):
        if row.get("kind") == "package":
            continue
        sym = str(row.get("contract_symbol") or "").upper()
        if sym.startswith("O:"):
            sym = sym[2:]
        ts = parse_flow_ts_ms(row)
        fb = float(row.get("nbbo_bid_usd") or 0)
        fa = float(row.get("nbbo_ask_usd") or 0)
        if not (sym and ts > 0 and fb > 0 and fa > fb and sym in quotes):
            continue
        checked += 1
        q_ts, q_ba = quotes[sym]
        idx = bisect.bisect_right(q_ts, ts) - 1
        if idx >= 0 and ts - q_ts[idx] <= 5000:
            matched += 1
            nb, na = q_ba[idx]
            if abs(0.5 * (nb + na) - 0.5 * (fb + fa)) <= max(0.20, 0.05 * 0.5 * (fb + fa)):
                exact_mid_match += 1
    return {"checked": checked, "nbbo_within_5s": matched, "mid_agree": exact_mid_match}


def build_aligned_samples(days_grids: dict[str, list[dict]], feature_key: str, step_offset: int, backward: bool = False):
    """Extracts contiguous pairs (no cross-day or >10s grid jumps) for (X_i, ret_pts_i) plus per-day split."""
    all_x: list[float] = []
    all_y: list[float] = []
    non_ov_x: list[float] = []
    non_ov_y: list[float] = []
    by_day: dict[str, tuple[list[float], list[float]]] = {}

    step_abs = abs(step_offset)
    for d, g in sorted(days_grids.items()):
        ts_to_idx = {p["time_ms"]: idx for idx, p in enumerate(g)}
        dx, dy = [], []
        last_non_ov = -10**9
        for i, p in enumerate(g):
            v = p.get(feature_key)
            if v is None or not math.isfinite(v) or abs(v) < 1e-9:
                continue
            target_ms = p["time_ms"] - step_abs * 5000 if backward else p["time_ms"] + step_abs * 5000
            j = ts_to_idx.get(target_ms)
            if j is None:
                continue
            s0 = p["spot"]
            s1 = g[j]["spot"]
            ret = (s0 - s1) if backward else (s1 - s0)
            all_x.append(float(v))
            all_y.append(ret)
            dx.append(float(v))
            dy.append(ret)
            if i - last_non_ov >= max(1, step_abs):
                non_ov_x.append(float(v))
                non_ov_y.append(ret)
                last_non_ov = i
        by_day[d] = (dx, dy)
    return all_x, all_y, non_ov_x, non_ov_y, by_day


def run_zscore_study(days_grids: dict[str, list[dict]]) -> None:
    print("\n=== 4. STRICT-CAUSAL 30m Z-SCORE (|Z| >= 2.0 on d5m_all, Lag-1 +5s entry, 5m cooldown) ===")
    horizons = [(12, "1m"), (36, "3m"), (60, "5m"), (120, "10m"), (180, "15m")]
    for label, mode in [("MOMENTUM (follow Z sign)", 1.0), ("FADE (fade Z sign)", -1.0)]:
        print(f"  -- {label} --")
        for h_steps, h_name in horizons:
            rets = []
            for d, g in sorted(days_grids.items()):
                ts_to_idx = {p["time_ms"]: idx for idx, p in enumerate(g)}
                last_sig_ms = -10**15
                win = []
                for i, p in enumerate(g):
                    cur_t = p["time_ms"]
                    while win and cur_t - win[0][0] > 30 * 60_000:
                        win.pop(0)
                    if len(win) >= 15 and cur_t - last_sig_ms >= 300_000:
                        vals = [w[1] for w in win]
                        sd = stdev(vals)
                        if sd > 1e-3:
                            z = (p["d5m_all"] - mean(vals)) / sd
                            if abs(z) >= 2.0:
                                j_entry = ts_to_idx.get(cur_t + 5000)
                                j_exit = ts_to_idx.get(cur_t + 5000 + h_steps * 5000)
                                if j_entry is not None and j_exit is not None:
                                    sgn = (1.0 if z > 0 else -1.0) * mode
                                    rets.append(sgn * (g[j_exit]["spot"] - g[j_entry]["spot"]))
                                    last_sig_ms = cur_t
                    win.append((cur_t, p["d5m_all"]))
            if rets:
                wins = sum(1 for r in rets if r > 0)
                pval = binom_two_sided_p(wins, len(rets))
                print(
                    f"    H={h_name:3s} | N={len(rets):2d} | mean={mean(rets):+.3f} pts | "
                    f"win%={wins/len(rets)*100:5.1f}% (p={pval:.3f}) | min={min(rets):+.2f} max={max(rets):+.2f}"
                )


def run_divergence_and_gex_study(days_grids: dict[str, list[dict]], open_gex_rows: list[dict]) -> None:
    print("\n=== 5. CAUSAL DIVERGENCE (BULL_DIV / BEAR_DIV, Lag-1 +5s entry) & GEX REGIME ===")
    for h_steps, h_name in [(12, "1m"), (60, "5m"), (120, "10m")]:
        bull_r, bear_r = [], []
        for d, g in sorted(days_grids.items()):
            ts_to_idx = {p["time_ms"]: idx for idx, p in enumerate(g)}
            last_div_ms = -10**15
            for i, p in enumerate(g):
                cur_t = p["time_ms"]
                if cur_t - last_div_ms < 300_000:
                    continue
                j15 = ts_to_idx.get(cur_t - 900_000)
                if j15 is None:
                    continue
                sp_delta = p["spot"] - g[j15]["spot"]
                j_in = ts_to_idx.get(cur_t + 5000)
                j_out = ts_to_idx.get(cur_t + 5000 + h_steps * 5000)
                if j_in is None or j_out is None:
                    continue
                if sp_delta <= -4.0 and p["d15m_all"] > 0 and p["d5m_all"] > 0:
                    bull_r.append(g[j_out]["spot"] - g[j_in]["spot"])
                    last_div_ms = cur_t
                elif sp_delta >= 4.0 and p["d15m_all"] < 0 and p["d5m_all"] < 0:
                    bear_r.append(-(g[j_out]["spot"] - g[j_in]["spot"]))
                    last_div_ms = cur_t
        print(
            f"  H={h_name:3s} | BULL_DIV N={len(bull_r):2d} mean={mean(bull_r):+.3f} win%={(sum(r>0 for r in bull_r)/len(bull_r)*100 if bull_r else 0):.1f}% | "
            f"BEAR_DIV N={len(bear_r):2d} mean={mean(bear_r):+.3f} win%={(sum(r>0 for r in bear_r)/len(bear_r)*100 if bear_r else 0):.1f}%"
        )

    # Stratify d5m_all -> fwd +5m spot return by Net GEX sign
    pos_x, pos_y, neg_x, neg_y = [], [], [], []
    for d, g in sorted(days_grids.items()):
        ts_to_idx = {p["time_ms"]: idx for idx, p in enumerate(g)}
        for p in g:
            gx = p.get("net_gex")
            j_out = ts_to_idx.get(p["time_ms"] + 300_000)
            if gx is None or j_out is None or abs(p["d5m_all"]) < 1e-9:
                continue
            ret5 = g[j_out]["spot"] - p["spot"]
            if gx >= 0:
                pos_x.append(p["d5m_all"])
                pos_y.append(ret5)
            else:
                neg_x.append(p["d5m_all"])
                neg_y.append(ret5)
    print(
        f"  GEX Regime (+5m Fwd vs d5m_all): POS_GAMMA N={len(pos_x)} rho={spearman_corr(pos_x, pos_y):+.4f} "
        f"| NEG_GAMMA N={len(neg_x)} rho={spearman_corr(neg_x, neg_y):+.4f}"
    )


def run_skewbot_joint_study(days_grids: dict[str, list[dict]]) -> None:
    print("\n=== 6. JOINT CONDITIONING WITH SKEWBOT_POINTS (2026-12-07 Causal Join) ===")
    g = days_grids.get("2026-12-07", [])
    ts_to_idx = {p["time_ms"]: idx for idx, p in enumerate(g)}
    xs_h, xs_tilt, xs_flex, xs_iv, y_fwd5 = [], [], [], [], []
    for p in g:
        if p.get("tilt") is None or p.get("flex") is None:
            continue
        j5 = ts_to_idx.get(p["time_ms"] + 300_000)
        if j5 is None:
            continue
        xs_h.append(p["d5m_all"])
        xs_tilt.append(float(p["tilt"]))
        xs_flex.append(float(p["flex"]))
        if p.get("atm_iv") is not None:
            xs_iv.append(float(p["atm_iv"]))
        y_fwd5.append(g[j5]["spot"] - p["spot"])

    if not xs_h:
        print("  No joined skewbot_points on 2026-12-07.")
        return
    print(
        f"  Joined N={len(xs_h)}: rho(d5m_HIRO, 0d_Tilt)={spearman_corr(xs_h, xs_tilt):+.4f}, "
        f"rho(d5m_HIRO, QuoteCallFlex)={spearman_corr(xs_h, xs_flex):+.4f}, "
        f"rho(0d_Tilt, Fwd+5m)={spearman_corr(xs_tilt, y_fwd5):+.4f}, "
        f"rho(d5m_HIRO, Fwd+5m)={spearman_corr(xs_h, y_fwd5):+.4f}"
    )
    agree_pos = [y for h, t, y in zip(xs_h, xs_tilt, y_fwd5) if h > 0 and t > 0]
    agree_neg = [-y for h, t, y in zip(xs_h, xs_tilt, y_fwd5) if h < 0 and t < 0]
    agree_all = agree_pos + agree_neg
    print(
        f"  HIRO & Tilt Aligned (d5m>0 & Tilt>0 / <0 & <0): N={len(agree_all)}, mean={mean(agree_all):+.3f} pts, "
        f"win%={(sum(r>0 for r in agree_all)/len(agree_all)*100 if agree_all else 0):.1f}%"
    )


def run_execution_sim(days_grids: dict[str, list[dict]]) -> None:
    print("\n=== 7. NON-OVERLAPPING SINGLE-POSITION EXECUTION SIM (Lag-1 +5s Entry, Cost 0.50 & 1.00 pt RT) ===")
    strategies = [
        ("Momentum Z>=2.0 (Hold 5m)", "z", 1.0, 60),
        ("Fade Z>=2.0 (Hold 5m)", "z", -1.0, 60),
        ("Momentum Z>=2.0 (Hold 10m)", "z", 1.0, 120),
        ("Fade Z>=2.0 (Hold 10m)", "z", -1.0, 120),
        ("Direct |d5m|>=$50M Follow (Hold 5m)", "thresh", 1.0, 60),
        ("Direct |d5m|>=$50M Fade (Hold 5m)", "thresh", -1.0, 60),
    ]
    for name, kind, dir_mult, hold_steps in strategies:
        trades = []
        for d, g in sorted(days_grids.items()):
            ts_to_idx = {p["time_ms"]: idx for idx, p in enumerate(g)}
            busy_until_ms = -10**15
            win = []
            for p in g:
                cur_t = p["time_ms"]
                while win and cur_t - win[0][0] > 30 * 60_000:
                    win.pop(0)
                if cur_t >= busy_until_ms:
                    sig_dir = 0.0
                    if kind == "z" and len(win) >= 15:
                        vals = [w[1] for w in win]
                        sd = stdev(vals)
                        if sd > 1e-3:
                            z = (p["d5m_all"] - mean(vals)) / sd
                            if z >= 2.0:
                                sig_dir = 1.0 * dir_mult
                            elif z <= -2.0:
                                sig_dir = -1.0 * dir_mult
                    elif kind == "thresh":
                        if p["d5m_all"] >= 50e6:
                            sig_dir = 1.0 * dir_mult
                        elif p["d5m_all"] <= -50e6:
                            sig_dir = -1.0 * dir_mult

                    if sig_dir != 0.0:
                        j_in = ts_to_idx.get(cur_t + 5000)
                        j_out = ts_to_idx.get(cur_t + 5000 + hold_steps * 5000)
                        if j_in is not None and j_out is not None:
                            gross = sig_dir * (g[j_out]["spot"] - g[j_in]["spot"])
                            trades.append(gross)
                            busy_until_ms = cur_t + 5000 + hold_steps * 5000
                win.append((cur_t, p["d5m_all"]))

        if not trades:
            print(f"  {name:38s} | N= 0")
            continue
        n = len(trades)
        gross_sum = sum(trades)
        net05 = [t - 0.50 for t in trades]
        net10 = [t - 1.00 for t in trades]
        win_g = sum(1 for t in trades if t > 0) / n * 100.0
        pf_pos = sum(t for t in trades if t > 0)
        pf_neg = -sum(t for t in trades if t < 0)
        pf = (pf_pos / pf_neg) if pf_neg > 1e-9 else float("inf")
        eq, pk, maxdd = 0.0, 0.0, 0.0
        for r in net05:
            eq += r
            pk = max(pk, eq)
            maxdd = max(maxdd, pk - eq)
        print(
            f"  {name:38s} | N={n:2d} | gross={gross_sum:+7.2f} | net@0.5={sum(net05):+7.2f} | "
            f"net@1.0={sum(net10):+7.2f} | win%={win_g:5.1f}% | PF={pf:4.2f} | maxDD={maxdd:5.2f}"
        )


def main() -> None:
    cache_dir = Path("/tmp/hiro-cache")
    man = json.loads((cache_dir / "r2/_manifests/ground-truth-latest.json").read_text())
    parts = man["curatedRaw"]["partitions"]

    bars_rows = json.loads((cache_dir / "d1/bars_1m.json").read_text())
    skewbot_rows = json.loads((cache_dir / "d1/skewbot_points.json").read_text())
    open_gex_rows = json.loads((cache_dir / "d1/opening_dealer_gex.json").read_text())
    hm_rows = json.loads((cache_dir / "d1/heatmap_buckets.json").read_text())

    dates = sorted({k.split("|")[2] for k in parts if k.startswith("flow|SPX|")})
    print("=== 1. DATA & MICROSTRUCTURE QUALITY AUDIT ===")
    all_grids: dict[str, dict[str, list[dict]]] = {"SPX": {}, "SPY": {}, "QQQ": {}}
    for ticker in ("SPX", "SPY", "QQQ"):
        for d in dates:
            grid, st = run_ticker_day(cache_dir, parts, ticker, d, bars_rows, skewbot_rows, open_gex_rows, hm_rows)
            all_grids[ticker][d] = grid
            t0 = et_hm(st["first_flow_ms"]) if st["first_flow_ms"] else "--"
            t1 = et_hm(st["last_flow_ms"]) if st["last_flow_ms"] else "--"
            nbbo_pct = (st["has_nbbo"] / st["single_leg"] * 100) if st["single_leg"] else 0.0
            pkg_pct = (st["packages"] / st["raw_rows"] * 100) if st["raw_rows"] else 0.0
            print(
                f"  {ticker} {d} [{t0}-{t1} ET]: raw={st['raw_rows']:,} | single={st['single_leg']:,} | "
                f"pkg={st['packages']:,} ({pkg_pct:.1f}%) | flowNBBO={nbbo_pct:.1f}% | highIV_rej={st['iv_invalid_high']} | "
                f"grid={st['grid_len']} | endAll={st['end_all_M']:+.1f}M (0DTE={st['end_0dte_M']:+.1f}M, Rest={st['end_rest_M']:+.1f}M)"
            )
            if ticker == "SPX":
                sides_summary = ", ".join(f"{k}:{v}" for k, v in sorted(st["side_counts"].items(), key=lambda x: -x[1])[:6])
                print(f"    SPX sides: {sides_summary}")

    for d, hh in [("2026-12-04", "15"), ("2026-12-07", "12")]:
        ag = audit_nbbo_agreement(cache_dir, d, hh)
        if ag:
            print(
                f"  NBBO Cross-Check SPX {d} hour {hh}: flow_checked={ag['checked']}, "
                f"matched_nbbo<=5s={ag['nbbo_within_5s']}, mid_agree={ag['mid_agree']}"
            )

    # Build SPX + SPY combined basket on SPX timestamps
    basket_grids: dict[str, list[dict]] = {}
    for d in dates:
        spx_g = all_grids["SPX"][d]
        spy_map = {p["time_ms"]: p for p in all_grids["SPY"][d]}
        bg = []
        for p in spx_g:
            sp = spy_map.get(p["time_ms"])
            cp = dict(p)
            cp["d5m_basket"] = p["d5m_all"] + (sp["d5m_all"] if sp else 0.0)
            bg.append(cp)
        basket_grids[d] = bg
    all_grids["SPX_BASKET"] = basket_grids

    print("\n=== 2. CONTEMPORANEOUS (PAST) VS STRICT FORWARD PREDICTIVE CORRELATIONS (SPX d5m Variants) ===")
    print("  Feature          | Window      |     N | Spearman_rho | Pearson_r |  NW HAC t | NonOv N | Win%  | Binom_p |  12-04 rho |  12-07 rho")
    print("  " + "-" * 130)

    specs = [
        ("SPX HIRO All", "SPX", "d5m_all"),
        ("SPX HIRO 0DTE", "SPX", "d5m_0dte"),
        ("SPX HIRO Rest", "SPX", "d5m_rest"),
        ("SPX Call HIRO", "SPX", "d5m_call"),
        ("SPX Put HIRO", "SPX", "d5m_put"),
        ("SPX Strict Ask/Bid", "SPX", "d5m_strict"),
        ("SPX Sweep Only", "SPX", "d5m_sweep"),
        ("SPX+SPY Basket", "SPX_BASKET", "d5m_basket"),
        ("SPX 1m Velocity", "SPX", "d1m_all"),
        ("SPY Standalone", "SPY", "d5m_all"),
        ("QQQ Standalone", "QQQ", "d5m_all"),
    ]
    windows = [
        (-60, True, "Past -5m"),
        (-12, True, "Past -1m"),
        (3, False, "Fwd +15s"),
        (6, False, "Fwd +30s"),
        (12, False, "Fwd +1m"),
        (36, False, "Fwd +3m"),
        (60, False, "Fwd +5m"),
        (120, False, "Fwd +10m"),
        (180, False, "Fwd +15m"),
    ]
    for feat_label, tk, fkey in specs:
        for w_steps, is_back, w_label in windows:
            # Show full horizon sweep for main SPX d5m_all, compact key horizons for variants
            if fkey != "d5m_all" or tk != "SPX":
                if w_label not in ("Past -5m", "Fwd +1m", "Fwd +3m", "Fwd +5m", "Fwd +15m"):
                    continue
            ax, ay, nx, ny, by_day = build_aligned_samples(all_grids[tk], fkey, w_steps, backward=is_back)
            rho = spearman_corr(ax, ay)
            pear = pearson_corr(ax, ay)
            hac_t = newey_west_slope_tstat(ax, ay, abs(w_steps))
            wins = sum(1 for x, y in zip(nx, ny) if (x > 0 and y > 0) or (x < 0 and y < 0))
            wpct = (wins / len(nx) * 100.0) if nx else 0.0
            bp = binom_two_sided_p(wins, len(nx))
            r04 = spearman_corr(*by_day.get("2026-12-04", ([], [])))
            r07 = spearman_corr(*by_day.get("2026-12-07", ([], [])))
            print(
                f"  {feat_label:16s} | {w_label:11s} | {len(ax):5d} | {rho:+12.4f} | {pear:+9.4f} | "
                f"{hac_t:+9.2f} | {len(nx):7d} | {wpct:5.1f} | {bp:7.4f} | {r04:+10.4f} | {r07:+10.4f}"
            )

    run_zscore_study(all_grids["SPX"])
    run_divergence_and_gex_study(all_grids["SPX"], open_gex_rows)
    run_skewbot_joint_study(all_grids["SPX"])
    run_execution_sim(all_grids["SPX"])


if __name__ == "__main__":
    main()

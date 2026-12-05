-- Dealer Heatmap Compressed Bucket Storage (Compatible with Node node:sqlite & Cloudflare D1)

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
  published_ts_ms INTEGER,
  recv_ts_ms INTEGER,
  PRIMARY KEY (ticker, interval_sec, time_sec, expiration)
);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_lookup
  ON heatmap_buckets(ticker, interval_sec, session_date, time_sec);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_dte
  ON heatmap_buckets(ticker, interval_sec, dte_td, time_sec);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_updated_at
  ON heatmap_buckets(updated_at, ticker, session_date);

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
  recv_ts_ms INTEGER,
  close_snapshot_at TEXT,
  close_snapshot_time_et TEXT,
  close_total_gex_usd REAL,
  close_spot_usd REAL,
  close_regime TEXT,
  close_source TEXT,
  close_recv_ts_ms INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (ticker, session_date)
);

CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_lookup
  ON opening_dealer_gex(ticker, session_date);

CREATE INDEX IF NOT EXISTS idx_opening_dealer_gex_updated_at
  ON opening_dealer_gex(updated_at, ticker, session_date);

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
  PRIMARY KEY (ticker, interval_sec, time_sec, expiration)
);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_lookup
  ON heatmap_buckets(ticker, interval_sec, session_date, time_sec);

CREATE INDEX IF NOT EXISTS idx_hm_buckets_dte
  ON heatmap_buckets(ticker, interval_sec, dte_td, time_sec);

-- Minimal-storage hourly visitor log table for Cloudflare D1 / SQLite.
-- Each unique (hour_ts, ip, ua, country, action, username) occupies a single compact row.
-- WITHOUT ROWID removes the extra rowid B-tree overhead (~30-40% storage savings).
-- hour_ts is the UTC hour start in unix milliseconds (Math.floor(ts / 3600000) * 3600000).
-- first_ts and last_ts are unix timestamps in milliseconds.

CREATE TABLE IF NOT EXISTS visit_hourly (
  hour_ts INTEGER NOT NULL,
  ip TEXT NOT NULL,
  ua TEXT NOT NULL,
  country TEXT NOT NULL,
  action TEXT NOT NULL,
  username TEXT NOT NULL DEFAULT '',
  cnt INTEGER NOT NULL DEFAULT 1,
  first_ts INTEGER NOT NULL,
  last_ts INTEGER NOT NULL,
  PRIMARY KEY (hour_ts, ip, ua, country, action, username)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS auth_rate_limit (
  key TEXT PRIMARY KEY,
  fail_count INTEGER NOT NULL DEFAULT 0,
  window_start_ms INTEGER NOT NULL,
  locked_until_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL
) WITHOUT ROWID;

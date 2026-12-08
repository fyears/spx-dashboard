-- SPX Dashboard Schema (Compatible with Cloudflare D1 & Node node:sqlite)

CREATE TABLE IF NOT EXISTS instruments (
  symbol TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  asset_class TEXT NOT NULL,
  underlying TEXT,
  extended_time INTEGER NOT NULL DEFAULT 0,
  tick_size REAL NOT NULL DEFAULT 0.01,
  created_at INTEGER NOT NULL
);

-- Stores ONLY official real exchange bars (never synthesized/fitted bars)
CREATE TABLE IF NOT EXISTS bars (
  symbol TEXT NOT NULL,
  ktype INTEGER NOT NULL,
  time_sec INTEGER NOT NULL,
  trade_date TEXT NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'futu',
  updated_at INTEGER NOT NULL,
  recv_ts_ms INTEGER,
  PRIMARY KEY (symbol, ktype, time_sec)
);

CREATE INDEX IF NOT EXISTS idx_bars_sym_ktype_date
  ON bars(symbol, ktype, trade_date);

CREATE INDEX IF NOT EXISTS idx_bars_ktype_updated_at
  ON bars(ktype, updated_at, symbol, trade_date);

CREATE TABLE IF NOT EXISTS daily_mappings (
  index_symbol TEXT NOT NULL,
  trade_date TEXT NOT NULL,
  future_symbol TEXT,
  etf_symbol TEXT,
  basis REAL,
  ratio REAL,
  basis_source TEXT NOT NULL DEFAULT 'carried',
  ratio_source TEXT NOT NULL DEFAULT 'carried',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (index_symbol, trade_date)
);

CREATE INDEX IF NOT EXISTS idx_daily_mappings_updated_at
  ON daily_mappings(updated_at, index_symbol, trade_date);

CREATE TABLE IF NOT EXISTS kv_store (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Structured daily key levels per symbol & trading date (generic schema shared by core & optional extensions)
CREATE TABLE IF NOT EXISTS key_levels (
  symbol TEXT NOT NULL DEFAULT 'US..SPX',
  trade_date TEXT NOT NULL,
  price REAL NOT NULL,
  role TEXT NOT NULL,
  strength TEXT,
  direction TEXT NOT NULL,
  kind TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (symbol, trade_date, price)
);

CREATE INDEX IF NOT EXISTS idx_key_levels_sym_date
  ON key_levels(symbol, trade_date);

CREATE INDEX IF NOT EXISTS idx_key_levels_updated_at
  ON key_levels(updated_at, symbol, trade_date);

-- Cached 1m ATM 0DTE Straddle series computed from Futu option history/live quotes
CREATE TABLE IF NOT EXISTS atm_straddle_1m (
  ticker TEXT NOT NULL,
  time_sec INTEGER NOT NULL,
  session_date TEXT NOT NULL,
  strike REAL NOT NULL,
  spot REAL NOT NULL,
  call_price REAL NOT NULL,
  put_price REAL NOT NULL,
  straddle REAL NOT NULL,
  call_iv REAL,
  put_iv REAL,
  source TEXT NOT NULL DEFAULT 'futu-1m',
  updated_at INTEGER NOT NULL,
  event_ts_ms INTEGER,
  recv_ts_ms INTEGER,
  PRIMARY KEY (ticker, time_sec)
);

CREATE INDEX IF NOT EXISTS idx_atm_straddle_lookup
  ON atm_straddle_1m(ticker, session_date, time_sec);

CREATE INDEX IF NOT EXISTS idx_atm_straddle_updated_at
  ON atm_straddle_1m(updated_at, ticker, session_date);

-- Persisted SPX Skewbot series snapshots (bi-temporal event_ts_ms + recv_ts_ms)
CREATE TABLE IF NOT EXISTS skewbot_points (
  session_date TEXT NOT NULL,
  front_expiry TEXT NOT NULL,
  time_sec INTEGER NOT NULL,
  spot REAL NOT NULL,
  payload_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  event_ts_ms INTEGER,
  recv_ts_ms INTEGER,
  PRIMARY KEY (session_date, front_expiry, time_sec)
);

CREATE INDEX IF NOT EXISTS idx_skewbot_points_date
  ON skewbot_points(session_date, time_sec);

CREATE INDEX IF NOT EXISTS idx_skewbot_points_updated_at
  ON skewbot_points(updated_at, session_date);

-- Persisted HIRO (Hedging Impact of Real-Time Options) series snapshots (bi-temporal)
CREATE TABLE IF NOT EXISTS hiro_points (
  ticker TEXT NOT NULL DEFAULT 'SPX',
  session_date TEXT NOT NULL,
  time_sec INTEGER NOT NULL,
  spot REAL NOT NULL,
  hiro_all REAL NOT NULL,
  hiro_0dte REAL NOT NULL,
  payload_json TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'do-flow',
  updated_at INTEGER NOT NULL,
  event_ts_ms INTEGER,
  recv_ts_ms INTEGER,
  PRIMARY KEY (ticker, session_date, time_sec)
);

CREATE INDEX IF NOT EXISTS idx_hiro_points_lookup
  ON hiro_points(ticker, session_date, time_sec);

CREATE INDEX IF NOT EXISTS idx_hiro_points_updated_at
  ON hiro_points(updated_at, ticker, session_date);

-- Authenticated user accounts and AES-GCM encrypted API credentials
CREATE TABLE IF NOT EXISTS accounts (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  yehangshe_key_enc TEXT,
  yehangshe_heatmap_key_enc TEXT,
  futu_oauth_enc TEXT,
  settings_json TEXT,
  updated_at INTEGER NOT NULL
);

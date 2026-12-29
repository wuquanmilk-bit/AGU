CREATE TABLE IF NOT EXISTS margin_daily (
  trade_date TEXT PRIMARY KEY,
  financing_yuan REAL NOT NULL,
  lending_yuan REAL NOT NULL,
  total_yuan REAL NOT NULL,
  source TEXT NOT NULL DEFAULT 'Eastmoney market total',
  source_payload TEXT,
  fetched_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_margin_daily_trade_date ON margin_daily(trade_date DESC);

CREATE TABLE IF NOT EXISTS sync_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL,
  rows_seen INTEGER NOT NULL DEFAULT 0,
  rows_written INTEGER NOT NULL DEFAULT 0,
  message TEXT
);

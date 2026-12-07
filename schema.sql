-- Drew Servers — D1 schema (Cloudflare D1 / SQLite)
-- Create with: wrangler d1 execute <db> --file=schema.sql
-- or: npx wrangler d1 execute <db> --file=schema.sql

CREATE TABLE IF NOT EXISTS nodes (
  id TEXT PRIMARY KEY,
  name TEXT,
  country TEXT,
  country_name TEXT,
  city TEXT,
  lat REAL,
  lon REAL,
  quota_gb REAL,
  expiry TEXT,
  baseline_rx INTEGER,
  baseline_tx INTEGER,
  first_seen INTEGER,
  last_seen INTEGER
);

CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  node_id TEXT,
  ts INTEGER,
  cpu REAL,
  mem_used INTEGER,
  mem_total INTEGER,
  disk_used INTEGER,
  disk_total INTEGER,
  load1 REAL,
  load5 REAL,
  load15 REAL,
  rx_rate REAL,
  tx_rate REAL,
  rx_total INTEGER,
  tx_total INTEGER,
  uptime INTEGER,
  os TEXT,
  cores INTEGER,
  lat TEXT
);

-- Latest-report lookup per node (dashboard cards).
CREATE INDEX IF NOT EXISTS idx_reports_node_ts ON reports(node_id, ts);

-- Time-range lookup for the traffic sparkline and for pruning old rows.
-- Without this index the sparkline query is a full table scan on every
-- dashboard refresh, which burns through the D1 free-tier read quota
-- (5M rows/day) in hours.
CREATE INDEX IF NOT EXISTS idx_reports_ts ON reports(ts);

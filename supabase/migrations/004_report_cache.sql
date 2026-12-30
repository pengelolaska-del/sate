-- Migration: Postgres snapshot cache & global data version for dashboard-api
CREATE TABLE IF NOT EXISTS cache_state (
  state_key TEXT PRIMARY KEY,
  data_version BIGINT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO cache_state (state_key, data_version, updated_at)
VALUES ('global', 1, NOW())
ON CONFLICT (state_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS report_cache (
  cache_key TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  data_version BIGINT NOT NULL,
  payload JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_report_cache_ver ON report_cache (data_version);

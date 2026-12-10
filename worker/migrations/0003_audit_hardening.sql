-- Migration 0003: Pre-release audit hardening
-- 1. Allow at most one open abuse/DMCA report per (module_id, reporter_id).
-- 2. Index expiration columns for fast in-request cleanup of transient auth/rate-limit tables.

CREATE UNIQUE INDEX IF NOT EXISTS idx_reports_unique_open
  ON reports(module_id, reporter_id)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS idx_oauth_states_expires
  ON oauth_states(expires_at);

CREATE INDEX IF NOT EXISTS idx_sessions_expires
  ON sessions(expires_at);

CREATE INDEX IF NOT EXISTS idx_rate_limits_window
  ON rate_limits(window_start);

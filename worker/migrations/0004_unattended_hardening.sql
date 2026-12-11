-- Migration 0004: Unattended hardening
-- Recreate blocked_hashes and audit_log with ON DELETE SET NULL so user account
-- erasure succeeds cleanly while preserving hash bans and audit trail integrity.
-- Note: Wrangler wraps each migration file in its own transaction (no BEGIN/COMMIT).

PRAGMA foreign_keys = OFF;

CREATE TABLE blocked_hashes_new (
  sha256 TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  blocked_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO blocked_hashes_new (sha256, reason, blocked_by, created_at)
  SELECT sha256, reason, blocked_by, created_at FROM blocked_hashes;
DROP TABLE blocked_hashes;
ALTER TABLE blocked_hashes_new RENAME TO blocked_hashes;

CREATE TABLE audit_log_new (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
INSERT INTO audit_log_new (id, actor_id, action, target_type, target_id, detail_json, created_at)
  SELECT id, actor_id, action, target_type, target_id, detail_json, created_at FROM audit_log;
DROP TABLE audit_log;
ALTER TABLE audit_log_new RENAME TO audit_log;

PRAGMA foreign_keys = ON;

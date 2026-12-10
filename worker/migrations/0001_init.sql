-- RMT Compose v3 Community Library Hub — D1 SQLite Schema
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  provider_user_id TEXT NOT NULL,
  handle TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'trusted', 'moderator', 'admin')),
  approved_count INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (provider, provider_user_id)
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state_hash TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('github', 'google')),
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS modules (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('piece', 'module', 'progression', 'chord', 'interval', 'scale')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL CHECK (license IN ('CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0')),
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('published', 'pending_review', 'unlisted', 'removed')),
  latest_version INTEGER NOT NULL DEFAULT 1,
  latest_sha256 TEXT NOT NULL,
  note_count INTEGER NOT NULL DEFAULT 0,
  tuning TEXT,
  stats_json TEXT NOT NULL,
  stars_count INTEGER NOT NULL DEFAULT 0,
  pins_count INTEGER NOT NULL DEFAULT 0,
  attested_original INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_modules_status_updated ON modules(status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_modules_status_stars ON modules(status, stars_count DESC);
CREATE INDEX IF NOT EXISTS idx_modules_author ON modules(author_id);

CREATE TABLE IF NOT EXISTS module_versions (
  id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  version_num INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  byte_len INTEGER NOT NULL,
  note_count INTEGER NOT NULL,
  stats_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (module_id, version_num)
);
CREATE INDEX IF NOT EXISTS idx_versions_sha ON module_versions(sha256);

CREATE TABLE IF NOT EXISTS module_tags (
  module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (module_id, tag)
);
CREATE INDEX IF NOT EXISTS idx_tags_tag ON module_tags(tag);

CREATE TABLE IF NOT EXISTS stars (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (user_id, module_id)
);

CREATE TABLE IF NOT EXISTS reports (
  id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('copyright_dmca', 'spam', 'abusive_metadata', 'performance_dos', 'other')),
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);

CREATE TABLE IF NOT EXISTS blocked_hashes (
  sha256 TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  blocked_by TEXT REFERENCES users(id),
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id TEXT PRIMARY KEY,
  actor_id TEXT REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

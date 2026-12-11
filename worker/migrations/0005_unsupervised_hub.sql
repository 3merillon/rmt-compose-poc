-- Migration 0005: Unsupervised zero-free-form-text public Community Hub
-- Adds keyed-HMAC subject & permanent erasure tombstones, structural deduplication
-- (`structure_sha256`), author-private working metadata (`private_title` / `private_notes`),
-- `quarantined` module status, 5-enum grief-proof hashed-IP reports, `publish_consents`
-- CC0-1.0 dedication audit table, and dual `hash_kind` support on `blocked_hashes`.
-- Note: Wrangler wraps each migration file in its own transaction (no BEGIN/COMMIT).

PRAGMA foreign_keys = OFF;

-- 1. Permanent non-PII keyed-HMAC tombstones (survive DELETE FROM users forever)
CREATE TABLE IF NOT EXISTS account_tombstones (
  subject_hmac TEXT PRIMARY KEY,
  pseudonym TEXT NOT NULL UNIQUE,
  first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
  deleted_at TEXT,
  delete_count INTEGER NOT NULL DEFAULT 0,
  suspended INTEGER NOT NULL DEFAULT 0,
  suspend_reason TEXT NOT NULL DEFAULT '',
  quarantine_strikes INTEGER NOT NULL DEFAULT 0,
  cooldown_until TEXT
);

-- 2. Link active users to their keyed-HMAC subject identifier
ALTER TABLE users ADD COLUMN subject_hmac TEXT;
CREATE INDEX IF NOT EXISTS idx_users_subject_hmac ON users(subject_hmac);

-- 3. Rebuild modules with `quarantined` status, `structure_sha256`, author-private
--    metadata, and zero-free-form-text public `description` for unverified rows
CREATE TABLE modules_new (
  id TEXT PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  author_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('piece', 'module', 'progression', 'chord', 'interval', 'scale')),
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  private_title TEXT NOT NULL DEFAULT '',
  private_notes TEXT NOT NULL DEFAULT '',
  license TEXT NOT NULL CHECK (license IN ('CC0-1.0', 'CC-BY-4.0', 'CC-BY-SA-4.0')),
  status TEXT NOT NULL DEFAULT 'published' CHECK (status IN ('published', 'quarantined', 'pending_review', 'unlisted', 'removed')),
  latest_version INTEGER NOT NULL DEFAULT 1,
  latest_sha256 TEXT NOT NULL,
  structure_sha256 TEXT NOT NULL DEFAULT '',
  note_count INTEGER NOT NULL DEFAULT 0,
  tuning TEXT,
  stats_json TEXT NOT NULL,
  stars_count INTEGER NOT NULL DEFAULT 0,
  pins_count INTEGER NOT NULL DEFAULT 0,
  attested_original INTEGER NOT NULL DEFAULT 1,
  staff_verified INTEGER NOT NULL DEFAULT 0,
  quarantined_at TEXT,
  quarantine_reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);

INSERT INTO modules_new (
  id, slug, author_id, kind, title, description,
  private_title, private_notes, license, status,
  latest_version, latest_sha256, structure_sha256,
  note_count, tuning, stats_json, stars_count, pins_count,
  attested_original, staff_verified, quarantined_at, quarantine_reason,
  created_at, updated_at
)
SELECT
  id,
  slug,
  author_id,
  kind,
  (CASE kind
    WHEN 'piece' THEN 'Piece'
    WHEN 'progression' THEN 'Progression'
    WHEN 'chord' THEN 'Chord'
    WHEN 'interval' THEN 'Interval'
    WHEN 'scale' THEN 'Scale'
    ELSE 'Module'
  END) || ' · ' || CAST(note_count AS TEXT) || ' notes',
  '',
  title,
  description,
  license,
  status,
  latest_version, latest_sha256, '',
  note_count, tuning, stats_json, stars_count, pins_count,
  attested_original, 0, NULL, NULL,
  created_at, updated_at
FROM modules;

DROP TABLE modules;
ALTER TABLE modules_new RENAME TO modules;

CREATE INDEX IF NOT EXISTS idx_modules_pub_newest ON modules(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_modules_pub_popular ON modules(status, stars_count DESC, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_modules_sha256 ON modules(latest_sha256);
CREATE INDEX IF NOT EXISTS idx_modules_structure_sha ON modules(structure_sha256);
CREATE INDEX IF NOT EXISTS idx_modules_author_status ON modules(author_id, status);

-- Scrub any legacy non-allowlisted free-form tags from module_tags
DELETE FROM module_tags WHERE tag NOT IN (
  '3-limit', '5-limit', '7-limit', '11-limit', '13-limit',
  'just-intonation', 'pythagorean', '12-tet', 'edo', 'bohlen-pierce',
  'quarter-tone', 'microtonal',
  'monophonic', 'dyad', 'triad', 'tetrad', 'polyphonic',
  'chordal', 'arpeggio', 'drone', 'canon', 'counterpoint',
  'cadence', 'ostinato', 'etude', 'harmonic-series', 'subharmonic',
  'temperament', 'loop', 'ambient'
);

-- 4. Rebuild reports with strict 5-value reason enum, cleared free-form details,
--    and weighted distinct-subject / distinct-IP anti-brigading columns
CREATE TABLE reports_new (
  id TEXT PRIMARY KEY,
  module_id TEXT NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
  reporter_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason TEXT NOT NULL CHECK (reason IN ('abusive-pattern', 'audio-hazard', 'spam-duplicate', 'copyright', 'other')),
  details TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
  reporter_subject_hmac TEXT NOT NULL DEFAULT '',
  reporter_ip_hash TEXT NOT NULL DEFAULT '',
  reporter_weight INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE (module_id, reporter_id)
);

INSERT INTO reports_new (
  id, module_id, reporter_id, reason, details, status,
  reporter_subject_hmac, reporter_ip_hash, reporter_weight, created_at
)
SELECT
  id,
  module_id,
  reporter_id,
  CASE reason
    WHEN 'copyright_dmca' THEN 'copyright'
    WHEN 'spam' THEN 'spam-duplicate'
    WHEN 'abusive_metadata' THEN 'abusive-pattern'
    WHEN 'performance_dos' THEN 'audio-hazard'
    WHEN 'abusive-pattern' THEN 'abusive-pattern'
    WHEN 'audio-hazard' THEN 'audio-hazard'
    WHEN 'spam-duplicate' THEN 'spam-duplicate'
    WHEN 'copyright' THEN 'copyright'
    ELSE 'other'
  END,
  '',
  status,
  '',
  '',
  0,
  created_at
FROM (
  SELECT
    r.*,
    ROW_NUMBER() OVER (
      PARTITION BY r.module_id, r.reporter_id
      ORDER BY CASE WHEN r.status = 'open' THEN 0 ELSE 1 END, r.created_at DESC, r.id DESC
    ) AS rn
  FROM reports r
)
WHERE rn = 1;

DROP TABLE reports;
ALTER TABLE reports_new RENAME TO reports;

CREATE INDEX IF NOT EXISTS idx_reports_mod_status_weight ON reports(module_id, status, reporter_weight);
CREATE INDEX IF NOT EXISTS idx_reports_created_at ON reports(created_at);
CREATE INDEX IF NOT EXISTS idx_reports_status ON reports(status, created_at DESC);

-- 5. Immutable CC0-1.0 public-domain dedication consent log (zero PII)
CREATE TABLE IF NOT EXISTS publish_consents (
  id TEXT PRIMARY KEY,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  subject_hmac TEXT NOT NULL,
  module_id TEXT NOT NULL,
  slug TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  structure_sha256 TEXT NOT NULL,
  license TEXT NOT NULL CHECK (license = 'CC0-1.0'),
  consent_version TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_consents_module ON publish_consents(module_id);
CREATE INDEX IF NOT EXISTS idx_consents_subject ON publish_consents(subject_hmac);

-- 6. Extend blocked_hashes to distinguish exact canonical sha256 vs structure_sha256
--    while keeping `sha256` as PK for single-lookup `WHERE sha256 IN (?, ?)` checks
ALTER TABLE blocked_hashes
  ADD COLUMN hash_kind TEXT NOT NULL DEFAULT 'sha256'
  CHECK (hash_kind IN ('sha256', 'structure_sha256'));

PRAGMA foreign_keys = ON;

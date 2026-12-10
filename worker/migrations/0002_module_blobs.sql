-- Add D1 blob fallback table (used automatically when R2 BUCKET is not bound)
-- and store validated OAuth return origin per one-time state token.
CREATE TABLE IF NOT EXISTS module_blobs (
  sha256 TEXT PRIMARY KEY,
  canonical_json TEXT NOT NULL,
  byte_len INTEGER NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

ALTER TABLE oauth_states ADD COLUMN redirect_to TEXT;

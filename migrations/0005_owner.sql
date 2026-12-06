-- Phase 2: the owner (passkeys, recovery codes, sessions), and per-account limits that presets only default.

CREATE TABLE owner_passkeys (
  id TEXT PRIMARY KEY,                                   -- credential id, base64url
  public_key TEXT NOT NULL,                              -- COSE public key, base64url
  counter INTEGER NOT NULL DEFAULT 0,
  transports TEXT,
  label TEXT,
  rp_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE recovery_codes (code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE owner_sessions (
  id_hash TEXT PRIMARY KEY,                              -- sha256 of the cookie value; the value itself is never stored
  kind TEXT NOT NULL CHECK (kind IN ('full', 'recovery')),   -- recovery sessions may only add a passkey
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  stepup_at INTEGER
);
CREATE TABLE owner_challenges (id TEXT PRIMARY KEY, challenge TEXT NOT NULL, kind TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL);

-- Per-account cost class and trust limits. Presets set the defaults at creation; the owner may override them.
ALTER TABLE accounts ADD COLUMN cost TEXT NOT NULL DEFAULT 'metered' CHECK (cost IN ('free', 'metered'));
ALTER TABLE accounts ADD COLUMN max_trust INTEGER NOT NULL DEFAULT 3 CHECK (max_trust BETWEEN 1 AND 3);
ALTER TABLE accounts ADD COLUMN stamp_max INTEGER NOT NULL DEFAULT 3 CHECK (stamp_max BETWEEN 1 AND 3);
ALTER TABLE tasks RENAME COLUMN prefer_local TO prefer_free;

-- Setup redesign (SETUP-REDESIGN.md B1): the owner's email for claim and recovery, and a generated encryption root.
-- Forward-only: no existing row changes. Production keeps its passkeys, recovery codes and SETUP_SECRET.

-- One-time codes mailed to the owner: claiming a fresh install, recovering it, or changing the owner email.
-- The 6-digit code and the link token are stored hashed; 5 wrong codes kill the row. A verified row hands out a
-- short-lived ticket (also hashed) that the next step must present.
CREATE TABLE owner_codes (
  id TEXT PRIMARY KEY,
  purpose TEXT NOT NULL CHECK (purpose IN ('claim', 'recover', 'change')),
  email TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  link_hash TEXT NOT NULL UNIQUE,
  tries INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  ticket_hash TEXT UNIQUE,
  ticket_expires_at INTEGER
);
CREATE INDEX owner_codes_created ON owner_codes (purpose, created_at);

-- A recovery by email waits 24 hours. A passkey sign-in or the Cancel link in the notice stops it.
CREATE TABLE recovery_requests (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('open', 'cancelled', 'completed', 'expired')),
  email TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  completes_at INTEGER NOT NULL,
  browser_hash TEXT NOT NULL UNIQUE,          -- sha256 of the cookie given to the browser that opened it
  cancel_hash TEXT NOT NULL UNIQUE,           -- sha256 of the token in the notice's Cancel link
  reminded_at INTEGER,
  ended_at INTEGER,
  ended_by TEXT
);
CREATE INDEX recovery_requests_status ON recovery_requests (status, completes_at);

-- The encryption root for installs without SETUP_SECRET (decided 2026-11-30): 32 random bytes made on first use.
-- Never exported, never downloaded, never returned by any API (test/secrets-root.test.mjs pins all three).
CREATE TABLE secrets_root (id INTEGER PRIMARY KEY CHECK (id = 1), key TEXT NOT NULL, created_at INTEGER NOT NULL);

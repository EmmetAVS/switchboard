-- Phase 1c: notes with provenance, single-use approvals, provenance on thread titles.

CREATE TABLE notes (
  path TEXT PRIMARY KEY,                                 -- 'concepts/agent-system-v2', 'profile'
  description TEXT,
  description_provenance INTEGER NOT NULL DEFAULT 3,
  state TEXT,                                            -- the current-state block; only notes.state rewrites it
  state_by TEXT,
  state_provenance INTEGER,
  min_read INTEGER NOT NULL DEFAULT 1 CHECK (min_read BETWEEN 1 AND 3),
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE entries (
  id INTEGER PRIMARY KEY,
  note_path TEXT NOT NULL REFERENCES notes(path),
  author TEXT NOT NULL,
  provenance INTEGER NOT NULL CHECK (provenance BETWEEN 1 AND 3),   -- trust it was written at, after caps and taint
  source TEXT NOT NULL,                                  -- 'chat' | 'thread:<slug>#<seq>' | 'mail:<message-id>' | 'state' | 'import'
  body TEXT NOT NULL,
  run_id TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX entries_note ON entries (note_path, id);

CREATE TABLE approvals (
  id TEXT PRIMARY KEY,
  action_hash TEXT NOT NULL,                             -- sha256 of the canonical action (tool, arguments, account, grant)
  action TEXT NOT NULL,                                  -- the canonical action JSON, shown to the owner
  account_id TEXT NOT NULL,
  gid TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  run_id TEXT,
  perm TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'denied', 'used', 'expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  used_at INTEGER
);
CREATE INDEX approvals_pending ON approvals (status, expires_at);

ALTER TABLE threads ADD COLUMN provenance INTEGER NOT NULL DEFAULT 3;   -- trust of whoever named it (titles are content too)

CREATE TRIGGER entries_no_update BEFORE UPDATE ON entries BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER entries_no_delete BEFORE DELETE ON entries BEGIN SELECT RAISE(ABORT, 'append-only'); END;
-- An approval moves forward only: pending -> approved|denied|expired, approved -> used|expired. Never back, never reused.
CREATE TRIGGER approvals_forward_only BEFORE UPDATE OF status ON approvals
  WHEN NOT ((OLD.status = 'pending' AND NEW.status IN ('approved', 'denied', 'expired')) OR (OLD.status = 'approved' AND NEW.status IN ('used', 'expired')))
  BEGIN SELECT RAISE(ABORT, 'approval status only moves forward'); END;
CREATE TRIGGER approvals_no_delete BEFORE DELETE ON approvals BEGIN SELECT RAISE(ABORT, 'append-only'); END;

-- Phase 1b: threads (the source of truth) and relay mail.

CREATE TABLE threads (
  id TEXT PRIMARY KEY,
  short_id TEXT NOT NULL UNIQUE,                         -- 8 chars, used in Message-IDs and the subject tag
  slug TEXT NOT NULL UNIQUE,                             -- 'london-bot'
  title TEXT NOT NULL,
  min_trust INTEGER NOT NULL CHECK (min_trust BETWEEN 1 AND 3),   -- who may read and post
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER,
  archived_at INTEGER
);

CREATE TABLE messages (
  thread_id TEXT NOT NULL REFERENCES threads(id),
  seq INTEGER NOT NULL,
  mid TEXT NOT NULL UNIQUE,                              -- random id, so a writer can find the seq it got
  author TEXT NOT NULL,                                  -- 'owner' | agent id | 'mail:<addr>'
  provenance INTEGER NOT NULL CHECK (provenance BETWEEN 1 AND 3),   -- trust it was written at
  kind TEXT NOT NULL CHECK (kind IN ('msg', 'summary', 'system')),
  body TEXT NOT NULL,
  covers_until INTEGER,                                  -- summaries only: the last seq they cover
  email_message_id TEXT UNIQUE,                          -- inbound or outbound Message-ID for this message
  run_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (thread_id, seq)
);
CREATE INDEX messages_summary ON messages (thread_id, kind, seq);

CREATE TABLE thread_reads (thread_id TEXT NOT NULL, reader TEXT NOT NULL, seq INTEGER NOT NULL, PRIMARY KEY (thread_id, reader));

ALTER TABLE mcp_sessions ADD COLUMN thread_id TEXT;
ALTER TABLE accounts ADD COLUMN mailbox TEXT;            -- an account's own outside mailbox (Muse), if it has one

-- Addresses the switchboard trusts or may send to. Owner addresses are verified Cloudflare destinations.
CREATE TABLE mail_addresses (
  addr TEXT PRIMARY KEY,                                 -- lowercase
  kind TEXT NOT NULL CHECK (kind IN ('owner', 'account')),
  account_id TEXT REFERENCES accounts(id),
  verified_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE outbox (
  id TEXT PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,                       -- the Message-ID we set
  alt_message_id TEXT UNIQUE,                            -- the one the provider used, if it replaced ours (Resend can)
  thread_id TEXT REFERENCES threads(id),
  seq INTEGER,                                           -- the thread message this mail carries
  run_id TEXT,                                           -- set for email wakes
  agent_id TEXT NOT NULL,                                -- who sent it (replies route back to this agent)
  to_addr TEXT NOT NULL,
  subject TEXT NOT NULL,
  adapter TEXT NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);

CREATE TABLE quarantine (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('mail', 'client')),
  sender TEXT,
  recipient TEXT,
  subject TEXT,
  reason TEXT NOT NULL,
  excerpt TEXT,                                          -- first 2 KB of the text part, for the owner to judge
  created_at INTEGER NOT NULL,
  resolved TEXT,
  resolved_at INTEGER
);

CREATE TRIGGER messages_no_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER messages_no_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT, 'append-only'); END;

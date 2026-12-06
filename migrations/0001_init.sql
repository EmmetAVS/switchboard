-- agent-switchboard schema v1 (Phase 1a). Levels: 3 core, 2 trusted, 1 limited.
-- Tables for threads, notes, docs, mail and approvals arrive with phases 1b and 1c as new migrations.

CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);

CREATE TABLE accounts (
  id TEXT PRIMARY KEY,                                   -- '{provider}-{label}', e.g. 'claude-personal'
  provider TEXT NOT NULL,                                -- preset id
  label TEXT NOT NULL UNIQUE,                            -- 'personal'; used in mail addresses, never a provider name
  trust INTEGER NOT NULL CHECK (trust BETWEEN 1 AND 3),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'revoked')),
  created_at INTEGER NOT NULL
);

-- Legacy grant identities (agent-infra 'claude-main', 'muse') mapped to accounts after an OAUTH_KV import.
CREATE TABLE identity_aliases (identity TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES accounts(id));

CREATE TABLE agents (
  id TEXT PRIMARY KEY,                                   -- '{name}.{label}', e.g. 'main.<label>'
  name TEXT NOT NULL,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  max_trust INTEGER NOT NULL CHECK (max_trust BETWEEN 1 AND 3),
  permissions TEXT NOT NULL,                             -- JSON array, a subset of the level preset of max_trust
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'retired')),
  created_by TEXT NOT NULL,                              -- 'owner' or the creating agent/account
  created_at INTEGER NOT NULL,
  UNIQUE (name, account_id)
);

-- The owner opens a connect intent before adding a connector; the consent screen binds the grant to it.
CREATE TABLE connect_intents (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  cap INTEGER CHECK (cap IS NULL OR cap BETWEEN 1 AND 2), -- NULL = full account trust
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);

-- Authorization requests parked between /api/oauth/authorize and the owner's decision (single use).
CREATE TABLE oauth_pending (
  id TEXT PRIMARY KEY,
  auth_request TEXT NOT NULL,                            -- JSON from the OAuth library's parseAuthRequest
  client_id TEXT NOT NULL,
  client_name TEXT,
  redirect_host TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

-- Switchboard view of each OAuth grant. The library's own records live in oauth_kv.
CREATE TABLE grants (
  gid TEXT PRIMARY KEY,                                  -- also stored in the grant's props
  account_id TEXT NOT NULL REFERENCES accounts(id),
  cap INTEGER CHECK (cap IS NULL OR cap BETWEEN 1 AND 2),
  client_id TEXT NOT NULL,
  client_name TEXT,
  oauth_grant_id TEXT,                                   -- library grant id, for revocation
  legacy INTEGER NOT NULL DEFAULT 0,                     -- 1 = imported from agent-infra, served on /api/mcp
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  revoked_at INTEGER
);

-- KV shim for @cloudflare/workers-oauth-provider (one store; exportable; importable from OAUTH_KV).
CREATE TABLE oauth_kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL,
  metadata TEXT,                                         -- JSON key metadata, as KV list() returns it
  expires_at INTEGER                                     -- unix seconds; NULL = never
);

CREATE TABLE wakes (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id),
  kind TEXT NOT NULL CHECK (kind IN ('http_fire', 'email')),
  cap INTEGER CHECK (cap IS NULL OR cap BETWEEN 1 AND 2), -- NULL: serves requesters at or above the agent's trust
  target TEXT NOT NULL,                                  -- fire URL or mailbox
  secret_name TEXT,                                      -- row in secrets; never the value
  created_at INTEGER NOT NULL,
  UNIQUE (agent_id, cap)
);

CREATE TABLE secrets (name TEXT PRIMARY KEY, ciphertext TEXT NOT NULL, created_at INTEGER NOT NULL);  -- AES-GCM

CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES accounts(id),
  agent_id TEXT NOT NULL REFERENCES agents(id),
  wake_id TEXT REFERENCES wakes(id),
  chain TEXT NOT NULL,                                   -- JSON array of requester ids, origin first
  cap INTEGER NOT NULL CHECK (cap BETWEEN 1 AND 3),
  request TEXT NOT NULL,
  budget TEXT NOT NULL,                                  -- JSON {calls, wakes}
  used TEXT NOT NULL DEFAULT '{}',
  fired_at INTEGER NOT NULL,
  begun_at INTEGER,                                      -- set by the run's run_begin check-in
  reported_tools TEXT,                                   -- JSON tool names the run said it can see (advisory)
  ends_at INTEGER NOT NULL,
  ended_at INTEGER,
  fire_status TEXT                                       -- HTTP status or error of the wake adapter
);

-- MCP sessions (server-assigned Mcp-Session-Id) so a run, and later taint, can follow a session.
CREATE TABLE mcp_sessions (
  id TEXT PRIMARY KEY,
  gid TEXT NOT NULL,
  account_id TEXT NOT NULL,
  run_id TEXT,
  taint INTEGER NOT NULL DEFAULT 3,
  created_at INTEGER NOT NULL,
  last_at INTEGER NOT NULL
);

CREATE TABLE audit (
  id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL,
  actor TEXT NOT NULL,                                   -- 'owner' | account id | agent id | 'system'
  account_id TEXT,
  run_id TEXT,
  action TEXT NOT NULL,
  effective_trust INTEGER,
  decision TEXT NOT NULL CHECK (decision IN ('allow', 'deny', 'needs_approval', 'warn', 'info')),
  detail TEXT
);

CREATE INDEX audit_at ON audit (at);
CREATE INDEX runs_open ON runs (account_id, ended_at, ends_at);
CREATE INDEX grants_account ON grants (account_id);

CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'append-only'); END;

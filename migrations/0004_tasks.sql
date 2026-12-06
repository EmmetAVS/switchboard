-- Phase 1d: tasks (DESIGN D-18).

CREATE TABLE tasks (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  title TEXT NOT NULL,
  assigner TEXT NOT NULL,                                -- 'owner' or an agent id
  assigner_account TEXT,                                 -- NULL for the owner
  assignee_agent TEXT REFERENCES agents(id),
  capability TEXT,
  status TEXT NOT NULL CHECK (status IN ('open', 'claimed', 'done', 'failed', 'cancelled')),
  priority INTEGER NOT NULL DEFAULT 1 CHECK (priority BETWEEN 0 AND 3),
  deadline INTEGER,
  prefer_local INTEGER NOT NULL DEFAULT 0,
  cap INTEGER NOT NULL CHECK (cap BETWEEN 1 AND 3),      -- the assigner's level; the work never runs above it
  chain TEXT NOT NULL,                                   -- JSON: requesters, origin first, ending with the assigner
  depth INTEGER NOT NULL,
  parent_task_id TEXT,
  dedupe_key TEXT NOT NULL,
  budget_minutes INTEGER NOT NULL,
  budget_tokens INTEGER NOT NULL,
  tokens_used INTEGER NOT NULL DEFAULT 0,
  worked_ms INTEGER NOT NULL DEFAULT 0,
  claimed_by TEXT,
  claimed_at INTEGER,
  lease_until INTEGER,
  last_beat INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  result_seq INTEGER,
  fail_reason TEXT,
  created_at INTEGER NOT NULL,
  finished_at INTEGER,
  CHECK ((assignee_agent IS NULL) <> (capability IS NULL))
);
CREATE INDEX tasks_queue ON tasks (status, priority, deadline, created_at);
CREATE INDEX tasks_assigner ON tasks (assigner, status, created_at);
CREATE INDEX tasks_claimant ON tasks (claimed_by, claimed_at);
CREATE INDEX tasks_dedupe ON tasks (dedupe_key, status);

-- Terminal states never change.
CREATE TRIGGER tasks_terminal BEFORE UPDATE ON tasks
  WHEN OLD.status IN ('done', 'failed', 'cancelled')
  BEGIN SELECT RAISE(ABORT, 'task is finished'); END;
CREATE TRIGGER tasks_no_delete BEFORE DELETE ON tasks BEGIN SELECT RAISE(ABORT, 'append-only'); END;

CREATE TABLE task_allow (subject TEXT NOT NULL, pattern TEXT NOT NULL, created_at INTEGER NOT NULL, PRIMARY KEY (subject, pattern));
CREATE TABLE agent_quotas (agent_id TEXT PRIMARY KEY REFERENCES agents(id), tasks_per_hour INTEGER, hours_per_day REAL);
CREATE TABLE switches (key TEXT PRIMARY KEY, value TEXT NOT NULL, at INTEGER NOT NULL);

ALTER TABLE agents ADD COLUMN capabilities TEXT NOT NULL DEFAULT '[]';
ALTER TABLE mcp_sessions ADD COLUMN task_id TEXT;

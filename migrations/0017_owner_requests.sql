-- D-29. Owner requests relayed by agents, with one-tap confirmation, and FYI wakes.

CREATE TABLE owner_requests (
  id TEXT PRIMARY KEY,
  hash TEXT NOT NULL,                                    -- sha256 of the canonical request (what runs, account, grant, level, chain)
  payload TEXT NOT NULL,                                 -- JSON: exactly what runs on confirmation, and what the card shows
  account_id TEXT NOT NULL,
  gid TEXT NOT NULL,
  requested_by TEXT NOT NULL,                            -- the relaying agent
  requester_level INTEGER NOT NULL CHECK (requester_level BETWEEN 1 AND 3),
  requester_chain TEXT NOT NULL,
  run_id TEXT,
  thread_id TEXT NOT NULL REFERENCES threads(id),        -- where the request is posted (an ask), and where the outcome is noted
  status TEXT NOT NULL CHECK (status IN ('pending', 'confirmed', 'done', 'failed', 'denied', 'expired')),
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_at INTEGER,
  result TEXT,                                           -- JSON: the task or run it made, or why it failed
  notified_at INTEGER                                    -- when the owner was mailed about it
);
CREATE INDEX owner_requests_status ON owner_requests (status, expires_at);
CREATE INDEX owner_requests_account ON owner_requests (account_id, created_at);
CREATE INDEX owner_requests_hash ON owner_requests (hash, created_at);
CREATE INDEX owner_requests_notified ON owner_requests (notified_at) WHERE notified_at IS NOT NULL;
-- What the owner confirms is what was asked: nothing about the request can be rewritten, and its status only moves forward.
CREATE TRIGGER owner_requests_immutable BEFORE UPDATE OF id, hash, payload, account_id, gid, requested_by, requester_level, requester_chain, run_id, thread_id, created_at, expires_at ON owner_requests
  BEGIN SELECT RAISE(ABORT, 'an owner request can not be changed'); END;
CREATE TRIGGER owner_requests_forward_only BEFORE UPDATE OF status ON owner_requests
  WHEN NOT ((OLD.status = 'pending' AND NEW.status IN ('confirmed', 'denied', 'expired')) OR (OLD.status = 'confirmed' AND NEW.status IN ('done', 'failed')))
  BEGIN SELECT RAISE(ABORT, 'owner request status only moves forward'); END;
CREATE TRIGGER owner_requests_no_delete BEFORE DELETE ON owner_requests BEGIN SELECT RAISE(ABORT, 'append-only'); END;

ALTER TABLE tasks ADD COLUMN relayed_by TEXT;                       -- the agent that passed on an owner request (assigner is 'owner')
ALTER TABLE tasks ADD COLUMN owner_request_id TEXT;
CREATE UNIQUE INDEX tasks_owner_request ON tasks (owner_request_id) WHERE owner_request_id IS NOT NULL;   -- one card, one task

ALTER TABLE messages ADD COLUMN relayed_by TEXT;
ALTER TABLE messages ADD COLUMN owner_request_id TEXT;              -- this message is an owner request the owner confirmed
ALTER TABLE messages ADD COLUMN fyi INTEGER NOT NULL DEFAULT 0;     -- information only
-- Messages a summary may never hide: confirmed owner requests, and requests the owner vouched for (D-27).
CREATE INDEX messages_marked ON messages (thread_id, seq) WHERE owner_request_id IS NOT NULL OR vouched_by IS NOT NULL;

-- The standing instruction sent to email-woken apps changed (owner requests, FYIs): untick "sent" so the owner sends it again.
DELETE FROM switches WHERE key LIKE 'standing_sent:%';

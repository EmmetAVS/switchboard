-- Correlated questions and their delivery state. Message bodies remain in the append-only thread.
CREATE TABLE communication_requests (
  id TEXT PRIMARY KEY REFERENCES messages(mid) DEFERRABLE INITIALLY DEFERRED,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  sender_id TEXT NOT NULL REFERENCES agents(id),
  recipient_id TEXT NOT NULL REFERENCES agents(id),
  sender_gid TEXT NOT NULL REFERENCES grants(gid),
  origin_run TEXT,
  origin_task TEXT,
  origin_task_attempt INTEGER,
  idempotency_key TEXT NOT NULL,
  intent TEXT NOT NULL CHECK (intent IN ('deferred', 'async')),
  wake_ceiling INTEGER NOT NULL CHECK (wake_ceiling BETWEEN 1 AND 3),
  created_at INTEGER NOT NULL,
  dispatch TEXT NOT NULL CHECK (dispatch IN ('deferred', 'queued', 'dispatching', 'accepted', 'blocked', 'failed', 'unknown')),
  claimed_at INTEGER,
  wake_run TEXT,
  recipient_ack_at INTEGER,
  sender_ack_at INTEGER,
  reply_mid TEXT UNIQUE REFERENCES messages(mid) DEFERRABLE INITIALLY DEFERRED,
  outcome TEXT CHECK (outcome IN ('replied', 'refused')),
  responded_at INTEGER,
  CHECK (sender_id <> recipient_id),
  CHECK ((origin_task IS NULL AND origin_task_attempt IS NULL) OR (origin_task IS NOT NULL AND origin_task_attempt IS NOT NULL)),
  CHECK ((reply_mid IS NULL AND outcome IS NULL AND responded_at IS NULL) OR (reply_mid IS NOT NULL AND outcome IS NOT NULL AND responded_at IS NOT NULL)),
  UNIQUE (sender_gid, idempotency_key)
);
CREATE INDEX communication_inbound ON communication_requests (recipient_id, recipient_ack_at, created_at);
CREATE INDEX communication_results ON communication_requests (sender_id, sender_ack_at, responded_at) WHERE reply_mid IS NOT NULL;

ALTER TABLE outbox ADD COLUMN wake_on_reply INTEGER NOT NULL DEFAULT 1 CHECK (wake_on_reply IN (0, 1));

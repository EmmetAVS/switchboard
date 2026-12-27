-- Authenticated capture provenance is separate from the connector's claimed authorship.
-- Keep it through credential revocation and remove it when the owner deletes the evidence.
CREATE TABLE idea_autonomous_evidence (
  evidence_id TEXT PRIMARY KEY NOT NULL REFERENCES idea_evidence(id) ON DELETE CASCADE,
  gid TEXT NOT NULL,
  account_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  effective_trust INTEGER NOT NULL CHECK (effective_trust BETWEEN 1 AND 3),
  mode TEXT NOT NULL CHECK (mode IN ('live', 'backfill')),
  batch_id TEXT NOT NULL,
  conversation_id TEXT,
  timestamp_known INTEGER NOT NULL CHECK (timestamp_known IN (0, 1)),
  captured_at INTEGER NOT NULL
) WITHOUT ROWID;

CREATE INDEX idea_autonomous_recent ON idea_autonomous_evidence (captured_at DESC, evidence_id DESC);
CREATE INDEX idea_autonomous_account_recent ON idea_autonomous_evidence (account_id, mode, captured_at);

-- Only a normalized content digest survives deletion. It blocks automatic re-creation
-- when a connector retries with a different event identifier or credential.
CREATE TABLE idea_autonomous_tombstones (fingerprint TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;

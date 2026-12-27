-- Owner-private archive. Connector sharing is a separate projection.
CREATE TABLE ideas (
  id TEXT PRIMARY KEY NOT NULL,
  anchor_evidence_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  constraint_text TEXT,
  revisit TEXT,
  status TEXT NOT NULL DEFAULT 'unknown' CHECK (status IN ('unknown', 'exploratory', 'active', 'deferred', 'abandoned', 'rejected')),
  suppressed INTEGER NOT NULL DEFAULT 0 CHECK (suppressed IN (0, 1)),
  attribution TEXT NOT NULL CHECK (attribution IN ('user', 'assistant', 'collaborative', 'endorsed', 'acknowledged', 'unknown')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  history_revision INTEGER NOT NULL DEFAULT 0,
  fingerprint TEXT NOT NULL,
  search_text TEXT NOT NULL,
  revisit_text TEXT NOT NULL
);
CREATE INDEX ideas_history ON ideas (created_at DESC, id);

-- Deliberate splits can share a fingerprint within this archive.
-- Automatic capture uses a fingerprint only when it identifies exactly one record.
CREATE TABLE idea_identities (
  fingerprint TEXT NOT NULL,
  idea_id TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  PRIMARY KEY (fingerprint, idea_id)
) WITHOUT ROWID;
CREATE INDEX idea_identities_by_idea ON idea_identities (idea_id);

CREATE TABLE idea_evidence (
  id TEXT PRIMARY KEY NOT NULL,
  idea_id TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  original_idea_id TEXT NOT NULL,
  source TEXT,
  event TEXT,
  event_hash TEXT UNIQUE,
  episode TEXT,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  constraint_text TEXT,
  revisit TEXT,
  attribution TEXT NOT NULL CHECK (attribution IN ('user', 'assistant', 'collaborative', 'endorsed', 'acknowledged', 'unknown')),
  at INTEGER NOT NULL,
  captured_at INTEGER NOT NULL,
  fingerprint TEXT NOT NULL,
  search_text TEXT NOT NULL,
  revisit_text TEXT NOT NULL
);
CREATE INDEX idea_evidence_by_idea ON idea_evidence (idea_id, at, id);
CREATE INDEX idea_evidence_user_episode ON idea_evidence (idea_id, episode, at) WHERE attribution IN ('user', 'endorsed');

-- Prior owner state stays inspectable after edits and deliberate link changes.
CREATE TABLE idea_edits (
  id INTEGER PRIMARY KEY,
  idea_id TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  original_idea_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('edit', 'merge', 'split')),
  at INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  constraint_text TEXT,
  revisit TEXT,
  status TEXT NOT NULL,
  suppressed INTEGER NOT NULL CHECK (suppressed IN (0, 1))
);
CREATE INDEX idea_edits_by_idea ON idea_edits (idea_id, id);

-- A deletion preserves only digests of known source-event identifiers.
CREATE TABLE idea_tombstones (event_hash TEXT PRIMARY KEY NOT NULL) WITHOUT ROWID;

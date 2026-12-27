-- Connector access is opt-in for one OAuth grant at a time. No archive content is readable over MCP.
CREATE TABLE idea_grant_access (
  gid TEXT PRIMARY KEY REFERENCES grants(gid) ON DELETE CASCADE,
  capture INTEGER NOT NULL CHECK (capture IN (0, 1)),
  search INTEGER NOT NULL CHECK (search IN (0, 1)),
  CHECK (capture = 1 OR search = 1)
);

-- Bounded, unverified submissions. The owner can delete a row without reopening its retry key.
CREATE TABLE idea_suggestions (
  id TEXT PRIMARY KEY,
  gid TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  summary TEXT NOT NULL CHECK (length(summary) <= 2400),
  created_at INTEGER NOT NULL
);
CREATE INDEX idea_suggestions_recent ON idea_suggestions (created_at DESC, id DESC);
CREATE INDEX idea_suggestions_grant ON idea_suggestions (gid);

CREATE TABLE idea_suggestion_retries (
  gid TEXT NOT NULL,
  digest TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (gid, digest)
);
CREATE INDEX idea_suggestion_retries_recent ON idea_suggestion_retries (gid, created_at);

-- The owner writes a separate card per credential. search_text derives only from that card.
CREATE TABLE idea_share_cards (
  idea_id TEXT NOT NULL REFERENCES ideas(id) ON DELETE CASCADE,
  gid TEXT NOT NULL REFERENCES idea_grant_access(gid) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 160),
  summary TEXT NOT NULL CHECK (length(summary) <= 2400),
  search_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (idea_id, gid)
);
CREATE INDEX idea_share_cards_grant ON idea_share_cards (gid, created_at DESC, idea_id);

CREATE TRIGGER idea_shares_invalidate AFTER UPDATE OF title, summary, constraint_text, revisit, status, suppressed, history_revision ON ideas
WHEN OLD.title IS NOT NEW.title OR OLD.summary IS NOT NEW.summary OR OLD.constraint_text IS NOT NEW.constraint_text
  OR OLD.revisit IS NOT NEW.revisit OR OLD.status IS NOT NEW.status OR OLD.suppressed IS NOT NEW.suppressed
  OR OLD.history_revision IS NOT NEW.history_revision
BEGIN
  DELETE FROM idea_share_cards WHERE idea_id = NEW.id;
END;

CREATE TRIGGER idea_shares_search_revoked AFTER UPDATE OF search ON idea_grant_access
WHEN NEW.search = 0
BEGIN
  DELETE FROM idea_share_cards WHERE gid = NEW.gid;
END;

CREATE TRIGGER idea_access_grant_revoked AFTER UPDATE OF revoked_at, legacy, cap ON grants
WHEN NEW.revoked_at IS NOT NULL OR NEW.legacy <> 0 OR NEW.cap IS NOT NULL
BEGIN
  DELETE FROM idea_grant_access WHERE gid = NEW.gid;
END;

CREATE TRIGGER idea_access_account_revoked AFTER UPDATE OF trust, status ON accounts
WHEN NEW.trust <> 3 OR NEW.status <> 'active'
BEGIN
  DELETE FROM idea_grant_access WHERE gid IN (SELECT gid FROM grants WHERE account_id = NEW.id);
END;

CREATE TRIGGER idea_access_main_retired AFTER UPDATE OF status ON agents
WHEN NEW.name = 'main' AND NEW.status <> 'active'
BEGIN
  DELETE FROM idea_grant_access WHERE gid IN (SELECT gid FROM grants WHERE account_id = NEW.account_id);
END;

-- Independent connector opt-ins. Existing Idea permissions and share cards stay in place.
CREATE TABLE idea_autonomous_access (
  gid TEXT PRIMARY KEY REFERENCES grants(gid) ON DELETE CASCADE,
  capture INTEGER NOT NULL CHECK (capture IN (0, 1)),
  history INTEGER NOT NULL CHECK (history IN (0, 1)),
  CHECK (capture = 1 OR history = 1)
);

CREATE TRIGGER idea_autonomous_grant_revoked AFTER UPDATE OF revoked_at, legacy, cap ON grants
WHEN NEW.revoked_at IS NOT NULL OR NEW.legacy <> 0 OR NEW.cap IS NOT NULL
BEGIN
  DELETE FROM idea_autonomous_access WHERE gid = NEW.gid;
END;

CREATE TRIGGER idea_autonomous_account_revoked AFTER UPDATE OF trust, status ON accounts
WHEN NEW.trust < 2 OR NEW.status <> 'active'
BEGIN
  DELETE FROM idea_autonomous_access WHERE gid IN (SELECT gid FROM grants WHERE account_id = NEW.id);
END;

CREATE TRIGGER idea_autonomous_main_retired AFTER UPDATE OF status ON agents
WHEN NEW.name = 'main' AND NEW.status <> 'active'
BEGIN
  DELETE FROM idea_autonomous_access WHERE gid IN (SELECT gid FROM grants WHERE account_id = NEW.account_id);
END;

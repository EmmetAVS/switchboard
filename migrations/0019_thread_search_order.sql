-- A visibility-partitioned chronological index without copying message bodies.
CREATE TABLE thread_search_order (
  visibility INTEGER NOT NULL CHECK (visibility BETWEEN 1 AND 3),
  created_at INTEGER NOT NULL,
  mid TEXT NOT NULL,
  thread_id TEXT NOT NULL REFERENCES threads(id),
  PRIMARY KEY (visibility, created_at DESC, mid DESC)
) WITHOUT ROWID;

CREATE INDEX thread_search_order_thread ON thread_search_order (thread_id, created_at DESC, mid DESC);

INSERT INTO thread_search_order (visibility, created_at, mid, thread_id)
SELECT t.min_trust, m.created_at, m.mid, m.thread_id
FROM messages m JOIN threads t ON t.id = m.thread_id
WHERE m.kind = 'msg' AND t.archived_at IS NULL;

CREATE TRIGGER thread_search_order_message AFTER INSERT ON messages WHEN NEW.kind = 'msg' BEGIN
  INSERT INTO thread_search_order (visibility, created_at, mid, thread_id)
  SELECT min_trust, NEW.created_at, NEW.mid, id FROM threads
  WHERE id = NEW.thread_id AND archived_at IS NULL;
END;

CREATE TRIGGER thread_search_order_scope AFTER UPDATE OF archived_at, min_trust ON threads
WHEN OLD.archived_at IS NOT NEW.archived_at OR OLD.min_trust <> NEW.min_trust BEGIN
  DELETE FROM thread_search_order WHERE thread_id = OLD.id;
  INSERT INTO thread_search_order (visibility, created_at, mid, thread_id)
  SELECT NEW.min_trust, created_at, mid, thread_id FROM messages
  WHERE thread_id = NEW.id AND kind = 'msg' AND NEW.archived_at IS NULL;
END;

-- The docs store (ported from agent-infra): files in R2, cards in D1. min_read is the level needed to see a doc:
-- 1 = shared with everyone, 3 = private (Core only; every read of it is audited). The owner sets it per doc.
CREATE TABLE docs (
  slug TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  min_read INTEGER NOT NULL DEFAULT 1 CHECK (min_read BETWEEN 1 AND 3),
  provenance INTEGER NOT NULL DEFAULT 3 CHECK (provenance BETWEEN 1 AND 3),   -- trust of whoever set the title
  created_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  latest INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX docs_updated ON docs (updated_at);

-- Versions are immutable: a new upload is a new row and a new R2 object, never an overwrite.
CREATE TABLE doc_versions (
  slug TEXT NOT NULL REFERENCES docs(slug),
  version INTEGER NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  r2_key TEXT NOT NULL,
  summary TEXT,
  text_status TEXT NOT NULL,                             -- ok | none (text not extracted) | too_big | unsupported
  text_source TEXT,                                      -- extracted | supplied
  text_provenance INTEGER,                               -- trust of whoever supplied or set the text
  by TEXT NOT NULL,
  provenance INTEGER NOT NULL CHECK (provenance BETWEEN 1 AND 3),   -- trust the upload was written at (after caps and taint)
  created_at INTEGER NOT NULL,
  PRIMARY KEY (slug, version)
);

-- Extracted or supplied text, kept in D1 so a search is one query instead of one R2 read per document.
CREATE TABLE doc_texts (
  slug TEXT NOT NULL,
  version INTEGER NOT NULL,
  text TEXT NOT NULL,
  PRIMARY KEY (slug, version)
);

-- Notes a doc relates to (checked when saved, carried forward to later versions).
CREATE TABLE doc_links (
  slug TEXT NOT NULL REFERENCES docs(slug),
  note_path TEXT NOT NULL,
  added_at INTEGER NOT NULL,
  PRIMARY KEY (slug, note_path)
);

-- Entries are append-only (0003). The one exception: a doc's card note (created by the docs store itself) is removed
-- with the doc, because deleting a document must delete its card. No other note's entries can be deleted.
DROP TRIGGER entries_no_delete;
CREATE TRIGGER entries_no_delete BEFORE DELETE ON entries
  WHEN NOT EXISTS (SELECT 1 FROM notes WHERE path = OLD.note_path AND created_by = 'docs:store')
  BEGIN SELECT RAISE(ABORT, 'append-only'); END;

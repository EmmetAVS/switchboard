-- The notes graph (UI: a Graph page with a time slider). Edges are recorded when a note's text is written, so drawing
-- the graph is two cheap queries and never a parse of every entry. A link is kept for good: entries are append-only,
-- so an edge never disappears; it only has a first time.
CREATE TABLE note_links (
  from_path TEXT NOT NULL,
  to_name TEXT NOT NULL,                                 -- the target's file name: lowercase, no folder, no .md
  first_at INTEGER NOT NULL,
  PRIMARY KEY (from_path, to_name)
) WITHOUT ROWID;
CREATE INDEX note_links_at ON note_links (first_at);
-- The history slider pages through entries newest first.
CREATE INDEX entries_at ON entries (created_at, id);

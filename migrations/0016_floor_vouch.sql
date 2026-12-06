-- D-27. The sessionless floor is computed per call from these partial indexes over rows below Core (src/core/floor.ts):
-- SQLite maintains them with every write, so there is no stored floor that could drift.
CREATE INDEX threads_low ON threads (provenance) WHERE provenance < 3;
CREATE INDEX messages_low ON messages (provenance) WHERE provenance < 3;
CREATE INDEX notes_description_low ON notes (description_provenance) WHERE description_provenance < 3;
CREATE INDEX notes_state_low ON notes (state_provenance) WHERE state_provenance < 3;
CREATE INDEX entries_low ON entries (provenance) WHERE provenance < 3;
CREATE INDEX docs_low ON docs (provenance) WHERE provenance < 3;
CREATE INDEX doc_versions_low ON doc_versions (provenance) WHERE provenance < 3;
CREATE INDEX doc_versions_text_low ON doc_versions (text_provenance) WHERE text_provenance < 3;

-- The wake approval whose owner read this exact message before it was written, and so vouched for its stamp.
ALTER TABLE messages ADD COLUMN vouched_by TEXT;

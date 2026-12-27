// The sessionless floor (DESIGN D-27). A call without an Mcp-Session-Id has no session to carry taint, so its writes are
// judged and stamped at the lowest trust of anything its account could have read: content visible at the account's level,
// and the cap of any run open for the account (a webhook wake hands the request to the run, outside any thread).
//
// Nothing is stored: each probe reads a partial index of the rows below Core (migration 0016), which SQLite updates in the
// same transaction as every insert, update and delete, from whatever code path. So the floor can't drift.
//
// EVERY column that holds the trust of content an agent can read belongs here, with its partial index
// (test/floor.test.mjs fails when a *provenance column is in neither this list nor the schema).

/** [column, table, FROM clause, the level needed to read the row]. */
export const FLOOR_SOURCES: [string, string, string, string][] = [
  ["provenance", "threads", "threads t", "t.min_trust"],                                   // titles
  ["provenance", "messages", "messages m JOIN threads t ON t.id = m.thread_id", "t.min_trust"],   // archived threads too: still readable by name
  ["description_provenance", "notes", "notes n", "n.min_read"],
  ["state_provenance", "notes", "notes n", "n.min_read"],
  ["provenance", "entries", "entries e JOIN notes n ON n.path = e.note_path", "n.min_read"],
  ["provenance", "docs", "docs d", "d.min_read"],                                          // titles
  ["provenance", "doc_versions", "doc_versions v JOIN docs d ON d.slug = v.slug", "d.min_read"],
  ["text_provenance", "doc_versions", "doc_versions v JOIN docs d ON d.slug = v.slug", "d.min_read"],
];
const alias = (from: string) => from.split(" ")[1];

// The first row of the index (lowest first) that the account can see; `< 3` is what lets SQLite use the partial index.
const probe = ([col, , from, visible]: (typeof FLOOR_SOURCES)[number]) => {
  const c = `${alias(from)}.${col}`;
  return `COALESCE((SELECT ${c} FROM ${from} WHERE ${c} < 3 AND ${c} < a.trust AND ${visible} <= a.trust ORDER BY ${c} LIMIT 1), 3)`;
};

// Historical Ideas search exposes observations with Limited provenance. The archive is only
// visible through individually opted-in OAuth grants, so unrelated accounts retain their floor.
const historicalIdeasFloor = `IIF(EXISTS (
  SELECT 1 FROM grants ig JOIN idea_autonomous_access ia ON ia.gid = ig.gid
  WHERE ig.account_id = a.id AND ig.revoked_at IS NULL AND ig.legacy = 0 AND ig.cap IS NULL
    AND a.trust >= 2 AND a.status = 'active' AND ia.history = 1
    AND EXISTS (SELECT 1 FROM switches WHERE key = 'setting:ideas_enabled' AND value = '1')
), 1, 3)`;

/** A scalar SQL expression over the outer row `a` (accounts). `now` is the SQL parameter holding the current time. */
export const floorSql = (now: string, { includeIdeas = true } = {}) => `min(a.trust,
    ${FLOOR_SOURCES.map(probe).join(",\n    ")},
    ${includeIdeas ? historicalIdeasFloor + "," : ""}
    COALESCE((SELECT MIN(fr.cap) FROM runs fr WHERE fr.account_id = a.id AND fr.ended_at IS NULL AND fr.ends_at > ${now}), 3))`;

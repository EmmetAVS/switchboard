import { UserError } from "./ids";
import { minLevel, type Level } from "../policy/levels";
import type { Sql } from "../storage/sql";

const MESSAGE_BUDGET = 1200;
const BODY_CHARACTERS = 8192;
const RESULT_LIMIT = 12;

type Cursor = { created_at: number; mid: string };
type SearchHit = Cursor & { thread: string; seq: number; provenance: Level };

function parseCursor(value: unknown): Cursor | null {
  if (value === undefined) return null;
  const cursor = value as Partial<Cursor> | null;
  if (!cursor || !Number.isSafeInteger(cursor.created_at) || typeof cursor.mid !== "string"
    || cursor.mid.length < 1 || cursor.mid.length > 128 || /[\u0000-\u001f]/.test(cursor.mid)) {
    throw new UserError("before needs a message timestamp and id from search coverage");
  }
  return { created_at: cursor.created_at!, mid: cursor.mid };
}

export async function searchThreadMessages(db: Sql, effective: Level, input: {
  query: string; thread?: string; limit?: number; before?: unknown;
}) {
  const query = input.query.trim();
  if (query.length < 2 || query.length > 120 || query.includes("\0")) throw new UserError("search needs 2 to 120 characters");
  const before = parseCursor(input.before), thread = input.thread?.trim() ?? null;
  const limit = Math.min(RESULT_LIMIT, Math.max(1, Math.floor(input.limit ?? 8)));
  // A requested cursor has a separate range shape so SQLite can seek from it.
  const range = before ? "(created_at, mid) < (?3, ?4)" : "?3 IS NULL";
  const byTime = "ORDER BY created_at DESC, mid DESC";
  const window = (scope: string) => `SELECT created_at, mid, thread_id FROM thread_search_order
    WHERE ${scope} AND ${range} ${byTime} LIMIT ${MESSAGE_BUDGET + 1}`;
  // Merge only authorized visibility buckets. Hidden messages cannot consume the candidate budget.
  const candidates = thread
    ? window(`thread_id = (
      SELECT id FROM threads WHERE archived_at IS NULL AND min_trust <= ?1 AND (slug = ?2 OR id = ?2 OR short_id = ?2)
      ORDER BY CASE WHEN slug = ?2 THEN 0 WHEN id = ?2 THEN 1 ELSE 2 END LIMIT 1
    ) AND visibility <= ?1`)
    : `SELECT * FROM (${[1, 2, 3].slice(0, effective).map((level) => `SELECT * FROM (${window(`visibility = ${level}`)})`).join(" UNION ALL ")})
       ${byTime} LIMIT ${MESSAGE_BUDGET + 1}`;

  const row = await db.first<{
    examined: number; more: number; through: string | null; hits: string; core_only: number | null;
  }>(`
    WITH candidate AS MATERIALIZED (${candidates}),
    page AS MATERIALIZED (
      SELECT k.created_at, k.mid, t.slug AS thread, m.seq, t.min_trust,
        min(t.provenance, m.provenance) AS provenance,
        instr(lower(substr(m.body, 1, ${BODY_CHARACTERS})), lower(?5)) > 0 AS matched
      FROM candidate k JOIN messages m ON m.mid = k.mid AND m.thread_id = k.thread_id
      JOIN threads t ON t.id = k.thread_id
      WHERE t.archived_at IS NULL AND t.min_trust <= ?1 AND m.kind = 'msg'
      ORDER BY k.created_at DESC, k.mid DESC LIMIT ${MESSAGE_BUDGET}
    )
    SELECT count(*) AS examined, max(min_trust = 3) AS core_only,
      (SELECT count(*) > ${MESSAGE_BUDGET} FROM candidate) AS more,
      (SELECT json_object('created_at', created_at, 'mid', mid) FROM page ORDER BY created_at, mid LIMIT 1) AS through,
      (SELECT json_group_array(json_object('thread', thread, 'seq', seq, 'created_at', created_at, 'mid', mid, 'provenance', provenance))
       FROM (SELECT * FROM page WHERE matched ${byTime} LIMIT ?6)) AS hits
    FROM page`, effective, thread, before?.created_at ?? null, before?.mid ?? null, query, limit + 1);

  if (!row) throw new Error("search coverage query returned no result");
  const hits = JSON.parse(row.hits) as SearchHit[];
  const through = row.through ? JSON.parse(row.through) as Cursor : null;
  const truncated = hits.length > limit;
  const cursor = truncated ? hits[limit - 1] : row.more ? through : null;
  return {
    matches: hits.slice(0, limit).map(({ thread, seq }) => ({ thread, seq })),
    coverage: {
      examined: row.examined, through, matches_truncated: truncated,
      next_before: cursor ? { created_at: cursor.created_at, mid: cursor.mid } : null,
      body_characters: BODY_CHARACTERS, excludes: ["archived", "summaries", "system"],
    },
    // The extra hit contributes the truncation bit. Coverage and nonmatches do not lower search provenance.
    min_provenance: minLevel(...hits.map((hit) => hit.provenance)),
    core_only: !!row.core_only,
  };
}

import type { Sql, Stmt } from "../storage/sql";
import { randomId, UserError } from "./ids";
import type { AutonomousIdeaProvenance } from "./ideas-autonomous";
import { digestIdeaParts as digest, ideaFingerprint as fingerprintOf, identityForCapture, newIdeaEvent as newEvent } from "./idea-identity";
import { archiveRef, captureInput, patchInput, type IdeaAttribution, type IdeaCapture, type IdeaPatch, type IdeaStatus } from "./ideas-input";
import { ideaSearchText, ideaSummary, ideaSummaryColumns, type IdeaSummaryRow } from "./ideas-search";

export { searchIdeas } from "./ideas-search";
export type { IdeaAttribution, IdeaCapture, IdeaIntent, IdeaPatch, IdeaSearch, IdeaStatus } from "./ideas-input";

const missing = () => new UserError("Idea not found", "not_found");

interface CaptureOptions { suggestionId?: string; requireEnabled?: boolean }

/** Everything from the uniqueness decision to inserting evidence happens in one SQLite/D1 batch. */
export async function captureIdea(db: Sql, input: IdeaCapture, clock = Date.now, options: CaptureOptions = {}) {
  const now = clock();
  const item = captureInput(input, now);
  const [fingerprint, eventHash] = await Promise.all([
    fingerprintOf(item.title, item.summary),
    item.source === null || item.event === null ? null : digest([item.source, item.event]),
  ]);

  const newId = randomId();
  const evidenceId = randomId();
  const searchText = ideaSearchText(item.title, item.summary);
  const suggestionId = options.suggestionId === undefined ? null : archiveRef(options.suggestionId, "suggestion id");
  const guard = {
    sql: suggestionId === null ? "1" : "EXISTS (SELECT 1 FROM idea_suggestions WHERE id = ?)",
    params: suggestionId === null ? [] : [suggestionId],
  };
  const enabled = options.requireEnabled ? "EXISTS (SELECT 1 FROM switches WHERE key = 'setting:ideas_enabled' AND value = '1')" : "1";
  const revisitText = ideaSearchText(item.constraint, item.revisit);
  const writes: Stmt[] = [
    { sql: `SELECT ${guard.sql} AS suggestion_exists, ${enabled} AS enabled`, params: guard.params },
    {
      sql: `INSERT INTO ideas (id, anchor_evidence_id, title, summary, constraint_text, revisit, attribution,
          created_at, updated_at, fingerprint, search_text, revisit_text)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE ? IS NULL AND NOT EXISTS (SELECT 1 FROM idea_identities WHERE fingerprint = ?) AND ${newEvent} AND ${guard.sql} AND ${enabled}`,
      params: [newId, evidenceId, item.title, item.summary, item.constraint, item.revisit, item.attribution, item.at, now, fingerprint, searchText,
        revisitText, item.idea_id, fingerprint, eventHash, eventHash, ...guard.params],
    },
    {
      sql: `INSERT INTO idea_identities (fingerprint, idea_id) SELECT ?, id FROM ideas WHERE id = ?`,
      params: [fingerprint, newId],
    },
    {
      sql: `INSERT INTO idea_evidence (id, idea_id, original_idea_id, source, event, event_hash, episode, title, summary,
          constraint_text, revisit, attribution, at, captured_at, fingerprint, search_text, revisit_text)
        SELECT ?, i.id, i.id, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM ideas i
        WHERE i.id = COALESCE(?, ${identityForCapture}) AND ${newEvent} AND ${guard.sql} AND ${enabled} RETURNING idea_id`,
      params: [evidenceId, item.source, item.event, eventHash, item.episode, item.title, item.summary, item.constraint, item.revisit,
        item.attribution, item.at, now, fingerprint, searchText, revisitText, item.idea_id, fingerprint, eventHash, eventHash, ...guard.params],
    },
    {
      sql: `INSERT INTO idea_identities (fingerprint, idea_id) SELECT fingerprint, idea_id FROM idea_evidence WHERE id = ?
        ON CONFLICT(fingerprint, idea_id) DO NOTHING`,
      params: [evidenceId],
    },
    {
      sql: `SELECT (SELECT idea_id FROM idea_evidence WHERE event_hash = ?) AS idea_id,
        EXISTS (SELECT 1 FROM idea_tombstones WHERE event_hash = ?) AS tombstoned`,
      params: [eventHash, eventHash],
    },
  ];
  if (suggestionId !== null) {
    writes.push({ sql: "DELETE FROM idea_suggestions WHERE id = ? AND EXISTS (SELECT 1 FROM idea_evidence WHERE id = ?)", params: [suggestionId, evidenceId] });
  }

  const [[allowed], , , [added], , [replay]] = await db.batch(writes);
  if (!allowed.suggestion_exists) throw new UserError("Suggestion not found", "not_found");
  if (!allowed.enabled) throw new UserError("Idea capture is paused", "conflict");
  if (added) return { id: added.idea_id as string, duplicate: false };
  if (suggestionId !== null && (replay.tombstoned || replay.idea_id)) throw new UserError("The suggestion's archive event was already used", "conflict");
  if (replay.tombstoned || replay.idea_id) return { id: replay.idea_id as string | null, duplicate: true };
  if (item.idea_id !== null) throw missing();
  throw new UserError("More than one idea has this wording. Choose which idea to link.", "conflict");
}

export interface IdeaEvidence {
  id: string;
  anchor: boolean;
  original_idea_id: string;
  title: string;
  summary: string;
  source: string | null;
  event: string | null;
  episode: string | null;
  at: number | null;
  attribution: IdeaAttribution;
  constraint: string | null;
  revisit: string | null;
  captured_at: number;
  autonomous: AutonomousIdeaProvenance | null;
}

interface IdeaEvidenceRow extends Omit<IdeaEvidence, "anchor" | "autonomous"> {
  anchor: number;
  gid: AutonomousIdeaProvenance["gid"] | null;
  agent_id: AutonomousIdeaProvenance["agent_id"] | null;
  effective_trust: AutonomousIdeaProvenance["effective_trust"] | null;
  mode: AutonomousIdeaProvenance["mode"] | null;
  batch_id: AutonomousIdeaProvenance["batch_id"] | null;
  conversation_id: AutonomousIdeaProvenance["conversation_id"];
}

interface IdeaEditRow {
  id: number;
  original_idea_id: string;
  kind: "edit" | "merge" | "split";
  at: number;
  title: string;
  summary: string;
  status: IdeaStatus;
  suppressed: number;
  constraint: string | null;
  revisit: string | null;
}

export async function getIdea(db: Sql, id: string) {
  id = archiveRef(id, "idea id");
  const [[row], evidence, edits] = await db.batch([
    { sql: `SELECT ${ideaSummaryColumns} FROM ideas i WHERE i.id = ?`, params: [id] },
    {
      sql: `SELECT e.id, e.id = i.anchor_evidence_id AS anchor, e.original_idea_id, e.title, e.summary,
          e.source, e.event, e.episode, CASE WHEN IFNULL(ax.timestamp_known, 1) = 1 THEN e.at END AS at, e.attribution,
          e.constraint_text AS "constraint", e.revisit, e.captured_at, ax.gid, ax.agent_id, ax.effective_trust, ax.mode,
          ax.batch_id, ax.conversation_id
        FROM idea_evidence e JOIN ideas i ON i.id = e.idea_id LEFT JOIN idea_autonomous_evidence ax ON ax.evidence_id = e.id
        WHERE e.idea_id = ? ORDER BY e.at, e.id`,
      params: [id],
    },
    {
      sql: `SELECT id, original_idea_id, kind, at, title, summary, status, suppressed, constraint_text AS "constraint", revisit
        FROM idea_edits WHERE idea_id = ? ORDER BY id`,
      params: [id],
    },
  ]);
  return row ? {
    ...ideaSummary(row as unknown as IdeaSummaryRow),
    evidence: (evidence as unknown as IdeaEvidenceRow[])
      .map(({ anchor, gid, agent_id, effective_trust, mode, batch_id, conversation_id, ...entry }) => ({
        ...entry, anchor: anchor === 1,
        autonomous: gid !== null && agent_id !== null && effective_trust !== null && mode !== null && batch_id !== null
          ? { gid, agent_id, effective_trust, mode, batch_id, conversation_id }
          : null,
      })),
    edits: (edits as unknown as IdeaEditRow[]).map(({ suppressed, ...edit }) => ({ ...edit, suppressed: suppressed === 1 })),
  } : null;
}

const savePriorState = `INSERT INTO idea_edits (idea_id, original_idea_id, kind, at, title, summary, constraint_text, revisit, status, suppressed)
  SELECT ?, id, ?, ?, title, summary, constraint_text, revisit, status, suppressed FROM ideas`;

interface EditableIdea {
  title: string;
  summary: string;
  constraint_text: string | null;
  revisit: string | null;
  status: IdeaStatus;
  suppressed: number;
  history_revision: number;
}

export async function editIdea(db: Sql, id: string, input: IdeaPatch, clock = Date.now) {
  id = archiveRef(id, "idea id");
  const patch = patchInput(input);
  for (let attempts = 0; attempts < 4; attempts++) {
    const before = await db.first<EditableIdea>("SELECT title, summary, constraint_text, revisit, status, suppressed, history_revision FROM ideas WHERE id = ?", id);
    if (!before) throw missing();
    const title = patch.title ?? before.title;
    const summary = patch.summary ?? before.summary;
    const constraint = patch.constraint === undefined ? before.constraint_text : patch.constraint;
    const revisit = patch.revisit === undefined ? before.revisit : patch.revisit;
    const status = patch.status ?? before.status;
    const suppressed = patch.suppressed ?? before.suppressed;
    if (title === before.title && summary === before.summary && constraint === before.constraint_text &&
      revisit === before.revisit && status === before.status && suppressed === before.suppressed) return { id };

    const fingerprint = await fingerprintOf(title, summary);
    const version = [id, before.history_revision];
    const now = clock();
    const [, , changed] = await db.batch([
      { sql: `${savePriorState} WHERE id = ? AND history_revision = ?`, params: [id, "edit", now, ...version] },
      {
        sql: `INSERT INTO idea_identities (fingerprint, idea_id) SELECT ?, id FROM ideas WHERE id = ? AND history_revision = ?
          ON CONFLICT(fingerprint, idea_id) DO NOTHING`,
        params: [fingerprint, ...version],
      },
      {
        sql: `UPDATE ideas SET title = ?, summary = ?, constraint_text = ?, revisit = ?, status = ?, suppressed = ?, updated_at = ?,
          fingerprint = ?, search_text = ?, revisit_text = ?, history_revision = history_revision + 1
          WHERE id = ? AND history_revision = ? RETURNING id`,
        params: [title, summary, constraint, revisit, status, suppressed, now, fingerprint, ideaSearchText(title, summary),
          ideaSearchText(constraint, revisit), ...version],
      },
    ]);
    if (changed.length) return { id };
  }
  throw new UserError("The idea changed during editing. Try again.", "conflict");
}

export async function deleteIdea(db: Sql, id: string, _clock = Date.now) {
  id = archiveRef(id, "idea id");
  const [, , deleted] = await db.batch([
    {
      sql: `INSERT INTO idea_autonomous_tombstones (fingerprint) SELECT fingerprint FROM idea_identities WHERE idea_id = ?
        ON CONFLICT(fingerprint) DO NOTHING`,
      params: [id],
    },
    {
      sql: `INSERT INTO idea_tombstones (event_hash) SELECT event_hash FROM idea_evidence WHERE idea_id = ? AND event_hash IS NOT NULL
        ON CONFLICT(event_hash) DO NOTHING`,
      params: [id],
    },
    { sql: "DELETE FROM ideas WHERE id = ? RETURNING id", params: [id] },
  ]);
  return { deleted: deleted.length > 0 };
}

export async function mergeIdeas(db: Sql, targetId: string, otherId: string, clock = Date.now) {
  targetId = archiveRef(targetId, "target idea id");
  otherId = archiveRef(otherId, "other idea id");
  if (targetId === otherId) throw new UserError("Choose two different ideas");
  const now = clock();
  const targetExists = "EXISTS (SELECT 1 FROM ideas WHERE id = ?)";
  const controls = `WITH controls AS (
    SELECT t.id,
      CASE WHEN 'rejected' IN (t.status, s.status) THEN 'rejected'
           WHEN 'abandoned' IN (t.status, s.status) THEN 'abandoned'
           WHEN 'deferred' IN (t.status, s.status) THEN 'deferred'
           ELSE t.status END AS status,
      t.suppressed OR s.suppressed AS suppressed
    FROM ideas t CROSS JOIN ideas s WHERE t.id = ? AND s.id = ?
  )`;
  const [, updated] = await db.batch([
    {
      sql: `${controls} ${savePriorState}
        WHERE EXISTS (SELECT 1 FROM controls c WHERE c.id = ideas.id AND (c.status != ideas.status OR c.suppressed != ideas.suppressed))`,
      params: [targetId, otherId, targetId, "merge", now],
    },
    {
      sql: `${controls} UPDATE ideas SET status = (SELECT status FROM controls), suppressed = (SELECT suppressed FROM controls),
        updated_at = ?, history_revision = history_revision + 1 WHERE id IN (SELECT id FROM controls) RETURNING id`,
      params: [targetId, otherId, now],
    },
    { sql: `${savePriorState} WHERE id = ? AND ${targetExists}`, params: [targetId, "merge", now, otherId, targetId] },
    { sql: `UPDATE idea_evidence SET idea_id = ? WHERE idea_id = ? AND ${targetExists}`, params: [targetId, otherId, targetId] },
    { sql: `UPDATE idea_edits SET idea_id = ? WHERE idea_id = ? AND ${targetExists}`, params: [targetId, otherId, targetId] },
    {
      sql: `INSERT INTO idea_identities (fingerprint, idea_id) SELECT fingerprint, ? FROM idea_identities WHERE idea_id = ? AND ${targetExists}
        ON CONFLICT(fingerprint, idea_id) DO NOTHING`,
      params: [targetId, otherId, targetId],
    },
    { sql: `DELETE FROM ideas WHERE id = ? AND ${targetExists}`, params: [otherId, targetId] },
  ]);
  if (!updated.length) throw missing();
  return { id: targetId };
}

export async function splitIdea(db: Sql, id: string, evidenceId: string, clock = Date.now) {
  id = archiveRef(id, "idea id");
  evidenceId = archiveRef(evidenceId, "evidence id");
  const newId = randomId();
  const now = clock();
  const newIdeaExists = "EXISTS (SELECT 1 FROM ideas WHERE id = ?)";
  const [added] = await db.batch([
    {
      sql: `INSERT INTO ideas (id, anchor_evidence_id, title, summary, constraint_text, revisit, status, suppressed, attribution,
          created_at, updated_at, fingerprint, search_text, revisit_text)
        SELECT ?, e.id, e.title, e.summary, e.constraint_text, e.revisit,
          CASE WHEN i.status IN ('deferred', 'abandoned', 'rejected') THEN i.status ELSE 'unknown' END,
          i.suppressed, e.attribution, e.at, ?, e.fingerprint, e.search_text, e.revisit_text
        FROM idea_evidence e JOIN ideas i ON i.id = e.idea_id WHERE e.id = ? AND i.id = ? AND e.id != i.anchor_evidence_id
          AND EXISTS (SELECT 1 FROM idea_evidence AS remaining WHERE remaining.idea_id = i.id AND remaining.id != e.id) RETURNING id`,
      params: [newId, now, evidenceId, id],
    },
    { sql: `${savePriorState} WHERE id = ? AND ${newIdeaExists}`, params: [id, "split", now, id, newId] },
    { sql: `UPDATE idea_evidence SET idea_id = ? WHERE id = ? AND idea_id = ? AND ${newIdeaExists}`, params: [newId, evidenceId, id, newId] },
    { sql: "INSERT INTO idea_identities (fingerprint, idea_id) SELECT fingerprint, id FROM ideas WHERE id = ?", params: [newId] },
    {
      sql: `DELETE FROM idea_identities WHERE idea_id = ? AND fingerprint = (SELECT fingerprint FROM ideas WHERE id = ?)
        AND NOT EXISTS (SELECT 1 FROM ideas i WHERE i.id = idea_identities.idea_id AND i.fingerprint = idea_identities.fingerprint)
        AND NOT EXISTS (SELECT 1 FROM idea_evidence e WHERE e.idea_id = idea_identities.idea_id AND e.fingerprint = idea_identities.fingerprint)`,
      params: [id, newId],
    },
    {
      sql: `UPDATE ideas SET updated_at = ?, history_revision = history_revision + 1 WHERE id = ? AND ${newIdeaExists}`,
      params: [now, id, newId],
    },
  ]);
  if (!added.length) throw new UserError("Choose another capture from this idea. Its founding evidence stays with it.", "conflict");
  return { id: newId };
}

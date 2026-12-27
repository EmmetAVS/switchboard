import type { Sql, Stmt } from "../storage/sql";
import type { Level } from "../policy/levels";
import { digestIdeaParts, ideaFingerprint, identityForCapture, newIdeaEvent } from "./idea-identity";
import { checkFields, ideaText, oneOf } from "./ideas-input";
import { ideaOwnerEndorsed, ideaSearchText } from "./ideas-search";
import { randomId, UserError } from "./ids";

export const MAX_AUTONOMOUS_IDEAS = 8;
const MAX_BYTES = 32 * 1024;
const DAY = 86_400_000;
const DAILY_LIMIT = { live: 100, backfill: 500 };
const MODES = ["live", "backfill"] as const;
const ORIGINS = ["user", "assistant", "collaborative", "unknown"] as const;
type Mode = typeof MODES[number];
type Origin = typeof ORIGINS[number];

interface CaptureCaller { gid: string; accountId: string; agentId: string }
interface AutoInput {
  title: string;
  summary: string;
  attribution: Origin;
  conversation: string | null;
  event: string | null;
  previousEvent: string | null;
  occurredAt: number | null;
  constraint: string | null;
  revisit: string | null;
}

function opaqueRef(value: unknown, field: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,159}$/.test(value)) {
    throw new UserError(`Invalid ${field}`);
  }
  return value;
}

function observation(value: unknown, mode: Mode, now: number): AutoInput {
  checkFields(value, ["title", "summary", "attribution", "conversation_id", "event_id", "previous_event_id", "at", "constraint", "revisit"]);
  const item = value as Record<string, unknown>;
  const event = opaqueRef(item.event_id, "event ID");
  const previousEvent = opaqueRef(item.previous_event_id, "previous event ID");
  if (previousEvent !== null && (event === null || previousEvent === event)) {
    throw new UserError("A development requires distinct current and previous event IDs");
  }
  const occurredAt = item.at === undefined ? (mode === "live" ? now : null) : item.at;
  if (occurredAt !== null && (typeof occurredAt !== "number" || !Number.isSafeInteger(occurredAt) || occurredAt < 0 || occurredAt > now)) {
    throw new UserError("Invalid idea timestamp");
  }
  return {
    title: ideaText(item.title, "title", 160, true),
    summary: item.summary === undefined ? "" : ideaText(item.summary, "summary", 2400),
    attribution: item.attribution === undefined ? "unknown" : oneOf(item.attribution, ORIGINS, "reported attribution"),
    conversation: opaqueRef(item.conversation_id, "conversation ID"),
    event, previousEvent, occurredAt,
    constraint: item.constraint === undefined ? null : ideaText(item.constraint, "constraint", 600) || null,
    revisit: item.revisit === undefined ? null : ideaText(item.revisit, "revisit condition", 600) || null,
  };
}

function parseBatch(args: unknown, at: number) {
  checkFields(args, ["mode", "ideas"]);
  const fields = args as Record<string, unknown>;
  const mode = fields.mode === undefined ? "live" : oneOf(fields.mode, MODES, "capture mode");
  if (!Array.isArray(fields.ideas) || fields.ideas.length < 1 || fields.ideas.length > MAX_AUTONOMOUS_IDEAS) {
    throw new UserError(`Send between 1 and ${MAX_AUTONOMOUS_IDEAS} ideas`);
  }
  const items = fields.ideas.map((item) => observation(item, mode, at));
  if (new TextEncoder().encode(JSON.stringify(args)).byteLength > MAX_BYTES) throw new UserError("Idea capture batch is too large");
  return { mode, items };
}

const withinBudget = `(SELECT COUNT(*) FROM idea_autonomous_evidence
  WHERE account_id = ? AND mode = ? AND captured_at > ?) < ?`;

async function observationWrites(
  caller: CaptureCaller, item: AutoInput, mode: Mode, at: number, batchId: string, gate: Stmt,
): Promise<Stmt[]> {
  const fingerprint = await ideaFingerprint(item.title, item.summary);
  // A connector can claim source IDs for its own account only. The event digest has a
  // separate namespace from owner/import events, so claims cannot reserve an import key.
  const scope = ["automatic-idea", caller.accountId, item.conversation ?? ""];
  const eventDigest = (event: string) => digestIdeaParts([...scope, "event", event]);
  const [hash, previousHash, episode] = await Promise.all([
    item.event === null
      ? digestIdeaParts([...scope, "content", fingerprint, item.constraint ?? "", item.revisit ?? ""])
      : eventDigest(item.event),
    item.previousEvent === null ? null : eventDigest(item.previousEvent),
    item.conversation === null ? null : digestIdeaParts(["automatic-idea-discussion", caller.accountId, item.conversation]),
  ]);

  const newId = randomId(), evidenceId = randomId();
  const occurredAt = item.occurredAt ?? 0; // The public reads replace the sentinel with null.
  const searchText = ideaSearchText(item.title, item.summary);
  const revisitText = ideaSearchText(item.constraint, item.revisit);
  const params = gate.params ?? [];
  const newObservation = `${newIdeaEvent}
    AND NOT EXISTS (SELECT 1 FROM idea_autonomous_tombstones WHERE fingerprint = ?) AND ${withinBudget}`;
  const guardParams = [hash, hash, fingerprint, caller.accountId, mode, at - DAY, DAILY_LIMIT[mode]];
  return [
    {
      sql: `${gate.sql}
        INSERT INTO ideas (id, anchor_evidence_id, title, summary, constraint_text, revisit, attribution,
          created_at, updated_at, fingerprint, search_text, revisit_text)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM eligible
        WHERE ? IS NULL AND NOT EXISTS (SELECT 1 FROM idea_identities WHERE fingerprint = ?) AND ${newObservation}`,
      params: [...params, newId, evidenceId, item.title, item.summary, item.constraint, item.revisit, item.attribution,
        occurredAt, at, fingerprint, searchText, revisitText, previousHash, fingerprint, ...guardParams],
    },
    {
      sql: `${gate.sql}
        INSERT INTO idea_evidence (id, idea_id, original_idea_id, source, event, event_hash, episode, title, summary,
          constraint_text, revisit, attribution, at, captured_at, fingerprint, search_text, revisit_text)
        SELECT ?, i.id, i.id, 'connector-autonomous', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        FROM ideas i CROSS JOIN eligible
        WHERE i.id = CASE WHEN ? IS NULL THEN COALESCE((SELECT id FROM ideas WHERE id = ?), ${identityForCapture})
          ELSE (SELECT idea_id FROM idea_evidence WHERE event_hash = ?) END
          AND i.suppressed = 0 AND i.status NOT IN ('abandoned', 'rejected') AND ${newObservation}
          AND NOT EXISTS (SELECT 1 FROM idea_identities alias WHERE alias.fingerprint = ? AND alias.idea_id != i.id)
          AND NOT EXISTS (SELECT 1 FROM idea_evidence e WHERE e.idea_id = i.id AND e.fingerprint = ? AND e.episode IS ?
            AND e.constraint_text IS ? AND e.revisit IS ?)`,
      params: [...params, evidenceId, item.event, hash, episode, item.title, item.summary, item.constraint,
        item.revisit, item.attribution, occurredAt, at, fingerprint, searchText, revisitText, previousHash, newId,
        fingerprint, previousHash, ...guardParams, fingerprint, fingerprint, episode, item.constraint, item.revisit],
    },
    {
      sql: `${gate.sql}
        INSERT INTO idea_autonomous_evidence (evidence_id, gid, account_id, agent_id, effective_trust, mode,
          batch_id, conversation_id, timestamp_known, captured_at)
        SELECT e.id, eligible.gid, ?, ?, eligible.effective_trust, ?, ?, ?, ?, ?
        FROM idea_evidence e CROSS JOIN eligible WHERE e.id = ?`,
      params: [...params, caller.accountId, caller.agentId, mode, batchId, item.conversation, Number(item.occurredAt !== null), at, evidenceId],
    },
    {
      sql: `INSERT INTO idea_identities (fingerprint, idea_id) SELECT fingerprint, idea_id FROM idea_evidence WHERE id = ?
        ON CONFLICT(fingerprint, idea_id) DO NOTHING`,
      params: [evidenceId],
    },
  ];
}

/** The supplied access CTE is recomputed inside the batch, including at each write. */
export async function captureAutonomousIdeas(db: Sql, caller: CaptureCaller, args: unknown, at: number, gate: Stmt) {
  const { items, mode } = parseBatch(args, at);
  const batchId = randomId();
  const writes = (await Promise.all(items.map((item) => observationWrites(caller, item, mode, at, batchId, gate)))).flat();
  const [allowed] = await db.batch([
    { sql: `${gate.sql} SELECT 1 FROM eligible`, params: gate.params },
    ...writes,
    {
      sql: `${gate.sql} INSERT INTO audit (at, actor, account_id, action, effective_trust, decision)
        SELECT ?, ?, ?, 'idea_archive', effective_trust, 'allow' FROM eligible`,
      params: [...(gate.params ?? []), at, caller.agentId, caller.accountId],
    },
  ]);
  if (!allowed.length) throw new UserError("Idea tool unavailable for this connection", "denied");
  // A caller without search permission must not learn whether anything already exists.
  return { status: "received" as const };
}

export interface AutonomousIdeaProvenance {
  gid: string;
  agent_id: string;
  effective_trust: Level;
  mode: Mode;
  batch_id: string;
  conversation_id: string | null;
}

interface AutomaticIdeaRow extends AutonomousIdeaProvenance {
  id: string;
  idea_id: string;
  title: string;
  summary: string;
  source: string;
  event: string | null;
  episode: string | null;
  attribution: Origin;
  at: number | null;
  captured_at: number;
  suppressed: number;
  independently_endorsed: number;
}

export async function listAutonomousIdeas(db: Sql, page: { limit?: number; offset?: number } = {}) {
  const limit = Number.isSafeInteger(page.limit) ? Math.max(1, Math.min(50, page.limit!)) : 20;
  const offset = Number.isSafeInteger(page.offset) ? Math.max(0, page.offset!) : 0;
  const rows = await db.all<AutomaticIdeaRow>(`
    SELECT e.id, e.idea_id, e.title, e.summary, e.source, e.event, e.episode, e.attribution, ax.gid, ax.agent_id,
      ax.effective_trust, ax.mode, ax.batch_id, ax.conversation_id, ax.captured_at,
      CASE WHEN ax.timestamp_known = 1 THEN e.at END AS at, i.suppressed,
      ${ideaOwnerEndorsed} AS independently_endorsed
    FROM idea_autonomous_evidence ax JOIN idea_evidence e ON e.id = ax.evidence_id JOIN ideas i ON i.id = e.idea_id
    ORDER BY ax.captured_at DESC, ax.evidence_id DESC LIMIT ? OFFSET ?`, limit, offset);
  return rows.map(({ suppressed, independently_endorsed, ...row }) =>
    ({ ...row, suppressed: suppressed === 1, independently_endorsed: independently_endorsed === 1 }));
}

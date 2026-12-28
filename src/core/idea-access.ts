import type { Sql, Stmt } from "../storage/sql";
import { auditStmt } from "./audit";
import { floorSql } from "./floor";
import { grantFingerprint } from "./grant-fingerprint";
import { now, randomId, UserError } from "./ids";
import { captureIdea } from "./ideas";
import { archiveRef, checkFields, ideaText } from "./ideas-input";
import { ideaSearchText } from "./ideas-search";
import type { Level } from "../policy/levels";

export const IDEA_ENABLED_SQL = "EXISTS (SELECT 1 FROM switches WHERE key = 'setting:ideas_enabled' AND value = '1')";
const FULL_TRUSTED = "g.revoked_at IS NULL AND g.legacy = 0 AND g.cap IS NULL AND a.trust >= 2 AND a.status = 'active' AND ag.status = 'active'";
const FULL_CORE = `${FULL_TRUSTED} AND a.trust = 3`;
const ACTIVE_ACCOUNT_TASK = `SELECT 1 FROM agents worker JOIN tasks t ON t.claimed_by = worker.id
  WHERE worker.account_id = a.id AND t.status = 'claimed' AND t.lease_until > req.at`;
const LIVE_IDEA = "i.suppressed = 0 AND i.status NOT IN ('abandoned', 'rejected')";

export interface IdeaConnector {
  gid: string;
  accountId: string;
  agentId: string;
  sessionId: string | null;
  contextTaint?: Level;
}

interface IdeaAccess { capture: boolean; search: boolean }
interface AutonomousAccess { capture: boolean; history: boolean }
interface ToolAccess extends IdeaAccess { autonomous: boolean; history: boolean }
type AccessRow = Record<keyof ToolAccess, number>;
export type IdeaAction = keyof ToolAccess;

// A session with a raw work binding stays ineligible. Stateless clients may omit the
// session, so open work also blocks the account as a whole. The live check runs inside
// each mutation and search batch, including revocation, session taint and stamp limits.
const GATE = `WITH request(gid, account_id, agent_id, sid, at, context_taint) AS (VALUES (?, ?, ?, ?, ?, ?)),
  available AS (
    SELECT g.gid, a.trust, COALESCE(a.stamp_max, 3) AS stamp_max,
      MIN(COALESCE(s.taint, 3), req.context_taint) AS taint,
      CASE WHEN req.sid IS NULL THEN ${floorSql("req.at")} ELSE 3 END AS floor,
      acl.capture AS suggestion_granted, acl.search AS cards_granted,
      autonomous.capture AS autonomous_granted, autonomous.history AS history_granted
    FROM request req
    JOIN grants g ON g.gid = req.gid AND g.account_id = req.account_id
    JOIN accounts a ON a.id = g.account_id
    JOIN agents ag ON ag.id = req.agent_id AND ag.account_id = a.id AND ag.name = 'main'
    LEFT JOIN idea_grant_access acl ON acl.gid = g.gid
    LEFT JOIN idea_autonomous_access autonomous ON autonomous.gid = g.gid
    LEFT JOIN mcp_sessions s ON s.id = req.sid AND s.gid = g.gid AND s.account_id = a.id
    WHERE ${IDEA_ENABLED_SQL} AND ${FULL_TRUSTED}
      AND (acl.gid IS NOT NULL OR autonomous.gid IS NOT NULL)
      AND (req.sid IS NULL OR (s.id IS NOT NULL AND s.run_id IS NULL AND s.task_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.account_id = a.id AND r.ended_at IS NULL AND r.ends_at > req.at)
      AND NOT EXISTS (${ACTIVE_ACCOUNT_TASK})
  ), connector_access AS (
    SELECT available.gid,
      available.trust = 3 AND taint = 3 AND suggestion_granted = 1 AND floor = 3 AND available.stamp_max = 3 AS capture,
      available.trust = 3 AND taint = 3 AND cards_granted = 1 AS search,
      autonomous_granted = 1 AS autonomous,
      CASE WHEN history_granted = 1 AND taint >= available.trust
        AND (req.sid IS NOT NULL OR ${floorSql("req.at", { includeIdeas: false })} = available.trust)
        THEN 1 ELSE 0 END AS history,
      MIN(available.trust, available.stamp_max, taint, floor) AS effective_trust
    FROM available JOIN request req ON req.gid = available.gid
    JOIN accounts a ON a.id = req.account_id
  )`;
const gateParams = (caller: IdeaConnector, at: number) => [
  caller.gid, caller.accountId, caller.agentId, caller.sessionId, at, caller.contextTaint ?? 3,
];
const ideaDenied = () => new UserError("Idea tool unavailable for this connection", "denied");

export function autonomousCaptureGate(caller: IdeaConnector, at: number): Stmt {
  return {
    sql: `${GATE}, eligible AS (
      SELECT gid, effective_trust FROM connector_access WHERE autonomous = 1
    )`,
    params: gateParams(caller, at),
  };
}

function allowAudit(caller: IdeaConnector, at: number, action: "capture" | "search" | "history"): Stmt {
  const name = action === "capture" ? "idea_capture" : action === "search" ? "idea_search" : "idea_archive_search";
  return {
    sql: `${GATE} INSERT INTO audit (at, actor, account_id, action, effective_trust, decision)
      SELECT req.at, req.agent_id, req.account_id, ?, ?, 'allow'
      FROM connector_access e JOIN request req ON req.gid = e.gid WHERE e.${action} = 1`,
    params: [...gateParams(caller, at), name, action === "history" ? 1 : 3],
  };
}

export async function ideaToolAccess(db: Sql, caller: IdeaConnector, at: number): Promise<ToolAccess> {
  const [[row]] = await db.batch([{ sql: `${GATE} SELECT capture, search, autonomous, history FROM connector_access`, params: gateParams(caller, at) }]);
  return {
    capture: row?.capture === 1,
    search: row?.search === 1,
    autonomous: row?.autonomous === 1,
    history: row?.history === 1,
  };
}

/** Reads flags for the caller's own full grant alongside the same access checks used by MCP. */
export async function ideaConnectorDiagnostics(db: Sql, caller: IdeaConnector, at: number) {
  const [[row]] = await db.batch([{ sql: `${GATE}
    SELECT ${IDEA_ENABLED_SQL} AS enabled, EXISTS (${ACTIVE_ACCOUNT_TASK}) AS active_task,
      acl.capture AS suggestion_granted, acl.search AS cards_granted,
      auto.capture AS autonomous_granted, auto.history AS history_granted,
      access.capture, access.search, access.autonomous, access.history,
      CASE WHEN req.sid IS NULL THEN ${floorSql("req.at", { includeIdeas: false })} END AS history_floor
    FROM request req
    JOIN grants g ON g.gid = req.gid AND g.account_id = req.account_id
    JOIN accounts a ON a.id = g.account_id
    JOIN agents ag ON ag.id = req.agent_id AND ag.account_id = a.id AND ag.name = 'main'
    LEFT JOIN idea_grant_access acl ON acl.gid = g.gid
    LEFT JOIN idea_autonomous_access auto ON auto.gid = g.gid
    LEFT JOIN connector_access access ON access.gid = g.gid
    WHERE ${FULL_TRUSTED}`, params: gateParams(caller, at) }]);
  if (!row) return null;
  return {
    enabled: row.enabled === 1,
    activeTask: row.active_task === 1,
    historyFloor: row.history_floor,
    permissions: {
      capture: row.suggestion_granted === 1,
      search: row.cards_granted === 1,
      autonomous: row.autonomous_granted === 1,
      history: row.history_granted === 1,
    } satisfies ToolAccess,
    eligible: {
      capture: row.capture === 1,
      search: row.search === 1,
      autonomous: row.autonomous === 1,
      history: row.history === 1,
    } satisfies ToolAccess,
  };
}

function boundedText(value: unknown, limit: number, required: boolean): string {
  if (value === undefined && !required) return "";
  return ideaText(value, "idea tool input", limit, required);
}

function inputFields(args: unknown, fields: readonly string[]): Record<string, unknown> {
  checkFields(args, fields);
  return args as Record<string, unknown>;
}

const pointer = (value: unknown) => archiveRef(value, "idea reference");
const cardText = (args: unknown) => {
  const fields = inputFields(args, ["title", "summary"]);
  return { title: boundedText(fields.title, 160, true), summary: boundedText(fields.summary, 2400, false) };
};

const DAILY_SUGGESTIONS = 20;
const PENDING_SUGGESTIONS = 100;
const DAY = 86_400_000;

export async function submitIdeaSuggestion(db: Sql, caller: IdeaConnector, args: unknown, at: number) {
  const fields = inputFields(args, ["title", "summary", "retry_key"]);
  const { title, summary } = cardText({ title: fields.title, summary: fields.summary });
  const key = boundedText(fields.retry_key, 120, fields.retry_key !== undefined);
  const retry = key ? ["client", key] : ["text", title, summary];
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(retry)));
  const digest = Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
  const id = randomId(18);
  const params = gateParams(caller, at);
  const [access] = await db.batch([
    { sql: `${GATE} SELECT capture FROM connector_access WHERE capture = 1`, params },
    { sql: `${GATE}
      INSERT INTO idea_suggestions (id, gid, agent_id, title, summary, created_at)
      SELECT ?, e.gid, req.agent_id, ?, ?, req.at FROM connector_access e JOIN request req ON req.gid = e.gid
      WHERE e.capture = 1
        AND NOT EXISTS (SELECT 1 FROM idea_suggestion_retries r WHERE r.gid = e.gid AND r.digest = ?)
        AND (SELECT COUNT(*) FROM idea_suggestion_retries r WHERE r.gid = e.gid AND r.created_at > req.at - ?) < ?
        AND (SELECT COUNT(*) FROM idea_suggestions s WHERE s.gid = e.gid) < ?`,
      params: [...params, id, title, summary, digest, DAY, DAILY_SUGGESTIONS, PENDING_SUGGESTIONS] },
    { sql: "INSERT INTO idea_suggestion_retries (gid, digest, created_at) SELECT gid, ?, created_at FROM idea_suggestions WHERE id = ?",
      params: [digest, id] },
    allowAudit(caller, at, "capture"),
  ]);
  if (!access.length) throw ideaDenied();
  return { status: "received" };
}

const searchWords = (value: string) => value.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu) ?? [];
const GENERIC_WORDS = new Set(["a", "all", "an", "and", "archive", "for", "idea", "ideas", "it", "my", "of", "or", "show", "the", "to"]);

export async function searchIdeaCards(db: Sql, caller: IdeaConnector, args: unknown, at: number) {
  const { query } = inputFields(args, ["query"]);
  const words = searchWords(boundedText(query, 96, true));
  if (!words.some((word) => (/[\u0080-\u{10ffff}]/u.test(word) ? [...word].length >= 2 : word.length >= 3) && !GENERIC_WORDS.has(word))) {
    throw new UserError("Use a specific idea search phrase");
  }
  // The left join produces an empty match for an eligible caller with zero results. Absence means access disappeared.
  const [rows] = await db.batch([
    { sql: `${GATE}
      SELECT c.title, c.summary FROM connector_access e
      LEFT JOIN (idea_share_cards c JOIN ideas i ON i.id = c.idea_id AND ${LIVE_IDEA})
        ON c.gid = e.gid AND instr(c.search_text, ?) > 0
      WHERE e.search = 1
      ORDER BY c.created_at DESC, c.idea_id LIMIT 10`,
      params: [...gateParams(caller, at), ` ${words.join(" ")} `] },
    allowAudit(caller, at, "search"),
  ]);
  if (!rows.length) throw ideaDenied();
  return { cards: rows.filter((row) => row.title !== null) };
}

export async function searchIdeaHistory(db: Sql, caller: IdeaConnector, args: unknown, at: number) {
  const { query } = inputFields(args, ["query"]);
  const words = searchWords(boundedText(query, 96, true));
  const phrase = ideaSearchText(words.join(" "));
  if (!phrase.trim() || !words.some((word) => (/[^\x00-\x7f]/u.test(word) ? [...word].length >= 2 : word.length >= 3) && !GENERIC_WORDS.has(word))) {
    throw new UserError("Use a specific idea history phrase");
  }
  const gate = gateParams(caller, at);
  const [rows] = await db.batch([
    { sql: `${GATE}
      SELECT substr(i.title, 1, 160) AS title, substr(i.summary, 1, 400) AS summary
      FROM connector_access e
      LEFT JOIN ideas i ON ${LIVE_IDEA} AND instr(i.search_text, ?) > 0
      WHERE e.history = 1
      ORDER BY i.created_at DESC, i.id LIMIT 5`,
      params: [...gate, phrase] },
    allowAudit(caller, at, "history"),
    { sql: `${GATE} UPDATE mcp_sessions SET taint = MIN(taint, 1)
      WHERE id = (SELECT sid FROM request) AND EXISTS (SELECT 1 FROM connector_access WHERE history = 1)
        AND EXISTS (SELECT 1 FROM ideas i WHERE ${LIVE_IDEA} AND instr(i.search_text, ?) > 0)`,
      params: [...gate, phrase] },
  ]);
  if (!rows.length) throw ideaDenied();
  return { provenance: "limited", unverified: true, ideas: rows.filter((row) => row.title !== null) };
}

interface GrantRow {
  gid: string;
  account_id: string;
  account_name: string;
  agent_id: string;
  client_name: string | null;
  created_at: number;
  trust: Level;
  capture: number;
  search: number;
  autonomous_capture: number;
  history_search: number;
}

export async function ideaArchiveEnabled(db: Sql) {
  return (await db.first<{ enabled: number }>(`SELECT ${IDEA_ENABLED_SQL} AS enabled`))?.enabled === 1;
}

export async function getIdeaAccess(db: Sql) {
  const [setting, rows] = await db.batch([
    { sql: `SELECT ${IDEA_ENABLED_SQL} AS enabled` },
    { sql: `SELECT g.gid, g.account_id, COALESCE(a.display_name, a.label) AS account_name,
      COALESCE(ag.canonical_id, ag.id) AS agent_id, g.client_name, g.created_at, a.trust,
      COALESCE(acl.capture, 0) AS capture, COALESCE(acl.search, 0) AS search,
      COALESCE(autonomous.capture, 0) AS autonomous_capture, COALESCE(autonomous.history, 0) AS history_search
      FROM grants g JOIN accounts a ON a.id = g.account_id
      JOIN agents ag ON ag.account_id = a.id AND ag.name = 'main'
      LEFT JOIN idea_grant_access acl ON acl.gid = g.gid
      LEFT JOIN idea_autonomous_access autonomous ON autonomous.gid = g.gid
      WHERE ${FULL_TRUSTED} ORDER BY a.label, g.created_at DESC, g.gid` },
  ]);
  return {
    enabled: setting[0]?.enabled === 1,
    grants: await Promise.all((rows as unknown as GrantRow[]).map(async (row) => ({
      ...row,
      grant_fingerprint: await grantFingerprint(row.gid),
      can_review: row.trust === 3,
      capture: row.capture === 1,
      search: row.search === 1,
      autonomous_capture: row.autonomous_capture === 1,
      history_search: row.history_search === 1,
    }))),
  };
}

export async function setIdeaAccessEnabled(db: Sql, enabled: boolean, clock = now) {
  if (typeof enabled !== "boolean") throw new UserError("Choose whether to enable idea connector access");
  const at = clock();
  const audit = auditStmt({ actor: "owner", action: "idea_access_enabled", decision: "allow", detail: { enabled } }, at);
  if (enabled) {
    await db.batch([
      { sql: "INSERT INTO switches (key, value, at) VALUES ('setting:ideas_enabled', '1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at", params: [at] },
      audit,
    ]);
  } else {
    await db.batch([
      { sql: "DELETE FROM switches WHERE key = 'setting:ideas_enabled'" },
      { sql: "DELETE FROM idea_grant_access" },
      { sql: "DELETE FROM idea_autonomous_access" },
      audit,
    ]);
  }
}

function ownerAuditWhenChanged(action: string, at: number, detail: string | null = null): Stmt {
  return {
    sql: "INSERT INTO audit (at, actor, action, decision, detail) SELECT ?, 'owner', ?, 'allow', ? WHERE changes() > 0",
    params: [at, action, detail],
  };
}

export async function setIdeaGrantAccess(db: Sql, grantId: string, access: IdeaAccess, clock = now) {
  const gid = pointer(grantId);
  if (typeof access?.capture !== "boolean" || typeof access?.search !== "boolean") throw new UserError("Choose idea capture and search access");
  const at = clock();
  const detail = { capture: access.capture, search: access.search };
  if (!access.capture && !access.search) {
    await db.batch([
      { sql: "DELETE FROM idea_grant_access WHERE gid = ?", params: [gid] },
      auditStmt({ actor: "owner", action: "idea_grant_access", decision: "allow", detail }, at),
    ]);
    return;
  }
  const [rows] = await db.batch([
    { sql: `INSERT INTO idea_grant_access (gid, capture, search)
      SELECT g.gid, ?, ? FROM grants g JOIN accounts a ON a.id = g.account_id JOIN agents ag ON ag.account_id = a.id AND ag.name = 'main'
      WHERE g.gid = ? AND ${FULL_CORE} AND ${IDEA_ENABLED_SQL}
      ON CONFLICT(gid) DO UPDATE SET capture = excluded.capture, search = excluded.search
      RETURNING gid`, params: [Number(access.capture), Number(access.search), gid] },
    ownerAuditWhenChanged("idea_grant_access", at, JSON.stringify(detail)),
  ]);
  if (!rows.length) throw new UserError("Choose an eligible connector with idea access enabled", "forbidden");
}

export async function setAutonomousIdeaAccess(db: Sql, grantId: string, access: AutonomousAccess, steppedUp: boolean, clock = now) {
  const gid = pointer(grantId);
  if (typeof access?.capture !== "boolean" || typeof access?.history !== "boolean") {
    throw new UserError("Choose autonomous capture and historical search access");
  }
  const at = clock();
  const detail = JSON.stringify(access);
  if (!access.capture && !access.history) {
    await db.batch([
      { sql: "DELETE FROM idea_autonomous_access WHERE gid = ?", params: [gid] },
      ownerAuditWhenChanged("idea_autonomous_access", at, detail),
    ]);
    return;
  }
  const [rows] = await db.batch([
    { sql: `INSERT INTO idea_autonomous_access (gid, capture, history)
      SELECT g.gid, ?, ? FROM grants g
      JOIN accounts a ON a.id = g.account_id
      JOIN agents ag ON ag.account_id = a.id AND ag.name = 'main'
      LEFT JOIN idea_autonomous_access old ON old.gid = g.gid
      WHERE g.gid = ? AND ${FULL_TRUSTED} AND ${IDEA_ENABLED_SQL}
        AND (? = 1 OR (old.capture >= ? AND old.history >= ?))
      ON CONFLICT(gid) DO UPDATE SET capture = excluded.capture, history = excluded.history
      RETURNING gid`,
      params: [Number(access.capture), Number(access.history), gid, Number(steppedUp), Number(access.capture), Number(access.history)] },
    ownerAuditWhenChanged("idea_autonomous_access", at, detail),
  ]);
  if (!rows.length) throw steppedUp
    ? new UserError("Choose an eligible Trusted or Core connector with Ideas enabled", "forbidden")
    : new UserError("Confirm with your passkey to grant autonomous Ideas access", "needs_stepup");
}

export interface IdeaSuggestion {
  id: string;
  title: string;
  summary: string;
  gid: string;
  agent_id: string;
  created_at: number;
}

export async function listIdeaSuggestions(db: Sql, page: { limit?: number; offset?: number } = {}) {
  const limit = Number.isSafeInteger(page.limit) ? Math.max(1, Math.min(50, page.limit!)) : 20;
  const offset = Number.isSafeInteger(page.offset) ? Math.max(0, page.offset!) : 0;
  return db.all<IdeaSuggestion>("SELECT id, title, summary, gid, agent_id, created_at FROM idea_suggestions ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?", limit, offset);
}

export async function dismissIdeaSuggestion(db: Sql, id: string, clock = now) {
  await db.batch([
    { sql: "DELETE FROM idea_suggestions WHERE id = ?", params: [pointer(id)] },
    auditStmt({ actor: "owner", action: "idea_suggestion_dismiss", decision: "allow" }, clock()),
  ]);
}

export async function acceptIdeaSuggestion(db: Sql, id: string, ideaId?: string, clock = now) {
  const suggestion = await db.first<IdeaSuggestion>("SELECT id, title, summary, agent_id, created_at FROM idea_suggestions WHERE id = ?", pointer(id));
  if (!suggestion) throw new UserError("Idea suggestion unavailable", "not_found");
  const result = await captureIdea(db, {
    title: suggestion.title, summary: suggestion.summary, source: `connector-suggestion:${suggestion.agent_id}`, event: suggestion.id,
    episode: `connector-suggestion:${suggestion.id}`, attribution: "assistant", at: suggestion.created_at, idea_id: ideaId,
  }, clock, { suggestionId: suggestion.id, requireEnabled: true });
  await db.batch([auditStmt({ actor: "owner", action: "idea_suggestion_accept", decision: "allow" }, clock())]);
  return result;
}

interface IdeaShare { gid: string; title: string; summary: string; created_at: number }

export function listIdeaShares(db: Sql, ideaId: string) {
  return db.all<IdeaShare>("SELECT gid, title, summary, created_at FROM idea_share_cards WHERE idea_id = ? ORDER BY created_at DESC, gid", pointer(ideaId));
}

export async function shareIdea(db: Sql, ideaId: string, gid: string, input: { title: string; summary?: string }, clock = now) {
  const { title, summary } = cardText(input);
  const at = clock();
  const searchText = ` ${searchWords(`${title} ${summary}`).join(" ")} `;
  const [rows] = await db.batch([
    { sql: `INSERT INTO idea_share_cards (idea_id, gid, title, summary, search_text, created_at)
      SELECT i.id, g.gid, ?, ?, ?, ? FROM ideas i
      JOIN idea_grant_access acl ON acl.gid = ? AND acl.search = 1
      JOIN grants g ON g.gid = acl.gid JOIN accounts a ON a.id = g.account_id JOIN agents ag ON ag.account_id = a.id AND ag.name = 'main'
      WHERE i.id = ? AND ${LIVE_IDEA} AND ${FULL_CORE} AND ${IDEA_ENABLED_SQL}
      ON CONFLICT(idea_id, gid) DO UPDATE SET title = excluded.title, summary = excluded.summary,
        search_text = excluded.search_text, created_at = excluded.created_at
      RETURNING idea_id`, params: [title, summary, searchText, at, pointer(gid), pointer(ideaId)] },
    ownerAuditWhenChanged("idea_share", at),
  ]);
  if (!rows.length) throw new UserError("Idea or connector unavailable for sharing", "forbidden");
}

export async function unshareIdea(db: Sql, ideaId: string, gid: string, clock = now) {
  await db.batch([
    { sql: "DELETE FROM idea_share_cards WHERE idea_id = ? AND gid = ?", params: [pointer(ideaId), pointer(gid)] },
    auditStmt({ actor: "owner", action: "idea_unshare", decision: "allow" }, clock()),
  ]);
}

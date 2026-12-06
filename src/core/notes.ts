// Notes: append-only entries with provenance (DESIGN D-06, D-14). The current state is the only rewritable part and
// needs notes.state (Core). Protected paths (PROTOCOL, profile, agents/, people/, log/) take writes from Core only,
// generalizing agent-infra's Muse boundary (Muse could write only in concepts/ and areas/).
import { PUB_SQL } from "./agent-ids";
import { linkStmts } from "./links";
import type { Sql, Stmt } from "../storage/sql";
import { Level, minLevel } from "../policy/levels";
import { auditStmt } from "./audit";
import { now, UserError } from "./ids";
import type { Actor } from "./threads";

export interface Note { path: string; description: string | null; description_provenance: Level; state: string | null; state_by: string | null;
  state_provenance: Level | null; min_read: Level; created_by: string; created_at: number; updated_at: number; state_by_pub?: string }
export interface Entry { id: number; note_path: string; author: string; provenance: Level; source: string; body: string; run_id: string | null; created_at: number;
  author_pub?: string }   // set by the readers: the author as shown outside (D-25 id)

const PATH_RE = /^(?:PROTOCOL|[a-z][a-z0-9-]{1,40}|(?:concepts|areas|people|log|agents|docs)\/[a-z0-9][a-z0-9-]{0,60})$/;
export const isProtectedPath = (p: string) => p === "PROTOCOL" || p === "profile" || /^(agents|people|log)\//.test(p);
export const ENTRY_MAX_CHARS = 8000, READ_ENTRIES = 20;

export function normPath(p: string): string {
  const s = String(p || "").trim().replace(/\.md$/, "");
  if (!PATH_RE.test(s)) throw new UserError("note path: a name like 'profile' or 'concepts/my-idea' (lowercase, digits, '-')");
  return s;
}

/** A bare name ('cactus') finds 'areas/cactus' when exactly one folder has it. */
export async function resolvePath(db: Sql, p: string): Promise<string> {
  const s = String(p || "").trim().replace(/\.md$/, "");
  if (s.includes("/") || s === "PROTOCOL" || s === "profile") return normPath(s);
  const hits = await db.all<{ path: string }>("SELECT path FROM notes WHERE path = ? OR path LIKE ? ESCAPE '\\' LIMIT 3", s, `%/${s.replace(/[\\%_]/g, "\\$&")}`);
  return hits.length === 1 ? hits[0].path : normPath(s);
}

export async function getNote(db: Sql, effective: Level, path: string): Promise<Note | null> {
  const n = await db.first<Note>("SELECT * FROM notes WHERE path = ?", path);
  return n && n.min_read <= effective ? n : null;
}

export async function createNote(db: Sql, actor: Actor & { provenance: Level }, input: { path: string; description: string; body: string; state?: string; minRead?: number; source?: string; runId?: string | null }, clock: () => number = now) {
  const path = normPath(input.path);
  const description = String(input.description || "").trim().slice(0, 200);
  if (!description) throw new UserError("a new note needs a one-line description");
  const body = String(input.body || "").trim();
  if (!body) throw new UserError("a new note needs a first entry");
  if (body.length > ENTRY_MAX_CHARS) throw new UserError(`entries are at most ${ENTRY_MAX_CHARS} characters`);
  const minRead = (input.minRead ?? 1) as Level;
  if (![1, 2, 3].includes(minRead) || minRead > actor.effective) throw new UserError("min_read can't be above your own level", "forbidden");
  if (await db.first("SELECT 1 FROM notes WHERE path = ?", path)) throw new UserError(`note '${path}' already exists; use notes_append`);
  const t = clock();
  await db.batch([
    { sql: `INSERT INTO notes (path, description, description_provenance, state, state_by, state_provenance, min_read, created_by, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [path, description, actor.provenance, input.state ? String(input.state).slice(0, 2000) : null, input.state ? actor.id : null, input.state ? actor.provenance : null, minRead, actor.id, t, t] },
    { sql: "INSERT INTO entries (note_path, author, provenance, source, body, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      params: [path, actor.id, actor.provenance, String(input.source || "chat").slice(0, 200), body, input.runId ?? null, t] },
    auditStmt({ actor: actor.id, action: "notes_create", effective_trust: actor.effective, decision: "allow", detail: { path, provenance: actor.provenance } }, t),
    ...linkStmts(path, [body, input.state], t),
  ]);
  return { created: path, provenance: actor.provenance };
}

export async function appendEntry(db: Sql, actor: Actor & { provenance: Level }, input: { path: string; body: string; source?: string; runId?: string | null }, clock: () => number = now) {
  const path = await resolvePath(db, input.path);
  const note = await getNote(db, actor.effective, path);
  if (!note) throw new UserError(`no note '${path}' (notes_create makes one)`, "not_found");
  const body = String(input.body || "").trim();
  if (!body) throw new UserError("entry is empty");
  if (body.length > ENTRY_MAX_CHARS) throw new UserError(`entries are at most ${ENTRY_MAX_CHARS} characters`);
  const t = clock();
  await db.batch([
    { sql: "INSERT INTO entries (note_path, author, provenance, source, body, run_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      params: [path, actor.id, actor.provenance, String(input.source || "chat").slice(0, 200), body, input.runId ?? null, t] },
    { sql: "UPDATE notes SET updated_at = ? WHERE path = ?", params: [t, path] },
    ...linkStmts(path, [body], t),
  ]);
  return { appended: path, provenance: actor.provenance };
}

/** Rewrites the current state (Core only, via notes.state). The old state is kept as an entry, so nothing is lost. */
export async function setState(db: Sql, actor: Actor & { provenance: Level }, input: { path: string; state: string }, clock: () => number = now) {
  const path = await resolvePath(db, input.path);
  const note = await getNote(db, actor.effective, path);
  if (!note) throw new UserError(`no note '${path}'`, "not_found");
  const state = String(input.state || "").trim().slice(0, 2000);
  const t = clock();
  await db.batch([
    { sql: "INSERT INTO entries (note_path, author, provenance, source, body, created_at) VALUES (?, ?, ?, 'state', ?, ?)",
      params: [path, actor.id, actor.provenance, `Current state rewritten. It was:\n${note.state ?? "(none)"}`, t] },
    { sql: "UPDATE notes SET state = ?, state_by = ?, state_provenance = ?, updated_at = ? WHERE path = ?", params: [state, actor.id, actor.provenance, t, path] },
    ...linkStmts(path, [state], t),
  ]);
  return { path, state_provenance: actor.provenance };
}

/** The note's state and its newest entries (bounded). min_provenance is what reading it does to a session's taint. */
export async function readNote(db: Sql, effective: Level, p: string, input: { beforeId?: number; coreAudit?: (path: string) => Stmt } = {}) {
  const path = await resolvePath(db, p);
  // The note and its entries in one round trip (both are plain reads). Visibility is checked on the result: an invisible
  // note reads as missing. The optional audit statement is conditional in SQL, so a Core-only note leaves one audit row
  // in this same batch, and nothing is written for any other note.
  const [noteRows, entryRows] = await db.batch([
    { sql: "SELECT * FROM notes WHERE path = ?", params: [path] },
    { sql: `SELECT *, ${PUB_SQL("author")} AS author_pub FROM entries WHERE note_path = ? AND id < ? ORDER BY id DESC LIMIT ?`, params: [path, input.beforeId ?? Number.MAX_SAFE_INTEGER, READ_ENTRIES + 1] },
    ...(input.coreAudit ? [input.coreAudit(path)] : []),
  ]);
  const found = noteRows[0] as unknown as Note | undefined;
  const note = found && found.min_read <= effective ? found : null;
  if (!note) throw new UserError(`no note '${path}'`, "not_found");
  const rows = entryRows as unknown as Entry[];
  const page = rows.slice(0, READ_ENTRIES).reverse();
  const provs = [note.description_provenance, ...(note.state_provenance ? [note.state_provenance] : []), ...page.map((e) => e.provenance)];
  return {
    path, description: note.description, state: note.state, state_provenance: note.state_provenance,
    entries: page.map((e) => ({ id: e.id, author: e.author_pub ?? e.author, provenance: e.provenance, source: e.source, at: new Date(e.created_at).toISOString(), body: e.body })),
    older: rows.length > READ_ENTRIES ? { before_id: page[0].id } : null,
    min_provenance: minLevel(...provs),
    core_only: note.min_read >= 3,
  };
}

export const OWNER_PAGE = 50, OWNER_PAGE_MAX = 200;
const STATE_WAS = "Current state rewritten. It was:\n";

/**
 * The owner's full view of one note (the Graph page's panel): the state and every entry with its whole text, newest first,
 * in pages. With `at` (ms), both are as they were then: entries written by that time, and the state as it stood (the first
 * later rewrite records what it replaced). One round trip; reading a Core-only note leaves one audit row, as for agents.
 */
export async function ownerReadNote(db: Sql, p: string, input: { at?: number; before?: string | null; limit?: number; clock?: () => number } = {}) {
  const path = await resolvePath(db, p);
  // Cursor "<created_at>:<id>": entries are ordered by time, ties by id (imported history keeps its own times).
  const cur = /^(\d+):(\d+)$/.exec(String(input.before ?? "")), [bAt, bId] = cur ? [Number(cur[1]), Number(cur[2])] : [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER];
  const t = input.clock?.() ?? now(), at = input.at && input.at > 0 ? Math.min(input.at, t) : t;
  const limit = Math.max(1, Math.min(OWNER_PAGE_MAX, Math.floor(input.limit || OWNER_PAGE)));
  const [noteRows, entryRows, laterState] = await db.batch([
    { sql: `SELECT *, ${PUB_SQL("state_by")} AS state_by_pub FROM notes WHERE path = ? AND created_at <= ?`, params: [path, at] },
    { sql: `SELECT *, ${PUB_SQL("author")} AS author_pub FROM entries WHERE note_path = ? AND created_at <= ? AND (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?`,
      params: [path, at, bAt, bId, limit + 1] },
    { sql: "SELECT body, author, provenance, created_at FROM entries WHERE note_path = ? AND source LIKE 'state%' AND created_at > ? ORDER BY created_at, id LIMIT 1", params: [path, at] },
    { sql: `INSERT INTO audit (at, actor, action, effective_trust, decision, detail)
      SELECT ?, 'owner', 'notes_read', 3, 'allow', ? WHERE EXISTS (SELECT 1 FROM notes WHERE path = ? AND min_read >= 3)`,
      params: [t, JSON.stringify({ core_only: true, path, via: "dashboard" }), path] },
  ]);
  const note = noteRows[0] as unknown as Note | undefined;
  if (!note) throw new UserError(at < t ? `no note '${path}' at that time` : `no note '${path}'`, "not_found");
  const rows = entryRows as unknown as Entry[], page = rows.slice(0, limit);
  // The state then: what the first rewrite after `at` replaced, or the current state if nothing rewrote it since.
  const later = (laterState as unknown as { body: string }[])[0];
  const state = later ? (later.body.startsWith(STATE_WAS) ? later.body.slice(STATE_WAS.length) : later.body) : note.state;
  return {
    path, description: note.description, min_read: note.min_read, created_at: note.created_at, updated_at: note.updated_at,
    at: at < t ? at : null,
    state: state === "(none)" ? null : state, state_by: later ? null : note.state_by_pub ?? note.state_by, state_provenance: later ? null : note.state_provenance,
    entries: page.map((e) => ({ id: e.id, author: e.author_pub ?? e.author, provenance: e.provenance, source: e.source, at: e.created_at, body: e.body, run_id: e.run_id })),
    more: rows.length > limit ? { before: `${page[page.length - 1].created_at}:${page[page.length - 1].id}` } : null,
  };
}

export async function listNotes(db: Sql, effective: Level, prefix?: string) {
  const pre = String(prefix || "").replace(/[\\%_]/g, "\\$&");
  const rows = await db.all<Note>("SELECT * FROM notes WHERE min_read <= ? AND path LIKE ? ESCAPE '\\' ORDER BY path LIMIT 500", effective, `${pre}%`);
  return { notes: rows.map((n) => ({ path: n.path, description: n.description })), min_provenance: rows.length ? minLevel(...rows.map((n) => n.description_provenance)) : 3,
    core_only: rows.some((n) => n.min_read >= 3) };
}

export async function searchNotes(db: Sql, effective: Level, q: string) {
  const term = String(q || "").trim();
  if (term.length < 2) throw new UserError("search needs at least 2 characters");
  const like = `%${term.replace(/[\\%_]/g, "\\$&")}%`;
  const rows = await db.all<Entry & { min_read: number }>(
    `SELECT e.*, n.min_read FROM entries e JOIN notes n ON n.path = e.note_path WHERE n.min_read <= ? AND e.body LIKE ? ESCAPE '\\' ORDER BY e.id DESC LIMIT 20`, effective, like);
  return { hits: rows.map((e) => ({ path: e.note_path, id: e.id, provenance: e.provenance, snippet: e.body.slice(0, 240) })), min_provenance: rows.length ? minLevel(...rows.map((e) => e.provenance)) : 3,
    core_only: rows.some((e) => e.min_read >= 3) };
}

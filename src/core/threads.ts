// Threads: the source of truth any chat, run or session attaches to (DESIGN D-08). A thread is readable and writable
// only at or above its min_trust; below that it does not exist (same answer as a missing thread).
import type { Sql, Stmt } from "../storage/sql";
import { Level, minLevel } from "../policy/levels";
import { auditStmt } from "./audit";
import { now, randomId, UserError } from "./ids";
import { PUB_SQL } from "./agent-ids";
import { oneLine } from "./text";

export interface Thread { id: string; short_id: string; slug: string; title: string; min_trust: Level; created_by: string;
  created_at: number; last_seq: number; last_at: number | null; archived_at: number | null; provenance: Level }
export interface Message { thread_id: string; seq: number; mid: string; author: string; provenance: Level; kind: "msg" | "summary" | "system";
  body: string; covers_until: number | null; email_message_id: string | null; run_id: string | null; created_at: number;
  vouched_by: string | null;   // the wake approval whose owner read this exact message (D-27)
  owner_request_id: string | null; relayed_by: string | null;   // an owner request the owner confirmed, and the agent that passed it on (D-29)
  fyi: number;                 // information only (D-29)
  relayed_pub?: string | null;
  author_pub?: string }   // set by readThread: the author as shown outside (D-25 id)
export interface Actor { id: string; effective: Level }

export const READ_MAX_MESSAGES = 50;
export const READ_MAX_CHARS = 32000;          // about 8k tokens
export const SUMMARY_DUE_AFTER = 30;          // messages since the last summary
export const POST_MAX_CHARS = 20000;
export const WAIT_MAX_MS = 25000, WAIT_POLL_MS = 2000;
export const READ_MAX_PINNED = 5;

const SHORT_ALPHABET = "abcdefghijkmnpqrstuvwxyz23456789";
const shortId = () => [...crypto.getRandomValues(new Uint8Array(8))].map((b) => SHORT_ALPHABET[b % SHORT_ALPHABET.length]).join("");

export function slugify(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[̀-ͯ]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "thread";
}

export async function createThread(db: Sql, actor: Actor, input: { title: string; minTrust?: number }, clock: () => number = now): Promise<Thread> {
  const title = oneLine(input.title).slice(0, 120);
  if (!title) throw new UserError("a thread needs a title");
  const minTrust = (input.minTrust ?? Math.min(2, actor.effective)) as Level;
  if (![1, 2, 3].includes(minTrust)) throw new UserError("min_trust must be limited, trusted or core");
  if (minTrust > actor.effective) throw new UserError("a thread can't require more trust than its creator has", "forbidden");
  const base = slugify(title);
  let slug = base;
  for (let i = 2; await db.first("SELECT 1 FROM threads WHERE slug = ?", slug); i++) slug = `${base.slice(0, 36)}-${i}`;
  const t = clock(), id = randomId(12), sid = shortId();
  await db.batch([
    { sql: "INSERT INTO threads (id, short_id, slug, title, min_trust, created_by, created_at, last_seq, last_at, provenance) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)", params: [id, sid, slug, title, minTrust, actor.id, t, t, actor.effective] },
    auditStmt({ actor: actor.id, action: "thread_create", effective_trust: actor.effective, decision: "allow", detail: { slug, min_trust: minTrust } }, t),
  ]);
  return (await db.first<Thread>("SELECT * FROM threads WHERE id = ?", id))!;
}

/** Resolves a thread by id, short id or exact slug, if the caller may see it. */
export async function getThread(db: Sql, effective: Level, ref: string): Promise<Thread | null> {
  const r = String(ref || "").trim().toLowerCase().replace(/^#/, "");
  if (!r) return null;
  const t = await db.first<Thread>("SELECT * FROM threads WHERE id = ? OR short_id = ? OR slug = ?", ref, r, r);
  return t && t.min_trust <= effective ? t : null;
}

export async function listThreads(db: Sql, effective: Level, input: { query?: string; limit?: number; includeArchived?: boolean } = {}) {
  const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
  const q = String(input.query || "").trim().toLowerCase();
  const rows = await db.all<Thread>(
    `SELECT * FROM threads WHERE min_trust <= ? ${input.includeArchived ? "" : "AND archived_at IS NULL"} ORDER BY COALESCE(last_at, created_at) DESC LIMIT 500`, effective);
  const hit = q ? rows.filter((t) => t.slug.includes(slugify(q)) || t.title.toLowerCase().includes(q)) : rows;
  return hit.slice(0, limit);
}

/** "open thread london" -> exactly one visible match, or the candidates to pick from. */
export async function findThread(db: Sql, effective: Level, name: string): Promise<{ thread: Thread } | { candidates: Thread[] }> {
  const exact = await getThread(db, effective, name);
  if (exact) return { thread: exact };
  const all = await listThreads(db, effective, { limit: 100 });
  const s = slugify(name), lower = String(name).toLowerCase().trim();
  const prefix = all.filter((t) => t.slug.startsWith(s));
  if (prefix.length === 1) return { thread: prefix[0] };
  const loose = prefix.length ? prefix : all.filter((t) => t.slug.includes(s) || t.title.toLowerCase().includes(lower));
  if (loose.length === 1) return { thread: loose[0] };
  return { candidates: loose.slice(0, 10) };
}

export async function postMessage(db: Sql, thread: Thread, input: { author: string; provenance: Level; body: string; kind?: Message["kind"];
  coversUntil?: number | null; emailMessageId?: string | null; runId?: string | null; vouchedBy?: string | null;
  ownerRequest?: { id: string; relayedBy: string } | null; fyi?: boolean; also?: Stmt[]; guard?: Stmt }, clock: () => number = now): Promise<Message> {
  const body = String(input.body ?? "").trim();
  if (!body) throw new UserError("message is empty");
  if (body.length > POST_MAX_CHARS) throw new UserError(`message is too long (${POST_MAX_CHARS} characters at most)`);
  if (thread.archived_at) throw new UserError("that thread is archived", "forbidden");
  const t = clock(), mid = randomId(12);
  // One transaction: bump last_seq, then insert at the new value and get the row back (RETURNING), so there is no
  // separate read to find the seq.
  const guard = input.guard;
  const rows = await db.batch([
    { sql: `UPDATE threads SET last_seq = last_seq + 1, last_at = ? WHERE id = ? ${guard ? `AND EXISTS (${guard.sql})` : ""}`,
      params: [t, thread.id, ...(guard?.params ?? [])] },
    { sql: `INSERT INTO messages (thread_id, seq, mid, author, provenance, kind, body, covers_until, email_message_id, run_id, created_at, vouched_by, owner_request_id, relayed_by, fyi)
            SELECT id, last_seq, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM threads WHERE id = ? AND changes() = 1 RETURNING *`,
      params: [mid, input.author, input.provenance, input.kind ?? "msg", body, input.coversUntil ?? null, input.emailMessageId ?? null, input.runId ?? null, t, input.vouchedBy ?? null,
        input.ownerRequest?.id ?? null, input.ownerRequest?.relayedBy ?? null, input.fyi ? 1 : 0, thread.id] },
    ...(input.also ?? []),
  ]);
  if (!rows[1][0]) throw new UserError("the thread or associated work changed before posting", "conflict");
  return rows[1][0] as unknown as Message;
}

export async function latestSummary(db: Sql, threadId: string): Promise<Message | null> {
  return db.first<Message>("SELECT * FROM messages WHERE thread_id = ? AND kind = 'summary' ORDER BY seq DESC LIMIT 1", threadId);
}

function viewMessage(m: Message) {
  return { seq: m.seq, author: m.author_pub ?? m.author, provenance: m.provenance, kind: m.kind, body: m.body, at: new Date(m.created_at).toISOString(),
    ...(m.vouched_by ? { vouched_by: m.vouched_by } : {}),
    // Only Switchboard sets these fields from its own records.
    ...(m.owner_request_id ? { owner_request: { relayed_by: m.relayed_pub ?? m.relayed_by, confirmed: "passkey" } } : {}),
    ...(m.fyi ? { fyi: true } : {}) };
}

const MESSAGE_VIEW_COLUMNS = `*, ${PUB_SQL("author")} AS author_pub, ${PUB_SQL("relayed_by")} AS relayed_pub`;

export async function readThreadMessage(db: Sql, thread: Thread, seq: number) {
  const row = await db.first<Message>(`SELECT ${MESSAGE_VIEW_COLUMNS} FROM messages WHERE thread_id = ? AND seq = ?`, thread.id, seq);
  if (!row) throw new UserError("no such message", "not_found");
  return { thread: thread.slug, message: viewMessage(row), min_provenance: minLevel(thread.provenance, row.provenance) };
}

/**
 * The newest summary plus what came after it (or everything after after_seq), bounded so a wake reads
 * O(summary + delta) and never O(thread). min_provenance tells the caller the lowest trust of what it read (taint, 1c).
 */
export async function readThread(db: Sql, thread: Thread, input: { afterSeq?: number; newestFirst?: boolean; beforeSeq?: number } = {}) {
  // One round trip for all three reads (a batch costs the same CPU as a single query on D1).
  const lastCovers = "(SELECT covers_until FROM messages WHERE thread_id = ? AND kind = 'summary' ORDER BY seq DESC LIMIT 1)";
  const lastSummarySeq = "(SELECT seq FROM messages WHERE thread_id = ? AND kind = 'summary' ORDER BY seq DESC LIMIT 1)";
  const cols = MESSAGE_VIEW_COLUMNS;
  const withSummary = input.afterSeq === undefined && !input.newestFirst;
  const page = input.newestFirst
    ? { sql: `SELECT ${cols} FROM messages WHERE thread_id = ?${input.beforeSeq === undefined ? "" : " AND seq < ?"} ORDER BY seq DESC LIMIT ?`,
        params: input.beforeSeq === undefined ? [thread.id, READ_MAX_MESSAGES + 1] : [thread.id, input.beforeSeq, READ_MAX_MESSAGES + 1] }
    : withSummary
      ? { sql: `SELECT ${cols} FROM messages WHERE thread_id = ? AND seq > COALESCE(${lastCovers}, 0) AND (kind <> 'summary' OR seq > COALESCE(${lastSummarySeq}, 0)) ORDER BY seq LIMIT ?`,
          params: [thread.id, thread.id, thread.id, READ_MAX_MESSAGES + 1] }
      : { sql: `SELECT ${cols} FROM messages WHERE thread_id = ? AND seq > ? ORDER BY seq LIMIT ?`, params: [thread.id, input.afterSeq!, READ_MAX_MESSAGES + 1] };
  const [sumRows, msgRows, cntRows, pinRows] = await db.batch([
    { sql: `SELECT ${cols} FROM messages WHERE thread_id = ? AND kind = 'summary' ORDER BY seq DESC LIMIT 1`, params: [thread.id] },
    page,
    { sql: `SELECT COUNT(*) AS n FROM messages WHERE thread_id = ? AND kind = 'msg' AND seq > COALESCE(${lastCovers}, 0)`, params: [thread.id, thread.id] },
    // What the owner confirmed or vouched for is never hidden behind a summary, which anyone who can post may write (D-29).
    withSummary
      ? { sql: `SELECT ${cols} FROM messages WHERE thread_id = ? AND (owner_request_id IS NOT NULL OR vouched_by IS NOT NULL) AND seq <= COALESCE(${lastCovers}, 0) ORDER BY seq DESC LIMIT ${READ_MAX_PINNED}`,
          params: [thread.id, thread.id] }
      : { sql: "SELECT 1 WHERE 0" },
  ]);
  const latest = (sumRows[0] as unknown as Message | undefined) ?? null;
  const summary = withSummary ? latest : null;
  const rows = msgRows as unknown as Message[];
  const start = input.afterSeq ?? summary?.covers_until ?? 0;
  const out: Message[] = [];
  let chars = summary ? summary.body.length : 0;
  for (const m of rows.slice(0, READ_MAX_MESSAGES)) {
    if (out.length && chars + m.body.length > READ_MAX_CHARS) break;
    out.push(m); chars += m.body.length;
  }
  const truncated = out.length < rows.length;
  const lastRead = out.at(-1)?.seq ?? start;
  const sinceSummary = Number((cntRows[0] as { n?: number } | undefined)?.n ?? 0);
  const pinned = (pinRows as unknown as Message[]).slice().reverse();
  const provs = [...(summary ? [summary.provenance] : []), ...pinned.map((m) => m.provenance), ...out.map((m) => m.provenance)];
  return {
    thread: { slug: thread.slug, title: thread.title, short_id: thread.short_id, last_seq: thread.last_seq, min_trust: thread.min_trust, archived: !!thread.archived_at },
    summary: summary ? { seq: summary.seq, covers_until: summary.covers_until, author: summary.author_pub ?? summary.author, provenance: summary.provenance, body: summary.body } : null,
    messages: [...pinned.map((m) => ({ ...viewMessage(m), pinned: true })), ...out.map(viewMessage)],
    more: truncated ? (input.newestFirst ? { before_seq: lastRead } : { after_seq: lastRead }) : null,
    summary_due: sinceSummary > SUMMARY_DUE_AFTER,
    min_provenance: provs.length ? minLevel(...provs) : 3,
  };
}

export async function markRead(db: Sql, threadId: string, reader: string, seq: number) {
  await db.run("INSERT INTO thread_reads (thread_id, reader, seq) VALUES (?, ?, ?) ON CONFLICT(thread_id, reader) DO UPDATE SET seq = MAX(seq, excluded.seq)", threadId, reader, seq);
}

/**
 * A summary covers messages 1..covers_until. Its provenance is the lowest of its author's level and everything it
 * covers, so low-trust text can't be laundered into a higher-trust summary.
 */
export async function summarize(db: Sql, actor: Actor, thread: Thread, input: { coversUntil: number; body: string; runId?: string | null }, clock: () => number = now) {
  const cu = Math.floor(Number(input.coversUntil));
  if (!(cu >= 1) || cu > thread.last_seq) throw new UserError(`covers_until must be between 1 and ${thread.last_seq}`);
  if (actor.effective < thread.min_trust) throw new UserError("no such thread", "not_found");
  const prev = await latestSummary(db, thread.id);
  if (prev && cu <= (prev.covers_until ?? 0)) throw new UserError(`the last summary already covers up to ${prev.covers_until}`);
  const low = await db.first<{ p: number | null }>("SELECT MIN(provenance) AS p FROM messages WHERE thread_id = ? AND seq <= ?", thread.id, cu);
  const provenance = minLevel(actor.effective, low?.p ?? 3);
  const m = await postMessage(db, thread, { author: actor.id, provenance, body: input.body, kind: "summary", coversUntil: cu, runId: input.runId }, clock);
  return { seq: m.seq, covers_until: cu, provenance };
}

/** Waits for a message after after_seq. Waiting on I/O costs no Worker CPU; at most 13 polls (D1 Free allows 50 queries). */
export async function waitThread(db: Sql, thread: Thread, afterSeq: number, timeoutMs: number, deps: { sleep: (ms: number) => Promise<void>; clock: () => number }) {
  const until = deps.clock() + Math.min(Math.max(timeoutMs, 0), WAIT_MAX_MS);
  for (;;) {
    const row = await db.first<{ last_seq: number }>("SELECT last_seq FROM threads WHERE id = ?", thread.id);
    if ((row?.last_seq ?? 0) > afterSeq) return { status: "new", last_seq: row!.last_seq };
    if (deps.clock() + WAIT_POLL_MS > until) return { status: "timeout", last_seq: row?.last_seq ?? 0 };
    await deps.sleep(WAIT_POLL_MS);
  }
}

/** Owner only: hides a thread from lists and stops new posts. Messages are append-only (database triggers), so nothing is erased. */
export async function archiveThread(db: Sql, slug: string, clock: () => number = now) {
  const th = await getThread(db, 3, slug);
  if (!th) throw new UserError("no such thread", "not_found");
  if (th.archived_at) return { archived: th.slug, already: true };
  await db.batch([
    { sql: "UPDATE threads SET archived_at = ? WHERE id = ? AND archived_at IS NULL", params: [clock(), th.id] },
    auditStmt({ actor: "owner", action: "thread_archive", decision: "allow", detail: { slug: th.slug, messages: th.last_seq } }, clock()),
  ]);
  return { archived: th.slug };
}

/** Owner only: brings an archived thread back (listed again, takes posts again). */
export async function unarchiveThread(db: Sql, slug: string, clock: () => number = now) {
  const th = await getThread(db, 3, slug);
  if (!th) throw new UserError("no such thread", "not_found");
  if (!th.archived_at) return { unarchived: th.slug, already: true };
  await db.batch([
    { sql: "UPDATE threads SET archived_at = NULL WHERE id = ?", params: [th.id] },
    auditStmt({ actor: "owner", action: "thread_unarchive", decision: "allow", detail: { slug: th.slug } }, clock()),
  ]);
  return { unarchived: th.slug };
}

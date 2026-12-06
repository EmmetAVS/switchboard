// Owner requests relayed by agents (DESIGN D-29). An app the owner told "send this to Muse" can ask for the request to go
// out in the owner's name. Asking grants nothing: it makes a card holding exactly what would run, mails the owner a link,
// and delivers nothing. Only the owner, with a passkey assertion bound to that card, makes it happen, and then the
// switchboard runs the stored request itself, once. The agent holds no token and nothing it says later changes what runs.
import type { Master } from "./secrets";
import type { Sql, Stmt } from "../storage/sql";
import { Level, LEVEL_NAMES, minLevel } from "../policy/levels";
import { auditStmt } from "./audit";
import { actionHash } from "./approvals";
import { Account, Agent, getAccount, getAgent } from "./registry";
import { publicAgentId } from "./agent-ids";
import { loadNames } from "./names";
import { createThread, postMessage, Thread, POST_MAX_CHARS } from "./threads";
import { FireFn, MAX_CHAIN, requestWake, selectWake, threadAboveRun } from "./runs";
import { LIMITS, createTask, getSwitch } from "./tasks";
import { mailTitle, oneLine } from "./text";
import { now, randomId, UserError } from "./ids";
import { ownerAddress } from "../mail/addresses";
import type { MailDeps } from "../mail/outbound";
import { ownerEmail, sendOwnerMail } from "../owner/email";
import { Rp, assertionStart, verifyAssertion } from "../owner/auth";

export const OWNER_REQUEST_TTL_MS = 24 * 3600_000;
export const OWNER_LIMITS = {
  pendingPerAccount: 5, perHour: 10, perDay: 30,   // per requesting account
  pendingInstall: 20, mailsPerHour: 10,            // whole install: beyond the mail limit a card is on the dashboard only
  denials: 3, denialWindowMs: 24 * 3600_000,       // this many denials stop the account's cards, and a denied request can't be re-sent
  repeatMs: 10 * 60_000,                           // the same call again soon after a decision gets that outcome, not a new card
};
export const SWEEP_PER_RUN = 2;                    // expired cards noted per cron run

export type OwnerRequestStatus = "pending" | "confirmed" | "done" | "failed" | "denied" | "expired";
export interface OwnerRequest {
  id: string; hash: string; payload: string; account_id: string; gid: string; requested_by: string; requester_level: Level; requester_chain: string;
  run_id: string | null; thread_id: string; status: OwnerRequestStatus; created_at: number; expires_at: number; decided_at: number | null;
  result: string | null; notified_at: number | null;
}
/** What runs on confirmation: stored when asked, shown on the card, and never changed. */
export interface Payload {
  kind: "task" | "ask";
  agent: string | null; capability: string | null;      // the target (an agent's stored key)
  title: string | null; text: string;
  urgent?: boolean; priority?: number; deadline?: number | null; preferFree?: boolean; budgetMinutes?: number | null; budgetTokens?: number | null;
  named_thread: string | null;                          // the thread the request named (its id), else one was made for it
}

export interface Relayer {
  account: Account; agentId: string; gid: string; grantCap: Level | null;
  level: Level;                      // what this call's writes are stamped at (account, run, task and taint): shown on the card
  reads: Level;                      // what this call can read: the requester must be able to follow its own request
  chain: string[]; runId: string | null;
}
export interface AskDeps { db: Sql; clock?: () => number; mail?: MailDeps | null; publicUrl?: string }

export type AskInput =
  | { kind: "ask"; agent: string; text: string; urgent?: boolean; thread?: Thread | null }
  | { kind: "task"; assignee?: string | null; capability?: string | null; title: string; text: string; deadline?: number | null; priority?: number;
      preferFree?: boolean; budgetMinutes?: number; budgetTokens?: number };

const CAP_RE = /^[a-z][a-z0-9-]{1,30}$/;
const iso = (t: number) => new Date(t).toISOString();
const holdersOf = (db: Sql, capability: string) => db.all<Agent>("SELECT * FROM agents WHERE status = 'active' AND capabilities LIKE ?", `%"${capability}"%`);

/** A pause on the agent that asks, or on its account's main agent (D-26). */
async function pausedFor(db: Sql, agentId: string, accountId: string) {
  return db.first<{ key: string }>("SELECT key FROM switches WHERE key = ?1 OR key = (SELECT 'pause:' || id FROM agents WHERE account_id = ?2 AND name = 'main') LIMIT 1", `pause:${agentId}`, accountId);
}

/** Why this account can't ask in the owner's name at all, or null. */
function ineligible(account: Account, grantCap: Level | null): string | null {
  if (account.status !== "active") return "this account is not active";
  if (account.trust < 2) return "a Limited account can't ask for something to be sent as the owner's request";
  if (grantCap !== null) return "a capped connector can't ask for something to be sent as the owner's request";
  if ((account.stamp_max ?? 3) < 3) return "this account's writes are never stamped Core (its stamp_max), so no confirmation can send its text as the owner's request";
  return null;
}

/** The target of a request, checked now and again at confirmation. Returns the level the request's thread may require. */
async function checkTarget(db: Sql, p: Payload, ownAccount: string, reads: Level): Promise<{ agent: Agent | null; threadMax: Level; runCap: Level | null }> {
  if (p.agent) {
    const agent = await getAgent(db, p.agent);
    const acct = agent ? await getAccount(db, agent.account_id) : null;
    if (!agent || agent.status !== "active" || !acct || acct.status !== "active") throw new UserError("no such active agent", "not_found");
    if (acct.id === ownAccount) throw new UserError("an account can't send itself an owner request", "forbidden");
    const { wake, cap } = await selectWake(db, agent.id, acct.trust, 3);
    if (p.kind === "ask" && !wake) throw new UserError(`${publicAgentId(agent)} has no wake a request could use. Use task_create with on_behalf_of instead: the task waits for it.`, "forbidden");
    return { agent, threadMax: minLevel(reads, acct.trust, cap), runCap: cap };
  }
  const holders = (await holdersOf(db, p.capability!)).filter((h) => h.account_id !== ownAccount);
  if (!holders.length) throw new UserError(`no agent outside your account has the capability ${p.capability}`, "not_found");
  const levels = await Promise.all(holders.map(async (h) => (await getAccount(db, h.account_id))?.trust ?? 1));
  return { agent: null, threadMax: minLevel(reads, ...levels), runCap: null };
}

/** A thread the request named: readable by the run it will start, and open. Never lowered to make it so. */
function checkThread(thread: Thread, agent: Agent, runCap: Level) {
  if (thread.archived_at) throw new UserError("that thread is archived", "forbidden");
  if (thread.min_trust > runCap) throw new UserError(threadAboveRun(thread.slug, thread.min_trust, publicAgentId(agent), runCap), "thread_above_run");
}

const pending = (r: OwnerRequest, slug: string, notified: boolean) => ({
  status: "pending_owner", id: r.id, thread: slug, expires_at: iso(r.expires_at), notified,
  next: `Nothing has been delivered. The owner confirms it with one tap (their passkey)${notified ? " from the mail they were just sent, or" : ", from"} the Switchboard dashboard. Tell them, and don't send it again: the outcome is posted to thread ${slug}.`,
});

/** An agent asks for a task or a request to go out as the owner's. Makes the card; delivers nothing. */
export async function askOwner(deps: AskDeps, who: Relayer, input: AskInput) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const refuse = (why: string, code = "forbidden"): never => { throw new UserError(why, code); };   // the caller audits refusals
  const no = ineligible(who.account, who.grantCap);
  if (no) refuse(no);
  if (await pausedFor(db, who.agentId, who.account.id)) refuse("this agent is paused from assigning; the owner can lift it");
  if (input.kind === "task" && (await getSwitch(db, "tasks.paused"))) refuse("tasks are paused by the owner");

  // Normalise: what is stored is exactly what would run.
  const text = String(input.text || "").trim();
  if (!text) refuse(input.kind === "ask" ? "request is empty" : "a task needs a title and text", "invalid");
  if (text.length > POST_MAX_CHARS) refuse("the text is at most 20,000 characters", "invalid");
  let p: Payload;
  if (input.kind === "ask") {
    const agent = await getAgent(db, String(input.agent || ""));
    if (!agent) refuse("no such agent", "not_found");
    p = { kind: "ask", agent: agent!.id, capability: null, title: null, text, urgent: !!input.urgent, named_thread: input.thread?.id ?? null };
  } else {
    const title = oneLine(input.title).slice(0, 120);
    if (!title) refuse("a task needs a title and text", "invalid");
    if (!!input.assignee === !!input.capability) refuse("give exactly one of assignee (an agent) or capability", "invalid");
    const agent = input.assignee ? await getAgent(db, String(input.assignee)) : null;
    if (input.assignee && !agent) refuse("no such active agent", "not_found");
    if (input.capability && !CAP_RE.test(String(input.capability))) refuse("bad capability name", "invalid");
    const deadline = input.deadline ? Number(input.deadline) : null;
    if (deadline !== null && !(deadline > t)) refuse("deadline must be in the future", "invalid");
    const num = (v: unknown, lo: number, hi: number, d: number) => Math.max(lo, Math.min(hi, Math.floor(Number(v ?? d)) || d));
    p = { kind: "task", agent: agent?.id ?? null, capability: input.capability ? String(input.capability) : null, title, text, deadline,
      priority: Math.max(0, Math.min(3, Math.floor(Number(input.priority ?? 1)) || 0)), preferFree: !!input.preferFree,
      budgetMinutes: num(input.budgetMinutes, 1, LIMITS.maxBudgetMinutes, LIMITS.budgetMinutes), budgetTokens: num(input.budgetTokens, 1000, LIMITS.maxBudgetTokens, LIMITS.budgetTokens),
      named_thread: null };
  }
  const chain = [...who.chain, who.agentId];
  if (chain.length > MAX_CHAIN) refuse("this chain is too long to pass a request on", "forbidden");
  const target = await checkTarget(db, p!, who.account.id, who.reads);
  if (p!.named_thread) checkThread((input as { thread: Thread }).thread, target.agent!, target.runCap!);

  const { hash } = await actionHash({ tool: `owner:${p.kind}`, args: { ...p, requester: who.agentId, level: who.level, chain }, accountId: who.account.id, gid: who.gid });
  // The same request again: the card that is already there, or the decision it just got.
  const last = await db.first<OwnerRequest & { slug: string }>("SELECT o.*, th.slug FROM owner_requests o JOIN threads th ON th.id = o.thread_id WHERE o.hash = ? ORDER BY o.created_at DESC LIMIT 1", hash);
  if (last) {
    if (last.status === "pending" && last.expires_at > t) return pending(last, last.slug, !!last.notified_at);
    if (last.status === "denied" && (last.decided_at ?? 0) > t - OWNER_LIMITS.denialWindowMs) refuse(`the owner denied exactly this request (${last.id}); it can't be sent again for 24 hours`);
    if ((last.status === "confirmed" || last.status === "done" || last.status === "failed") && (last.decided_at ?? 0) > t - OWNER_LIMITS.repeatMs)
      return { status: last.status === "confirmed" ? "confirmed" : last.status, id: last.id, thread: last.slug, result: last.result ? JSON.parse(last.result) : null,
        note: "The owner already confirmed exactly this request. It was not sent again." };
  }
  await expireDue(db, t);
  const n = (await db.first<Record<string, number>>(
    `SELECT (SELECT COUNT(*) FROM owner_requests WHERE account_id = ?1 AND status = 'pending' AND expires_at > ?2) AS mine,
            (SELECT COUNT(*) FROM owner_requests WHERE account_id = ?1 AND created_at > ?2 - 3600000) AS hour,
            (SELECT COUNT(*) FROM owner_requests WHERE account_id = ?1 AND created_at > ?2 - 86400000) AS day,
            (SELECT COUNT(*) FROM owner_requests WHERE account_id = ?1 AND status = 'denied' AND decided_at > ?2 - ?3) AS denied,
            (SELECT COUNT(*) FROM owner_requests WHERE status = 'pending' AND expires_at > ?2) AS everyone,
            (SELECT COUNT(*) FROM owner_requests WHERE notified_at > ?2 - 3600000) AS mails`, who.account.id, t, OWNER_LIMITS.denialWindowMs))!;
  if (n.denied >= OWNER_LIMITS.denials) refuse(`the owner denied ${n.denied} of this account's requests in the last 24 hours, so no more cards can be made for it today`);
  if (n.mine >= OWNER_LIMITS.pendingPerAccount) refuse(`${n.mine} owner requests from this account are already waiting for the owner; wait for those to be decided or to expire`);
  if (n.hour >= OWNER_LIMITS.perHour || n.day >= OWNER_LIMITS.perDay) refuse(`this account has made too many owner requests (limit ${OWNER_LIMITS.perHour} an hour, ${OWNER_LIMITS.perDay} a day)`);
  if (n.everyone >= OWNER_LIMITS.pendingInstall) refuse("too many owner requests are waiting for the owner already");

  const names = await loadNames(db);
  const fromName = names.of(who.agentId) ?? names.pub(who.agentId);
  const toName = target.agent ? names.of(target.agent.id) ?? publicAgentId(target.agent) : `capability ${p.capability}`;
  // A thread made for the card has only the switchboard's own neutral title: no request text before the owner confirms.
  const thread = p.named_thread ? (input as { thread: Thread }).thread
    : await createThread(db, { id: who.agentId, effective: 3 }, { title: `Relayed request from ${fromName} to ${toName}`, minTrust: target.threadMax }, () => t);

  const id = randomId(12);
  const row: OwnerRequest = { id, hash, payload: JSON.stringify(p), account_id: who.account.id, gid: who.gid, requested_by: who.agentId, requester_level: who.level,
    requester_chain: JSON.stringify(chain), run_id: who.runId, thread_id: thread.id, status: "pending", created_at: t, expires_at: t + OWNER_REQUEST_TTL_MS, decided_at: null, result: null, notified_at: null };
  await db.batch([
    { sql: `INSERT INTO owner_requests (id, hash, payload, account_id, gid, requested_by, requester_level, requester_chain, run_id, thread_id, status, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      params: [id, hash, row.payload, row.account_id, row.gid, row.requested_by, row.requester_level, row.requester_chain, row.run_id, row.thread_id, t, row.expires_at] },
    auditStmt({ actor: who.agentId, account_id: who.account.id, run_id: who.runId, action: "owner_request", effective_trust: who.level, decision: "needs_approval",
      detail: { id, kind: p.kind, target: p.agent ?? `capability:${p.capability}`, thread: thread.slug } }, t),
  ]);
  const notified = n.mails < OWNER_LIMITS.mailsPerHour && (await mailOwner(deps, row, p, `${fromName} (${names.pub(who.agentId)})`, target.agent ? `${toName} (${publicAgentId(target.agent)})` : toName, t));
  return pending(row, thread.slug, notified);
}

/** Tells the owner a card is waiting. No request text; a task's title only, shortened and with nothing clickable in it. */
async function mailOwner(deps: AskDeps, r: OwnerRequest, p: Payload, from: string, to: string, t: number): Promise<boolean> {
  if (!deps.mail || !deps.publicUrl) return false;
  const addr = (await ownerEmail(deps.db)) ?? (await ownerAddress(deps.db));
  if (!addr) return false;
  const text = [
    `${from} says you asked for this. Nothing happens unless you confirm it.`,
    "",
    `What: ${p.kind === "task" ? "a task" : "a request"} for ${to}`,
    ...(p.title ? [`Title: ${mailTitle(p.title)}`] : []),
    `Expires: ${iso(r.expires_at)}`,
    "",
    "Read the full text and confirm (with your passkey) or deny:",
    `${deps.publicUrl}/#approvals/${r.id}`,
    "",
    "If you didn't ask for this, deny it. Replying to this mail does nothing.",
  ].join("\n");
  try { await sendOwnerMail({ db: deps.db, mail: deps.mail, publicUrl: deps.publicUrl, clock: () => t }, addr, "Switchboard: a request is waiting for your confirmation", text); }
  catch (e) { console.error("owner request mail failed", String((e as Error)?.message ?? e)); return false; }
  await deps.db.run("UPDATE owner_requests SET notified_at = ? WHERE id = ?", t, r.id);
  return true;
}

// ---------- outcomes ----------
/**
 * The line the switchboard writes in a card's thread when it is decided, in the same batch as the status change and only if that
 * change happened. Server text only (never the request's), author 'system', and it wakes nobody.
 */
function noteStmts(where: string, params: (string | number)[], status: OwnerRequestStatus, line: string, t: number): Stmt[] {
  const pick = `SELECT o.id FROM owner_requests o WHERE ${where}`;
  const fresh = `NOT EXISTS (SELECT 1 FROM messages WHERE mid = 'or.' || o.id || '.${status}')`;
  return [
    { sql: `UPDATE threads SET last_seq = last_seq + 1, last_at = ? WHERE archived_at IS NULL AND id = (SELECT o.thread_id FROM owner_requests o WHERE o.id = (${pick}) AND ${fresh})`, params: [t, ...params] },
    { sql: `INSERT INTO messages (thread_id, seq, mid, author, provenance, kind, body, created_at)
            SELECT th.id, th.last_seq, 'or.' || o.id || '.${status}', 'system', 3, 'system', 'Owner request ' || o.id || ' ' || ?, ?
              FROM owner_requests o JOIN threads th ON th.id = o.thread_id WHERE o.id = (${pick}) AND th.archived_at IS NULL AND ${fresh}`, params: [line, t, ...params] },
  ];
}

/** Statements expiring the oldest due card (or one card by id), noting it in its thread. Used by the cron, inside its one batch. */
export function expireStmts(t: number, id: string | null = null): Stmt[] {
  const due = `o.status = 'pending' AND o.expires_at <= ?${id ? " AND o.id = ?" : ""} ORDER BY o.expires_at LIMIT 1`;
  const params = id ? [t, id] : [t];
  return [
    ...noteStmts(due, params, "expired", "expired without a decision: nothing was delivered.", t),
    { sql: `INSERT INTO audit (at, actor, account_id, action, decision, detail) SELECT ?, 'system', o.account_id, 'owner_request_expired', 'info', json_object('id', o.id) FROM owner_requests o WHERE o.id = (SELECT o.id FROM owner_requests o WHERE ${due})`, params: [t, ...params] },
    { sql: `UPDATE owner_requests SET status = 'expired', decided_at = ? WHERE id = (SELECT o.id FROM owner_requests o WHERE ${due})`, params: [t, ...params] },
  ];
}
export const sweepStmts = (t: number) => Array.from({ length: SWEEP_PER_RUN }, () => expireStmts(t)).flat();
export const DUE_OWNER_REQUEST_SQL = "SELECT 1 FROM owner_requests WHERE status = 'pending' AND expires_at <= ? LIMIT 1";
async function expireDue(db: Sql, t: number, id: string | null = null) {
  if (await db.first(`SELECT 1 FROM owner_requests WHERE status = 'pending' AND expires_at <= ?${id ? " AND id = ?" : ""} LIMIT 1`, ...(id ? [t, id] : [t]))) await db.batch(id ? expireStmts(t, id) : sweepStmts(t));
}

// ---------- the owner ----------
async function load(db: Sql, id: string, t: number): Promise<OwnerRequest> {
  await expireDue(db, t, String(id));
  const r = await db.first<OwnerRequest>("SELECT * FROM owner_requests WHERE id = ?", String(id || ""));
  if (!r) throw new UserError("no such request", "not_found");
  return r;
}

async function view(db: Sql, r: OwnerRequest) {
  const p: Payload = JSON.parse(r.payload);
  const names = await loadNames(db), chain: string[] = JSON.parse(r.requester_chain);
  const agent = p.agent ? await getAgent(db, p.agent) : null;
  const acct = agent ? await getAccount(db, agent.account_id) : null;
  const picked = agent && acct ? await selectWake(db, agent.id, acct.trust, 3) : null;
  const th = await db.first<Thread>("SELECT * FROM threads WHERE id = ?", r.thread_id);
  const label = (key: string) => ({ id: names.pub(key), name: names.of(key) });
  return {
    id: r.id, kind: p.kind, status: r.status, created_at: r.created_at, expires_at: r.expires_at, decided_at: r.decided_at,
    requested_by: label(r.requested_by), requester_level: LEVEL_NAMES[r.requester_level], chain: chain.map((k) => names.pub(k)), run: r.run_id,
    target: p.agent ? label(p.agent) : { id: `capability:${p.capability}`, name: `any agent with ${p.capability}` },
    run_cap: picked?.cap ? LEVEL_NAMES[picked.cap] : null, wake: picked ? (picked.wake?.kind ?? null) : null,
    thread: th ? { slug: th.slug, title: th.title, level: LEVEL_NAMES[th.min_trust], named: !!p.named_thread } : null,
    title: p.title, text: p.text, urgent: !!p.urgent, priority: p.priority ?? null, deadline: p.deadline ?? null,
    budget_minutes: p.budgetMinutes ?? null, budget_tokens: p.budgetTokens ?? null, prefer_free: !!p.preferFree,
    result: r.result ? names.pubDeep(JSON.parse(r.result)) : null,
  };
}

export async function getOwnerRequest(db: Sql, id: string, clock: () => number = now) {
  return view(db, await load(db, id, clock()));
}
/** What is waiting, oldest first, then the latest decisions. */
export async function listOwnerRequests(db: Sql, clock: () => number = now) {
  const t = clock();
  await expireDue(db, t);
  const rows = await db.all<OwnerRequest>(
    `SELECT * FROM (SELECT * FROM owner_requests WHERE status = 'pending' AND expires_at > ? ORDER BY created_at)
     UNION ALL SELECT * FROM (SELECT * FROM owner_requests WHERE status <> 'pending' ORDER BY decided_at DESC LIMIT 5)`, t);
  return Promise.all(rows.map((r) => view(db, r)));
}

const assertionKind = (r: OwnerRequest) => `ownerreq:${r.id}:${r.hash}` as const;
const stillPending = (r: OwnerRequest, t: number) => { if (r.status !== "pending" || r.expires_at <= t) throw new UserError(`that request is already ${r.status}`, "conflict"); };

export async function confirmStart(db: Sql, rp: Rp, id: string, clock: () => number = now) {
  const t = clock(), r = await load(db, id, t);
  stillPending(r, t);
  return assertionStart(db, rp, assertionKind(r), () => t);
}

export interface ConfirmDeps { db: Sql; master: Master; fire: FireFn; clock?: () => number; mail?: MailDeps | null }

/**
 * The owner's confirmation: a passkey assertion made for exactly this card (a recent sign-in or step-up is not enough). The
 * card moves out of 'pending' in one conditional update, so it runs at most once; then the stored request runs as the owner's.
 */
export async function confirmFinish(deps: ConfirmDeps, rp: Rp, id: string, input: { challenge_id: string; response: any }) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const r = await load(db, id, t);
  stillPending(r, t);
  await verifyAssertion(db, rp, assertionKind(r), input, t);
  const moved = await db.run("UPDATE owner_requests SET status = 'confirmed', decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ? AND hash = ?", t, r.id, t, r.hash);
  if (moved.changes !== 1) throw new UserError("that request was just decided or expired", "conflict");
  await db.batch([auditStmt({ actor: "owner", account_id: r.account_id, action: "owner_request_confirm", effective_trust: 3, decision: "allow", detail: { id: r.id, relayed_by: r.requested_by } }, t)]);

  let status: "done" | "failed" = "done", result: Record<string, unknown>, line: string;
  try {
    result = await execute(deps, r, t);
    if (result.failed) { status = "failed"; line = `was confirmed by the owner, but: ${String(result.failed)}`; }
    else line = result.task_id ? `was confirmed by the owner: task ${result.task_id} was created.` : "was confirmed by the owner and delivered as their request.";
  } catch (e) {
    const why = e instanceof UserError ? e.message : "something went wrong while sending it";
    if (!(e instanceof UserError)) console.error("owner request failed", String((e as Error)?.message ?? e));
    status = "failed"; result = { failed: why }; line = `was confirmed by the owner, but could not be sent: ${why}`;
  }
  const done = deps.clock?.() ?? now();
  await db.batch([
    { sql: "UPDATE owner_requests SET status = ?, result = ? WHERE id = ? AND status = 'confirmed'", params: [status, JSON.stringify(result), r.id] },
    ...noteStmts("o.id = ? AND o.status = ?", [r.id, status], status, line, done),
    auditStmt({ actor: "owner", account_id: r.account_id, action: "owner_request_result", effective_trust: 3, decision: status === "done" ? "allow" : "warn", detail: { id: r.id, ...result } }, done),
  ]);
  return getOwnerRequest(db, r.id, () => done);
}

/** Runs the stored request as the owner's. Everything that could have changed since it was asked is checked again. */
async function execute(deps: ConfirmDeps, r: OwnerRequest, t: number): Promise<Record<string, unknown>> {
  const { db } = deps, p: Payload = JSON.parse(r.payload);
  const grant = await db.first<{ revoked_at: number | null }>("SELECT revoked_at FROM grants WHERE gid = ?", r.gid);
  if (!grant || grant.revoked_at) throw new UserError("the connection that asked was revoked since", "forbidden");
  const account = await getAccount(db, r.account_id);
  const no = account ? ineligible(account, null) : "the account that asked is gone";
  if (no) throw new UserError(no, "forbidden");
  if ((await getAgent(db, r.requested_by))?.status !== "active") throw new UserError("the agent that asked was retired since", "forbidden");
  if (await pausedFor(db, r.requested_by, r.account_id)) throw new UserError("the agent that asked was paused since", "forbidden");
  if (p.kind === "task" && (await getSwitch(db, "tasks.paused"))) throw new UserError("tasks are paused", "forbidden");
  const target = await checkTarget(db, p, r.account_id, 3);
  const thread = await db.first<Thread>("SELECT * FROM threads WHERE id = ?", r.thread_id);
  if (!thread || thread.archived_at) throw new UserError("the thread of this request was archived since", "forbidden");
  const taskDeps = { db, clock: () => t, mail: deps.mail, master: deps.master, fire: deps.fire };

  if (p.kind === "task") {
    const made: any = await createTask(taskDeps, { kind: "owner" }, { assignee: p.agent, capability: p.capability, title: p.title!, text: p.text, deadline: p.deadline, priority: p.priority,
      preferFree: p.preferFree, budgetMinutes: p.budgetMinutes ?? undefined, budgetTokens: p.budgetTokens ?? undefined, relay: { by: r.requested_by, requestId: r.id, thread } });
    if (made.duplicate) return { task_id: made.task_id, duplicate: true };
    return { task_id: made.task_id, seq: made.seq, wake: made.wake, ...(made.note ? { note: made.note } : {}) };
  }
  checkThread(thread, target.agent!, target.runCap!);
  const msg = await postMessage(db, thread, { author: "owner", provenance: 3, body: p.text, ownerRequest: { id: r.id, relayedBy: r.requested_by } }, () => t);
  const w = await requestWake(db, { master: deps.master, fire: deps.fire, clock: () => t, mail: deps.mail },
    { accountId: "owner", agentId: "owner", effective: 3, chain: [], chainLevels: [], run: null },
    { agentId: target.agent!.id, request: p.text, urgent: p.urgent, threadId: thread.id, requestInThread: true, relay: { by: r.requested_by, seq: msg.seq } });
  const sent = String(w.fire_status).startsWith("2");
  return { seq: msg.seq, run_id: w.run_id, cap: w.cap, wake: w.fire_status, ...(sent ? {} : { failed: `the message is in the thread, but the wake didn't go through (${w.fire_status})` }) };
}

/** The owner says no. Needs only their signed-in session. */
export async function denyOwnerRequest(db: Sql, id: string, clock: () => number = now) {
  const t = clock(), r = await load(db, id, t);
  stillPending(r, t);
  const res = await db.batch([
    { sql: "UPDATE owner_requests SET status = 'denied', decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ? RETURNING id", params: [t, r.id, t] },
    ...noteStmts("o.id = ? AND o.status = 'denied'", [r.id], "denied", "was denied by the owner: nothing was delivered. Don't send it again.", t),
  ]);
  if (!res[0].length) throw new UserError("that request was just decided or expired", "conflict");
  await db.batch([auditStmt({ actor: "owner", account_id: r.account_id, action: "owner_request_deny", decision: "deny", detail: { id: r.id } }, t)]);
  return getOwnerRequest(db, r.id, () => t);
}

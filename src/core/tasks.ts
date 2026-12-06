// Tasks (DESIGN D-18): a thread plus who should do it, at what trust, by when, and at what cost. Push (a wake when the
// assignee has one) and pull (task_claim leases for workers such as the home-PC runner). Every runaway limit lives here.
import type { Master } from "./secrets";
import type { Sql, Stmt } from "../storage/sql";
import { Level, LEVEL_NAMES, minLevel } from "../policy/levels";
import { auditStmt } from "./audit";
import { getAccount, getAgent, getMainAgent, Agent } from "./registry";
import { publicAgentId, publicIds } from "./agent-ids";
import { createThread, postMessage, Thread } from "./threads";
import { oneLine } from "./text";
import { FireFn, requestWake, selectWake, type Run } from "./runs";
import { now, randomId, UserError } from "./ids";
import { ownerAddress } from "../mail/addresses";
import type { MailDeps } from "../mail/outbound";

export interface Task {
  id: string; thread_id: string; title: string; assigner: string; assigner_account: string | null; assignee_agent: string | null; capability: string | null;
  status: "open" | "claimed" | "done" | "failed" | "cancelled"; priority: number; deadline: number | null; prefer_free: number; cap: Level; chain: string; depth: number;
  parent_task_id: string | null; dedupe_key: string; budget_minutes: number; budget_tokens: number; tokens_used: number; worked_ms: number;
  claimed_by: string | null; claimed_at: number | null; lease_until: number | null; last_beat: number | null; attempts: number;
  result_seq: number | null; fail_reason: string | null; created_at: number; finished_at: number | null;
  relayed_by: string | null; owner_request_id: string | null;   // an owner request an agent passed on and the owner confirmed (D-29)
}

export const LIMITS = {
  maxDepth: 3,                    // chain length, assigner included
  maxOpenPerAssigner: 20,
  tasksPerHour: 30,               // per assignee, unless agent_quotas says otherwise
  freeHoursPerDay: 8,             // per assignee on a free-cost account, unless agent_quotas says otherwise
  budgetMinutes: 60, maxBudgetMinutes: 480,
  budgetTokens: 200_000, maxBudgetTokens: 2_000_000,
  leaseMs: 5 * 60 * 1000,
  maxAttempts: 3,                 // lost leases before the task fails
  maxConcurrentClaims: 2,         // per agent
  spikeCount: 10, spikeWindowMs: 10 * 60 * 1000,
  freeGraceMs: 30 * 60 * 1000, freeGraceDeadlineMs: 60 * 60 * 1000,
};

export type Assigner =
  | { kind: "owner" }
  | { kind: "agent"; agentId: string; accountId: string; level: Level; chain: string[]; parentTaskId: string | null; run?: Run | null };

export interface TaskDeps { db: Sql; clock?: () => number; mail?: MailDeps | null; master?: Master; fire?: FireFn }

const CAP_RE = /^[a-z][a-z0-9-]{1,30}$/;
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// ---------- owner switches ----------
export async function getSwitch(db: Sql, key: string) { return (await db.first<{ value: string }>("SELECT value FROM switches WHERE key = ?", key))?.value ?? null; }
async function setSwitch(db: Sql, key: string, value: string | null, t: number) {
  if (value === null) await db.run("DELETE FROM switches WHERE key = ?", key);
  else await db.run("INSERT INTO switches (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at", key, value, t);
}
/** Owner: the "pause all tasks" switch. Stops creation and claims; in-flight tasks may still finish. */
export async function setTasksPaused(db: Sql, paused: boolean, clock: () => number = now) {
  await setSwitch(db, "tasks.paused", paused ? "1" : null, clock());
  await db.batch([auditStmt({ actor: "owner", action: "registry.config", decision: "allow", detail: { tasks_paused: paused } })]);
}
/** Owner: lift an automatic (or manual) pause on one assigner. */
export async function setAssignerPaused(db: Sql, assigner: string, reason: string | null, clock: () => number = now) {
  // The pause is keyed by the agent's stored key, so any form of its id (D-25) pauses the same agent.
  const key = (await getAgent(db, assigner))?.id ?? assigner;
  await setSwitch(db, `pause:${key}`, reason, clock());
}
/** Owner: who an account's agents may assign to (D-26: per account). Patterns name targets: an agent id, 'account:<id>', 'capability:<x>', '*'. */
export async function setAllowList(db: Sql, subjectIn: string, patternsIn: string[], clock: () => number = now) {
  // Entries are stored by the agent's key, so an entry typed in any form of an agent's id (D-25: new, or pre-D-25) means that agent
  // and keeps meaning it. An agent id that names nobody is refused, so an entry can never later match a different agent.
  const subject = (await getAccount(db, subjectIn))?.id;
  if (!subject) throw new UserError((await getAgent(db, subjectIn)) ? "allow-lists are per account (D-26): set it on the agent's account" : "subject must be an account id", "not_found");
  const patterns: string[] = [];
  for (const p0 of patternsIn) {
    const p = String(p0).trim().toLowerCase();
    if (!(p === "*" || /^(account:|capability:)?[a-z][a-z0-9.-]{1,60}$/.test(p))) throw new UserError(`bad pattern '${p0}'`);
    if (p === "*" || p.startsWith("account:") || p.startsWith("capability:")) { patterns.push(p); continue; }
    const ag = await getAgent(db, p);
    if (!ag) throw new UserError(`no such agent '${p0}'`, "not_found");
    patterns.push(ag.id);
  }
  await db.batch([{ sql: "DELETE FROM task_allow WHERE subject = ?", params: [subject] },
    ...patterns.map((p) => ({ sql: "INSERT INTO task_allow (subject, pattern, created_at) VALUES (?, ?, ?)", params: [subject, p, clock()] })),
    auditStmt({ actor: "owner", action: "registry.config", decision: "allow", detail: { task_allow: subject, patterns } })]);
}
export async function setCapabilities(db: Sql, agentIdIn: string, caps: string[]) {
  const agent = await getAgent(db, agentIdIn);
  if (!agent) throw new UserError("no such agent", "not_found");
  for (const c of caps) if (!CAP_RE.test(c)) throw new UserError(`bad capability '${c}'`);
  await db.run("UPDATE agents SET capabilities = ? WHERE id = ?", JSON.stringify([...new Set(caps)]), agent.id);
}
export async function setQuota(db: Sql, agentIdIn: string, q: { tasksPerHour?: number | null; hoursPerDay?: number | null }) {
  const agent = await getAgent(db, agentIdIn);
  if (!agent) throw new UserError("no such agent", "not_found");
  const agentId = agent.id;
  await db.run("INSERT INTO agent_quotas (agent_id, tasks_per_hour, hours_per_day) VALUES (?, ?, ?) ON CONFLICT(agent_id) DO UPDATE SET tasks_per_hour = excluded.tasks_per_hour, hours_per_day = excluded.hours_per_day",
    agentId, q.tasksPerHour ?? null, q.hoursPerDay ?? null);
}

/** Owner alert: always audited (the dashboard lists these); emailed too when agent email is on. */
export async function notifyOwner(db: Sql, mail: MailDeps | null | undefined, subject: string, text: string, t: number) {
  await db.batch([auditStmt({ actor: "system", action: "owner_alert", decision: "warn", detail: { subject, text: text.slice(0, 500) } }, t)]);
  if (!mail?.domain) return;
  const to = await ownerAddress(db);
  if (!to) return;
  try { await mail.send("cloudflare", { from: { name: "Switchboard", email: `switchboard@${mail.domain}` }, to, subject: `[switchboard] ${subject}`, text, headers: { "Message-ID": `<alert.${t}.${randomId(4).replace(/[^A-Za-z0-9]/g, "")}@${mail.domain}>` } }); } catch {}
}

const agentLevel = async (db: Sql, a: Agent): Promise<Level> => (await getAccount(db, a.account_id))?.trust ?? 1;   // the account's (D-26)
const isFree = async (db: Sql, accountId: string) => (await getAccount(db, accountId))?.cost === "free";

async function quotaFor(db: Sql, agentId: string) {
  const q = await db.first<{ tasks_per_hour: number | null; hours_per_day: number | null }>("SELECT * FROM agent_quotas WHERE agent_id = ?", agentId);
  const ag = await getAgent(db, agentId);
  const free = ag ? await isFree(db, ag.account_id) : false;
  return { tph: q?.tasks_per_hour ?? LIMITS.tasksPerHour, hpd: q?.hours_per_day ?? (free ? LIMITS.freeHoursPerDay : null) };
}

async function allowed(db: Sql, a: Extract<Assigner, { kind: "agent" }>, target: { agent?: Agent; capability?: string }) {
  // Per account only (D-26): every agent of an account shares its trust, and a session can act as any agent whose run it was given, so a
  // per-agent entry would be per-agent privilege. Rows with an agent as subject (from before D-26) grant nothing.
  const rows = await db.all<{ pattern: string }>("SELECT pattern FROM task_allow WHERE subject = ?", a.accountId);
  const pats = new Set(rows.map((r) => r.pattern));
  if (pats.has("*")) return true;
  if (target.agent) return pats.has(target.agent.id) || pats.has(`account:${target.agent.account_id}`);
  return pats.has(`capability:${target.capability}`);
}

// ---------- create ----------
export async function createTask(deps: TaskDeps, assigner: Assigner, input: {
  assignee?: string | null; capability?: string | null; title: string; text: string; deadline?: number | null; priority?: number;
  preferFree?: boolean; budgetMinutes?: number; budgetTokens?: number;
  /** An owner request the owner confirmed (D-29): who passed it on, its id, and the thread made for it when it was asked. */
  relay?: { by: string; requestId: string; thread: Thread };
}) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const who = assigner.kind === "owner" ? "owner" : assigner.agentId;
  const pubKey = async (key: string) => { const a = await getAgent(db, key); return a ? publicAgentId(a) : key; };   // for messages a person reads
  const refuse = async (why: string, code = "forbidden") => {
    await db.batch([auditStmt({ actor: who, account_id: assigner.kind === "agent" ? assigner.accountId : null, action: "task_create", decision: "deny", detail: { why } }, t)]);
    throw new UserError(why, code);
  };
  if (await getSwitch(db, "tasks.paused")) await refuse("tasks are paused by the owner");
  if (assigner.kind === "agent") {
    // A pause on the acting agent, or on the account's main agent (which every connection is until it checks in to a run), stops it:
    // checking in as a sibling never gets around a pause (D-26).
    const pause = await db.first<{ key: string; value: string }>(
      "SELECT key, value FROM switches WHERE key = ?1 OR key = (SELECT 'pause:' || id FROM agents WHERE account_id = ?2 AND name = 'main') LIMIT 1", `pause:${assigner.agentId}`, assigner.accountId);
    if (pause) await refuse(`${await pubKey(pause.key.slice(6))} is paused from assigning tasks (${pause.value}); the owner can lift it`);
  }

  const relay = assigner.kind === "owner" ? input.relay : undefined;
  const title = oneLine(input.title).slice(0, 120), text = String(input.text || "").trim();
  if (!title || !text) throw new UserError("a task needs a title and text");
  if (text.length > 20000) throw new UserError("task text is at most 20,000 characters");
  if (!!input.assignee === !!input.capability) throw new UserError("give exactly one of assignee (an agent) or capability");
  let agent: Agent | undefined, capability: string | undefined;
  if (input.assignee) {
    agent = (await getAgent(db, String(input.assignee))) ?? undefined;
    const acct = agent ? await getAccount(db, agent.account_id) : null;
    if (!agent || agent.status !== "active" || !acct || acct.status !== "active") throw new UserError("no such active agent", "not_found");
  } else {
    capability = String(input.capability);
    if (!CAP_RE.test(capability)) throw new UserError("bad capability name");
  }
  const priority = Math.max(0, Math.min(3, Math.floor(Number(input.priority ?? 1)) || 0));
  const budgetMinutes = Math.max(1, Math.min(LIMITS.maxBudgetMinutes, Math.floor(Number(input.budgetMinutes ?? LIMITS.budgetMinutes)) || LIMITS.budgetMinutes));
  const budgetTokens = Math.max(1000, Math.min(LIMITS.maxBudgetTokens, Math.floor(Number(input.budgetTokens ?? LIMITS.budgetTokens)) || LIMITS.budgetTokens));
  const deadline = input.deadline ? Number(input.deadline) : null;
  if (deadline !== null && !(deadline > t)) throw new UserError("deadline must be in the future");

  const cap: Level = assigner.kind === "owner" ? 3 : assigner.level;
  const chain = assigner.kind === "owner" ? ["owner"] : [...assigner.chain, assigner.agentId];
  if (assigner.kind === "agent") {
    if (!(await allowed(db, assigner, { agent, capability }))) await refuse(`${await pubKey(assigner.agentId)} may not assign to ${agent ? publicAgentId(agent) : `capability ${capability}`} (not on its allow-list)`);
    if (chain.length > LIMITS.maxDepth) await refuse(`delegation depth ${chain.length} is over the limit of ${LIMITS.maxDepth}`);
    if (agent && chain.includes(agent.id)) await refuse(`cycle: ${publicAgentId(agent)} is already in this task's chain (${chain.map(await publicIds(db, chain)).join(" -> ")})`);
    // The runaway limits on assigning count the whole account (D-26): a sibling agent is not a fresh budget.
    const open = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE assigner_account = ? AND status IN ('open', 'claimed')", assigner.accountId);
    if ((open?.n ?? 0) >= LIMITS.maxOpenPerAssigner) await refuse(`${assigner.accountId} already has ${open!.n} open tasks (limit ${LIMITS.maxOpenPerAssigner})`);
  }
  const dedupeKey = await sha(JSON.stringify([who, agent?.id ?? `cap:${capability}`, norm(title), norm(text), ...(relay ? [relay.by] : [])]));
  const dup = await db.first<Task>("SELECT * FROM tasks WHERE dedupe_key = ? AND status IN ('open', 'claimed') LIMIT 1", dedupeKey);
  if (dup) return { duplicate: true, task_id: dup.id, status: dup.status };
  if (assigner.kind === "agent") {
    const recent = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE assigner_account = ? AND created_at > ?", assigner.accountId, t - LIMITS.spikeWindowMs);
    if ((recent?.n ?? 0) >= LIMITS.spikeCount) {
      const main = (await getMainAgent(db, assigner.accountId))?.id ?? who;   // pausing main pauses the account's every agent
      await setAssignerPaused(db, main, `rate spike: ${recent!.n} tasks in ${LIMITS.spikeWindowMs / 60000} minutes`, () => t);
      const whoPub = await pubKey(main);
      await notifyOwner(db, deps.mail, `${whoPub} was paused from assigning tasks`,
        `${whoPub} created ${recent!.n} tasks in ${LIMITS.spikeWindowMs / 60000} minutes, so it was paused automatically. Its open tasks still run. Lift the pause from the dashboard if this was expected.`, t);
      await refuse(`${whoPub} is now paused: too many tasks too fast (${recent!.n} in ${LIMITS.spikeWindowMs / 60000} minutes); the owner was told`);
    }
  }
  if (agent) {
    const q = await quotaFor(db, agent.id);
    const lastHour = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE assignee_agent = ? AND created_at > ?", agent.id, t - 3600_000);
    if ((lastHour?.n ?? 0) >= q.tph) await refuse(`${publicAgentId(agent)} has had ${lastHour!.n} tasks this hour (quota ${q.tph})`);
  }

  // The thread is readable by the assigner and the assignee (or every agent with the capability), never above the cap.
  let minTrust: Level;
  if (agent) minTrust = minLevel(cap, await agentLevel(db, agent));
  else {
    let holders = await db.all<Agent>("SELECT * FROM agents WHERE status = 'active' AND capabilities LIKE ?", `%"${capability}"%`);
    if (relay) {   // the relaying account can't work it (D-29), so it doesn't count
      const own = (await getAgent(db, relay.by))?.account_id;
      holders = holders.filter((h) => h.account_id !== own);
      if (!holders.length) await refuse(`no agent outside the account that passed this on has the capability ${capability}`);
    }
    const levels = await Promise.all(holders.map((h) => agentLevel(db, h)));
    minTrust = minLevel(cap, ...levels);
  }
  // The run this task's wake starts must be able to read it (D-29): with only a wake capped lower, the thread is made readable at
  // that cap, and the assigner is told the task runs there. Only ever for this new thread.
  const push = agent && deps.fire && deps.master ? await selectWake(db, agent.id, await agentLevel(db, agent), cap) : null;
  const runsAt = push?.cap ?? null, lowered = runsAt !== null && runsAt < minTrust;
  if (lowered) minTrust = runsAt!;
  // A relayed request already has its thread, made when it was asked: it must still fit, and is never lowered to make it fit.
  if (relay && relay.thread.min_trust > minTrust) await refuse(lowered ? `the run this task would start is capped at ${LEVEL_NAMES[runsAt!]} and couldn't read its thread`
    : `the thread of this request is readable only at ${LEVEL_NAMES[relay.thread.min_trust]}, above who it is for`);
  const thread = relay?.thread ?? await createThread(db, { id: who, effective: cap }, { title: `Task: ${title}`, minTrust }, () => t);
  const posted = await postMessage(db, thread, { author: who, provenance: cap, body: text, ownerRequest: relay ? { id: relay.requestId, relayedBy: relay.by } : null }, () => t);
  const id = randomId(12);
  await db.batch([
    { sql: `INSERT INTO tasks (id, thread_id, title, assigner, assigner_account, assignee_agent, capability, status, priority, deadline, prefer_free, cap, chain, depth,
              parent_task_id, dedupe_key, budget_minutes, budget_tokens, created_at, relayed_by, owner_request_id) VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      params: [id, thread.id, title, who, assigner.kind === "agent" ? assigner.accountId : null, agent?.id ?? null, capability ?? null, priority, deadline,
        input.preferFree ? 1 : 0, cap, JSON.stringify(chain), chain.length, assigner.kind === "agent" ? assigner.parentTaskId : null, dedupeKey, budgetMinutes, budgetTokens, t,
        relay?.by ?? null, relay?.requestId ?? null] },
    auditStmt({ actor: who, account_id: assigner.kind === "agent" ? assigner.accountId : null, action: "task_create", effective_trust: cap, decision: "allow",
      detail: { task: id, to: agent?.id ?? `capability:${capability}`, cap: LEVEL_NAMES[cap], chain, ...(relay ? { relayed_by: relay.by, owner_request: relay.requestId } : {}) } }, t),
  ]);
  // Push, when the assignee can be woken: the wake follows the usual chain rule (capped task, or refused).
  let wake: string | null = null;
  if (agent && deps.fire && deps.master && (await db.first("SELECT 1 FROM wakes WHERE agent_id = ?", agent.id))) {
    try {
      const w = await requestWake(db, { master: deps.master, fire: deps.fire, clock: () => t, mail: deps.mail },
        { accountId: assigner.kind === "agent" ? assigner.accountId : "owner", agentId: who, effective: cap, chain: chain.slice(0, -1), chainLevels: chain.slice(0, -1).map(() => cap), run: assigner.kind === "agent" ? assigner.run ?? null : null },
        { agentId: agent.id, request: `Task ${id} was assigned to you: "${title}". Claim it with task_claim, then read thread ${thread.slug}.`, threadId: thread.id, requestInThread: true, task: { id, title },
          ...(relay ? { relay: { by: relay.by, seq: posted.seq } } : {}) });
      wake = w.fire_status;
    } catch (e) { wake = e instanceof UserError ? e.message : "wake failed"; }
  }
  return { task_id: id, thread: thread.slug, seq: posted.seq, cap: LEVEL_NAMES[cap], chain: chain.map(await publicIds(db, chain)), wake,
    ...(runsAt !== null ? { runs_at: LEVEL_NAMES[runsAt] } : {}),
    ...(lowered ? { note: `The wake for ${publicAgentId(agent!)} is capped at ${LEVEL_NAMES[runsAt!]}, so this task runs at ${LEVEL_NAMES[runsAt!]}, and its thread is readable by ${LEVEL_NAMES[runsAt!]} agents.` } : {}) };
}

// ---------- leases and sweeps ----------
/** Puts lost-lease tasks back in the queue (or fails them after too many attempts), one batch per task. */
export async function requeueLost(db: Sql, lost: Task[], t: number) {
  let requeued = 0;
  for (const k of lost) {
    const fail = k.attempts >= LIMITS.maxAttempts;
    const r = await db.run(fail
      ? "UPDATE tasks SET status = 'failed', fail_reason = ?, finished_at = ? WHERE id = ? AND status = 'claimed' AND attempts = ? AND lease_until <= ?"
      : "UPDATE tasks SET status = 'open', claimed_by = NULL, lease_until = NULL, fail_reason = ?, last_beat = NULL WHERE id = ? AND status = 'claimed' AND attempts = ? AND lease_until <= ?",
      ...(fail ? [`lease lost ${k.attempts} times`, t] : [`lease lost by ${k.claimed_by}`]), k.id, k.attempts, t);
    if (!r.changes) continue;
    requeued++;
    await db.batch([auditStmt({ actor: "system", action: "task_lease_lost", decision: "warn", detail: { task: k.id, by: k.claimed_by, attempts: k.attempts, failed: fail } }, t)]);
  }
  return requeued;
}
export const DEADLINE_SQL = "UPDATE tasks SET status = 'failed', fail_reason = 'deadline passed', finished_at = ? WHERE status = 'open' AND deadline IS NOT NULL AND deadline <= ?";

/** Expired leases go back to the queue (or fail after too many); open tasks past their deadline fail. */
export async function sweepTasks(db: Sql, clock: () => number = now) {
  const t = clock();
  const lost = await db.all<Task>("SELECT * FROM tasks WHERE status = 'claimed' AND lease_until <= ? LIMIT 200", t);
  const requeued = await requeueLost(db, lost, t);
  await db.run(DEADLINE_SQL, t, t);
  return requeued;
}

export interface Claimant { agentId: string; accountId: string; level: Level; accountTrust?: Level; grantCap?: Level | null; sessionId?: string; attempt?: number }

export const NEEDS_CAPPED = "needs capped connector";

/**
 * A task capped below the claimant's account may only be claimed through a capped connector at or below the task's
 * cap (the capped-wake pattern, D-02). A claim on the full grant would leave every other session on that login
 * uncapped, so it is refused.
 */
export function connectorFits(c: Claimant, k: Pick<Task, "cap">): boolean {
  const trust = c.accountTrust ?? c.level;
  if (k.cap >= trust) return true;
  return c.grantCap !== null && c.grantCap !== undefined && c.grantCap <= k.cap;
}

async function claimable(db: Sql, c: Claimant, k: Task, t: number, free: boolean): Promise<string | null> {
  const chain: string[] = JSON.parse(k.chain);
  if (chain.includes(c.agentId)) return "cycle";
  // An account never works the owner request it passed on itself: that would turn its own claim into the owner's word (D-29).
  if (k.relayed_by && (await getAgent(db, k.relayed_by))?.account_id === c.accountId) return "cycle";
  if (!connectorFits(c, k)) return NEEDS_CAPPED;
  const th = await db.first<Thread>("SELECT * FROM threads WHERE id = ?", k.thread_id);
  if (!th || th.min_trust > c.level) return "above level";
  if (k.prefer_free && !free && t - k.created_at < LIMITS.freeGraceMs && !(k.deadline && k.deadline - t < LIMITS.freeGraceDeadlineMs)) return "kept for free workers";
  return null;
}

export async function claimTask(deps: TaskDeps, c: Claimant, input: { taskId?: string | null } = {}) {
  const { db } = deps, t = deps.clock?.() ?? now();
  if (await getSwitch(db, "tasks.paused")) throw new UserError("tasks are paused by the owner", "forbidden");
  await sweepTasks(db, () => t);
  const me = await getAgent(db, c.agentId);
  if (!me) throw new UserError("no such agent", "not_found");
  const caps: string[] = JSON.parse(me.capabilities || "[]");
  const q = await quotaFor(db, c.agentId);
  const holding = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE claimed_by = ? AND status = 'claimed'", c.agentId);
  if ((holding?.n ?? 0) >= LIMITS.maxConcurrentClaims) throw new UserError(`you already hold ${holding!.n} tasks (limit ${LIMITS.maxConcurrentClaims}); finish one first`, "forbidden");
  const claims = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM tasks WHERE claimed_by = ? AND claimed_at > ?", c.agentId, t - 3600_000);
  if ((claims?.n ?? 0) >= q.tph) throw new UserError(`claim quota reached (${q.tph} tasks an hour)`, "forbidden");
  if (q.hpd !== null) {
    const worked = await db.first<{ ms: number | null }>("SELECT SUM(worked_ms) AS ms FROM tasks WHERE claimed_by = ? AND claimed_at > ?", c.agentId, t - 86400_000);
    if ((worked?.ms ?? 0) >= q.hpd * 3600_000) throw new UserError(`compute quota reached (${q.hpd} hours a day)`, "forbidden");
  }
  const free = await isFree(db, c.accountId);
  const placeholders = caps.map(() => "?").join(",");
  const candidates = await db.all<Task>(
    `SELECT * FROM tasks WHERE status = 'open' AND (assignee_agent = ? ${caps.length ? `OR capability IN (${placeholders})` : ""}) ${input.taskId ? "AND id = ?" : ""}
       ORDER BY priority DESC, deadline IS NULL, deadline, created_at LIMIT 50`,
    c.agentId, ...caps, ...(input.taskId ? [input.taskId] : []));
  const skipped: Record<string, number> = {};
  for (const k of candidates) {
    const why = await claimable(db, c, k, t, free);
    if (why) { skipped[why] = (skipped[why] ?? 0) + 1; continue; }
    const [claimed] = await db.batch([
      { sql: `UPDATE tasks SET status = 'claimed', claimed_by = ?1, claimed_at = ?2, lease_until = ?3, last_beat = ?2, attempts = attempts + 1, fail_reason = NULL
          WHERE id = ?4 AND status = 'open' AND (deadline IS NULL OR deadline > ?2)
          AND (?5 IS NULL OR EXISTS (SELECT 1 FROM mcp_sessions AS s LEFT JOIN tasks AS held ON held.id = s.task_id
              WHERE s.id = ?5 AND s.account_id = ?6 AND NOT (held.status IS 'claimed' AND held.lease_until > ?2)))
          AND (SELECT count(*) FROM tasks WHERE claimed_by = ?1 AND status = 'claimed') < ?7
          AND (SELECT count(*) FROM tasks WHERE claimed_by = ?1 AND claimed_at > ?8) < ?9
          AND (?10 IS NULL OR COALESCE((SELECT sum(worked_ms) FROM tasks WHERE claimed_by = ?1 AND claimed_at > ?11), 0) < ?10)
          RETURNING id`, params: [c.agentId, t, t + LIMITS.leaseMs, k.id, c.sessionId ?? null, c.accountId,
        LIMITS.maxConcurrentClaims, t - 3600_000, q.tph, q.hpd === null ? null : q.hpd * 3600_000, t - 86400_000] },
      { sql: `UPDATE mcp_sessions SET task_id = CASE WHEN id = ? THEN ? ELSE NULL END
          WHERE (id = ? OR task_id = ?) AND changes() = 1`, params: [c.sessionId ?? null, k.id, c.sessionId ?? null, k.id] },
    ]);
    if (!claimed.length) continue;
    await db.batch([auditStmt({ actor: c.agentId, account_id: c.accountId, action: "task_claim", effective_trust: minLevel(c.level, k.cap), decision: "allow", detail: { task: k.id, cap: k.cap, chain: JSON.parse(k.chain) } }, t)]);
    const th = (await db.first<Thread>("SELECT * FROM threads WHERE id = ?", k.thread_id))!;
    const msgs = await db.all<{ body: string; provenance: number; author: string }>("SELECT body, provenance, author FROM messages WHERE thread_id = ? ORDER BY seq LIMIT 20", k.thread_id);
    // A relayed owner request's text is the message the owner confirmed, whatever else was posted in its thread first (D-29).
    const confirmed = k.owner_request_id ? await db.first<{ body: string; provenance: number; seq: number }>("SELECT body, provenance, seq FROM messages WHERE thread_id = ? AND owner_request_id = ? ORDER BY seq LIMIT 1", k.thread_id, k.owner_request_id) : null;
    const chainKeys: string[] = JSON.parse(k.chain), pub = await publicIds(db, [k.assigner, k.relayed_by, ...chainKeys]);
    return {
      task_id: k.id, title: k.title, thread: th.slug, cap: LEVEL_NAMES[k.cap], text: (k.owner_request_id ? confirmed?.body : msgs[0]?.body) ?? "", from: pub(k.assigner), chain: chainKeys.map(pub),
      ...(k.relayed_by ? { owner_request: { relayed_by: pub(k.relayed_by), confirmed: "passkey", message: confirmed?.seq ?? null } } : {}),
      deadline: k.deadline ? new Date(k.deadline).toISOString() : null, budget: { minutes: k.budget_minutes, tokens: k.budget_tokens },
      lease_until: new Date(t + LIMITS.leaseMs).toISOString(),
      next: "Heartbeat at least every 4 minutes with task_heartbeat. Finish with task_complete (the result is posted to the thread) or task_fail.",
      min_provenance: msgs.length ? minLevel(th.provenance, ...msgs.map((m) => m.provenance)) : th.provenance,
    };
  }
  if (skipped[NEEDS_CAPPED]) {
    await db.batch([auditStmt({ actor: c.agentId, account_id: c.accountId, action: "task_claim", decision: "deny", detail: { why: NEEDS_CAPPED, tasks: skipped[NEEDS_CAPPED] } }, t)]);
    throw new UserError(`${NEEDS_CAPPED}: ${skipped[NEEDS_CAPPED]} task(s) for you are capped below this account's trust. Claim them through the capped connector ` +
      `(/api/mcp/${c.accountId}/cap/<level>), not the full one.`, "needs_capped");
  }
  return { task_id: null, skipped };
}

async function mine(db: Sql, c: Claimant, taskId: string, t: number): Promise<Task> {
  const k = await db.first<Task>("SELECT * FROM tasks WHERE id = ?", String(taskId || ""));
  if (!k || k.claimed_by !== c.agentId || (c.attempt !== undefined && k.attempts !== c.attempt)) throw new UserError("no task with that id is claimed by you", "not_found");
  if (k.status !== "claimed") throw new UserError(`that task is ${k.status}`, "forbidden");
  if ((k.lease_until ?? 0) <= t) { await sweepTasks(db, () => t); throw new UserError("your lease expired; the task went back to the queue", "forbidden"); }
  return k;
}

/** Charges time since the last beat and checks both budgets. Over budget: the task fails here. */
async function charge(db: Sql, k: Task, tokens: number | undefined, t: number) {
  const worked = k.worked_ms + Math.max(0, t - (k.last_beat ?? t));
  const used = Math.max(k.tokens_used, Math.floor(Number(tokens) || 0));
  const over = worked > k.budget_minutes * 60_000 ? `time budget of ${k.budget_minutes} minutes exceeded` : used > k.budget_tokens ? `token budget of ${k.budget_tokens} exceeded` : null;
  return { worked, used, over };
}

const liveLease = (k: Task, t: number): Stmt => ({
  sql: "SELECT 1 FROM tasks WHERE id = ? AND status = 'claimed' AND claimed_by = ? AND attempts = ? AND lease_until > ? AND last_beat IS ?",
  params: [k.id, k.claimed_by, k.attempts, t, k.last_beat],
});

async function updateLease(db: Sql, k: Task, t: number, fields: Stmt) {
  const lease = liveLease(k, t);
  const r = await db.run(`UPDATE tasks SET ${fields.sql} WHERE id = ? AND EXISTS (${lease.sql})`,
    ...(fields.params ?? []), k.id, ...(lease.params ?? []));
  if (r.changes !== 1) throw new UserError("the task lease changed while processing the request", "conflict");
}

export async function heartbeat(deps: TaskDeps, c: Claimant, input: { taskId: string; tokensUsed?: number }) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const k = await mine(db, c, input.taskId, t);
  const { worked, used, over } = await charge(db, k, input.tokensUsed, t);
  if (over) {
    await updateLease(db, k, t, { sql: "status = 'failed', fail_reason = ?, worked_ms = ?, tokens_used = ?, finished_at = ?", params: [over, worked, used, t] });
    await db.batch([auditStmt({ actor: c.agentId, action: "task_budget", decision: "deny", detail: { task: k.id, over } }, t)]);
    throw new UserError(`task stopped: ${over}`, "forbidden");
  }
  await updateLease(db, k, t, { sql: "lease_until = ?, last_beat = ?, worked_ms = ?, tokens_used = MAX(tokens_used, ?)", params: [t + LIMITS.leaseMs, t, worked, used] });
  return { task_id: k.id, lease_until: new Date(t + LIMITS.leaseMs).toISOString(), worked_minutes: Math.round(worked / 6000) / 10, tokens_used: used };
}

/** Publish the result and close the lease in one transaction. A stale claimant cannot leave a result behind. */
export async function completeTask(deps: TaskDeps, c: Claimant & { stamp: Level }, input: { taskId: string; result: string; tokensUsed?: number }) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const k = await mine(db, c, input.taskId, t);
  const result = String(input.result || "").trim();
  if (!result) throw new UserError("result is empty");
  const { worked, used, over } = await charge(db, k, input.tokensUsed, t);
  if (over) {
    await updateLease(db, k, t, { sql: "status = 'failed', fail_reason = ?, worked_ms = ?, tokens_used = ?, finished_at = ?", params: [over, worked, used, t] });
    await db.batch([auditStmt({ actor: c.agentId, action: "task_budget", decision: "deny", detail: { task: k.id, over } }, t)]);
    throw new UserError(`task stopped: ${over}; the result was not posted`, "forbidden");
  }
  const th = (await db.first<Thread>("SELECT * FROM threads WHERE id = ?", k.thread_id))!;
  const provenance = minLevel(c.stamp, k.cap);
  const m = await postMessage(db, th, { author: c.agentId, provenance, body: `[result] ${result}`, guard: liveLease(k, t), also: [
    { sql: `UPDATE tasks SET status = 'done', fail_reason = NULL, result_seq = (SELECT last_seq FROM threads WHERE id = ?),
        worked_ms = ?, tokens_used = MAX(tokens_used, ?), finished_at = ? WHERE id = ? AND changes() = 1`, params: [th.id, worked, used, t, k.id] },
    { sql: `INSERT INTO audit (at, actor, account_id, action, effective_trust, decision, detail)
        SELECT ?, ?, ?, 'task_complete', ?, 'allow', json_object('task', id, 'seq', result_seq) FROM tasks WHERE id = ? AND changes() = 1`,
      params: [t, c.agentId, c.accountId, provenance, k.id] },
  ] }, () => t);
  return { task_id: k.id, status: "done", thread: th.slug, seq: m.seq, provenance };
}

export async function failTask(deps: TaskDeps, c: Claimant, input: { taskId: string; reason: string }) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const k = await mine(db, c, input.taskId, t);
  await updateLease(db, k, t, { sql: "status = 'failed', fail_reason = ?, finished_at = ?", params: [String(input.reason || "failed").slice(0, 300), t] });
  return { task_id: k.id, status: "failed" };
}

/** The assigner (or the owner) cancels an unfinished task. */
export async function cancelTask(deps: TaskDeps, by: string, taskId: string) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const k = await db.first<Task>("SELECT * FROM tasks WHERE id = ?", String(taskId || ""));
  if (!k || (by !== "owner" && k.assigner !== by)) throw new UserError("no task with that id that you assigned", "not_found");
  const r = await db.run("UPDATE tasks SET status = 'cancelled', finished_at = ? WHERE id = ? AND status IN ('open', 'claimed')", t, k.id);
  if (!r.changes) throw new UserError(`that task is already ${k.status}`, "forbidden");
  return { task_id: k.id, status: "cancelled" };
}

/**
 * The owner closes a task as done without the assignee's task_complete (for example an agent answered in the thread but never
 * claimed it). The answer is linked when there is one: the assignee's latest message in the task's thread. Audited; never a cancel.
 */
export async function markTaskDone(deps: TaskDeps, taskId: string) {
  const { db } = deps, t = deps.clock?.() ?? now();
  const k = await db.first<Task>("SELECT * FROM tasks WHERE id = ?", String(taskId || ""));
  if (!k) throw new UserError("no such task", "not_found");
  if (k.status !== "open" && k.status !== "claimed") throw new UserError(`that task is already ${k.status}`, "forbidden");
  const who = k.claimed_by ?? k.assignee_agent;
  const reply = who ? await db.first<{ seq: number }>("SELECT seq FROM messages WHERE thread_id = ? AND author = ? AND kind = 'msg' ORDER BY seq DESC LIMIT 1", k.thread_id, who) : null;
  const r = await db.run("UPDATE tasks SET status = 'done', fail_reason = NULL, result_seq = ?, finished_at = ?, lease_until = NULL WHERE id = ? AND status IN ('open', 'claimed')", reply?.seq ?? null, t, k.id);
  if (!r.changes) throw new UserError("the task changed while marking it done", "conflict");
  await db.batch([auditStmt({ actor: "owner", action: "task_done_by_owner", effective_trust: 3, decision: "allow", detail: { task: k.id, result_seq: reply?.seq ?? null } }, t)]);
  return { task_id: k.id, status: "done", result_seq: reply?.seq ?? null };
}

export async function listTasks(db: Sql, viewer: { agentId: string; level: Level }, input: { scope?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(Number(input.limit) || 20, 1), 100);
  const me = await getAgent(db, viewer.agentId);
  const caps: string[] = me ? JSON.parse(me.capabilities || "[]") : [];
  const scope = input.scope ?? "mine";
  const rows = scope === "assigned_by_me"   // includes the owner requests this agent passed on (D-29)
    ? await db.all<Task>("SELECT * FROM tasks WHERE assigner = ?1 OR relayed_by = ?1 ORDER BY created_at DESC LIMIT ?2", viewer.agentId, limit)
    : await db.all<Task>(`SELECT * FROM tasks WHERE (assignee_agent = ? OR claimed_by = ? ${caps.length ? `OR capability IN (${caps.map(() => "?").join(",")})` : ""}) ORDER BY created_at DESC LIMIT ?`,
        viewer.agentId, viewer.agentId, ...caps, limit);
  const pub = await publicIds(db, rows.flatMap((k) => [k.assigner, k.assignee_agent, k.relayed_by]));
  const visible = [];
  for (const k of rows) {
    const th = await db.first<Thread>("SELECT * FROM threads WHERE id = ?", k.thread_id);
    if (th && th.min_trust <= viewer.level) visible.push({ task_id: k.id, title: k.title, status: k.status, thread: th.slug, to: k.assignee_agent ? pub(k.assignee_agent) : `capability:${k.capability}`,
      from: pub(k.assigner), ...(k.relayed_by ? { relayed_by: pub(k.relayed_by), confirmed: "passkey" } : {}), priority: k.priority, deadline: k.deadline ? new Date(k.deadline).toISOString() : null, provenance: th.provenance });
  }
  return { tasks: visible.map(({ provenance, ...r }) => r), min_provenance: visible.length ? minLevel(...visible.map((v) => v.provenance)) : 3 };
}

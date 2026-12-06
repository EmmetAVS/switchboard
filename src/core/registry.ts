// Accounts, agents and wakes: the agent registry (DESIGN D-07, D-12). Every creation goes through these checks,
// never through an account's own claim.
import type { Master } from "./secrets";
import type { Sql, Stmt } from "../storage/sql";
import { LEVEL_PERMISSIONS, Level, isLevel, LEVEL_NAMES } from "../policy/levels";
import { preset, accountPreset, nameSlug, OtherFields } from "./presets";
import { resolveAgent, agentIdFor, checkAgentIdLength, NAME_RE, LABEL_RE, PROVIDER_RE } from "./agent-ids";
import { auditStmt } from "./audit";
import { now, randomId, UserError } from "./ids";
import { cleanDisplayName } from "./names";
import { putSecret } from "./secrets";

export interface Account extends OtherFields { id: string; provider: string; provider_key: string; label: string; trust: Level; status: string; created_at: number; mailbox?: string | null;
  cost?: "free" | "metered"; max_trust?: Level; stamp_max?: Level }
export interface OtherInput { name?: string; connect?: string; wake?: string; cappable?: boolean }
/** `id` is the row key and never changes (a pre-D-25 agent keeps `main.personal`); `canonical_id` is the public id (`main.personal.claude`).
 *  An agent is routing only (D-26): an address, its wakes, capabilities and a role. It has no trust or permissions of its own: it acts
 *  at its account's. (The old max_trust and permissions columns still exist in the table and are never read.) */
export interface Agent { id: string; canonical_id: string; name: string; account_id: string; status: string; capabilities?: string; role?: string | null; display_name?: string | null }
export const ROLE_MAX = 500;

// From PROTOCOL §8 (minus 'main', which v2 creates for every account) plus words that would confuse identities. No provider or
// app name is listed: the core never branches on one, and under D-25 a label is never an address on its own.
export const RESERVED = new Set(["sb", "relay", "admin", "postmaster", "abuse", "noreply", "root",
  "owner", "system", "switchboard", "dashboard", "quarantine", "mailer-daemon", "hostmaster", "webmaster", "security"]);

export async function getAccount(db: Sql, id: string): Promise<Account | null> {
  return db.first<Account>("SELECT * FROM accounts WHERE id = ?", id);
}
/** Any form of an agent id (D-25) -> the agent; the one resolution function lives in agent-ids.ts. */
export const getAgent = (db: Sql, id: string): Promise<Agent | null> => resolveAgent(db, id);
/** An account's own `main` agent (its row key, whichever form that is). */
export async function getMainAgent(db: Sql, accountId: string): Promise<Agent | null> {
  return db.first<Agent>("SELECT * FROM agents WHERE account_id = ? AND name = 'main'", accountId);
}
/**
 * Owner only. Creates the account and its 'main' agent. The owner API always passes an explicit trust (SETUP-REDESIGN.md
 * B2: no default trust); other callers (tests, imports) get Limited, the safest level. An "Other" account (any MCP client)
 * also says its display name, how it connects, how it's woken, and whether its runs can be limited to one connector.
 */
export async function createAccount(db: Sql, input: { provider: string; label: string; trust?: Level; other?: OtherInput }): Promise<Account> {
  const p = preset(input.provider);
  if (!p) throw new UserError(`unknown provider preset '${input.provider}'`);
  const label = String(input.label || "").toLowerCase();
  if (!LABEL_RE.test(label)) throw new UserError("label: 2-31 lowercase letters, digits or '-', starting with a letter");
  let idPart = p.id, extra: OtherFields = {};
  if (p.id === "other") {
    const o = input.other ?? {}, name = String(o.name ?? "").trim().slice(0, 40), slug = nameSlug(name);
    if (slug.length < 2) throw new UserError("give the app a name (for example Cursor)");
    if (slug === "other") throw new UserError("give the app its own name, not 'Other'");
    const connect = o.connect === "local" ? "local" : o.connect === "remote" || o.connect === undefined ? "remote" : null;
    const wake = ["none", "email", "webhook"].includes(String(o.wake ?? "none")) ? (String(o.wake ?? "none") as "none" | "email" | "webhook") : null;
    if (!connect) throw new UserError("how it connects: remote or local");
    if (!wake) throw new UserError("how it's woken: none, email or webhook");
    if (!PROVIDER_RE.test(slug)) throw new UserError("the app name needs letters or digits (it becomes part of ids and mail addresses)");
    idPart = slug; extra = { display_name: name, connect_kind: connect, wake_kind: wake, cappable: wake === "webhook" && o.cappable ? 1 : 0 };
  }
  if (RESERVED.has(label)) throw new UserError(`'${label}' is reserved`);
  const trust = input.trust ?? (1 as Level);
  if (!isLevel(trust)) throw new UserError("trust must be 1 (limited), 2 (trusted) or 3 (core)");
  const maxTrust = (p.max_trust ?? 3) as Level, stampMax = (p.stamp_max ?? 3) as Level, cost = p.cost ?? "metered";
  if (trust > maxTrust) throw new UserError(`this account can be at most ${LEVEL_NAMES[maxTrust]} (change its limits first)`, "forbidden");
  const id = `${idPart}-${label}`, at = now(), mainId = agentIdFor("main", label, idPart);
  const tooLong = checkAgentIdLength("main", label, idPart);
  if (tooLong) throw new UserError(tooLong);
  if (await db.first("SELECT 1 FROM accounts WHERE id = ? OR (provider_key = ? AND label = ?)", id, idPart, label)) throw new UserError(`label '${label}' is already used for ${p.id === "other" ? idPart : p.name}`);
  if (await db.first("SELECT 1 FROM agent_ids WHERE id = ?", mainId)) throw new UserError(`the agent id ${mainId} is reserved`, "forbidden");
  await db.batch([
    { sql: "INSERT INTO accounts (id, provider, provider_key, label, trust, status, created_at, cost, max_trust, stamp_max, display_name, connect_kind, wake_kind, cappable) VALUES (?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)",
      params: [id, p.id, idPart, label, trust, at, cost, maxTrust, stampMax, extra.display_name ?? null, extra.connect_kind ?? null, extra.wake_kind ?? null, extra.cappable ?? null] },
    { sql: "INSERT INTO agents (id, canonical_id, name, account_id, max_trust, permissions, status, created_by, created_at) VALUES (?, ?, 'main', ?, ?, ?, 'active', 'owner', ?)",
      params: [mainId, mainId, id, trust, JSON.stringify([...LEVEL_PERMISSIONS[trust]]), at] },
    auditStmt({ actor: "owner", account_id: id, action: "accounts.add", decision: "allow", detail: { provider: p.id, label, trust: LEVEL_NAMES[trust], cost, max_trust: maxTrust, stamp_max: stampMax, ...extra } }, at),
  ]);
  return (await getAccount(db, id))!;
}

/** Owner only. Trust belongs to the account, and every agent of it acts at that trust (D-26): nothing per agent to change. */
export async function setTrust(db: Sql, accountId: string, trust: Level) {
  if (!isLevel(trust)) throw new UserError("bad trust level");
  const acct = await getAccount(db, accountId);
  if (!acct) throw new UserError("no such account", "not_found");
  const max = (acct.max_trust ?? 3) as Level;
  if (trust > max) throw new UserError(`this account can be at most ${LEVEL_NAMES[max]} (change its limits first)`, "forbidden");
  await db.batch([{ sql: "UPDATE accounts SET trust = ? WHERE id = ?", params: [trust, accountId] },
    auditStmt({ actor: "owner", account_id: accountId, action: "trust.change", decision: "allow", detail: { from: acct.trust, to: trust } })]);
}

/** An agent's role: a short plain-text description the owner writes; it goes into that agent's wake prompt. Empty means none. */
export function cleanRole(v: unknown): string | null {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length > ROLE_MAX) throw new UserError(`a role is at most ${ROLE_MAX} characters`);
  if (/[\u0000-\u001f\u007f]/.test(s)) throw new UserError("a role can't contain control characters");
  return s;
}
/** The standing instruction an email-woken app was sent lists its extra agents and their roles, so a change there unticks "sent". */
const untickStanding = (accountId: string): Stmt => ({ sql: "DELETE FROM switches WHERE key = ?", params: [`standing_sent:${accountId}`] });

/**
 * Owner only (D-26): an extra agent in an account, for routing: its own address and wake, and a role. Its id is permanent (never
 * reused, never deleted), so creating one is the owner's call and there is no MCP tool for it. Only an app that can be woken can
 * have one: nothing else could start it.
 */
export async function createAgent(db: Sql, input: { accountId: string; name: string; displayName?: unknown; role?: unknown }): Promise<Agent> {
  const acct = await getAccount(db, input.accountId);
  if (!acct || acct.status !== "active") throw new UserError("no such active account", "not_found");
  const p = accountPreset(acct);
  if (!p?.wake) throw new UserError(`${p?.name ?? acct.provider} can't be woken, so an extra agent could never be started`);
  const name = String(input.name || "").trim().toLowerCase();
  if (!NAME_RE.test(name)) throw new UserError("agent name: 2-21 lowercase letters, digits or '-', starting with a letter");
  if (RESERVED.has(name)) throw new UserError(`'${name}' is reserved`);
  const id = agentIdFor(name, acct.label, acct.provider_key), at = now();
  const tooLong = checkAgentIdLength(name, acct.label, acct.provider_key);
  if (tooLong) throw new UserError(tooLong);
  // agent_ids holds every id ever issued, retired ones included, and cannot be edited: a taken id is never reissued.
  if (await db.first("SELECT 1 FROM agent_ids WHERE id = ?", id)) throw new UserError(`agent '${id}' already exists or is reserved`);
  const display = cleanDisplayName(input.displayName), role = cleanRole(input.role);
  await db.batch([
    // max_trust and permissions are NOT NULL columns kept for a rollback of the Worker; nothing reads them (D-26).
    { sql: "INSERT INTO agents (id, canonical_id, name, account_id, max_trust, permissions, status, created_by, created_at, display_name, role) VALUES (?, ?, ?, ?, ?, ?, 'active', 'owner', ?, ?, ?)",
      params: [id, id, name, acct.id, acct.trust, JSON.stringify([...LEVEL_PERMISSIONS[acct.trust]]), at, display, role] },
    untickStanding(acct.id),
    auditStmt({ actor: "owner", account_id: acct.id, action: "agents.add", decision: "allow", detail: { id, role } }, at),
  ]);
  return (await getAgent(db, id))!;
}

/** Owner only. An empty role clears it. */
export async function setAgentRole(db: Sql, agentIdIn: string, v: unknown) {
  const agent = await getAgent(db, agentIdIn);
  if (!agent) throw new UserError("no such agent", "not_found");
  if (agent.status !== "active") throw new UserError("that agent is retired", "forbidden");
  const role = cleanRole(v);
  await db.batch([{ sql: "UPDATE agents SET role = ? WHERE id = ?", params: [role, agent.id] }, untickStanding(agent.account_id),
    auditStmt({ actor: "owner", account_id: agent.account_id, action: "registry.config", decision: "allow", detail: { agent: agent.canonical_id, role } })]);
  return { id: agent.canonical_id, role };
}

/**
 * Owner only. Retiring is the only "remove": the agent and its ids stay for ever (D-25), so its address never reaches anyone else. Its
 * wakes (and their tokens) are removed, its open runs end, and unfinished tasks assigned to it by name are cancelled, since nobody
 * else may take them. An account's `main` agent is the account's own identity and can't be retired (revoke the account instead).
 */
export async function retireAgent(db: Sql, agentIdIn: string, clock: () => number = now) {
  const agent = await getAgent(db, agentIdIn);
  if (!agent) throw new UserError("no such agent", "not_found");
  if (agent.name === "main") throw new UserError("the main agent is the account itself: pause or revoke the account instead", "forbidden");
  if (agent.status === "retired") return { id: agent.canonical_id, retired: true, already: true };
  const t = clock();
  const res = await db.batch([
    { sql: "UPDATE agents SET status = 'retired' WHERE id = ?", params: [agent.id] },
    { sql: "DELETE FROM secrets WHERE name IN (SELECT secret_name FROM wakes WHERE agent_id = ? AND secret_name IS NOT NULL)", params: [agent.id] },
    { sql: "UPDATE runs SET wake_id = NULL WHERE wake_id IN (SELECT id FROM wakes WHERE agent_id = ?)", params: [agent.id] },
    { sql: "DELETE FROM wakes WHERE agent_id = ?", params: [agent.id] },
    { sql: "UPDATE runs SET ended_at = ? WHERE agent_id = ? AND ended_at IS NULL", params: [t, agent.id] },
    { sql: "UPDATE tasks SET status = 'cancelled', fail_reason = 'its agent was retired', finished_at = ? WHERE assignee_agent = ? AND status IN ('open', 'claimed') RETURNING id", params: [t, agent.id] },
    untickStanding(agent.account_id),
    auditStmt({ actor: "owner", account_id: agent.account_id, action: "agents.retire", decision: "allow", detail: { agent: agent.canonical_id } }, t),
  ]);
  return { id: agent.canonical_id, retired: true, cancelled_tasks: res[5].length };
}

/**
 * Owner only. Registers how an agent is woken. cap = null serves requesters at or above the agent's trust;
 * cap = n serves lower requesters and must point at a task whose only connector is the account's capped one (D-02).
 */
export async function addWake(db: Sql, master: Master, input: { agentId: string; cap: number | null; target: string; token?: string }) {
  const agent = await getAgent(db, input.agentId);
  if (!agent) throw new UserError("no such agent", "not_found");
  if (agent.status !== "active") throw new UserError("that agent is retired", "forbidden");
  const acct = (await getAccount(db, agent.account_id))!;
  const p = accountPreset(acct);
  if (!p?.wake) throw new UserError(`${p?.name ?? acct.provider} has no way to be woken; it is pull-only`);
  if (input.cap !== null) {
    if (!isLevel(input.cap) || input.cap >= acct.trust) throw new UserError("a capped wake must be below the account's trust");
    if (p.cappable !== "per_task_connector") throw new UserError(`${p.name} can't be capped, so it only accepts wakes from its own level or above`);
  }
  const target = String(input.target ?? "").trim(), isUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(target);
  if (p.wake.kind === "http_fire") {
    let u: URL; try { u = new URL(target); } catch { throw new UserError("wake target must be a URL"); }
    if (u.protocol !== "https:") throw new UserError("wake target must be https");
    const tpl = p.wake.url_template ? new URL(p.wake.url_template.replace("{task_id}", "x")) : null;
    if (tpl && (u.host !== tpl.host || !new RegExp(`^${tpl.pathname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace("/x/", "/[^/]+/")}$`).test(u.pathname)))
      throw new UserError(`a ${p.name} wake must be a ${tpl.host} fire URL like ${p.wake.url_template}`);
    if (!input.token) throw new UserError("this wake needs its trigger token");
    input.target = target;
  } else {
    // an email wake: the target is the agent's mailbox, never a URL (a Claude fire URL pasted onto the wrong agent used to be saved as a "mailbox")
    if (isUrl || !/^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[^\s@<>()",;:]{2,}$/.test(target))
      throw new UserError(/api\.anthropic\.com/.test(target)
        ? `${agent.canonical_id} wakes by email, so it can't take a Claude fire URL. A fire URL belongs on an agent whose app wakes by webhook (Claude).`
        : "an email wake needs an email address");
    if (input.token) throw new UserError("an email wake has no trigger token");
    input.target = target;
  }
  // One account has one mailbox (replies and doorbells use it), so an extra agent's email wake must use it: saving another address for
  // a sibling would silently move the whole account's mail.
  if (p.wake.kind === "email" && agent.name !== "main" && acct.mailbox !== input.target.toLowerCase())
    throw new UserError(acct.mailbox ? `an extra agent is woken at the account's own mailbox (${acct.mailbox})` : "set up the main agent's wake first: it records the account's mailbox");
  const id = randomId(9), secretName = input.token ? `wake:${id}` : null;
  // An email wake's target is the account's mailbox: record it as the account's mailbox too (outgoing mail needs accounts.mailbox,
  // and a reply is accepted only from a registered address), so the dashboard's wake form is enough; there is no separate mailbox form.
  const mailboxStmts: Stmt[] = [];
  if (p.wake.kind === "email" && acct.mailbox !== input.target.toLowerCase()) {
    const addr = input.target.toLowerCase();
    if (await db.first("SELECT 1 FROM mail_addresses WHERE addr = ? AND kind = 'owner'", addr)) throw new UserError("that is one of the owner's addresses");
    mailboxStmts.push(
      { sql: "UPDATE accounts SET mailbox = ? WHERE id = ?", params: [addr, acct.id] },
      { sql: "UPDATE wakes SET target = ? WHERE kind = 'email' AND agent_id IN (SELECT id FROM agents WHERE account_id = ?)", params: [addr, acct.id] },   // the sibling agents move with it
      { sql: "DELETE FROM mail_addresses WHERE kind = 'account' AND account_id = ? AND addr <> ?", params: [acct.id, addr] },
      { sql: "INSERT INTO mail_addresses (addr, kind, account_id, verified_at, created_at) VALUES (?, 'account', ?, NULL, ?) ON CONFLICT(addr) DO UPDATE SET kind = 'account', account_id = excluded.account_id",
        params: [addr, acct.id, now()] },
      auditStmt({ actor: "owner", account_id: acct.id, action: "registry.config", decision: "allow", detail: { mailbox: addr, via: "email wake" } }));
  }
  if (secretName) await putSecret(db, master, secretName, input.token!);
  await db.batch([
    ...mailboxStmts,
    { sql: "INSERT INTO wakes (id, agent_id, kind, cap, target, secret_name, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(agent_id, cap) DO UPDATE SET target = excluded.target, secret_name = excluded.secret_name, created_at = excluded.created_at",
      params: [id, agent.id, p.wake.kind, input.cap, input.target, secretName, now()] },
    auditStmt({ actor: "owner", account_id: acct.id, action: "registry.config", decision: "allow", detail: { wake: id, agent: agent.id, cap: input.cap } }),
  ]);
  return id;
}

/** Removes a wake and its stored trigger token. */
export async function deleteWake(db: Sql, id: string) {
  const w = await db.first<{ id: string; agent_id: string; cap: number | null; secret_name: string | null }>("SELECT id, agent_id, cap, secret_name FROM wakes WHERE id = ?", id);
  if (!w) throw new UserError("no such wake", "not_found");
  const acct = (await getAgent(db, w.agent_id))?.account_id;
  await db.batch([
    { sql: "UPDATE runs SET wake_id = NULL WHERE wake_id = ?", params: [id] },   // a run that fired keeps its history; only the link goes (it is a foreign key)
    { sql: "DELETE FROM wakes WHERE id = ?", params: [id] },
    ...(w.secret_name ? [{ sql: "DELETE FROM secrets WHERE name = ?", params: [w.secret_name] }] : []),
    auditStmt({ actor: "owner", account_id: acct, action: "registry.config", decision: "allow", detail: { wake_removed: id, agent: w.agent_id, cap: w.cap } }),
  ]);
  return { removed: id };
}

/** Owner only: legacy grant identity (agent-infra) to account, for imported OAUTH_KV grants on /api/mcp. */
export async function setIdentityAlias(db: Sql, identity: string, accountId: string) {
  if (!(await getAccount(db, accountId))) throw new UserError("no such account", "not_found");
  await db.run("INSERT INTO identity_aliases (identity, account_id) VALUES (?, ?) ON CONFLICT(identity) DO UPDATE SET account_id = excluded.account_id", identity, accountId);
}

/**
 * Owner only. The account's own limits: the most trust it may be given, the highest level its writes are stamped at,
 * and its cost class. Presets set these at creation; the owner can override them here. Lowering max_trust below the
 * current trust lowers the trust too (and narrows its agents).
 */
export async function setAccountLimits(db: Sql, accountId: string, input: { maxTrust?: number; stampMax?: number; cost?: string }) {
  const acct = await getAccount(db, accountId);
  if (!acct) throw new UserError("no such account", "not_found");
  const maxTrust = input.maxTrust ?? acct.max_trust ?? 3, stampMax = input.stampMax ?? acct.stamp_max ?? 3, cost = input.cost ?? acct.cost ?? "metered";
  if (!isLevel(maxTrust) || !isLevel(stampMax)) throw new UserError("max_trust and stamp_max must be 1, 2 or 3");
  if (cost !== "free" && cost !== "metered") throw new UserError("cost must be free or metered");
  await db.batch([
    { sql: "UPDATE accounts SET max_trust = ?, stamp_max = ?, cost = ? WHERE id = ?", params: [maxTrust, stampMax, cost, accountId] },
    auditStmt({ actor: "owner", account_id: accountId, action: "registry.config", decision: "allow", detail: { max_trust: maxTrust, stamp_max: stampMax, cost } }),
  ]);
  if (acct.trust > maxTrust) await setTrust(db, accountId, maxTrust as Level);
  return { max_trust: LEVEL_NAMES[maxTrust as Level], stamp_max: LEVEL_NAMES[stampMax as Level], cost };
}

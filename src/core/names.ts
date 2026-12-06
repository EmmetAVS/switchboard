// Display names (owner-editable, for people only). Ids (account id, agent id, label) never change and are what addresses,
// audit rows, tags and permissions use. A name is stored only when the owner sets one; the default comes from the preset
// ("Claude", "Muse"), never from the label.
import type { Sql } from "../storage/sql";
import { auditStmt } from "./audit";
import { preset } from "./presets";
import { UserError, now } from "./ids";
import { resolveAgent, publicAgentId } from "./agent-ids";

export const DISPLAY_NAME_MAX = 40;

/** Trims and checks a name from the owner. Empty means "back to the default" (null). Control characters, quotes and angle
 *  brackets are refused: names appear in mail headers and prompts, so they stay plain text. */
export function cleanDisplayName(v: unknown): string | null {
  const s = String(v ?? "").replace(/\s+/g, " ").trim();
  if (!s) return null;
  if (s.length > DISPLAY_NAME_MAX) throw new UserError(`a display name is at most ${DISPLAY_NAME_MAX} characters`);
  if (/[\u0000-\u001f\u007f<>"\\]/.test(s)) throw new UserError("a display name can't contain quotes, angle brackets, backslashes or control characters");
  return s;
}

export interface AcctNameRow { id: string; provider: string; display_name?: string | null }
export interface AgentNameRow { id: string; canonical_id?: string | null; name: string; account_id: string; display_name?: string | null }

export const defaultAccountName = (a: { provider: string }) => preset(a.provider)?.name ?? a.provider;
export const accountDisplayName = (a: AcctNameRow) => a.display_name?.trim() || defaultAccountName(a);
export const defaultAgentName = (g: { name: string }, accountName: string) => (g.name === "main" ? accountName : `${accountName} (${g.name})`);

/** Every account and agent name, loaded in one round trip, for one request. */
export class Names {
  private acct = new Map<string, AcctNameRow>();
  private agent = new Map<string, AgentNameRow>();
  constructor(accounts: AcctNameRow[], agents: AgentNameRow[]) {
    for (const a of accounts) this.acct.set(a.id, a);
    // An agent is found by its row key and by its public id (D-25), so a stored key and an id typed by a person both name it.
    for (const g of agents) { this.agent.set(g.id, g); if (g.canonical_id) this.agent.set(g.canonical_id, g); }
  }
  /** pub() over a whole value: every string that is exactly an agent's id (a chain, an audit detail, a list) comes back as its public id. Only whole strings are mapped, never text inside them. */
  pubDeep<T>(v: T): T {
    if (typeof v === "string") return this.pub(v) as unknown as T;
    if (Array.isArray(v)) return v.map((x) => this.pubDeep(x)) as unknown as T;
    if (v && typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, this.pubDeep(x)])) as unknown as T;
    return v;
  }
  /** What to show or send outside for an agent id in any form: its D-25 id. Anything that is not an agent (owner, an account id) comes back as it is. */
  pub(id: string | null | undefined): string {
    if (!id) return "";
    const g = this.agent.get(id);
    return g ? g.canonical_id || g.id : id;
  }
  account(id: string | null | undefined): string | null { const a = id ? this.acct.get(id) : null; return a ? accountDisplayName(a) : null; }
  agentName(id: string | null | undefined): string | null {
    const g = id ? this.agent.get(id) : null; if (!g) return null;
    return g.display_name?.trim() || defaultAgentName(g, this.account(g.account_id) ?? g.account_id);
  }
  defaultAgent(id: string): string | null { const g = this.agent.get(id); return g ? defaultAgentName(g, this.account(g.account_id) ?? g.account_id) : null; }
  /** Whatever an id refers to: an agent, an account, the owner, the system; anything else comes back as it is. */
  of(id: string | null | undefined): string | null {
    if (!id) return null;
    if (id === "owner") return "Owner";
    if (id === "system") return "System";
    return this.agentName(id) ?? this.account(id) ?? id;
  }
}

export async function loadNames(db: Sql): Promise<Names> {
  const [accounts, agents] = (await db.batch([
    { sql: "SELECT id, provider, display_name FROM accounts" },
    { sql: "SELECT id, canonical_id, name, account_id, display_name FROM agents" },
  ])) as unknown as [AcctNameRow[], AgentNameRow[]];
  return new Names(accounts, agents);
}

/** Owner only. An empty name resets to the default. Audited; the id never changes. */
export async function setAccountDisplayName(db: Sql, id: string, name: unknown, clock: () => number = now) {
  const a = await db.first<AcctNameRow>("SELECT id, provider, display_name FROM accounts WHERE id = ?", id);
  if (!a) throw new UserError("no such account", "not_found");
  const next = cleanDisplayName(name);
  await db.batch([
    { sql: "UPDATE accounts SET display_name = ? WHERE id = ?", params: [next, id] },
    auditStmt({ actor: "owner", account_id: id, action: "registry.config", decision: "allow", detail: { display_name: { account: id, from: accountDisplayName(a), to: next ?? defaultAccountName(a) } } }, clock()),
  ]);
  const def = defaultAccountName(a);
  return { id, display_name: next ?? def, default_display_name: def, display_name_custom: next !== null && next !== def };
}

export async function setAgentDisplayName(db: Sql, idIn: string, name: unknown, clock: () => number = now) {
  const ag = await resolveAgent(db, idIn);   // any form of the id (D-25); the row is keyed by its stored key
  if (!ag) throw new UserError("no such agent", "not_found");
  const id = ag.id, names = await loadNames(db);
  const before = names.agentName(id);
  if (before === null) throw new UserError("no such agent", "not_found");
  const next = cleanDisplayName(name), def = names.defaultAgent(id)!;
  await db.batch([
    { sql: "UPDATE agents SET display_name = ? WHERE id = ?", params: [next, id] },
    auditStmt({ actor: "owner", action: "registry.config", decision: "allow", detail: { display_name: { agent: publicAgentId(ag), from: before, to: next ?? def } } }, clock()),
  ]);
  return { id, display_name: next ?? def, default_display_name: def, display_name_custom: next !== null && next !== def };
}

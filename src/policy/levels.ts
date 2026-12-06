// Trust levels and the permission each level grants (DESIGN D-06). Pure data: no provider appears here.

export const CORE = 3, TRUSTED = 2, LIMITED = 1;
export type Level = 1 | 2 | 3;
export const LEVEL_NAMES: Record<Level, string> = { 3: "core", 2: "trusted", 1: "limited" };
export const levelFromName = (s: string): Level | null => (({ core: 3, trusted: 2, limited: 1 }) as Record<string, Level>)[s] ?? null;
export const isLevel = (n: unknown): n is Level => n === 1 || n === 2 || n === 3;

export const PERMISSIONS = [
  "registry.read",                       // see accounts and agents (names, levels)
  "threads.read", "threads.post",
  "notes.read", "notes.append", "notes.create", "notes.state",
  "docs.shared", "docs.private", "docs.write",
  "wake", "wake.urgent",
  "mail.owner", "mail.agents", "mail.external",
  "tasks.assign",                        // create tasks for others (plus the owner's allow-list)
  "tasks.work",                          // claim and finish tasks
] as const;
export type Permission = (typeof PERMISSIONS)[number];

// From the v2 plan's trust table. Core: everything except owner actions. Trusted: read, add, create, wake, mail
// agents and the owner. Limited: read shared things, non-urgent wakes, mail the owner; no writing.
export const LEVEL_PERMISSIONS: Record<Level, ReadonlySet<Permission>> = {
  1: new Set<Permission>(["registry.read", "threads.read", "notes.read", "docs.shared", "wake", "mail.owner", "tasks.work"]),
  2: new Set<Permission>(["registry.read", "threads.read", "threads.post", "notes.read", "notes.append", "notes.create",
    "docs.shared", "wake", "mail.owner", "mail.agents", "tasks.assign", "tasks.work"]),
  3: new Set<Permission>(PERMISSIONS),
};

// Writes that stay allowed in a tainted session (one that has read lower-trust content), judged at the session's
// untainted level. They are safe because the write is stamped with the tainted provenance: whoever reads it later is
// tainted in turn. Everything else is judged at the tainted level (DESIGN D-06 allow-list).
export const TAINT_TOLERANT = new Set<Permission>(["threads.post", "notes.append"]);

// Actions that are never available over MCP, at any level: they need the signed-in owner.
export const OWNER_ONLY = new Set(["trust.change", "accounts.add", "agents.add", "agents.retire", "grants.revoke", "approvals.decide", "registry.config"]);   // D-26: only the owner makes or retires an agent

export const minLevel = (...xs: (number | null | undefined)[]): Level => {
  const v = Math.min(...xs.filter((x): x is number => typeof x === "number"));
  return (v >= 3 ? 3 : v >= 2 ? 2 : 1) as Level;
};

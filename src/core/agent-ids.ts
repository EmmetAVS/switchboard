// Agent ids (DESIGN D-25). The public id is `{name}.{label}.{provider}` ("main.personal.claude"); `provider` is the account id's
// prefix (the preset id, or an Other app's slug), so it is the same word that makes the account id `{provider}-{label}`.
// Before D-25 an id was `{name}.{label}` ("main.personal"); every such id still resolves, for ever, to the agent that had it.
//
// resolveAgent is the ONE function every outside input goes through (a mail recipient or subject tag, an MCP argument, an owner
// API field, an allow-list entry). It looks the text up in `agent_ids`, which holds every id form ever valid and cannot be
// changed or deleted, so it never composes an id from a label and a retired id can never reach another agent.
import type { Sql } from "../storage/sql";
import type { Agent } from "./registry";

/** A whole agent id, which becomes the local part of its mail address (`sb+` + id): RFC 5321 allows 64 characters there. */
export const AGENT_ID_MAX = 60;
export const NAME_RE = /^[a-z][a-z0-9-]{1,20}$/;
export const LABEL_RE = /^[a-z][a-z0-9-]{1,30}$/;
export const PROVIDER_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;   // a preset id or an app slug (which may start with a digit); never a dot

export type ParsedAgentId =
  | { form: "canonical"; name: string; label: string; provider: string }
  | { form: "legacy"; name: string; label: string };

/** Checks the shape only (three dotted parts, or the two-part pre-D-25 form), never the database. Case-insensitive. */
export function parseAgentId(raw: unknown): ParsedAgentId | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().toLowerCase();
  if (!s || s.length > AGENT_ID_MAX) return null;
  const p = s.split(".");
  if (p.length === 3 && NAME_RE.test(p[0]) && LABEL_RE.test(p[1]) && PROVIDER_RE.test(p[2])) return { form: "canonical", name: p[0], label: p[1], provider: p[2] };
  if (p.length === 2 && NAME_RE.test(p[0]) && LABEL_RE.test(p[1])) return { form: "legacy", name: p[0], label: p[1] };
  return null;
}

/** The normal form of any id text for lookups (lowercase, trimmed), or null when it is not shaped like an agent id. */
export function normalizeAgentId(raw: unknown): string | null {
  return parseAgentId(raw) ? String(raw).trim().toLowerCase() : null;
}

export const agentIdFor = (name: string, label: string, providerKey: string) => `${name}.${label}.${providerKey}`;

/** The id an account's agent would get, or why it can't have one (too long for a mail address). */
export function checkAgentIdLength(name: string, label: string, providerKey: string): string | null {
  return agentIdFor(name, label, providerKey).length > AGENT_ID_MAX
    ? `the agent id ${agentIdFor(name, label, providerKey)} would be longer than ${AGENT_ID_MAX} characters (it is part of the mail address): use a shorter label or name`
    : null;
}

/**
 * Any form of an agent id (canonical or pre-D-25, any case) -> the agent it names, or null. One query. A retired or old id keeps
 * naming the same agent; an id that was never issued names nobody.
 */
export async function resolveAgent(db: Sql, raw: unknown): Promise<Agent | null> {
  const id = normalizeAgentId(raw);
  if (!id) return null;
  return db.first<Agent>("SELECT a.* FROM agent_ids i JOIN agents a ON a.id = i.agent_id WHERE i.id = ?", id);
}

/** The id to show or send outside: the canonical form of an agent row (a row's own `id` may be a pre-D-25 key). */
export const publicAgentId = (a: { id: string; canonical_id?: string | null }) => a.canonical_id || a.id;

/** SQL: the public id for an agent-id column (a legacy key becomes its canonical id; 'owner', 'mail:..' and the like pass through). No round trip: it rides in the SELECT. */
export const PUB_SQL = (col: string) => `COALESCE((SELECT canonical_id FROM agents WHERE agents.id = ${col}), ${col})`;

const LEGACY_SHAPE = /^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/;
/**
 * For output built in code (a JSON chain, a list of ids): a function from any stored agent key to its public id. Only keys in the
 * pre-D-25 two-part form can differ from their public id, so on an install with none of them in play this costs no query at all.
 */
export async function publicIds(db: Sql, ids: Iterable<string | null | undefined>): Promise<(id: string) => string> {
  const legacy = [...new Set([...ids].filter((x): x is string => !!x && LEGACY_SHAPE.test(x)))];
  const map = new Map<string, string>();
  if (legacy.length) for (const r of await db.all<{ id: string; canonical_id: string }>(`SELECT id, canonical_id FROM agents WHERE id IN (${legacy.map(() => "?").join(",")})`, ...legacy)) map.set(r.id, r.canonical_id);
  return (id: string) => map.get(id) ?? id;
}

// Everything the owner decides lives in D1 (or in a Worker secret), never in wrangler config or dashboard variables:
// Workers Builds redeploys the repo's config on every push, and a deploy replaces whatever variables it finds.
// Settings are rows in `switches` with a 'setting:' prefix.
import type { Sql } from "../storage/sql";
import { UserError, now } from "./ids";

export interface Settings { mail_domain: string | null; outside_mail: "auto" | "cloudflare"; owner_id: string }
export const SETTING_SQL = `(SELECT value FROM switches WHERE key = 'setting:mail_domain') AS set_mail_domain,
  (SELECT value FROM switches WHERE key = 'setting:outside_mail') AS set_outside`;   // folded into the MCP caller query

export function fromRows(r: { set_mail_domain?: string | null; set_outside?: string | null }): Pick<Settings, "mail_domain" | "outside_mail"> {
  return { mail_domain: r.set_mail_domain || null, outside_mail: r.set_outside === "cloudflare" ? "cloudflare" : "auto" };
}

export async function getSettings(db: Sql): Promise<Settings> {
  const rows = await db.all<{ key: string; value: string }>("SELECT key, value FROM switches WHERE key IN ('setting:mail_domain', 'setting:outside_mail', 'setting:owner_id')");
  const m = Object.fromEntries(rows.map((r) => [r.key.slice(8), r.value]));
  return { mail_domain: m.mail_domain || null, outside_mail: m.outside_mail === "cloudflare" ? "cloudflare" : "auto", owner_id: m.owner_id || "owner" };
}
export async function ownerIdFor(db: Sql): Promise<string> {
  return (await db.first<{ value: string }>("SELECT value FROM switches WHERE key = 'setting:owner_id'"))?.value || "owner";
}

const DOMAIN_RE = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const OWNER_RE = /^[A-Za-z0-9._-]{1,64}$/;

export async function setSetting(db: Sql, key: "mail_domain" | "outside_mail" | "owner_id", value: string | null, clock: () => number = now) {
  let v = value === null || value === "" ? null : String(value).trim();
  if (key === "mail_domain" && v) { v = v.toLowerCase(); if (!DOMAIN_RE.test(v)) throw new UserError("mail domain must look like agents.example.com"); }
  if (key === "outside_mail" && v && !["auto", "cloudflare"].includes(v)) throw new UserError("outside mail: auto or cloudflare");
  if (key === "owner_id" && v && !OWNER_RE.test(v)) throw new UserError("owner id: letters, digits, '.', '_' and '-' only");
  if (v === null) await db.run("DELETE FROM switches WHERE key = ?", `setting:${key}`);
  else await db.run("INSERT INTO switches (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at", `setting:${key}`, v, clock());
}

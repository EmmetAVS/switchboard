#!/usr/bin/env node
// agent-infra's OAUTH_KV (a dump of every key) -> SQL that fills the new oauth_kv table, so existing connectors keep working
// on the same /api/mcp URL, mapped to accounts. Values are copied verbatim (the library's own records; nothing is decoded here).
//
//   node scripts/migrate/oauth.mjs <kv-dump.json> --out oauth.sql --owner-id <old oauth user id> --alias <old-identity>=<account-id> [--alias ...]
//
// The dump is a JSON array of { name, value, expiration?, metadata? }; scripts/migrate/kv-export.sh makes it. It holds the
// old system's OAuth records: treat it like a password file and delete it after the import. The accounts named in --alias
// must exist in the new dashboard first (the alias rows point at them).
import { readFileSync, writeFileSync } from "node:fs";
import { insert } from "./lib.mjs";

const args = process.argv.slice(2), flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const all = (n) => args.flatMap((a, i) => (a === n ? [args[i + 1]] : []));
const file = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1].startsWith("--")));
if (!file || !flag("--out")) { console.error("usage: node scripts/migrate/oauth.mjs <kv-dump.json> --out oauth.sql --owner-id <old oauth user id> --alias <old-identity>=<account-id> [--alias ...]"); process.exit(2); }
const entries = JSON.parse(readFileSync(file, "utf8")), nowS = Math.floor(Date.now() / 1000), stamp = Date.now();
const report = { keys: entries.length, imported: 0, expired_skipped: 0, malformed_skipped: 0, by_prefix: {}, aliases: [] };
const sql = [insert("switches", ["key", "value", "at"], ["import:oauth", `${entries.length} keys`, stamp])];
if (flag("--owner-id")) sql.push(insert("switches", ["key", "value", "at"], ["setting:owner_id", flag("--owner-id"), stamp], "INSERT OR REPLACE"));
for (const a of all("--alias")) {
  const [old, acct] = a.split("=");
  if (!old || !acct) { console.error(`bad --alias ${a}: use old-identity=new-account-id`); process.exit(2); }
  sql.push(insert("identity_aliases", ["identity", "account_id"], [old, acct], "INSERT OR REPLACE")); report.aliases.push(`${old} -> ${acct}`);
}
for (const e of entries) {
  if (typeof e?.name !== "string" || typeof e?.value !== "string") { report.malformed_skipped++; continue; }
  if (e.expiration !== undefined && e.expiration <= nowS) { report.expired_skipped++; continue; }
  sql.push(insert("oauth_kv", ["k", "v", "metadata", "expires_at"], [e.name, e.value, e.metadata === undefined ? null : JSON.stringify(e.metadata), e.expiration ?? null], "INSERT OR REPLACE"));
  const pre = e.name.split(":")[0]; report.by_prefix[pre] = (report.by_prefix[pre] ?? 0) + 1; report.imported++;
}
sql.push(insert("audit", ["at", "actor", "action", "decision", "detail"], [stamp, "operator", "import_oauth", "info", JSON.stringify({ imported: report.imported, aliases: report.aliases.length })]));
writeFileSync(flag("--out"), sql.join("\n") + "\n");
console.log(JSON.stringify(report, null, 2));

// Writes the SQL that sets up an EMPTY rehearsal database: every migration, the schema_version rows (so a Worker later
// deployed on it won't re-run them), and the accounts the import's aliases point at, made by the real createAccount.
//   node test/rehearse-bootstrap.mjs <out-dir>     then apply 01-*.sql ... with wrangler d1 execute --remote --file
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { sb, freshDb } from "./helpers.mjs";
const out = process.argv[2]; if (!out) { console.error("usage: node test/rehearse-bootstrap.mjs <out-dir>"); process.exit(2); }
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const files = readdirSync("migrations").filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
files.forEach((f, i) => writeFileSync(`${out}/${String(i + 1).padStart(2, "0")}-${f}`, readFileSync(`migrations/${f}`, "utf8")));
const db = await freshDb();
await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
const rows = async (t) => (await db.all(`SELECT * FROM ${t}`)).map((r) => `INSERT INTO ${t} (${Object.keys(r).join(", ")}) VALUES (${Object.values(r).map(q).join(", ")});`);
const versions = (await db.all("SELECT version, applied_at FROM schema_version")).map((r) => `INSERT INTO schema_version (version, applied_at) VALUES (${r.version}, ${r.applied_at});`);
writeFileSync(`${out}/${String(files.length + 1).padStart(2, "0")}-versions-and-accounts.sql`, ["CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);", ...versions, ...(await rows("accounts")), ...(await rows("agents"))].join("\n") + "\n");
console.log(readdirSync(out).sort().join("\n"));

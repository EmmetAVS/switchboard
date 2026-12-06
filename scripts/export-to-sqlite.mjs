#!/usr/bin/env node
// Turns a downloaded export folder (the .jsonl files and MANIFEST.json of one day) into a plain SQLite file, or into SQL that
// loads the rows into a fresh switchboard database. Node 22+, no dependencies. Nothing here needs the switchboard itself.
//
//   node scripts/export-to-sqlite.mjs <export-folder> <out.db>            a SQLite file you can open with any tool
//   node scripts/export-to-sqlite.mjs <export-folder> <out.sql> --sql     INSERT statements for a database that already has the
//                                                                          switchboard's tables (a fresh deploy); credentials are not
//                                                                          in the export, so connectors and passkeys are set up again
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const [dir, out] = process.argv.slice(2).filter((a) => !a.startsWith("--")), asSql = process.argv.includes("--sql");
if (!dir || !out) { console.error("usage: node scripts/export-to-sqlite.mjs <export-folder> <out.db | out.sql --sql>"); process.exit(2); }
if (!existsSync(path.join(dir, "MANIFEST.json"))) { console.error("MANIFEST.json is missing: this folder is not a finished export (or its manifest was not downloaded)."); process.exit(1); }
const manifest = JSON.parse(readFileSync(path.join(dir, "MANIFEST.json"), "utf8"));
const rows = {};   // table -> row[]
for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
  for (const line of readFileSync(path.join(dir, f), "utf8").split("\n")) { if (!line) continue; const { t, r } = JSON.parse(line); (rows[t] ??= []).push(r); }
}
const q = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(v) : `'${String(v).replace(/'/g, "''")}'`);
const problems = [];
for (const [t, m] of Object.entries(manifest.tables)) if ((rows[t]?.length ?? 0) !== m.rows) problems.push(`${t}: manifest says ${m.rows} rows, files hold ${rows[t]?.length ?? 0}`);
if (problems.length) { console.error("The export is incomplete:\n  " + problems.join("\n  ")); process.exit(1); }

if (asSql) {
  const sql = [];
  for (const [t, list] of Object.entries(rows)) for (const r of list) sql.push(`INSERT OR REPLACE INTO ${t} (${Object.keys(r).join(", ")}) VALUES (${Object.values(r).map(q).join(", ")});`);
  writeFileSync(out, sql.join("\n") + "\n");
} else {
  const db = new DatabaseSync(out);
  for (const [t, list] of Object.entries(rows)) {
    const cols = Object.keys(list[0]), pk = manifest.tables[t].pk;
    db.exec(`CREATE TABLE "${t}" (${cols.map((c) => `"${c}"`).join(", ")}, PRIMARY KEY (${pk.map((c) => `"${c}"`).join(", ")}))`);
    const ins = db.prepare(`INSERT INTO "${t}" VALUES (${cols.map(() => "?").join(", ")})`);
    db.exec("BEGIN"); for (const r of list) ins.run(...cols.map((c) => r[c])); db.exec("COMMIT");
  }
  db.close();
}
console.log(`${Object.values(rows).reduce((n, l) => n + l.length, 0)} rows from ${Object.keys(rows).length} tables (export of ${manifest.day}) written to ${out}`);

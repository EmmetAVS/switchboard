#!/usr/bin/env node
// agent-infra's docs store (the nightly backup of the agent-docs bucket: meta/<slug>.json plus docs/<slug>/<n>-<sha8>.<ext>)
// -> SQL for the switchboard's docs tables and a command list that copies the files into the new R2 bucket.
//
//   node scripts/migrate/docs.mjs <backup-dir> --out docs.sql --paths notes.sql.paths.json --bucket <r2-bucket> [--r2-script upload.sh] [--config migrate.json]
//
// Keeps: slugs, titles, levels (shared -> min_read 1, private -> 3), every version in order with its date, name, size,
// sha256 and summary, links to notes (bare names are resolved to note paths), the extracted text, and a card note for each doc.
// R2 keys are the same as before (docs/<slug>/<n>-<sha8>.<ext>), so the files are copied, not renamed. Extracted text goes to D1.
// Versions with no old text are queued ("pending") for the Worker's cron to extract, one per minute.
import { readFileSync, readdirSync, existsSync, writeFileSync, statSync } from "node:fs";
import path from "node:path";
import { insert, loadConfig } from "./lib.mjs";

const args = process.argv.slice(2), flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const dir = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1].startsWith("--")));
if (!dir || !flag("--out") || !flag("--bucket")) { console.error("usage: node scripts/migrate/docs.mjs <backup-dir> --out docs.sql --paths notes.paths.json --bucket <r2-bucket> [--r2-script upload.sh] [--config migrate.json]"); process.exit(2); }
const cfg = loadConfig(flag("--config")), bucket = flag("--bucket");
const notePaths = flag("--paths") && existsSync(flag("--paths")) ? JSON.parse(readFileSync(flag("--paths"), "utf8")) : [];
const byName = new Map(notePaths.map((p) => [p.split("/").pop().toLowerCase(), p]));

const EXTRACT_MAX = { txt: 400_000, md: 400_000, csv: 400_000, tsv: 400_000, json: 400_000, html: 150_000, htm: 150_000, rtf: 150_000, docx: 150_000, odt: 150_000, pptx: 150_000, xlsx: 150_000, pdf: 150_000 };
const BLOCKED = /passport|social.?security|\bssn\b|tax.?return|\bw-?2\b|\b1099\b|driver.?s?.?licen[sc]e|\bid.?(card|scan)\b|bank.?(statement|account)|account.?number|routing.?number/i;
const SSN = /\b\d{3}-\d{2}-\d{4}\b/;
const fmtSize = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);   // same as src/core/docs.ts
const agentId = (n) => cfg.authors[String(n || "").toLowerCase()] ?? String(n || cfg.default_author || "unknown").toLowerCase();
const provOf = (id) => cfg.provenance[id] ?? 1;
// Same text as src/core/docs.ts cardState / the entry line (kept in step by test/migrate.test.mjs).
const cardState = (v, links) => `Latest: v${v.version} (${v.name}, ${fmtSize(v.size)}, ${new Date(v.created_at).toISOString().slice(0, 10)}). ${v.summary ? `${v.summary} ` : ""}` +
  `${v.text_status === "ok" ? "Text is searchable." : v.text_status === "pending" || v.text_status === "extracting" ? "Text is pending extraction." : "Text not extracted."} ${links.length ? `Related: ${links.map((l) => `[[${l}]]`).join(", ")}. ` : ""}Read it with docs_read, or docs_link for the original file.`;
const cardLine = (v) => `v${v.version} added: ${v.name} (${v.type}, ${fmtSize(v.size)}, ${v.sha256.replace(/^md5:/, "md5 ").slice(0, 12)}).${v.summary ? ` ${v.summary}` : ""}`;

const report = { docs: 0, versions: 0, files_missing: [], refused: [], private_docs: 0, text_ok: 0, text_pending: 0, text_too_big: 0, unresolved_links: {}, over_5mb: [] };
const sql = [], files = [], cards = [];
const stamp = Date.now();
sql.push(insert("switches", ["key", "value", "at"], ["import:docs", `from ${dir}`, stamp]));
const metaDir = path.join(dir, "meta");
const slugs = existsSync(metaDir) ? readdirSync(metaDir).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort() : [];
for (const slug of slugs) {
  const m = JSON.parse(readFileSync(path.join(metaDir, `${slug}.json`), "utf8"));
  if (!/^[a-z0-9-]+$/.test(slug) || !m.versions?.length) { report.refused.push(`${slug}: bad slug or no versions`); continue; }
  if (m.versions.some((v) => BLOCKED.test(v.name))) { report.refused.push(`${slug}: a file name looks like an ID, tax or account document`); continue; }
  const level = m.level === "private" ? 3 : 1, links = [];
  for (const l of m.links || []) { const p = byName.get(String(l).toLowerCase()) ?? (notePaths.includes(l) ? l : null); if (p) links.push(p); else report.unresolved_links[slug] = [...(report.unresolved_links[slug] || []), l]; }
  const versions = [];
  for (const v of m.versions) {
    const ext = (v.name.match(/\.([A-Za-z0-9]{1,8})$/)?.[1] ?? "").toLowerCase();
    const file = path.join(dir, v.key);
    if (!existsSync(file)) { report.files_missing.push(v.key); continue; }
    const size = statSync(file).size;
    if (size !== v.size) report.files_missing.push(`${v.key} (size ${size}, expected ${v.size})`);
    if (size > 5 * 1024 * 1024) report.over_5mb.push(`${slug} v${v.n}`);
    let text = null;
    if (v.textKey && existsSync(path.join(dir, v.textKey))) text = readFileSync(path.join(dir, v.textKey), "utf8").slice(0, 200_000);
    if (text && SSN.test(text)) { report.refused.push(`${slug} v${v.n}: the text contains a Social Security number pattern`); continue; }
    const status = text ? "ok" : ext === "doc" || !EXTRACT_MAX[ext] ? "unsupported" : size > EXTRACT_MAX[ext] ? "too_big" : "pending";
    const by = agentId(v.by), at = Date.parse(v.at);
    versions.push({ slug, version: v.n, name: v.name, type: v.type, size, sha256: v.sha256, r2_key: v.key, summary: v.summary || null, text_status: status,
      text_source: text ? "extracted" : null, text_provenance: text ? 3 : null, by, provenance: provOf(by), created_at: at, text, file });
    report[status === "ok" ? "text_ok" : status === "pending" ? "text_pending" : "text_too_big"]++;
  }
  if (!versions.length) { report.refused.push(`${slug}: no version could be imported`); continue; }
  const first = versions[0], last = versions[versions.length - 1], by = first.by;
  sql.push(insert("docs", ["slug", "title", "min_read", "provenance", "created_by", "created_at", "updated_at", "latest"], [slug, String(m.title || slug).slice(0, 100), level, first.provenance, by, first.created_at, last.created_at, last.version]));
  for (const v of versions) {
    sql.push(insert("doc_versions", ["slug", "version", "name", "type", "size", "sha256", "r2_key", "summary", "text_status", "text_source", "text_provenance", "by", "provenance", "created_at"],
      [v.slug, v.version, v.name, v.type, v.size, v.sha256, v.r2_key, v.summary, v.text_status, v.text_source, v.text_provenance, v.by, v.provenance, v.created_at]));
    if (v.text) sql.push(insert("doc_texts", ["slug", "version", "text"], [v.slug, v.version, v.text]));
    files.push(v);
  }
  for (const l of links) sql.push(insert("doc_links", ["slug", "note_path", "added_at"], [slug, l, first.created_at], "INSERT OR IGNORE"));
  // The card: a note docs/<slug> owned by the docs store, one entry per version, current state = the latest version.
  const cardPath = `docs/${slug}`, state = cardState(last, links);
  sql.push(insert("notes", ["path", "description", "description_provenance", "state", "state_by", "state_provenance", "min_read", "created_by", "created_at", "updated_at"],
    [cardPath, `${m.title || slug}: ${first.summary || first.name}`.replace(/\s+/g, " ").slice(0, 200), first.provenance, state, last.by, last.provenance, level, "docs:store", first.created_at, last.created_at]));
  for (const v of versions) cards.push({ at: v.created_at, path: cardPath, author: v.by, provenance: v.provenance, body: cardLine(v) });
  for (const n of new Set(links.map((l) => l.split("/").pop().toLowerCase()))) sql.push(insert("note_links", ["from_path", "to_name", "first_at"], [cardPath, n, first.created_at], "INSERT OR IGNORE"));
  report.docs++; report.versions += versions.length; if (level === 3) report.private_docs++;
}
// Card entries after the notes' own entries, in time order. (Entry ids follow time within each import; the Graph page orders by time anyway.)
cards.sort((a, b) => a.at - b.at);
for (const c of cards) sql.push(insert("entries", ["note_path", "author", "provenance", "source", "body", "created_at"], [c.path, c.author, c.provenance, "docs", c.body, c.at]));
sql.push(insert("audit", ["at", "actor", "action", "decision", "detail"], [stamp, "operator", "import_docs", "info", JSON.stringify({ docs: report.docs, versions: report.versions, private: report.private_docs })]));
writeFileSync(flag("--out"), sql.join("\n") + "\n");
if (flag("--r2-script")) {
  const q = (s) => `'${s.replace(/'/g, `'\\''`)}'`;
  const lines = ["#!/bin/sh", "# Copies the document files into the new R2 bucket (run once; objects are immutable, so re-running is harmless).", "set -e",
    ...files.map((v) => `npx wrangler r2 object put ${q(`${bucket}/${v.r2_key}`)} --file ${q(v.file)} --content-type ${q(v.type)} --remote`)];
  writeFileSync(flag("--r2-script"), lines.join("\n") + "\n", { mode: 0o755 });
}
console.log(JSON.stringify({ ...report, files_missing: report.files_missing.length, refused: report.refused, over_5mb: report.over_5mb }, null, 2));

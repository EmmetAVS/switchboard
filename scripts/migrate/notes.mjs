#!/usr/bin/env node
// Agent-Memory (a git repo of markdown notes, PROTOCOL v2) -> SQL for the switchboard's notes tables, with history.
//
//   node scripts/migrate/notes.mjs <path-to-Agent-Memory-clone> --out notes.sql [--config migrate.json] [--report report.json]
//
// What it keeps: every note's description, current state, every dated entry (author, time, source, text), each earlier
// version of the state (as an entry, like a rewrite in v2), when each note first appeared, and when each [[link]] first
// appeared (so the Graph page's time slider replays the real history). Entries are written in time order, so entry ids
// follow time. Nothing is read from the network and no database is touched: apply the SQL with
//   npx wrangler d1 execute <database> --remote --file notes.sql
// The file starts with a guard row, so applying it twice fails instead of duplicating notes.
import { writeFileSync } from "node:fs";
import { git, gitOk, insert, loadConfig, zonedToUtc, linkNames } from "./lib.mjs";

const args = process.argv.slice(2), flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : null; };
const repo = args.find((a, i) => !a.startsWith("--") && (i === 0 || !args[i - 1].startsWith("--")));
if (!repo || !flag("--out")) { console.error("usage: node scripts/migrate/notes.mjs <Agent-Memory clone> --out notes.sql [--config migrate.json] [--report report.json]"); process.exit(2); }
const cfg = loadConfig(flag("--config"));

const pathOf = (file) => file.replace(/\.md$/, "");   // 'areas/cactus.md' -> 'areas/cactus'; 'profile.md' -> 'profile'
const skip = (file) => !file.endsWith(".md") || cfg.skip.some((s) => (s.endsWith("/") ? file.startsWith(s) : file === s));
const agentId = (name) => cfg.authors[String(name).toLowerCase()] ?? String(name).toLowerCase();
const provOf = (id) => cfg.provenance[id] ?? 1;
const minReadOf = (p) => (cfg.min_read.find(([pre]) => p === pre || p.startsWith(pre)) ?? [null, 1])[1];

// ---- parse one version of a note ----
const FM = /^---\n([\s\S]*?)\n---\n?/, STATE = /<!-- state -->\n?([\s\S]*?)\n?<!-- \/state -->/;
const HEAD = /^## (\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}) · ([^·\n]+?) · from ([^\n]*)$/gm;
function parse(text, isLog) {
  const fm = FM.exec(text), description = fm ? (/^description:\s*(.*)$/m.exec(fm[1])?.[1] ?? "").trim() : "";
  let rest = fm ? text.slice(fm[0].length) : text;
  const st = STATE.exec(rest), state = st ? st[1].trim() : null;
  if (st) rest = rest.slice(0, st.index) + rest.slice(st.index + st[0].length);
  const entries = [];
  if (isLog) {   // log files are one bullet per event: each bullet is an entry
    for (const line of rest.split("\n")) if (/^- /.test(line)) entries.push({ header: null, body: line.slice(2).trim() });
    return { description, state, entries, loose: "" };
  }
  const marks = [...rest.matchAll(HEAD)];
  const loose = (marks.length ? rest.slice(0, marks[0].index) : rest).replace(/^# .*$/m, "").trim();
  marks.forEach((m, i) => {
    const body = rest.slice(m.index + m[0].length, i + 1 < marks.length ? marks[i + 1].index : undefined).trim();
    entries.push({ header: { y: +m[1], mo: +m[2], d: +m[3], h: +m[4], mi: +m[5], agent: m[6].trim(), source: m[7].trim() }, body });
  });
  return { description, state, entries, loose };
}

// ---- history of every file ----
const files = git(repo, "ls-files").split("\n").filter(Boolean).filter((f) => !skip(f));
const all = [];   // { path, createdAt, description, state, stateBy, stateAt, entries[], stateHistory[], links Map(name -> firstAt) }
const report = { notes: 0, entries: 0, state_versions: 0, links: 0, loose_text: [], empty_entries: 0, long_entries: 0, unknown_authors: {}, skipped: [] };
for (const file of files) {
  const path = pathOf(file), isLog = path.startsWith("log/");
  const commits = git(repo, "log", "--reverse", "--follow", "--format=%H%x09%at%x09%s", "--", file).split("\n").filter(Boolean).map((l) => { const [sha, at, ...s] = l.split("\t"); return { sha, at: +at * 1000, subject: s.join("\t") }; });
  if (!commits.length) { report.skipped.push(file); continue; }
  const links = new Map(), stateHistory = [];
  let prevState = null, stateBy = null, stateAt = commits[0].at, last = null;
  for (const c of commits) {
    const text = gitOk(repo, "show", `${c.sha}:${file}`) ?? (last ? null : null);
    if (text === null) continue;
    const v = parse(text, isLog), who = agentId((/^([^:]+):/.exec(c.subject)?.[1] ?? cfg.default_author ?? "unknown").trim());
    for (const n of linkNames(text.replace(FM, ""))) if (!links.has(n)) links.set(n, c.at);
    if (v.state !== prevState) {
      if (prevState !== null && v.state !== null) stateHistory.push({ at: c.at, by: who, sha: c.sha.slice(0, 8), old: prevState });
      prevState = v.state; stateBy = who; stateAt = c.at;
    }
    last = { v, text, c };
  }
  const v = last.v;
  const entries = [];
  const created = commits[0].at;
  if (v.loose) { entries.push({ at: created, author: "owner", source: "import:text outside the state and entries", body: v.loose }); report.loose_text.push(path); }
  // log bullets: dated by the first commit that contained the line
  const firstSeen = new Map();
  if (isLog) for (const c of commits) { const t = gitOk(repo, "show", `${c.sha}:${file}`); if (t) for (const e of parse(t, true).entries) if (!firstSeen.has(e.body)) firstSeen.set(e.body, c.at); }
  for (const e of v.entries) {
    let at, author, source;
    if (e.header) { const h = e.header; at = zonedToUtc(h.y, h.mo, h.d, h.h, h.mi, cfg.timezone); author = agentId(h.agent); source = `import: ${h.source}`; }
    else { at = firstSeen.get(e.body) ?? created; author = agentId(/\[[^\]]*\]/.test(e.body) ? (cfg.log_author_marked ?? "unknown") : (cfg.log_author_unmarked ?? "unknown")); source = "import: log"; }
    if (!(author in cfg.provenance) && !Object.values(cfg.authors).includes(author)) report.unknown_authors[author] = (report.unknown_authors[author] ?? 0) + 1;
    if (!e.body) { report.empty_entries++; continue; }
    if (e.body.length > 8000) report.long_entries++;
    entries.push({ at, author, source: source.slice(0, 200), body: e.body });
  }
  all.push({ path, createdAt: created, description: v.description || path.split("/").pop(), state: v.state, stateBy, stateAt, entries, stateHistory, links });
}

// ---- SQL ----
const out = ["-- Generated by scripts/migrate/notes.mjs. Apply once to an EMPTY notes table; the first statement is a guard."];
const stamp = Date.now();
out.push(insert("switches", ["key", "value", "at"], ["import:notes", `from ${files.length} files`, stamp]));
const events = [];   // entries in time order so entry ids follow time
for (const n of all) {
  const authorId = n.entries[0]?.author ?? "owner";
  const sb = n.stateBy ?? authorId;
  out.push(insert("notes", ["path", "description", "description_provenance", "state", "state_by", "state_provenance", "min_read", "created_by", "created_at", "updated_at"],
    [n.path, n.description.slice(0, 200), provOf(authorId), n.state, n.state ? sb : null, n.state ? provOf(sb) : null, minReadOf(n.path), "import", n.createdAt,
      Math.max(n.createdAt, n.stateAt, ...n.entries.map((e) => e.at))]));
  for (const e of n.entries) events.push({ at: e.at, path: n.path, author: e.author, source: e.source, body: e.body });
  for (const h of n.stateHistory) events.push({ at: h.at, path: n.path, author: h.by, source: `state (import: ${h.sha})`, body: `Current state rewritten. It was:\n${h.old}` });
  for (const [name, at] of n.links) out.push(insert("note_links", ["from_path", "to_name", "first_at"], [n.path, name, at], "INSERT OR IGNORE"));
  report.notes++; report.links += n.links.size; report.state_versions += n.stateHistory.length;
}
events.sort((a, b) => a.at - b.at || (a.path < b.path ? -1 : 1));
for (const e of events) out.push(insert("entries", ["note_path", "author", "provenance", "source", "body", "created_at"], [e.path, e.author, provOf(e.author), e.source, e.body, e.at]));
report.entries = events.length;
out.push(insert("audit", ["at", "actor", "action", "decision", "detail"], [stamp, "operator", "import_notes", "info", JSON.stringify({ notes: report.notes, entries: report.entries, state_versions: report.state_versions, links: report.links })]));
writeFileSync(flag("--out"), out.join("\n") + "\n");
writeFileSync(flag("--out") + ".paths.json", JSON.stringify(all.map((n) => n.path)));   // the docs importer resolves bare note names with this
if (flag("--report")) writeFileSync(flag("--report"), JSON.stringify({ ...report, loose_text: report.loose_text }, null, 2));
console.log(JSON.stringify({ ...report, loose_text: report.loose_text.length, skipped: report.skipped.length }, null, 2));

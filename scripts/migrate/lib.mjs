// Shared bits for the migration tools (no dependencies; Node 22+). These tools only READ the old system and WRITE a
// SQL file (or a command list). They never touch a database or a bucket themselves, so a rehearsal and the real run
// differ only in where the owner applies the output.
import { execFileSync } from "node:child_process";
import { readFileSync, existsSync } from "node:fs";

export const sqlStr = (v) => (v === null || v === undefined ? "NULL" : typeof v === "number" ? String(Math.trunc(v)) : `'${String(v).replace(/'/g, "''")}'`);
export const insert = (table, cols, vals, verb = "INSERT") => `${verb} INTO ${table} (${cols.join(", ")}) VALUES (${vals.map(sqlStr).join(", ")});`;
export const git = (repo, ...args) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
export const gitOk = (repo, ...args) => { try { return git(repo, ...args); } catch { return null; } };

/**
 * The importer has no built-in knowledge of whose system it is reading: the author and provenance mappings come from a config
 * file the owner passes explicitly with --config (start from migrate.example.json). Only generic defaults live here.
 */
export const DEFAULTS = {
  // old author name (from entry headers and commit messages) -> v2 agent id. Required in the config; authors not listed are unknown.
  authors: {},
  // v2 agent id -> provenance the imported writing is stamped with (3 core, 2 trusted, 1 limited). Unknown authors get 1.
  provenance: {},
  // note path prefix -> min_read (first match wins). Prefixes listed here are readable only at that level or above.
  min_read: [],
  skip: ["index.md", "README.md", "tools/", "docs/"],   // docs/ are cards: the docs import makes them
  timezone: "UTC",   // the time zone of the entry headers ("2026-11-22 18:20"); set it in the config
};
export function loadConfig(path) {
  if (!path) throw new Error("pass --config <file>: the author mapping is yours to state (copy scripts/migrate/migrate.example.json and edit it)");
  if (!existsSync(path)) throw new Error(`no such config file: ${path}`);
  const c = JSON.parse(readFileSync(path, "utf8"));
  if (!c.authors || !Object.keys(c.authors).length) throw new Error(`${path}: "authors" is required (old author name -> agent id; see migrate.example.json)`);
  return { ...DEFAULTS, ...c, authors: { ...c.authors }, provenance: { ...(c.provenance || {}) } };
}

/** "2026-11-22 18:20" in a time zone -> UTC milliseconds (handles daylight saving by checking both offsets). */
export function zonedToUtc(y, mo, d, h, mi, timeZone) {
  const fmt = new Intl.DateTimeFormat("en-CA", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
  const want = Date.UTC(y, mo - 1, d, h, mi);
  for (const off of [7, 8, 6, 9, 5, 4, 0]) {   // hours behind UTC; try the likely ones first
    const t = want + off * 3600_000, p = Object.fromEntries(fmt.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    if (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) === want) return t;
  }
  return want + 8 * 3600_000;
}

/** Same rule as src/core/links.ts: [[name]] -> lowercase file name. */
const LINK_RE = /\[\[([A-Za-z0-9][A-Za-z0-9/_.-]{0,80})(?:[|#][^\]]*)?\]\]/g;
export function linkNames(text) {
  const out = new Set();
  for (const m of String(text || "").matchAll(LINK_RE)) { const n = m[1].split("/").pop().replace(/\.md$/i, "").toLowerCase(); if (n) out.add(n); if (out.size >= 40) break; }
  return [...out];
}

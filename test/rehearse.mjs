// Rehearsal check (not a unit test): applies migration output to a fresh in-memory database and reads it back through
// the real core code. Prints structure and counts only, never note text.   node test/rehearse.mjs notes.sql [more.sql ...]
import { readFileSync } from "node:fs";
import { sb, freshDb } from "./helpers.mjs";
const db = await freshDb();
for (const f of process.argv.slice(2)) { db.raw.exec("BEGIN"); db.raw.exec(readFileSync(f, "utf8")); db.raw.exec("COMMIT"); }
const n = async (q) => Object.values((await db.first(q)))[0];
const out = { notes: await n("SELECT count(*) FROM notes"), entries: await n("SELECT count(*) FROM entries"), links: await n("SELECT count(*) FROM note_links"),
  docs: await n("SELECT count(*) FROM docs"), versions: await n("SELECT count(*) FROM doc_versions"), oauth_kv: await n("SELECT count(*) FROM oauth_kv"),
  by_level: await db.all("SELECT min_read, count(*) AS n FROM notes GROUP BY min_read") };
const h = await sb.graphHistory(db, { limit: 1 });
out.first_at = h.first_at && new Date(h.first_at).toISOString(); out.last_at = h.last_at && new Date(h.last_at).toISOString();
const ids = (await db.all("SELECT created_at FROM entries ORDER BY id")).map((r) => r.created_at);
out.entry_ids_follow_time = ids.every((t, i) => i === 0 || t >= ids[i - 1]);
if (h.first_at) {
  out.graph = [];
  for (const f of [0.1, 0.25, 0.5, 0.75, 1]) { const g = await sb.graphAt(db, Math.round(h.first_at + (h.last_at - h.first_at) * f)); out.graph.push({ at: new Date(g.at).toISOString().slice(0, 10), nodes: g.nodes.length, edges: g.edges.length }); }
  const g = await sb.graphAt(db, Date.now()); out.folders = Object.fromEntries(g.nodes.reduce((m, x) => m.set(x.folder, (m.get(x.folder) || 0) + 1), new Map()));
  out.orphans = g.nodes.filter((x) => !g.edges.some((e) => e.includes(x.id))).length;
}
// read through the real code at each level
const read = async (eff, path) => { try { const r = await sb.readNote(db, eff, path); return r ? `${r.entries?.length ?? "?"} entries` : "hidden"; } catch (e) { return `error: ${e.message}`; } };
out.reads = { profile_as_limited: await read(1, "profile"), profile_as_trusted: await read(2, "profile"), profile_as_core: await read(3, "profile"), protocol_as_limited: await read(1, "PROTOCOL") };
const q = await sb.searchNotes(db, 3, "home"); out.search_home = Array.isArray(q) ? q.length : Object.keys(q);
console.log(JSON.stringify(out, null, 2));

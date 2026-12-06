// Data for the owner's Graph page (nodes, edges, and a paginated history for the time slider). The page only draws it.
// Cost: graphAt is one D1 batch of two queries (about 0.8 ms of Worker CPU) plus building the JSON; graphHistory is one batch.
import { PUB_SQL } from "./agent-ids";
import type { Sql } from "../storage/sql";
import { Level } from "../policy/levels";

export const GRAPH_MAX_NODES = 2000, HISTORY_MAX = 200;
const nameOf = (path: string) => path.split("/").pop()!.toLowerCase();

export interface GraphNode { id: string; path: string; folder: string; title: string; size: number; min_read: Level; created_at: number; updated_at: number }
export interface Graph { at: number; nodes: GraphNode[]; edges: [string, string][]; truncated: boolean }

/** The graph as it was at time `at` (ms; default now). Notes created by then, sized by the text written by then; links first seen by then. */
export async function graphAt(db: Sql, at: number): Promise<Graph> {
  const [notes, links] = await db.batch([
    { sql: `SELECT n.path, n.description, n.min_read, n.created_at, n.updated_at,
              COALESCE(length(n.state), 0) + (SELECT COALESCE(SUM(length(e.body)), 0) FROM entries e WHERE e.note_path = n.path AND e.created_at <= ?) AS size
            FROM notes n WHERE n.created_at <= ? ORDER BY n.created_at, n.path LIMIT ?`, params: [at, at, GRAPH_MAX_NODES + 1] },
    { sql: "SELECT from_path, to_name FROM note_links WHERE first_at <= ?", params: [at] },
  ]) as unknown as [{ path: string; description: string | null; min_read: Level; created_at: number; updated_at: number; size: number }[], { from_path: string; to_name: string }[]];
  const truncated = notes.length > GRAPH_MAX_NODES;
  const nodes: GraphNode[] = notes.slice(0, GRAPH_MAX_NODES).map((n) => ({
    id: nameOf(n.path), path: n.path, folder: n.path.includes("/") ? n.path.split("/")[0] : "root", title: (n.description ?? nameOf(n.path)).slice(0, 80),
    size: n.size, min_read: n.min_read, created_at: n.created_at, updated_at: n.updated_at }));
  const byName = new Set(nodes.map((n) => n.id)), byPath = new Map(nodes.map((n) => [n.path, n.id]));
  const seen = new Set<string>(), edges: [string, string][] = [];
  for (const l of links) {
    const a = byPath.get(l.from_path), b = l.to_name;
    if (!a || a === b || !byName.has(b)) continue;
    const [x, y] = a < b ? [a, b] : [b, a], k = `${x}|${y}`;
    if (!seen.has(k)) { seen.add(k); edges.push([x, y]); }
  }
  edges.sort((p, q) => (p[0] + p[1] < q[0] + q[1] ? -1 : 1));
  return { at, nodes, edges, truncated };
}

export interface HistoryEvent { id: number; at: number; note: string; author: string; source: string; provenance: Level }
/** Entries newest first, for the slider. `before` is the cursor from the previous page ("<created_at>:<id>"). */
export async function graphHistory(db: Sql, input: { before?: string | null; limit?: number }) {
  const limit = Math.min(Math.max(Math.floor(Number(input.limit)) || 100, 1), HISTORY_MAX);
  const m = /^(\d{1,15}):(\d{1,15})$/.exec(String(input.before ?? ""));
  const [rows, first, last] = await db.batch([
    m ? { sql: `SELECT id, created_at, note_path, ${PUB_SQL("author")} AS author, source, provenance FROM entries WHERE (created_at, id) < (?, ?) ORDER BY created_at DESC, id DESC LIMIT ?`, params: [Number(m[1]), Number(m[2]), limit + 1] }
      : { sql: `SELECT id, created_at, note_path, ${PUB_SQL("author")} AS author, source, provenance FROM entries ORDER BY created_at DESC, id DESC LIMIT ?`, params: [limit + 1] },
    { sql: "SELECT created_at FROM entries ORDER BY created_at, id LIMIT 1" },
    { sql: "SELECT created_at FROM entries ORDER BY created_at DESC, id DESC LIMIT 1" },
  ]) as unknown as [{ id: number; created_at: number; note_path: string; author: string; source: string; provenance: Level }[], { created_at: number }[], { created_at: number }[]];
  const page = rows.slice(0, limit);
  const events: HistoryEvent[] = page.map((r) => ({ id: r.id, at: r.created_at, note: r.note_path, author: r.author, source: r.source, provenance: r.provenance }));
  const tail = page[page.length - 1];
  return { events, next: rows.length > limit && tail ? `${tail.created_at}:${tail.id}` : null, first_at: first[0]?.created_at ?? null, last_at: last[0]?.created_at ?? null };
}

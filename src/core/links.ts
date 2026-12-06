// [[wikilinks]] between notes. Recorded at write time into note_links (migration 0008) so the graph is cheap to draw.
import type { Stmt } from "../storage/sql";

const LINK_RE = /\[\[([A-Za-z0-9][A-Za-z0-9/_.-]{0,80})(?:[|#][^\]]*)?\]\]/g;
export const MAX_LINKS_PER_WRITE = 40;

/** Target names (lowercase file name, no folder, no .md), in order of appearance, without duplicates. */
export function linkNames(...texts: (string | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const t of texts) {
    if (!t) continue;
    for (const m of t.matchAll(LINK_RE)) {
      const name = m[1].split("/").pop()!.replace(/\.md$/i, "").toLowerCase();
      if (name) out.add(name);
      if (out.size >= MAX_LINKS_PER_WRITE) return [...out];
    }
  }
  return [...out];
}

/** Statements that record a note's links as of time t. Ride along in the write's own batch. */
export function linkStmts(path: string, texts: (string | null | undefined)[], t: number): Stmt[] {
  return linkNames(...texts).map((name) => ({ sql: "INSERT OR IGNORE INTO note_links (from_path, to_name, first_at) VALUES (?, ?, ?)", params: [path, name, t] }));
}

// A KV-namespace look-alike over the oauth_kv table, so @cloudflare/workers-oauth-provider keeps one store (D1)
// instead of a KV namespace (DESIGN D-07). It implements only what the library calls: get, put, delete, list.
import type { Sql } from "./sql";

type GetType = "text" | "json";
interface PutOptions { expirationTtl?: number; expiration?: number; metadata?: unknown }
interface ListOptions { prefix?: string; limit?: number; cursor?: string }

const nowS = () => Math.floor(Date.now() / 1000);

export interface KvShim {
  get(key: string, opts?: GetType | { type?: GetType }): Promise<any>;
  put(key: string, value: string, opts?: PutOptions): Promise<void>;
  delete(key: string): Promise<void>;
  list(opts?: ListOptions): Promise<{ keys: { name: string; expiration?: number; metadata?: unknown }[]; list_complete: boolean; cursor?: string }>;
}

export function oauthKv(db: Sql, clock: () => number = nowS): KvShim {
  return {
    async get(key, opts) {
      const type = typeof opts === "string" ? opts : opts?.type ?? "text";
      const row = await db.first<{ v: string; expires_at: number | null }>("SELECT v, expires_at FROM oauth_kv WHERE k = ?", key);
      if (!row || (row.expires_at !== null && row.expires_at <= clock())) return null;
      return type === "json" ? JSON.parse(row.v) : row.v;
    },
    async put(key, value, opts = {}) {
      if (typeof value !== "string") throw new TypeError("oauth_kv stores strings only");
      const exp = opts.expiration ?? (opts.expirationTtl ? clock() + opts.expirationTtl : null);
      const meta = opts.metadata === undefined ? null : JSON.stringify(opts.metadata);
      await db.run(
        "INSERT INTO oauth_kv (k, v, metadata, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, metadata = excluded.metadata, expires_at = excluded.expires_at",
        key, value, meta, exp,
      );
    },
    async delete(key) { await db.run("DELETE FROM oauth_kv WHERE k = ?", key); },
    async list(opts = {}) {
      const prefix = opts.prefix ?? "", limit = Math.min(Math.max(opts.limit ?? 1000, 1), 1000);
      // Range scan instead of LIKE, so '%' and '_' in keys are not wildcards. '￿' bounds the prefix range.
      const rows = await db.all<{ k: string; metadata: string | null; expires_at: number | null }>(
        "SELECT k, metadata, expires_at FROM oauth_kv WHERE k >= ? AND k < ? AND k > ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY k LIMIT ?",
        prefix, prefix + "￿", opts.cursor ?? "", clock(), limit + 1,
      );
      const page = rows.slice(0, limit);
      const keys = page.map((r) => ({
        name: r.k,
        ...(r.expires_at !== null ? { expiration: r.expires_at } : {}),
        ...(r.metadata !== null ? { metadata: JSON.parse(r.metadata) } : {}),
      }));
      const complete = rows.length <= limit;
      return complete ? { keys, list_complete: true } : { keys, list_complete: false, cursor: page[page.length - 1].k };
    },
  };
}

/** Removes expired rows; the cron calls this (bounded, so one run stays cheap). */
export async function sweepOauthKv(db: Sql, clock: () => number = nowS): Promise<number> {
  const r = await db.run("DELETE FROM oauth_kv WHERE k IN (SELECT k FROM oauth_kv WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT 500)", clock());
  return r.changes;
}

/**
 * Imports an OAUTH_KV dump (agent-infra) so existing grants keep working on the same URL (DESIGN D-05).
 * Input: [{ name, value, expiration?, metadata? }] as produced by `wrangler kv key list` + get, or the KV REST bulk API.
 * Values are stored verbatim: the library's grant props are encrypted and are not rewritten.
 */
export async function importOauthKv(db: Sql, entries: { name: string; value: string; expiration?: number; metadata?: unknown }[], clock: () => number = nowS) {
  let imported = 0, skipped = 0;
  const stmts = [];
  for (const e of entries) {
    if (typeof e.name !== "string" || typeof e.value !== "string") { skipped++; continue; }
    if (e.expiration !== undefined && e.expiration <= clock()) { skipped++; continue; }
    stmts.push({
      sql: "INSERT INTO oauth_kv (k, v, metadata, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, metadata = excluded.metadata, expires_at = excluded.expires_at",
      params: [e.name, e.value, e.metadata === undefined ? null : JSON.stringify(e.metadata), e.expiration ?? null],
    });
    imported++;
  }
  for (let i = 0; i < stmts.length; i += 100) await db.batch(stmts.slice(i, i + 100));
  return { imported, skipped };
}

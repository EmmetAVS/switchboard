// The one storage interface the core uses (DESIGN D-16). D1 on Cloudflare; node:sqlite in tests and off Cloudflare.

export type Param = string | number | null;
export interface Stmt { sql: string; params?: Param[] }

export interface Sql {
  all<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T[]>;
  first<T = Record<string, unknown>>(sql: string, ...params: Param[]): Promise<T | null>;
  run(sql: string, ...params: Param[]): Promise<{ changes: number }>;
  /**
   * Runs every statement in one transaction (all or nothing) and returns each statement's rows (INSERT ... RETURNING
   * and SELECT give rows; plain writes give []). On D1 a batch is one round trip: measured on real D1 it costs about
   * 0.7-0.8 ms of Worker CPU for 1, 5 or 10 statements, while each separate query costs about 0.7 ms.
   */
  batch(stmts: Stmt[]): Promise<Record<string, unknown>[][]>;
}

/**
 * A request-scoped view of a Sql. `queue()` holds statements (audit rows, session bookkeeping...) that ride along in
 * the next batch the request runs anyway, so they cost no extra round trip; `flush()` runs whatever is left in one
 * batch. Statements are only ever added to a batch, never reordered across requests.
 */
export interface TxSql extends Sql { queue(...stmts: Stmt[]): void; unqueue(stmt: Stmt): void; flush(): Promise<void>; readonly pending: number }
export function txSql(inner: Sql): TxSql {
  let queued: Stmt[] = [];
  return {
    all: (sql, ...p) => inner.all(sql, ...p), first: (sql, ...p) => inner.first(sql, ...p), run: (sql, ...p) => inner.run(sql, ...p),
    async batch(stmts) {
      if (!queued.length) return inner.batch(stmts);
      const extra = queued; queued = [];
      try { return (await inner.batch([...stmts, ...extra])).slice(0, stmts.length); }
      catch (e) { queued = [...extra, ...queued]; throw e; }   // the batch rolled back: keep the queued rows for flush()
    },
    queue(...stmts) { queued.push(...stmts); },
    unqueue(stmt) { queued = queued.filter((x) => x !== stmt); },
    async flush() { if (queued.length) { const q = queued; queued = []; await inner.batch(q); } },
    get pending() { return queued.length; },
  };
}

export function d1Sql(db: D1Database): Sql {
  const prep = (sql: string, params: Param[]) => db.prepare(sql).bind(...params);
  return {
    async all<T>(sql: string, ...params: Param[]) { return (await prep(sql, params).all<T>()).results; },
    async first<T>(sql: string, ...params: Param[]) { return (await prep(sql, params).first<T>()) ?? null; },
    async run(sql: string, ...params: Param[]) { const r = await prep(sql, params).run(); return { changes: r.meta.changes ?? 0 }; },
    async batch(stmts: Stmt[]) {
      if (!stmts.length) return [];
      const res = await db.batch(stmts.map((s) => prep(s.sql, s.params ?? [])));
      return res.map((r) => (r.results ?? []) as Record<string, unknown>[]);
    },
  };
}

/** Splits a migration file into statements, keeping CREATE TRIGGER ... BEGIN ... END; together. */
export function splitStatements(script: string): string[] {
  const out: string[] = [];
  let cur = "", depth = 0;
  for (const rawLine of script.split("\n")) {
    const line = rawLine.replace(/--.*$/, "");
    if (!line.trim() && !cur.trim()) continue;
    cur += line + "\n";
    const words = line.toUpperCase().match(/\b(BEGIN|END)\b/g) || [];
    for (const w of words) depth += w === "BEGIN" ? 1 : -1;
    if (depth <= 0 && /;\s*$/.test(line)) { out.push(cur.trim().replace(/;$/, "")); cur = ""; depth = 0; }
  }
  if (cur.trim()) out.push(cur.trim().replace(/;$/, ""));
  return out;
}

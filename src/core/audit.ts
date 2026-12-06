import type { Sql, Stmt } from "../storage/sql";
import { now } from "./ids";

export interface AuditRow {
  actor: string; account_id?: string | null; run_id?: string | null; action: string;
  effective_trust?: number | null; decision: "allow" | "deny" | "needs_approval" | "warn" | "info"; detail?: unknown;
}

export function auditStmt(r: AuditRow, at = now()): Stmt {
  return {
    sql: "INSERT INTO audit (at, actor, account_id, run_id, action, effective_trust, decision, detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    params: [at, r.actor, r.account_id ?? null, r.run_id ?? null, r.action, r.effective_trust ?? null, r.decision,
      r.detail === undefined ? null : JSON.stringify(r.detail).slice(0, 2000)],
  };
}

export async function audit(db: Sql, r: AuditRow) { await db.batch([auditStmt(r)]); }

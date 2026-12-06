// Single-use approvals (DESIGN D-06). When a cap, the chain or taint blocks an action the account itself could do,
// the switchboard parks the exact action and the owner may approve it once. The approval is bound to a hash of the
// canonical action (tool, arguments, account, grant), expires after 10 minutes, and is consumed by a conditional
// update, so a replay, a changed argument or a second concurrent use all fail.
import { PUB_SQL } from "./agent-ids";
import type { Sql } from "../storage/sql";
import { auditStmt } from "./audit";
import { now, randomId, UserError } from "./ids";

export const APPROVAL_TTL_MS = 10 * 60 * 1000;

function canonical(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonical);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canonical((v as any)[k])]));
  return v;
}

type ApprovalAction = { tool: string; args: Record<string, unknown>; accountId: string; gid: string; scope?: Record<string, unknown> };

export async function actionHash(input: ApprovalAction) {
  const { approval_id: _drop, ...args } = (input.args ?? {}) as Record<string, unknown>;
  const json = JSON.stringify(canonical({ tool: input.tool, args, account: input.accountId, grant: input.gid, scope: input.scope }));
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(json)));
  return { hash: [...d].map((b) => b.toString(16).padStart(2, "0")).join(""), json };
}

export interface ApprovalInput extends ApprovalAction { requestedBy: string; runId: string | null; perm: string; reason: string }

/** Parks the action. The same pending action asked again returns the same approval, not a new card. */
export async function requestApproval(db: Sql, input: ApprovalInput, clock: () => number = now) {
  return (await parkAction(db, input, null, clock))!;
}

/** requestApproval with a limit on the cards of one tool an account can have waiting: null means there are already that many. */
export async function parkAction(db: Sql, input: ApprovalInput, maxPending: number | null, clock: () => number = now) {
  const t = clock();
  const { hash, json } = await actionHash(input);
  const open = await db.first<{ id: string; status: string }>("SELECT id, status FROM approvals WHERE action_hash = ? AND status IN ('pending', 'approved') AND expires_at > ? ORDER BY created_at DESC LIMIT 1", hash, t);
  if (open) return { approval_id: open.id, status: open.status };
  if (maxPending !== null) {
    const waiting = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM approvals WHERE status = 'pending' AND expires_at > ? AND account_id = ? AND json_extract(action, '$.tool') = ?", t, input.accountId, input.tool);
    if ((waiting?.n ?? 0) >= maxPending) return null;
  }
  const id = randomId(12);
  await db.batch([
    { sql: `INSERT INTO approvals (id, action_hash, action, account_id, gid, requested_by, run_id, perm, reason, status, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      params: [id, hash, json, input.accountId, input.gid, input.requestedBy, input.runId, input.perm, input.reason, t, t + APPROVAL_TTL_MS] },
    auditStmt({ actor: input.requestedBy, account_id: input.accountId, run_id: input.runId, action: "approval_request", decision: "needs_approval", detail: { id, tool: input.tool, perm: input.perm, reason: input.reason } }, t),
  ]);
  return { approval_id: id, status: "pending" };
}

/** Owner only (passkey step-up in phase 2). */
export async function decideApproval(db: Sql, id: string, approve: boolean, clock: () => number = now) {
  const t = clock();
  const r = await db.run("UPDATE approvals SET status = ?, decided_at = ? WHERE id = ? AND status = 'pending' AND expires_at > ?", approve ? "approved" : "denied", t, id, t);
  if (!r.changes) throw new UserError("no pending approval with that id (it may have expired)", "not_found");
  await db.batch([auditStmt({ actor: "owner", action: "approvals.decide", decision: approve ? "allow" : "deny", detail: { id } }, t)]);
  return { id, status: approve ? "approved" : "denied" };
}

/** Uses an approval exactly once, for exactly the action it was made for. */
export async function consumeApproval(db: Sql, id: string, input: ApprovalAction, clock: () => number = now): Promise<boolean> {
  const t = clock();
  const { hash } = await actionHash(input);
  const r = await db.run("UPDATE approvals SET status = 'used', used_at = ? WHERE id = ? AND status = 'approved' AND action_hash = ? AND account_id = ? AND gid = ? AND expires_at > ?",
    t, String(id), hash, input.accountId, input.gid, t);
  return r.changes === 1;
}

export async function listApprovals(db: Sql, clock: () => number = now) {
  return db.all(`SELECT id, action, account_id, ${PUB_SQL("requested_by")} AS requested_by, perm, reason, status, created_at, expires_at FROM approvals WHERE status = 'pending' AND expires_at > ? ORDER BY created_at`, clock());
}

export async function expireApprovals(db: Sql, clock: () => number = now) {
  return (await db.run("UPDATE approvals SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at <= ?", clock())).changes;
}

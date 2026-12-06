// Cron housekeeping, sized for Workers Free (10 ms CPU per run; DESIGN D-04). Every run is ONE D1 batch (one round trip,
// about 0.7 ms of CPU) whatever the data volume: each statement is bounded, and the one that scales with data (the
// sweep of never-approved OAuth clients) looks at a fixed-size page whose position is a cursor kept in D1.
// Only the rare work that needs a decision (a lost task lease) costs an extra round trip, and is capped per run.
import type { Sql, Stmt } from "../storage/sql";
import { DEADLINE_SQL, requeueLost, Task } from "./tasks";
import { CLAIM_PENDING_SQL, DocsBucket, VersionRow, extractPending } from "./docs";
import { exportStateStmt, exportTick } from "./export";
import { DUE_OWNER_REQUEST_SQL, sweepStmts } from "./ownerreq";
import { RECOVERY_GRACE_MS, RECOVERY_SWEEP_SQL } from "../owner/email";

export const CLIENT_PAGE = 50, SLICE = 200, MAX_LOST_PER_RUN = 5, UNAPPROVED_CLIENT_S = 24 * 3600, CURSOR_KEY = "cron:client_cursor";
const CLIENTS = "k >= 'client:' AND k < 'client;'";   // ';' is the character after ':' (a range scan, no LIKE wildcards)
const GRANTS = "g.k >= 'grant:' AND g.k < 'grant;'";

export interface HousekeepingResult { lost_requeued: number; lost_pending: number; client_cursor: string; round_trips: number; extracted?: string; exported?: string }

/** Statements of one run, in order. Exposed so tests can assert the shape (one batch, bounded statements). */
export function housekeepingStmts(tMs: number, withDocs = false): Stmt[] {
  const tS = Math.floor(tMs / 1000);
  const page = `SELECT k FROM oauth_kv WHERE ${CLIENTS} AND k > COALESCE((SELECT value FROM switches WHERE key = '${CURSOR_KEY}'), '') ORDER BY k LIMIT ${CLIENT_PAGE}`;
  return [
    // 0: tasks whose lease ran out (acted on after the batch, a few per run)
    { sql: `SELECT * FROM tasks WHERE status = 'claimed' AND lease_until <= ? LIMIT ${MAX_LOST_PER_RUN + 1}`, params: [tMs] },
    // 1: next cursor, computed BEFORE the sweep below deletes rows from the page; '' once the end of the clients is reached
    { sql: `INSERT INTO switches (key, value, at) VALUES ('${CURSOR_KEY}', COALESCE((SELECT k FROM oauth_kv WHERE ${CLIENTS} AND k > COALESCE((SELECT value FROM switches WHERE key = '${CURSOR_KEY}'), '') ORDER BY k LIMIT 1 OFFSET ${CLIENT_PAGE - 1}), ''), ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at RETURNING value`, params: [tMs] },
    // 2: clients registered over 24 h ago that hold no grant (agent-infra rule), within this page only
    { sql: `DELETE FROM oauth_kv WHERE k IN (${page}) AND json_extract(v, '$.registrationDate') < ? AND NOT EXISTS (SELECT 1 FROM oauth_kv g WHERE ${GRANTS} AND instr(g.v, '"clientId":"' || substr(oauth_kv.k, 8) || '"') > 0)`, params: [tS - UNAPPROVED_CLIENT_S] },
    // 3..: expiry, each bounded
    { sql: "UPDATE approvals SET status = 'expired' WHERE status IN ('pending', 'approved') AND expires_at <= ?", params: [tMs] },
    { sql: DEADLINE_SQL, params: [tMs, tMs] },
    { sql: `DELETE FROM oauth_kv WHERE k IN (SELECT k FROM oauth_kv WHERE expires_at IS NOT NULL AND expires_at <= ? LIMIT ${SLICE})`, params: [tS] },
    { sql: `DELETE FROM mcp_sessions WHERE id IN (SELECT id FROM mcp_sessions WHERE last_at < ? LIMIT ${SLICE})`, params: [tMs - 30 * 86400_000] },
    { sql: `DELETE FROM oauth_pending WHERE id IN (SELECT id FROM oauth_pending WHERE expires_at <= ? LIMIT ${SLICE})`, params: [tMs] },
    // 8: email recoveries never completed within 7 days of their wait expire; 9: open ones due a reminder (sent after the batch)
    { sql: "UPDATE recovery_requests SET status = 'expired', ended_at = ?, ended_by = 'expiry' WHERE status = 'open' AND completes_at < ?", params: [tMs, tMs - RECOVERY_GRACE_MS] },
    { sql: RECOVERY_SWEEP_SQL, params: [tMs] },
    // 10: is there an owner request nobody decided in time (D-29)? Acted on after the batch, a few per run
    { sql: DUE_OWNER_REQUEST_SQL, params: [tMs] },
    // last: claims ONE document whose text extraction was deferred (a [file] mail); it is extracted after the batch, below
    // the nightly export's state (read here so it costs no round trip), then the claim
    ...(withDocs ? [exportStateStmt(), { sql: CLAIM_PENDING_SQL }] : []),
  ];
}

export async function runHousekeeping(db: Sql, clock: () => number = Date.now, opts: { docs?: DocsBucket | null; remind?: (rows: any[]) => Promise<void> } = {}): Promise<HousekeepingResult> {
  const t = clock();
  const res = await db.batch(housekeepingStmts(t, !!opts.docs));
  const due = res[9] as unknown as any[];
  if (due?.length && opts.remind) await opts.remind(due);   // rare: at most once per recovery, an hour before it completes
  const lost = res[0] as unknown as Task[];
  const handled = lost.slice(0, MAX_LOST_PER_RUN);
  if (handled.length) await requeueLost(db, handled, t);
  const expiring = !!res[10]?.length;
  if (expiring) await db.batch(sweepStmts(t));   // their threads are told; one round trip, only when something is due
  const claimed = opts.docs ? (res[res.length - 1][0] as unknown as VersionRow | undefined) : undefined;
  const extracted = claimed ? await extractPending({ db, bucket: opts.docs, clock: () => t }, claimed) : undefined;
  // The nightly export only gets a run with nothing heavier to do (no lease to requeue, no document to extract): it carries on next run.
  let exported: string | undefined, exportTrips = 0;
  if (opts.docs && !handled.length && !claimed && !expiring) {
    const e = await exportTick({ db, bucket: opts.docs, clock: () => t }, (res[res.length - 2][0] as { value?: string } | undefined)?.value);
    exported = e.did; exportTrips = e.queries;
  }
  return { lost_requeued: handled.length, lost_pending: lost.length - handled.length, client_cursor: String((res[1][0] as any)?.value ?? ""), extracted, exported,
    round_trips: 1 + handled.length + (expiring ? 1 : 0) + (claimed ? 3 : 0) + exportTrips };
}

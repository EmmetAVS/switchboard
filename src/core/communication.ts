// Correlated questions and delivery receipts. Thread messages are the payload and retain their existing visibility rules.
import type { Param, Sql } from "../storage/sql";
import { minLevel, type Level } from "../policy/levels";
import { PUB_SQL } from "./agent-ids";
import { now, randomId, UserError } from "./ids";
import { getAgent } from "./registry";
import { getThread, WAIT_MAX_MS, WAIT_POLL_MS } from "./threads";

export interface CommunicationActor {
  accountId: string;
  agentId: string;
  gid: string;
  effective: Level;
  stamp: Level;
  runId?: string | null;
  taskId?: string | null;
  taskAttempt?: number | null;
}

type Intent = "deferred" | "async";
type Outcome = "replied" | "refused";
type DispatchResult = "accepted" | "blocked" | "failed" | "unknown";
type DispatchState = "deferred" | "queued" | "dispatching" | DispatchResult;
const MESSAGE_LIMIT = 4000;
const INBOX_LIMIT = 8;
const CLAIM_STALE_MS = 60_000;
const missing = () => new UserError("no such request", "not_found");

// The incoming actor is resolved by MCP. Recheck mutable authority in every operation, including each long-poll read.
// A live check is allowed to lower the initial snapshot, and an expired delegation cannot fall back to account authority.
const PRINCIPAL = `WITH principal AS (
  SELECT ag.id, MIN(?4, a.trust, COALESCE(g.cap, 3), COALESCE((SELECT MIN(cap) FROM runs WHERE account_id = a.id AND ended_at IS NULL AND ends_at > ?8), 3), COALESCE(r.cap, 3), COALESCE(k.cap, 3)) AS level,
    MIN(?5, a.trust, COALESCE(a.stamp_max, 3), COALESCE(g.cap, 3), COALESCE((SELECT MIN(cap) FROM runs WHERE account_id = a.id AND ended_at IS NULL AND ends_at > ?8), 3), COALESCE(r.cap, 3), COALESCE(k.cap, 3)) AS stamp
  FROM grants g JOIN accounts a ON a.id = g.account_id JOIN agents ag ON ag.account_id = a.id
  LEFT JOIN runs r ON r.id = ?6 AND r.account_id = a.id AND r.ended_at IS NULL AND r.ends_at > ?8
  LEFT JOIN tasks k ON k.id = ?7 AND k.attempts = ?9 AND k.status = 'claimed' AND k.lease_until > ?8 AND EXISTS (
    SELECT 1 FROM agents holder WHERE holder.id = k.claimed_by AND holder.account_id = a.id)
  WHERE g.gid = ?1 AND a.id = ?2 AND ag.id = ?3 AND g.revoked_at IS NULL
    AND a.status = 'active' AND ag.status = 'active'
    AND (g.cap IS NULL OR g.cap < a.trust)
    AND (?6 IS NULL OR r.id IS NOT NULL) AND (?7 IS NULL OR k.id IS NOT NULL)
)`;
const principal = (actor: CommunicationActor, t: number): Param[] => [
  actor.gid, actor.accountId, actor.agentId, actor.effective, actor.stamp, actor.runId ?? null, actor.taskId ?? null, t, actor.taskAttempt ?? null,
];

interface RequestRow {
  id: string;
  viewer: string;
  thread: string;
  thread_id: string;
  thread_level: Level;
  thread_provenance: Level;
  sender_id: string;
  recipient_id: string;
  origin_run: string | null;
  origin_task: string | null;
  origin_task_attempt: number | null;
  sender: string;
  recipient: string;
  intent: Intent;
  dispatch: DispatchState;
  claimed_at: number | null;
  receiver_checked_in: number | null;
  recipient_ack_at: number | null;
  sender_ack_at: number | null;
  outcome: Outcome | null;
  request_seq: number;
  request_body: string;
  request_provenance: Level;
  reply_seq: number | null;
  reply_body: string | null;
  reply_provenance: Level | null;
}

const REQUEST_ROWS = `${PRINCIPAL}
  SELECT c.id, p.id AS viewer, c.thread_id, c.recipient_id, c.origin_run, c.origin_task, c.origin_task_attempt, t.slug AS thread, t.min_trust AS thread_level,
    t.provenance AS thread_provenance, c.sender_id, ${PUB_SQL("c.sender_id")} AS sender,
    ${PUB_SQL("c.recipient_id")} AS recipient, c.intent, c.dispatch, c.claimed_at,
    w.begun_at AS receiver_checked_in, c.recipient_ack_at, c.sender_ack_at, c.outcome,
    q.seq AS request_seq, q.body AS request_body, q.provenance AS request_provenance,
    a.seq AS reply_seq, a.body AS reply_body, a.provenance AS reply_provenance
  FROM communication_requests c
  JOIN threads t ON t.id = c.thread_id
  JOIN principal p ON p.level >= t.min_trust AND p.id IN (c.sender_id, c.recipient_id)
  JOIN messages q ON q.mid = c.id
  LEFT JOIN messages a ON a.mid = c.reply_mid
  LEFT JOIN runs w ON w.id = c.wake_run AND w.agent_id = c.recipient_id`;

function envelope(row: RequestRow, t: number) {
  const dispatch = row.dispatch === "dispatching" && t - row.claimed_at! >= CLAIM_STALE_MS ? "unknown" : row.dispatch;
  return {
    request_id: row.id, thread: row.thread, sender: row.sender, recipient: row.recipient, intent: row.intent,
    dispatch, receiver_checked_in: row.receiver_checked_in !== null, request_acknowledged: row.recipient_ack_at !== null,
    response_acknowledged: row.sender_ack_at !== null, outcome: row.outcome ?? "pending", request_seq: row.request_seq,
    ...(row.reply_seq === null ? {} : { reply_seq: row.reply_seq }),
  };
}
const provenance = (row: RequestRow) => minLevel(row.thread_provenance, row.request_provenance, row.reply_provenance);
const safety = (row: RequestRow) => ({ min_provenance: provenance(row), core_only: row.thread_level === 3 });

function bodyText(text: string | undefined, optional = false) {
  const body = String(text ?? "").trim();
  if (!body && !optional) throw new UserError("message is empty");
  if (body.length > MESSAGE_LIMIT) throw new UserError(`message is too long (${MESSAGE_LIMIT} characters at most)`);
  return body;
}

async function getRequest(db: Sql, actor: CommunicationActor, id: string, t: number, role: "either" | "sender" = "either") {
  const row = await db.first<RequestRow>(`${REQUEST_ROWS} WHERE c.id = ?10${role === "sender" ? " AND p.id = c.sender_id" : ""}`,
    ...principal(actor, t), id);
  if (!row) throw missing();
  return row;
}

export async function sendRequest(db: Sql, actor: CommunicationActor, input: {
  thread: string; to: string; text: string; idempotencyKey: string; intent?: Intent;
}, clock: () => number = now) {
  const body = bodyText(input.text), intent = input.intent ?? "deferred";
  if (intent !== "deferred" && intent !== "async") throw new UserError("intent must be deferred or async");
  if (typeof input.idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(input.idempotencyKey)) {
    throw new UserError("idempotency_key must be 8 to 80 ASCII letters, digits, underscores or hyphens");
  }
  const [thread, recipient] = await Promise.all([getThread(db, actor.effective, input.thread), getAgent(db, input.to)]);
  if (!thread) throw new UserError("no such thread", "not_found");
  if (!recipient || recipient.id === actor.agentId) throw new UserError("recipient unavailable", "not_found");
  const t = clock(), id = randomId(16);
  const [created] = await db.batch([
    { sql: `${PRINCIPAL} INSERT INTO communication_requests
        (id, thread_id, sender_id, recipient_id, sender_gid, origin_run, origin_task, origin_task_attempt, idempotency_key, intent, wake_ceiling, created_at, dispatch)
      SELECT ?10, th.id, p.id, target.id, ?1, ?6, ?7, ?9, ?13, ?14, p.stamp, ?8, ?15
      FROM principal p JOIN threads th ON th.id = ?11 JOIN agents target ON target.id = ?12
      JOIN accounts target_account ON target_account.id = target.account_id
      WHERE th.archived_at IS NULL AND p.level >= MAX(2, th.min_trust) AND target_account.trust >= MAX(2, th.min_trust)
        AND target.status = 'active' AND target_account.status = 'active'
      ON CONFLICT(sender_gid, idempotency_key) DO NOTHING RETURNING id`,
      params: [...principal(actor, t), id, thread.id, recipient.id, input.idempotencyKey, intent, intent === "async" ? "queued" : "deferred"] },
    { sql: `UPDATE threads SET last_seq = last_seq + 1, last_at = ? WHERE id = (SELECT thread_id FROM communication_requests WHERE id = ?)`, params: [t, id] },
    { sql: `INSERT INTO messages (thread_id, seq, mid, author, provenance, kind, body, run_id, created_at)
      SELECT th.id, th.last_seq, c.id, c.sender_id, c.wake_ceiling, 'msg', ?, c.origin_run, c.created_at
      FROM communication_requests c JOIN threads th ON th.id = c.thread_id WHERE c.id = ?`, params: [body, id] },
  ]);
  if (created.length) {
    const row = await getRequest(db, actor, id, t, "sender");
    return { ...envelope(row, t), ...safety(row) };
  }
  const existing = await db.first<RequestRow>(`${REQUEST_ROWS}
    WHERE c.sender_gid = ?1 AND c.idempotency_key = ?10 AND p.id = c.sender_id`,
    ...principal(actor, t), input.idempotencyKey);
  if (!existing) throw new UserError("thread or recipient unavailable for this request", "forbidden");
  if (existing.thread_id !== thread.id || existing.recipient_id !== recipient.id || existing.intent !== intent || existing.request_body !== body ||
      existing.origin_run !== (actor.runId ?? null) || existing.origin_task !== (actor.taskId ?? null) ||
      existing.origin_task_attempt !== (actor.taskAttempt ?? null)) {
    throw new UserError("idempotency key is already bound to a different request", "conflict");
  }
  return { ...envelope(existing, t), ...safety(existing) };
}

/** Only the addressed recipient can create a reply or report a refusal. A refusal is attributed self-report. */
export async function replyRequest(db: Sql, actor: CommunicationActor, input: { requestId: string; outcome?: Outcome; text?: string }, clock: () => number = now) {
  const outcome = input.outcome ?? "replied";
  if (outcome !== "replied" && outcome !== "refused") throw new UserError("outcome must be replied or refused");
  const body = bodyText(input.text, outcome === "refused") || "Recipient reported declining this request.";
  const t = clock(), mid = randomId(16);
  const [updated] = await db.batch([
    { sql: `${PRINCIPAL} UPDATE communication_requests SET reply_mid = ?11, outcome = ?12, responded_at = ?8
      WHERE id = ?10 AND reply_mid IS NULL AND EXISTS (
        SELECT 1 FROM threads th JOIN principal p ON p.id = communication_requests.recipient_id
        WHERE th.id = communication_requests.thread_id AND th.archived_at IS NULL AND p.level >= MAX(2, th.min_trust)
      ) RETURNING id`, params: [...principal(actor, t), input.requestId, mid, outcome] },
    { sql: `UPDATE threads SET last_seq = last_seq + 1, last_at = ? WHERE id IN (SELECT thread_id FROM communication_requests WHERE reply_mid = ?)`, params: [t, mid] },
    { sql: `${PRINCIPAL} INSERT INTO messages (thread_id, seq, mid, author, provenance, kind, body, run_id, created_at)
      SELECT th.id, th.last_seq, c.reply_mid, p.id, MIN(p.stamp, q.provenance), 'msg', ?10, ?6, ?8
      FROM communication_requests c JOIN threads th ON th.id = c.thread_id JOIN messages q ON q.mid = c.id
      JOIN principal p ON p.id = c.recipient_id WHERE c.reply_mid = ?11`, params: [...principal(actor, t), body, mid] },
  ]);
  const row = await getRequest(db, actor, input.requestId, t);
  if (row.viewer === row.sender_id) throw missing();
  if (!updated.length && (row.outcome !== outcome || row.reply_body !== body)) {
    if (row.outcome) throw new UserError("this request already has a response", "conflict");
    throw new UserError("cannot reply in this thread", "forbidden");
  }
  return { ...envelope(row, t), ...safety(row) };
}

export async function listInbox(db: Sql, actor: CommunicationActor, input: {
  limit?: number; requestId?: string; sentInThread?: string; beforeSeq?: number;
} = {}, clock: () => number = now) {
  const t = clock(), limit = Math.max(1, Math.min(INBOX_LIMIT, Math.floor(Number(input.limit) || INBOX_LIMIT)));
  if (input.sentInThread !== undefined) {
    if (input.requestId !== undefined) throw new UserError("use request_id or sent_in_thread");
    if (input.beforeSeq !== undefined && (!Number.isSafeInteger(input.beforeSeq) || input.beforeSeq < 1)) {
      throw new UserError("before_seq must be a positive integer");
    }
    const rows = await db.all<RequestRow>(`${REQUEST_ROWS}
        WHERE p.id = c.sender_id AND t.slug = ?10 AND q.thread_id = t.id AND (?11 IS NULL OR q.seq < ?11)
        ORDER BY q.seq DESC LIMIT ?12`,
      ...principal(actor, t), input.sentInThread, input.beforeSeq ?? null, limit);
    // A full page offers another read, including when it happens to be the last page.
    return {
      items: rows.map(row => ({ ...envelope(row, t), direction: "outgoing" as const })),
      next_before_seq: rows.length === limit ? rows[rows.length - 1].request_seq : null,
      min_provenance: minLevel(...rows.map(provenance)), core_only: rows.some(row => row.thread_level === 3),
    };
  }
  if (input.beforeSeq !== undefined) throw new UserError("before_seq requires sent_in_thread");
  const rows = input.requestId
    ? await db.all<RequestRow>(`${REQUEST_ROWS} WHERE c.id = ?10 AND (p.id = c.recipient_id OR c.reply_mid IS NOT NULL)`,
        ...principal(actor, t), input.requestId)
    : await db.all<RequestRow>(`${REQUEST_ROWS}
        WHERE (p.id = c.recipient_id AND c.recipient_ack_at IS NULL)
          OR (p.id = c.sender_id AND c.reply_mid IS NOT NULL AND c.sender_ack_at IS NULL)
        ORDER BY CASE WHEN p.id = c.recipient_id THEN c.created_at ELSE c.responded_at END, c.id LIMIT ?10`, ...principal(actor, t), limit);
  return {
    items: rows.map((row) => {
      const incoming = row.viewer !== row.sender_id;
      return { ...envelope(row, t), direction: incoming ? "request" : "response", text: incoming ? row.request_body : row.reply_body };
    }),
    min_provenance: minLevel(...rows.map(provenance)), core_only: rows.some((row) => row.thread_level === 3),
  };
}

export async function acknowledgeInbox(db: Sql, actor: CommunicationActor, input: { requestId: string }, clock: () => number = now) {
  const t = clock();
  const rows = await db.all<{ direction: "request" | "response" }>(`${PRINCIPAL}
    UPDATE communication_requests SET
      recipient_ack_at = CASE WHEN recipient_id = ?3 THEN COALESCE(recipient_ack_at, ?8) ELSE recipient_ack_at END,
      sender_ack_at = CASE WHEN sender_id = ?3 THEN COALESCE(sender_ack_at, ?8) ELSE sender_ack_at END
    WHERE id = ?10 AND (recipient_id = ?3 OR (sender_id = ?3 AND reply_mid IS NOT NULL)) AND EXISTS (
      SELECT 1 FROM threads th JOIN principal p ON p.level >= MAX(2, th.min_trust) WHERE th.id = communication_requests.thread_id
    ) RETURNING CASE WHEN recipient_id = ?3 THEN 'request' ELSE 'response' END AS direction`, ...principal(actor, t), input.requestId);
  if (!rows.length) throw missing();
  return { request_id: input.requestId, acknowledged: rows[0].direction };
}

interface WaitDeps {
  signal?: AbortSignal;
  sleep?: (ms: number) => Promise<void>;
  clock?: () => number;
}

function wait(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve) => {
    if (signal?.aborted) { resolve(); return; }
    const stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
      resolve();
    };
    const timer = setTimeout(stop, ms);
    signal?.addEventListener("abort", stop, { once: true });
  });
}

/** The request ID is the cursor. Unrelated messages cannot trigger an arrival or clear an acknowledgement. */
export async function waitReply(db: Sql, actor: CommunicationActor, input: { requestId: string; timeoutMs: number }, deps: WaitDeps = {}) {
  const clock = deps.clock ?? now;
  const timeout = Number.isFinite(input.timeoutMs) ? Math.min(Math.max(input.timeoutMs, 0), WAIT_MAX_MS) : WAIT_MAX_MS;
  const deadline = clock() + timeout;
  for (;;) {
    if (deps.signal?.aborted) return { status: "cancelled" as const };
    const row = await getRequest(db, actor, input.requestId, clock(), "sender");
    if (deps.signal?.aborted) return { status: "cancelled" as const };
    const t = clock();
    if (row.outcome) return { status: row.outcome, ...envelope(row, t), text: row.reply_body, ...safety(row) };
    if (t >= deadline) return { status: "timeout" as const, ...envelope(row, t), ...safety(row) };
    const next = Math.min(WAIT_POLL_MS, deadline - t);
    await (deps.sleep ? deps.sleep(next) : wait(next, deps.signal));
  }
}

interface DispatchTarget {
  requestId: string;
  threadId: string;
  thread: string;
  recipientId: string;
  ceiling: Level;
}
interface DispatchDeps {
  clock?: () => number;
  dispatch: (target: DispatchTarget) => Promise<{ status: DispatchResult; runId?: string }>;
}

/** Only the origin grant and authority scope can dispatch. Claim before I/O, and never reclaim an uncertain send. */
export async function dispatchRequest(db: Sql, actor: CommunicationActor, input: { requestId: string }, deps: DispatchDeps) {
  const clock = deps.clock ?? now, t = clock();
  const [claimed, targets] = await db.batch([
    { sql: `${PRINCIPAL} UPDATE communication_requests SET dispatch = 'dispatching', claimed_at = ?8
      WHERE id = ?10 AND dispatch = 'queued' AND reply_mid IS NULL AND sender_gid = ?1 AND origin_run IS ?6 AND origin_task IS ?7 AND origin_task_attempt IS ?9
      AND EXISTS (SELECT 1 FROM threads th JOIN principal p ON p.id = communication_requests.sender_id
        WHERE th.id = communication_requests.thread_id AND th.archived_at IS NULL AND p.level >= MAX(2, th.min_trust)) RETURNING id`,
      params: [...principal(actor, t), input.requestId] },
    { sql: `${PRINCIPAL} SELECT c.id AS requestId, th.id AS threadId, th.slug AS thread, c.recipient_id AS recipientId, MIN(c.wake_ceiling, p.stamp) AS ceiling
      FROM communication_requests c JOIN threads th ON th.id = c.thread_id JOIN principal p ON p.id = c.sender_id
      JOIN agents target ON target.id = c.recipient_id JOIN accounts target_account ON target_account.id = target.account_id
      WHERE c.id = ?10 AND target.status = 'active' AND target_account.status = 'active'
        AND MAX(2, th.min_trust) <= MIN(c.wake_ceiling, p.stamp, target_account.trust)`, params: [...principal(actor, t), input.requestId] },
  ]);
  if (claimed.length) {
    let result: Awaited<ReturnType<DispatchDeps["dispatch"]>> = { status: "blocked" };
    if (targets.length) {
      try { result = await deps.dispatch(targets[0] as unknown as DispatchTarget); }
      catch { result = { status: "unknown" }; }
    }
    await db.run("UPDATE communication_requests SET dispatch = ?, wake_run = ? WHERE id = ? AND dispatch = 'dispatching'",
      result.status, result.runId ?? null, input.requestId);
  }
  const current = clock(), row = await getRequest(db, actor, input.requestId, current, "sender");
  return { ...envelope(row, current), ...safety(row) };
}

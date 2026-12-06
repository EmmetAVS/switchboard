// Inbound mail (Email Routing catch-all on agents.{domain} -> this Worker). Owner-only by default: mail is accepted
// only from a registered address that passes the aligned authentication check; everything else is quarantined and
// never wakes anything. Replies route by In-Reply-To, then References, then the subject tag as a backup.
import type { Master } from "../core/secrets";
import type { Sql } from "../storage/sql";
import { auditStmt } from "../core/audit";
import { getAgent, getMainAgent } from "../core/registry";
import { Thread, createThread, getThread, postMessage } from "../core/threads";
import { FireFn, Requester, requestWake } from "../core/runs";
import { notifyOwner } from "../core/tasks";
import { Level } from "../policy/levels";
import { now, randomId, UserError } from "../core/ids";
import { parseMail, parseAttachments, bareAddr, messageIds, Parsed } from "./parse";
import { DocsBucket, storeDoc } from "../core/docs";
import { authPassed, authSummary } from "./trust";
import { knownSender, Sender } from "./addresses";
import type { MailDeps } from "./outbound";
import { BASE, RELAY, parseRecipient } from "./address";
import { loadNames } from "../core/names";

export const FILE_MAIL_MAX_CHARS = 200_000, MAX_INBOUND_BYTES = 1_000_000, MAX_TEXT_CHARS = 20000;

export interface InboundDeps { db: Sql; mail: MailDeps; master: Master; fire: FireFn; authservId?: string | null; clock?: () => number; docs?: DocsBucket | null }
export type InboundResult =
  | { action: "posted"; thread: string; seq: number; woke: string | null; wake_status?: string }
  | { action: "filed"; stored: { slug: string; version: number; level: number }[]; errors: string[] }
  | { action: "quarantined"; reason: string }
  | { action: "dropped"; reason: string };

async function quarantine(db: Sql, m: Parsed | null, sender: string, to: string, reason: string, t: number): Promise<InboundResult> {
  await db.batch([
    { sql: "INSERT INTO quarantine (id, kind, sender, recipient, subject, reason, excerpt, created_at) VALUES (?, 'mail', ?, ?, ?, ?, ?, ?)",
      params: [randomId(10), sender, to, m?.get("subject")?.slice(0, 200) ?? null, reason, m?.text.slice(0, 2000) ?? null, t] },
    auditStmt({ actor: `mail:${sender}`, action: "mail_in", decision: "deny", detail: { reason, to } }, t),
  ]);
  return { action: "quarantined", reason };
}

/** Finds the thread (and who to wake) for a reply: our outbox first, then any message with that Message-ID. */
async function routeByHeaders(db: Sql, m: Parsed): Promise<{ thread_id: string | null; agent_id: string | null } | null> {
  const refs = [...messageIds(m.get("in-reply-to")), ...messageIds(m.get("references")).reverse()];
  for (const id of refs) {
    const o = await db.first<{ thread_id: string | null; agent_id: string }>("SELECT thread_id, CASE WHEN wake_on_reply = 1 THEN agent_id END AS agent_id FROM outbox WHERE message_id = ? OR alt_message_id = ?", id, id);
    if (o) return { thread_id: o.thread_id, agent_id: o.agent_id };
    const msg = await db.first<{ thread_id: string }>("SELECT thread_id FROM messages WHERE email_message_id = ?", id);
    if (msg) return { thread_id: msg.thread_id, agent_id: null };
  }
  return null;
}

const TAG_RE = /\[([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*(?:\.[a-z0-9][a-z0-9-]*)?|owner|inbox)(?:\s+#([a-z0-9-]+))?\]/;   // an agent id (D-25 three parts, or the older two), or "owner" for mail sent on the owner's behalf

export async function handleInbound(deps: InboundDeps, input: { raw: string; to: string; envelopeFrom: string }): Promise<InboundResult> {
  const { db, mail } = deps, t = deps.clock?.() ?? now();
  const to = bareAddr(input.to);
  if (!mail.domain || !to.endsWith(`@${mail.domain}`)) return { action: "dropped", reason: "not an agent address" };
  if (input.raw.length > MAX_INBOUND_BYTES) return quarantine(db, null, bareAddr(input.envelopeFrom), to, "too large", t);
  const m = parseMail(input.raw);
  const from = bareAddr(m.get("from"));
  if (from.endsWith(`@${mail.domain}`)) return { action: "dropped", reason: "loop: mail from our own domain" };
  const auto = (m.get("auto-submitted") || "no").toLowerCase();
  if (auto !== "no") return { action: "dropped", reason: "auto-submitted" };

  const sender = await knownSender(db, from);
  if (!sender) return quarantine(db, m, from, to, "unknown sender", t);
  const passed = authPassed(m, from, deps.authservId);
  await db.batch([auditStmt({ actor: `mail:${from}`, action: "mail_auth_seen", decision: "info", detail: { passed, ar: authSummary(m) } }, t)]);
  if (!passed) return quarantine(db, m, from, to, "authentication failed for the From domain", t);

  const msgId = messageIds(m.get("message-id"))[0] ?? null;
  // "[file]" mail from the owner files its attachments in the docs store ("[file private]": Core only) and wakes nobody.
  const fileTag = /\[file(\s+private)?\]/i.exec(m.get("subject") || "");
  if (fileTag && sender.kind === "owner") {
    const priv = !!fileTag[1], stored: { slug: string; version: number; level: number }[] = [], errors: string[] = [];
    // Decoding costs Worker CPU per byte (Workers Free: 10 ms), so a [file] mail is limited to about 150 KB of attachments. Bigger
    // files go through the dashboard. (Not yet measured on a real mail: see STATUS.md.)
    const files = input.raw.length > FILE_MAIL_MAX_CHARS ? [] : parseAttachments(input.raw);
    if (input.raw.length > FILE_MAIL_MAX_CHARS) errors.push("too big for email here (about 150 KB of attachments); add it from the dashboard instead");
    else if (!files.length) errors.push("no attachments found");
    for (const f of files) {
      try {
        const r: any = await storeDoc({ db, bucket: deps.docs, clock: () => t }, { id: "owner", effective: 3, provenance: 3, canPrivate: true },
          { name: f.name, bytes: f.bytes, minRead: priv ? 3 : 1, source: `mail:${msgId ?? ""}`, defer: true });   // never extract in the mail handler: the cron does
        stored.push({ slug: r.slug, version: r.version, level: r.level });
      } catch (e) { errors.push(`${priv ? "(private file)" : f.name}: ${String((e as Error)?.message ?? e).slice(0, 160)}`); }
    }
    await db.batch([auditStmt({ actor: "owner", action: "mail_in", effective_trust: 3, decision: errors.length && !stored.length ? "deny" : "allow",
      detail: { file: true, stored: stored.length, errors: errors.length, level: priv ? "private" : "shared", ...(priv ? {} : { slugs: stored.map((x) => x.slug) }) } }, t)]);
    return { action: "filed", stored, errors };
  }
  if (msgId && (await db.first("SELECT 1 FROM messages WHERE email_message_id = ?", msgId))) return { action: "dropped", reason: "duplicate" };

  const subject = (m.get("subject") || "(no subject)").slice(0, 200);
  const rcpt = parseRecipient(to);
  let thread: Thread | null = null, wakeAgentId: string | null = null;

  const routed = await routeByHeaders(db, m);
  if (routed) {
    if (routed.thread_id) thread = await getThread(db, sender.trust, routed.thread_id);
    wakeAgentId = routed.agent_id === "owner" ? null : routed.agent_id;   // a reply to mail sent for the owner wakes nobody
    if (routed.thread_id && !thread) return quarantine(db, m, from, to, "reply to a thread above the sender's trust", t);
  }
  if (!thread) {
    const tag = TAG_RE.exec(subject);
    if (tag?.[2]) {
      thread = await getThread(db, sender.trust, tag[2]);
      if (tag[1] !== "inbox") wakeAgentId ??= (await getAgent(db, tag[1]))?.id ?? null;   // any form of the id: resolved to the agent's key
    }
  }
  // Last resort for a reply to relay@ that kept neither our Message-ID nor the subject tag (some providers replace the id, some mail
  // clients shorten subjects): the latest thread we mailed this known account in the last 3 days, if it can still read it. File only;
  // guessed correlation cannot trigger an automated wake.
  if (!thread && !wakeAgentId && rcpt.base === RELAY && sender.kind === "account") {
    const o = await db.first<{ thread_id: string }>(
      "SELECT thread_id FROM outbox WHERE to_addr = ? AND status = 'sent' AND thread_id IS NOT NULL AND created_at > ? ORDER BY created_at DESC LIMIT 1",
      sender.addr, t - 3 * 24 * 3600 * 1000);
    if (o) thread = await getThread(db, sender.trust, o.thread_id);
  }
  if (rcpt.base === RELAY) {
    if (!thread && !wakeAgentId) return quarantine(db, m, from, to, "relay@ accepts replies only", t);
  } else if (!wakeAgentId) {
    // sb+{agent}@ (one routing rule for every agent); {agent}@ also works where a catch-all routes a whole apex. The id is the D-25
    // form (main.personal.claude) or any older one (main.personal): both resolve, through agent_ids, to the same agent.
    const id = rcpt.base === BASE ? rcpt.tag : rcpt.base;
    if (!id) return quarantine(db, m, from, to, `${BASE}@ needs +agent-id (for example ${BASE}+main.<label>.<provider>@)`, t);
    const agent = await getAgent(db, id);
    if (!agent || agent.status !== "active") return quarantine(db, m, from, to, `no agent '${id}'`, t);
    wakeAgentId = agent.id;
  }
  let authorId = "owner";
  if (sender.kind === "account") {
    const main = await getMainAgent(db, sender.account.id);   // the account's own agent, whichever form its key has
    if (!main) return quarantine(db, m, from, to, "sender's account has no main agent", t);
    authorId = main.id;
  }
  if (!thread) thread = await createThread(db, { id: authorId, effective: sender.trust }, { title: subject.replace(/^((re|fwd?|fw):\s*)+/i, "").replace(TAG_RE, "").trim() || "Mail" }, () => t);

  const body = (m.text || "(no text)").slice(0, MAX_TEXT_CHARS);
  const posted = await postMessage(db, thread, { author: authorId, provenance: sender.trust, body: `[mail: ${subject}] ${body}`, emailMessageId: msgId }, () => t);
  await db.batch([auditStmt({ actor: authorId, action: "mail_in", effective_trust: sender.trust, decision: "allow", detail: { thread: thread.slug, seq: posted.seq, to } }, t)]);

  // [fyi] never wakes anyone (PROTOCOL: no reply wanted). Otherwise wake the agent, at the sender's level.
  if (/\[fyi\]/i.test(subject) || !wakeAgentId) return { action: "posted", thread: thread.slug, seq: posted.seq, woke: null };
  const requester: Requester = sender.kind === "owner"
    ? { accountId: "owner", agentId: "owner", effective: 3, chain: [], chainLevels: [], run: null }
    : { accountId: sender.account.id, agentId: authorId, effective: sender.trust as Level, chain: [], chainLevels: [], run: null };
  const names = await loadNames(db);
  try {
    const w = await requestWake(db, { master: deps.master, fire: deps.fire, clock: () => t, mail },
      requester, { agentId: wakeAgentId, request: `New mail in thread #${thread.slug} from ${sender.kind === "owner" ? "the owner" : `${names.of(requester.agentId)} (${names.pub(requester.agentId)})`}: "${subject}". Open thread ${thread.slug}, read it, and answer there.`, threadId: thread.id, requestInThread: true });
    return { action: "posted", thread: thread.slug, seq: posted.seq, woke: names.pub(wakeAgentId), wake_status: w.fire_status };   // reported by public id
  } catch (e) {
    if (e instanceof UserError) {
      // Owner mail into a thread the woken run couldn't read (D-29): nothing was woken, so the owner is told why.
      if (e.code === "thread_above_run") await notifyOwner(db, mail, "your mail didn't wake anyone", `It was posted in the thread, but: ${e.message}`, t);
      return { action: "posted", thread: thread.slug, seq: posted.seq, woke: null, wake_status: e.message };
    }
    throw e;
  }
}

/** Reads a ForwardableEmailMessage's raw stream, refusing anything over the size cap. */
export async function readRaw(stream: ReadableStream<Uint8Array>, max = MAX_INBOUND_BYTES): Promise<string> {
  const reader = stream.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) { await reader.cancel(); return "x".repeat(max + 1); }
    chunks.push(value);
  }
  const all = new Uint8Array(size); let o = 0;
  for (const c of chunks) { all.set(c, o); o += c.byteLength; }
  // Headers are ASCII; keep bytes 1:1 so the MIME decoder handles charsets itself.
  let s = ""; for (let i = 0; i < all.length; i += 0x8000) s += String.fromCharCode(...all.subarray(i, i + 0x8000));
  return s;
}

// Outbound mail (DESIGN D-09). Owner mail goes out from the agent's own address; mail to an outside mailbox goes out
// from the one relay address (Muse trusts exact senders only), with the agent and thread machine-readable in headers
// and a subject tag. Adapters sit behind one interface because Cloudflare Email Sending is a public beta.
import type { Sql } from "../storage/sql";
import { auditStmt } from "../core/audit";
import { getAgent, getAccount } from "../core/registry";
import { Thread, postMessage } from "../core/threads";
import { Level } from "../policy/levels";
import { now, randomId, UserError } from "../core/ids";
import { ownerAddress } from "./addresses";
import { loadNames } from "../core/names";
import { agentAddress, relayAddress } from "./address";
import { publicAgentId } from "../core/agent-ids";

export interface Sender { name: string; email: string }
export interface OutMail { from: Sender; to: string; subject: string; text: string; headers: Record<string, string> }
/** RFC 5322 display name: always a quoted string, so '(', ')' and other specials in an agent id can't break the header. */
export const formatFrom = (f: Sender) => `"${f.name.replace(/[\\"\r\n]/g, "")}" <${f.email}>`;
export type AdapterName = "cloudflare" | "resend";
export interface MailDeps {
  domain: string | null;                                  // e.g. agents.example.com; null = mail is off (set from D1 settings per request)
  /** Applies the owner's D1 settings (mail domain, outside-mail choice) to this request's deps. */
  configure?(s: { mail_domain: string | null; outside_mail: "auto" | "cloudflare" }): void;
  /** Sends one message; returns the provider's Message-ID if it replaced ours. */
  send(adapter: AdapterName, msg: OutMail): Promise<{ providerMessageId?: string | null }>;
  outside: AdapterName | null;                            // adapter for outside mailboxes, if one is set up
  canSend?: boolean;                                      // false when the Worker has no send_email binding (EMAIL)
}

export { agentAddress, relayAddress } from "./address";

/** Cloudflare send_email binding (structured send). Free to verified destination addresses on any plan. */
export function cloudflareAdapter(binding: { send(m: unknown): Promise<any> }) {
  return async (m: OutMail) => {
    // Message-ID is platform-controlled on this binding (E_HEADER_NOT_ALLOWED): drop ours and use the one it returns.
    const { "Message-ID": _ours, ...headers } = m.headers;
    const r = await binding.send({ from: { email: m.from.email, name: m.from.name }, to: m.to, subject: m.subject, text: m.text, headers });
    const id = typeof r?.messageId === "string" && r.messageId ? r.messageId : null;
    return { providerMessageId: id && (id.startsWith("<") ? id : `<${id}>`) };
  };
}

/** Resend: outbound only (inbound would eat the free 100/day quota). */
export function resendAdapter(apiKey: string, fetcher: typeof fetch = fetch) {
  return async (m: OutMail) => {
    const r = await fetcher("https://api.resend.com/emails", {
      method: "POST", headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({ from: formatFrom(m.from), to: [m.to], subject: m.subject, text: m.text, headers: m.headers }),
    });
    const body: any = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`Resend ${r.status}: ${String(body?.message ?? "").slice(0, 200)}`);
    // Resend may replace Message-ID with its own (agent-infra lesson): look it up so replies still route.
    try {
      const d: any = await fetcher(`https://api.resend.com/emails/${body.id}`, { headers: { authorization: `Bearer ${apiKey}` } }).then((x) => x.json());
      if (d?.message_id) return { providerMessageId: d.message_id.startsWith("<") ? d.message_id : `<${d.message_id}>` };
    } catch {}
    return { providerMessageId: null };
  };
}

export const subjectTag = (agentId: string, thread: Thread | null) => `[${agentId}${thread ? ` #${thread.slug}` : ""}]`;
// The tag goes first: mail clients (Muse's) shorten long subjects in the middle or at the end, which used to cut the tag off a reply.
const withTag = (subject: string, tag: string) => (subject.includes(tag) ? subject : `${tag} ${subject}`).slice(0, 120);

export interface SendInput {
  fromAgentId: string; provenance: Level;
  to: { kind: "owner" } | { kind: "account"; accountId: string };
  subject: string; text: string; thread: Thread | null; runId?: string | null;
  threadBody?: string;                       // what is posted in the thread instead of the mail text (a doorbell's text is not the conversation)
  fileReplies?: boolean;                     // correlated inbox notifications cannot wake their sender through mail replies
  noThreadRecord?: boolean;                  // send without posting anything in the thread (the outbox still routes replies to it)
  extraHeaders?: Record<string, string>;     // machine-readable extras, e.g. X-Switchboard-Doorbell
}

/** Sends one mail and records it: outbox row, and the message in the thread (if any), in that order. */
export async function sendMail(db: Sql, mail: MailDeps, input: SendInput, clock: () => number = now) {
  if (!mail.domain) throw new UserError("agent email is off on this install (the owner sets a mail domain on the dashboard's Mail screen)");
  // The sender is an agent, or "owner" (a task or wake made from the dashboard). The owner has no agent address and no account:
  // they can only send to an account mailbox (through the relay), and a reply into the thread wakes nobody.
  const fromOwner = input.fromAgentId === "owner";
  const agent = fromOwner ? ({ id: "owner", canonical_id: "owner", account_id: null } as unknown as NonNullable<Awaited<ReturnType<typeof getAgent>>>) : await getAgent(db, input.fromAgentId);
  if (!agent) throw new UserError("no such agent", "not_found");
  if (fromOwner && input.to.kind === "owner") throw new UserError("the owner has no agent address to mail from");
  let toAddr: string, adapter: AdapterName, from: Sender, body = String(input.text || "").trim();
  const pub = fromOwner ? "owner" : publicAgentId(agent);   // outside the system an agent is always its D-25 id, whatever its row key is
  const agentShown = (await loadNames(db)).of(agent.id) ?? pub;   // the sender as a person sees it; the id stays in headers and the tag
  if (!body) throw new UserError("mail text is empty");
  if (input.to.kind === "owner") {
    const a = await ownerAddress(db);
    if (!a) throw new UserError("no verified owner address yet");
    toAddr = a; adapter = "cloudflare"; from = { name: `Switchboard (${agentShown})`, email: agentAddress(pub, mail.domain) };
  } else {
    const acct = await getAccount(db, input.to.accountId);
    if (!acct?.mailbox) throw new UserError("that account has no mailbox", "not_found");
    if (!mail.outside) throw new UserError("outside mail isn't set up: add a Resend key, or turn on Cloudflare Email Sending (Workers Paid)");
    toAddr = acct.mailbox; adapter = mail.outside; from = { name: `Switchboard (${agentShown})`, email: relayAddress(mail.domain) };
    body = `${fromOwner ? "From the owner" : `From agent: ${pub}`}\n\n${body}`;   // agent-infra convention Muse already reads
  }
  const t = clock();
  const messageId = `<${input.thread?.short_id ?? "x"}.${t.toString(36)}.${randomId(6).replace(/[^A-Za-z0-9]/g, "")}@${mail.domain}>`;
  const headers: Record<string, string> = { "Message-ID": messageId, "X-Switchboard-Agent": pub };
  if (input.thread) {
    headers["X-Switchboard-Thread"] = `${input.thread.short_id} ${input.thread.slug}`;
    const last = await db.first<{ email_message_id: string }>(
      `SELECT email_message_id FROM messages WHERE thread_id = ? AND email_message_id IS NOT NULL
         AND email_message_id NOT IN (SELECT message_id FROM outbox) ORDER BY seq DESC LIMIT 1`, input.thread.id);
    if (last) { headers["In-Reply-To"] = last.email_message_id; headers["References"] = last.email_message_id; }
  }
  Object.assign(headers, input.extraHeaders ?? {});
  const subject = withTag(String(input.subject || (input.thread ? `Re: ${input.thread.title}` : "Message")).trim(), subjectTag(input.fileReplies ? "inbox" : pub, input.thread));
  const id = randomId(10);
  await db.run("INSERT INTO outbox (id, message_id, thread_id, run_id, agent_id, to_addr, subject, adapter, status, created_at, wake_on_reply) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'sending', ?, ?)",
    id, messageId, input.thread?.id ?? null, input.runId ?? null, agent.id, toAddr, subject, adapter, t, input.fileReplies ? 0 : 1);
  let status = "sent", alt: string | null = null;
  try { alt = (await mail.send(adapter, { from, to: toAddr, subject, text: body, headers })).providerMessageId ?? null; }
  catch (e) { status = `failed: ${String((e as Error).message ?? e).slice(0, 150)}`; }
  if (alt === messageId) alt = null;
  await db.batch([
    { sql: "UPDATE outbox SET status = ?, sent_at = ?, alt_message_id = ? WHERE id = ?", params: [status, status === "sent" ? clock() : null, alt, id] },
    auditStmt({ actor: agent.id, account_id: agent.account_id, run_id: input.runId, action: "mail_send", effective_trust: input.provenance,
      decision: status === "sent" ? "allow" : "warn", detail: { to: input.to.kind, adapter, status, thread: input.thread?.slug ?? null } }, t),
  ]);
  if (status !== "sent") throw new UserError(`mail not sent (${status})`);
  let seq: number | null = null;
  if (input.thread && !input.noThreadRecord) {
    const m = await postMessage(db, input.thread, { author: agent.id, provenance: input.provenance, body: `[mail to ${input.to.kind === "owner" ? "owner" : toAddr}] ${input.threadBody ?? String(input.text).trim()}`, emailMessageId: messageId, runId: input.runId }, clock);
    seq = m.seq;
    await db.run("UPDATE outbox SET seq = ? WHERE id = ?", seq, id);
  }
  return { sent: true, to: input.to.kind === "owner" ? "owner" : toAddr, subject, message_id: messageId, thread_seq: seq };
}

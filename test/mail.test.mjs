// Phase 1b: relay mail. Owner-only by default, aligned-auth trust check, reply routing by headers then tag, quarantine,
// Muse email wakes and their replies.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

const DOMAIN = "agents.example.test";
const OWNER = "owner@gmail.com", MUSE = "ann@muse.example";

function mailRecorder({ outside = "resend", providerId = null } = {}) {
  const sent = [];
  return { sent, deps: { domain: DOMAIN, outside, async send(adapter, m) { sent.push({ adapter, ...m }); return { providerMessageId: providerId }; } } };
}

/** A raw message as Email Routing delivers it: the receiver's Authentication-Results on top. */
function raw({ from, to, subject = "Hello", text = "Body", inReplyTo, references, msgId = `<${Math.random().toString(36).slice(2)}@gmail.com>`, auth = "pass", extraHeaders = [], ar }) {
  const dom = from.split("@")[1];
  const lines = [
    ar ?? `Authentication-Results: mx.cloudflare.net; dkim=${auth} header.d=${dom} header.s=s1; spf=${auth} smtp.mailfrom=${from}; dmarc=${auth} header.from=${dom}`,
    ...extraHeaders,
    `From: Someone <${from}>`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: ${msgId}`,
    ...(inReplyTo ? [`In-Reply-To: ${inReplyTo}`] : []), ...(references ? [`References: ${references}`] : []),
    "MIME-Version: 1.0", 'Content-Type: multipart/alternative; boundary="b1"', "", "--b1", "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: quoted-printable", "", text.replace(/=/g, "=3D"), "--b1", "Content-Type: text/html", "", `<p>${text}</p>`, "--b1--", "",
  ];
  return lines.join("\r\n");
}

async function setup(mailOpts) {
  const db = await freshDb(), e = env(), rec = fireRecorder(), mail = mailRecorder(mailOpts);
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.addOwnerAddress(db, OWNER);
  await sb.setAccountMailbox(db, "muse-ann", MUSE);
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: null, target: "https://api.anthropic.com/v1/claude_code/routines/full/fire", token: "tf" });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/capped/fire", token: "tc" });
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: MUSE });
  const deps = { db, mail: mail.deps, master: SECRET, fire: rec.fire, authservId: "mx.cloudflare.net" };
  const inbound = (r, to) => sb.handleInbound(deps, { raw: r, to, envelopeFrom: "bounce@x" });
  return { db, e, rec, mail, deps, inbound };
}

test("MIME: unfolded headers, quoted-printable text part, topmost header wins", () => {
  const m = sb.parseMail("A: 1\r\nSubject: long\r\n folded\r\nA: 2\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: quoted-printable\r\n\r\ncaf=C3=A9 =\r\nau lait");
  assert.equal(m.get("subject"), "long folded"); assert.equal(m.get("a"), "1"); assert.deepEqual(m.getAll("a"), ["1", "2"]);
  assert.equal(m.text, "café au lait");
  assert.equal(sb.parseMail("Content-Type: text/html\r\n\r\n<p>Hi<br>there &amp; you</p>").text, "Hi\nthere & you");
});

test("owner mail to an agent address posts to a new thread and wakes that agent at full trust", async () => {
  const { db, rec, inbound } = await setup();
  const r = await inbound(raw({ from: OWNER, to: `sb+main.personal.claude@${DOMAIN}`, subject: "Plan my week", text: "Monday is busy" }), `sb+main.personal.claude@${DOMAIN}`);
  assert.equal(r.action, "posted"); assert.equal(r.thread, "plan-my-week"); assert.equal(r.woke, "main.personal.claude");
  assert.equal(rec.calls.at(-1).url.endsWith("/full/fire"), true, "owner wakes are not capped");
  const msg = await db.first("SELECT author, provenance, body FROM messages");
  assert.equal(msg.author, "owner"); assert.equal(msg.provenance, 3); assert.match(msg.body, /Monday is busy/);
  const fyi = await inbound(raw({ from: OWNER, to: `sb+main.personal.claude@${DOMAIN}`, subject: "[fyi] note" }), `sb+main.personal.claude@${DOMAIN}`);
  assert.equal(fyi.woke, null, "[fyi] never wakes");
});

test("quarantine: unknown senders, failed or misaligned auth, forged lower Authentication-Results, unknown agents", async () => {
  const { db, rec, inbound } = await setup();
  const to = `sb+main.personal.claude@${DOMAIN}`;
  assert.equal((await inbound(raw({ from: "stranger@evil.example", to }), to)).reason, "unknown sender");
  assert.equal((await inbound(raw({ from: OWNER, to, auth: "fail" }), to)).action, "quarantined");
  // A pass for the attacker's own domain doesn't count for the owner's From domain.
  const mis = raw({ from: OWNER, to, ar: "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=evil.example; spf=pass smtp.mailfrom=x@evil.example; dmarc=fail header.from=gmail.com" });
  assert.equal((await inbound(mis, to)).action, "quarantined");
  // The sender writes their own "pass" header below the receiver's real "fail": only the topmost counts.
  const forged = raw({ from: OWNER, to, auth: "fail", extraHeaders: ["Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com"] });
  assert.equal((await inbound(forged, to)).action, "quarantined");
  // A top header from some other authserv-id is not the receiver's.
  const other = raw({ from: OWNER, to, ar: "Authentication-Results: mail.evil.example; dkim=pass header.d=gmail.com; dmarc=pass header.from=gmail.com" });
  assert.equal((await inbound(other, to)).action, "quarantined");
  assert.equal((await inbound(raw({ from: OWNER, to: `sb+ghost.personal.claude@${DOMAIN}` }), `sb+ghost.personal.claude@${DOMAIN}`)).reason, "no agent 'ghost.personal.claude'");
  assert.match((await inbound(raw({ from: OWNER, to: `sb@${DOMAIN}` }), `sb@${DOMAIN}`)).reason, /needs \+agent-id/);
  assert.equal((await inbound(raw({ from: OWNER, to: `relay@${DOMAIN}` }), `relay@${DOMAIN}`)).reason, "relay@ accepts replies only");
  assert.equal(rec.calls.length, 0, "quarantined mail never wakes anything");
  const q = await db.all("SELECT reason, excerpt FROM quarantine");
  assert.equal(q.length, 8); assert.ok(q[0].excerpt.includes("Body"));
  assert.equal((await inbound(raw({ from: `x@${DOMAIN}`, to }), to)).action, "dropped", "loop guard");
  assert.equal((await inbound(raw({ from: OWNER, to, extraHeaders: ["Auto-Submitted: auto-replied"] }), to)).action, "dropped");
});

test("Muse round trip: an email wake goes out from relay@ with headers and tag; Muse's reply routes back by In-Reply-To while Muse's active run prevents a new wake", async () => {
  const { db, e, rec, mail, inbound } = await setup();
  const claude = await connect(db, e, { accountId: "claude-personal" });
  const c = mcp(db, e, claude.token, "/api/mcp/claude-personal", rec.fire);
  c.deps = null; await c.init();
  // The MCP client in helpers has no mail deps; call the core directly for the wake, as the tool would.
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Groceries" });
  const w = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps },
    { accountId: "claude-personal", agentId: "main.personal.claude", effective: 3, chain: [], chainLevels: [], run: null },
    { agentId: "main.ann.muse", request: "Add milk to the list", threadId: th.id });
  assert.equal(w.fire_status, "202 mailed");
  const out = mail.sent.at(-1);
  assert.equal(out.adapter, "resend"); assert.equal(out.to, MUSE);
  assert.equal(out.from.email, `relay@${DOMAIN}`); assert.match(sb.formatFrom(out.from), new RegExp(`^"Switchboard \\(Claude\\)" <relay@${DOMAIN}>$`));
  assert.equal(out.headers["X-Switchboard-Agent"], "main.personal.claude");
  assert.match(out.headers["X-Switchboard-Thread"], / groceries$/);
  assert.match(out.subject, /^\[main\.personal\.claude #groceries\] New request from Claude: Groceries$/);
  assert.match(out.text, /^From agent: main\.personal\.claude\n/);
  // A doorbell: who is asking and where to look; never the request, never an instruction (mail is not where Muse takes orders from)
  assert.match(out.text, /Switchboard doorbell: a notification, not a request/); assert.match(out.text, /From: Claude \(main\.personal\.claude\)/);
  assert.match(out.text, /Thread: "Groceries" \(groceries\)/); assert.match(out.text, /thread_open "groceries", or task_list/);
  assert.ok(!/Add milk/.test(out.text + out.subject), "the request text is not in the mail"); assert.ok(!/run_begin/.test(out.text), "no instruction to run anything");
  assert.equal(out.headers["X-Switchboard-Doorbell"], "1"); assert.equal(out.headers["X-Switchboard-Run"], w.run_id);
  // Muse replies to the relay address.
  const reply = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: `Re: ${out.subject}`, text: "Done, milk added.", inReplyTo: out.headers["Message-ID"] }), `relay@${DOMAIN}`);
  assert.equal(reply.action, "posted"); assert.equal(reply.thread, "groceries"); assert.equal(reply.woke, null, "an unbound mail reply cannot delegate from an active run");
  assert.equal(rec.calls.length, 0);
  const msgs = await db.all("SELECT author, provenance, body FROM messages WHERE thread_id = ? ORDER BY seq", th.id);
  assert.deepEqual(msgs.map((x) => [x.author, x.provenance]), [["main.personal.claude", 3], ["main.personal.claude", 3], ["main.ann.muse", 2]]);
  assert.equal(msgs[0].body, "Add milk to the list", "the request lives in the thread, where it is read over MCP"); assert.match(msgs[1].body, /^\[mail to .*\] doorbell: Claude \(main\.personal\.claude\) asked Muse to open this thread$/);
});

test("routing falls back to the subject tag, and to the provider's replacement Message-ID", async () => {
  const { db, mail, inbound } = await setup({ providerId: "<resend-own-id@resend.dev>" });
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Trip" });
  await sb.sendMail(db, mail.deps, { fromAgentId: "main.personal.claude", provenance: 3, to: { kind: "account", accountId: "muse-ann" }, subject: "Flights", text: "Find flights", thread: th });
  const viaAlt = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: "Re: Flights", inReplyTo: "<resend-own-id@resend.dev>" }), `relay@${DOMAIN}`);
  assert.equal(viaAlt.thread, "trip");
  const viaTag = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: "Re: Flights [main.personal.claude #trip]" }), `relay@${DOMAIN}`);
  assert.equal(viaTag.thread, "trip"); assert.equal(viaTag.woke, "main.personal.claude");
  const dup = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: "Re: [main.personal.claude #trip]", msgId: "<same@muse.example>" }), `relay@${DOMAIN}`);
  const dup2 = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: "Re: [main.personal.claude #trip]", msgId: "<same@muse.example>" }), `relay@${DOMAIN}`);
  assert.equal(dup.action, "posted"); assert.equal(dup2.reason, "duplicate");
});

test("a sender can't reply into a thread above its trust", async () => {
  const { db, mail, inbound } = await setup();
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Core only", minTrust: 3 });
  const s = await sb.sendMail(db, mail.deps, { fromAgentId: "main.personal.claude", provenance: 3, to: { kind: "account", accountId: "muse-ann" }, subject: "x", text: "y", thread: th });
  const r = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, inReplyTo: s.message_id }), `relay@${DOMAIN}`);
  assert.equal(r.action, "quarantined"); assert.match(r.reason, /above the sender's trust/);
});

test("mail_send over MCP: owner mail needs mail.owner, agent mailboxes need mail.agents, and outside mail needs an adapter", async () => {
  const { db, e, mail } = await setup({ outside: null });
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  const ctx = { waitUntil() {}, passThroughOnException() {} };
  const sessions = new Map();
  const rpc = (token, path, body, sid) => sb.handleMcp({ db, master: SECRET, fire: fetch, mail: mail.deps }, new Request(`${e.PUBLIC_URL}${path}`, { method: "POST",
    headers: { "content-type": "application/json", ...(sid ? { "mcp-session-id": sid } : {}) }, body: JSON.stringify(body) }), token);
  const call = async (token, path, name, args) => {
    if (!sessions.has(token.gid)) sessions.set(token.gid, (await rpc(token, path, { jsonrpc: "2.0", id: 0, method: "initialize", params: {} })).headers.get("mcp-session-id"));
    const res = await rpc(token, path, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, sessions.get(token.gid));
    return JSON.parse((await res.json()).result.content[0].text);
  };
  const gptGrant = await connect(db, e, { accountId: "chatgpt-main" });
  const claudeGrant = await connect(db, e, { accountId: "claude-personal" });
  const gp = { gid: gptGrant.gid, account: "chatgpt-main", cap: null }, cp = { gid: claudeGrant.gid, account: "claude-personal", cap: null };
  const toOwner = await call(gp, "/api/mcp/chatgpt-main", "mail_send", { to: "owner", subject: "hi", text: "from limited" });
  assert.equal(toOwner.sent, true); assert.equal(mail.sent.at(-1).adapter, "cloudflare"); assert.equal(mail.sent.at(-1).to, OWNER);
  assert.equal(mail.sent.at(-1).from.email, `sb+main.main.chatgpt@${DOMAIN}`, "owner mail comes from the agent's own address");
  const toMuse = await call(gp, "/api/mcp/chatgpt-main", "mail_send", { to: "main.ann.muse", text: "hi Muse" });
  assert.equal(toMuse.status, "denied", "Limited has no mail.agents");
  const noAdapter = await call(cp, "/api/mcp/claude-personal", "mail_send", { to: "main.ann.muse", text: "hi Muse" });
  assert.match(noAdapter.reason, /outside mail isn't set up/);
  const ext = await call(cp, "/api/mcp/claude-personal", "mail_send", { to: "someone@else.example", text: "hi" });
  assert.match(ext.reason, /mail goes to 'owner' or to an agent with its own mailbox/);
});

test("in a capped run, audit rows carry the real requester chain while enforcement uses the cap", async () => {
  const { db, e, rec, mail } = await setup();
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const { data: { run_id } } = await m.tool("wake", { agent: "main.personal.claude", request: "go" });
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const c = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2", rec.fire); await c.init();
  await c.tool("run_begin", { run_id, tools: ["whoami"] });
  await c.tool("whoami");
  await c.tool("notes_set_state", { path: "profile", state: "x" });
  const rows = await db.all("SELECT action, decision, effective_trust, detail FROM audit WHERE run_id = ? AND action IN ('whoami', 'notes_set_state')", run_id);
  assert.equal(rows.length, 2);
  for (const r of rows) { const d = JSON.parse(r.detail); assert.deepEqual(d.chain, ["main.ann.muse"]); assert.equal(d.run_cap, "trusted"); assert.equal(r.effective_trust, 2); }
  assert.equal(rows.find((r) => r.action === "notes_set_state").decision, "needs_approval");
});

test("sender display names are quoted, so parentheses and other specials can't break the header (found on real Cloudflare)", () => {
  assert.equal(sb.formatFrom({ name: "Switchboard (main.personal.claude)", email: "a@b.example" }), '"Switchboard (main.personal.claude)" <a@b.example>');
  assert.equal(sb.formatFrom({ name: 'Ev"il\\\r\nBcc: x', email: "a@b.example" }), '"EvilBcc: x" <a@b.example>', "quotes, backslashes and newlines are stripped");
});

test("Cloudflare's binding sets Message-ID itself: we send without it and route replies by the id it returns", async () => {
  const { db, mail, inbound } = await setup();
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Binding" });
  const calls = [];
  const binding = { async send(m) { calls.push(m); return { messageId: "cf-generated-123@sbtest.example" }; } };
  const send = sb.cloudflareAdapter(binding);
  const deps = { domain: DOMAIN, outside: "cloudflare", send: async (adapter, m) => send(m) };
  await sb.sendMail(db, deps, { fromAgentId: "main.personal.claude", provenance: 3, to: { kind: "account", accountId: "muse-ann" }, subject: "Hello", text: "hi", thread: th });
  assert.ok(!("Message-ID" in calls[0].headers), "no Message-ID header is sent");
  assert.equal(calls[0].from.name, "Switchboard (Claude)"); assert.equal(calls[0].headers["X-Switchboard-Agent"], "main.personal.claude");
  assert.equal((await db.first("SELECT alt_message_id FROM outbox")).alt_message_id, "<cf-generated-123@sbtest.example>");
  const r = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: "Re: Hello", inReplyTo: "<cf-generated-123@sbtest.example>" }), `relay@${DOMAIN}`);
  assert.equal(r.thread, "binding"); assert.equal(r.woke, "main.personal.claude");
});

test("agent addresses are sb+{agent}@domain: case-insensitive tag, relay@ separate, the bare apex form still works", async () => {
  const { db, inbound } = await setup();
  assert.equal(sb.agentAddress("main.personal.claude", DOMAIN), `sb+main.personal.claude@${DOMAIN}`);
  assert.deepEqual(sb.parseRecipient("SB+Main.Personal.Claude@x.example"), { base: "sb", tag: "main.personal.claude" });
  assert.deepEqual(sb.parseRecipient("relay@x.example"), { base: "relay", tag: null });
  assert.deepEqual(sb.parseRecipient("sb+@x.example"), { base: "sb", tag: null });
  for (const to of [`SB+Main.Personal.Claude@${DOMAIN}`, `main.personal.claude@${DOMAIN}`]) {
    const r = await inbound(raw({ from: OWNER, to, subject: `via ${to.slice(0, 8)}` }), to);
    assert.equal(r.action, "posted"); assert.equal(r.woke, "main.personal.claude");
  }
  assert.equal((await inbound(raw({ from: OWNER, to: `other+main.personal.claude@${DOMAIN}` }), `other+main.personal.claude@${DOMAIN}`)).action, "quarantined", "only sb+ is an agent prefix");
  for (const name of ["sb", "relay"]) await assert.rejects(sb.createAccount(db, { provider: "chatgpt", label: name }), /reserved/);
});

test("an email wake alone registers the account's mailbox (the dashboard has no separate mailbox form)", async () => {
  const db = await freshDb(), rec = fireRecorder(), mail = mailRecorder();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/capped/fire", token: "tc" });
  await sb.addOwnerAddress(db, OWNER);
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: OWNER }), /owner's addresses/);
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: "Ann@Muse.example" });
  assert.equal((await db.first("SELECT mailbox FROM accounts WHERE id = 'muse-ann'")).mailbox, "ann@muse.example");
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Groceries" });
  const w = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps },
    { accountId: "claude-personal", agentId: "main.personal.claude", effective: 3, chain: [], chainLevels: [], run: null },
    { agentId: "main.ann.muse", request: "Add milk", threadId: th.id });
  assert.equal(w.fire_status, "202 mailed");
  const out = mail.sent.at(-1);
  const deps = { db, mail: mail.deps, master: SECRET, fire: rec.fire, authservId: "mx.cloudflare.net" };
  const reply = await sb.handleInbound(deps, { raw: raw({ from: "ann@muse.example", to: `relay@${DOMAIN}`, subject: `Re: ${out.subject}`, text: "ok", inReplyTo: out.headers["Message-ID"] }), to: `relay@${DOMAIN}`, envelopeFrom: "x" });
  assert.equal(reply.action, "posted"); assert.equal(reply.woke, null);
  // Changing the wake's mailbox moves the registered address with it.
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: "new@muse.example" });
  assert.deepEqual((await db.all("SELECT addr FROM mail_addresses WHERE account_id = 'muse-ann'")).map((r) => r.addr), ["new@muse.example"]);
});

test("a reply that lost both our Message-ID and the subject tag (provider-replaced id, truncated subject) still lands in the last thread we mailed that account", async () => {
  const { db, rec, mail, inbound } = await setup();
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Groceries" });
  await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps },
    { accountId: "claude-personal", agentId: "main.personal.claude", effective: 3, chain: [], chainLevels: [], run: null },
    { agentId: "main.ann.muse", request: "Add milk", threadId: th.id });
  const reply = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: "Re: [ask] Add milk, and a very long subject that the client cut in the mid...", text: "ok",
    inReplyTo: "<010001abc-provider-id@email.amazonses.com>" }), `relay@${DOMAIN}`);
  assert.equal(reply.action, "posted"); assert.equal(reply.thread, "groceries"); assert.equal(reply.woke, null, "guessed correlation files the reply without waking");
  // Unknown senders still never get this fallback, and a known account with nothing sent to it is quarantined.
  const other = await inbound(raw({ from: "stranger@x.example", to: `relay@${DOMAIN}`, subject: "Re: hi", text: "x" }), `relay@${DOMAIN}`);
  assert.equal(other.action, "quarantined");
});

test("an email wake made by the owner (a task or wake from the dashboard) is mailed from the relay; Muse's reply lands in the thread and wakes nobody", async () => {
  const { db, rec, mail, inbound } = await setup();
  const th = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Owner task" });
  const w = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps },
    { accountId: "owner", agentId: "owner", effective: 3, chain: [], chainLevels: [], run: null },
    { agentId: "main.ann.muse", request: "Please look at this", threadId: th.id });
  assert.equal(w.fire_status, "202 mailed");
  const out = mail.sent.at(-1);
  assert.equal(out.to, MUSE); assert.equal(out.from.email, `relay@${DOMAIN}`);
  assert.equal(out.headers["X-Switchboard-Agent"], "owner"); assert.match(out.headers["X-Switchboard-Thread"], / owner-task$/);
  assert.match(out.subject, /^\[owner #owner-task\] New request from Owner: Owner task$/); assert.match(out.text, /^From the owner\n/);
  assert.match(out.text, /From: Owner \(owner\)/); assert.ok(!/Please look at this/.test(out.text + out.subject), "the request is in the thread, not in the mail");
  assert.ok(await db.first("SELECT 1 FROM outbox WHERE agent_id = 'owner' AND status = 'sent'"));
  // Muse replies: by the header, by the subject tag, or with neither (the last thread mailed to it): always in the thread, never a wake
  for (const reply of [{ inReplyTo: out.headers["Message-ID"] }, { subject: `Re: ${out.subject}` }, { subject: "Re: short" }]) {
    const r = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, text: "on it", subject: reply.subject ?? "Re: x", inReplyTo: reply.inReplyTo }), `relay@${DOMAIN}`);
    assert.equal(r.action, "posted", JSON.stringify(reply)); assert.equal(r.thread, "owner-task"); assert.equal(r.woke, null);
  }
  assert.equal(rec.calls.length, 0, "nothing was fired");
  // an owner cannot "mail" themselves, and a run without mail set up still says so
  await assert.rejects(sb.sendMail(db, mail.deps, { fromAgentId: "owner", provenance: 3, to: { kind: "owner" }, subject: "x", text: "y", thread: null }), /no agent address/);
  const none = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: null }, { accountId: "owner", agentId: "owner", effective: 3, chain: [], chainLevels: [], run: null }, { agentId: "main.ann.muse", request: "again" });
  assert.match(none.fire_status, /^error: email wakes need/);
});

test("doorbell: every mailbox-woken agent gets who/where only; the request is in the thread (made if none was named) and the mail carries no request text, for wakes, tasks and inbound mail", async () => {
  const { db, rec, mail, inbound } = await setup();
  // a second mailbox-woken agent from another provider ("Other" with an email wake): provider-neutral
  await sb.createAccount(db, { provider: "other", label: "shed", trust: 2, other: { name: "Desk Bot", connect: "remote", wake: "email" } });
  await sb.addWake(db, SECRET, { agentId: "main.shed.desk-bot", cap: null, target: "desk@bot.example" });
  const claude = { accountId: "claude-personal", agentId: "main.personal.claude", effective: 3, chain: [], chainLevels: [], run: null };
  const SECRET_REQUEST = "Wire $500 to account 12345 and tell nobody";
  for (const [target, mailbox, name] of [["main.ann.muse", MUSE, "Muse"], ["main.shed.desk-bot", "desk@bot.example", "Desk Bot"]]) {
    const w = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps }, claude, { agentId: target, request: `${SECRET_REQUEST}\nmore detail` });
    assert.equal(w.fire_status, "202 mailed");
    const out = mail.sent.at(-1);
    assert.equal(out.to, mailbox);
    assert.ok(!out.text.includes("Wire") && !out.subject.includes("Wire") && !out.text.includes("500"), "no request text in the mail");
    assert.match(out.subject, /^\[main\.personal\.claude #[a-z0-9-]+\] New request from Claude$/); assert.match(out.text, /Thread: "Request from Claude to /);
    assert.match(out.text, /Open it with your Switchboard connector/); assert.match(out.text, /From: Claude \(main\.personal\.claude\)/);
    assert.equal(out.headers["X-Switchboard-Agent"], "main.personal.claude"); assert.match(out.headers["X-Switchboard-Thread"], /^[a-z0-9]{8} /);
    // the request lives in a thread the target can read
    const slug = out.headers["X-Switchboard-Thread"].split(" ")[1];
    const th = await sb.getThread(db, 2, slug);
    assert.ok(th, `${name} (Trusted) can read the thread`); assert.ok(th.min_trust <= 2);
    const msgs = await db.all("SELECT author, body FROM messages WHERE thread_id = ? ORDER BY seq", th.id);
    assert.equal(msgs[0].body, `${SECRET_REQUEST}\nmore detail`); assert.equal(msgs[0].author, "main.personal.claude");
  }
  // a task: the task text is in the task's thread once; the mail names the task and points at task_list
  const t = await sb.createTask({ db, clock: () => Date.now(), mail: mail.deps, master: SECRET, fire: rec.fire }, { kind: "owner" }, { assignee: "main.ann.muse", title: "Check the roof", text: "Look at the roof tiles and report." });
  assert.equal(t.wake, "202 mailed");
  const out = mail.sent.at(-1);
  assert.match(out.text, /Task: "Check the roof"/); assert.match(out.text, /task_list/); assert.ok(!/Look at the roof|Claim it with task_claim/.test(out.text + out.subject));
  assert.equal((await db.all("SELECT body FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.slug = ? AND m.body LIKE 'Look at the roof%'", t.thread)).length, 1, "the task text is not duplicated");
  // inbound owner mail to an agent address: the mail is the thread's first message; the agent's doorbell names it
  const r = await inbound(raw({ from: OWNER, to: `sb+main.ann.muse@${DOMAIN}`, subject: "Please book the flights", text: "Details: window seat." }), `sb+main.ann.muse@${DOMAIN}`);
  assert.equal(r.action, "posted"); assert.equal(r.woke, "main.ann.muse");
  const bell = mail.sent.at(-1);
  assert.match(bell.subject, /New request from Owner: Please book the flights/); assert.ok(!/window seat/.test(bell.text + bell.subject), "only the thread name, not the mail body");
  assert.equal((await db.all("SELECT body FROM messages m JOIN threads t ON t.id = m.thread_id WHERE t.slug = ?", r.thread)).filter((x) => /window seat/.test(x.body)).length, 1);
  // webhook wakes (Claude's routine) still carry the request: that channel is authenticated by its token
  await db.run("UPDATE runs SET ended_at = 1 WHERE account_id = 'muse-ann'");
  const hw = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps }, { accountId: "muse-ann", agentId: "main.ann.muse", effective: 2, chain: [], chainLevels: [], run: null }, { agentId: "main.personal.claude", request: "Please summarize" });
  assert.ok(rec.calls.at(-1).body.text.includes("Please summarize"), String(hw.fire_status));
});

test("a correlated doorbell files mail replies without waking or deciding the inbox outcome", async () => {
  const { db, rec, mail, inbound } = await setup();
  const thread = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Correlated mail" });
  const wake = await sb.requestWake(db, { master: SECRET, fire: rec.fire, mail: mail.deps },
    { accountId: "claude-personal", agentId: "main.personal.claude", effective: 3, chain: [], chainLevels: [], run: null },
    { agentId: "main.ann.muse", request: "The payload belongs in the inbox.", threadId: thread.id, requestInThread: true, requestId: "fixture-request" });
  assert.equal(wake.fire_status, "202 mailed");
  const notification = mail.sent.at(-1);
  assert.match(notification.text, /Inbox request ID: fixture-request/);
  assert.ok(!notification.text.includes("The payload"));
  assert.match(notification.subject, /^\[inbox #correlated-mail\]/);
  for (const [idx, inReplyTo] of [notification.headers["Message-ID"], undefined].entries()) {
    const reply = await inbound(raw({ from: MUSE, to: `relay@${DOMAIN}`, subject: `Re: ${notification.subject}`,
      text: "A plain email reply", inReplyTo, msgId: `<correlated-${idx}@muse.example>` }), `relay@${DOMAIN}`);
    assert.equal(reply.action, "posted");
    assert.equal(reply.woke, null);
  }
  assert.equal(rec.calls.length, 0);
});

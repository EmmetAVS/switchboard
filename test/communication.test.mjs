import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb } from "./helpers.mjs";

async function setup() {
  const db = await freshDb();
  await db.run("PRAGMA foreign_keys = ON");
  const actor = async (provider, label, level) => {
    const account = await sb.createAccount(db, { provider, label, trust: level });
    const agent = await sb.getAgent(db, `main.${label}.${provider}`);
    const gid = `grant-${provider}`;
    await db.run("INSERT INTO grants (gid, account_id, client_id, created_at) VALUES (?, ?, 'test', 1)", gid, account.id);
    return { accountId: account.id, agentId: agent.id, gid, effective: level, stamp: level };
  };
  const sender = await actor("chatgpt", "personal", 2);
  const recipient = await actor("claude", "personal", 3);
  const observer = await actor("muse", "ann", 2);
  const thread = await sb.createThread(db, { id: sender.agentId, effective: sender.effective }, { title: "Correlated test" });
  const request = { thread: thread.slug, to: recipient.agentId, text: "Which fixture is active?", idempotencyKey: "request-fixture-1" };
  return { db, sender, recipient, observer, thread, request };
}

test("request retry is atomic and thread reads cannot consume an addressed item", async () => {
  const { db, sender, recipient, observer, thread, request } = await setup();
  const [first, retry] = await Promise.all([sb.sendRequest(db, sender, request), sb.sendRequest(db, sender, request)]);
  assert.equal(first.request_id, retry.request_id);
  assert.equal(first.dispatch, "deferred");
  assert.equal(first.request_seq, 1);
  assert.equal((await db.all("SELECT * FROM messages")).length, 1);
  await assert.rejects(sb.sendRequest(db, sender, { ...request, text: "Different fixture?" }), /different request/);
  assert.deepEqual((await sb.listInbox(db, observer)).items, []);
  await assert.rejects(sb.acknowledgeInbox(db, observer, { requestId: first.request_id }), /no such request/);
  await sb.markRead(db, thread.id, recipient.agentId, 1);
  const [item] = (await sb.listInbox(db, recipient)).items;
  assert.equal(item.direction, "request");
  assert.equal(item.text, request.text);
  assert.equal((await sb.acknowledgeInbox(db, recipient, { requestId: first.request_id })).acknowledged, "request");
  assert.deepEqual((await sb.listInbox(db, recipient)).items, []);
  assert.equal((await sb.listInbox(db, recipient, { requestId: first.request_id })).items[0].text, request.text);
  assert.deepEqual((await sb.listInbox(db, observer, { requestId: first.request_id })).items, []);
  await assert.rejects(sb.acknowledgeInbox(db, sender, { requestId: first.request_id }), /no such request/);
});

test("only an addressed response wakes the wait, lands once, and remains recoverable via inbox", async () => {
  const { db, sender, recipient, observer, thread, request } = await setup();
  const { request_id: requestId } = await sb.sendRequest(db, { ...sender, stamp: 1 }, request);
  await assert.rejects(sb.replyRequest(db, observer, { requestId, text: "Wrong author" }), /no such request/);
  await assert.rejects(sb.waitReply(db, recipient, { requestId, timeoutMs: 0 }), /no such request/);
  let t = 1, polls = 0;
  const clock = () => t;
  const reply = { requestId, text: "The summary fixture is active" };
  const result = await sb.waitReply(db, sender, { requestId, timeoutMs: 2500 }, {
    clock,
    sleep: async (ms) => {
      t += ms;
      if (++polls === 1) await sb.postMessage(db, thread, { author: observer.agentId, provenance: 2, body: "Unrelated sender record" }, clock);
      else await Promise.all([sb.replyRequest(db, recipient, reply, clock), sb.replyRequest(db, recipient, reply, clock)]);
    },
  });
  assert.equal(polls, 2, "reply on the deadline must survive the final read");
  assert.equal(result.status, "replied");
  assert.equal(result.reply_seq, 3);
  assert.equal(result.min_provenance, 1);
  assert.equal(result.text, reply.text);
  assert.equal((await db.all("SELECT * FROM messages")).length, 3);
  const [inbox] = (await sb.listInbox(db, sender)).items;
  assert.equal(inbox.direction, "response");
  assert.equal(inbox.request_id, requestId);
  assert.equal((await sb.acknowledgeInbox(db, sender, { requestId })).acknowledged, "response");
  assert.deepEqual((await sb.listInbox(db, sender)).items, []);
  assert.equal((await sb.waitReply(db, sender, { requestId, timeoutMs: 0 })).response_acknowledged, true);
});

test("sent history is bounded to the exact thread and the current sender with live visibility", async () => {
  const { db, sender, recipient, observer, thread, request } = await setup();
  await db.run("UPDATE threads SET min_trust = 2 WHERE id = ?", thread.id);
  const first = await sb.sendRequest(db, { ...sender, stamp: 1 }, request);
  const second = await sb.sendRequest(db, sender, { ...request, idempotencyKey: "request-fixture-2" });
  const third = await sb.sendRequest(db, sender, { ...request, idempotencyKey: "request-fixture-3" });
  await sb.replyRequest(db, recipient, { requestId: second.request_id, outcome: "refused" });
  await sb.acknowledgeInbox(db, sender, { requestId: second.request_id });
  await sb.sendRequest(db, recipient, { ...request, to: sender.agentId, idempotencyKey: "request-inbound" });
  const other = await sb.createThread(db, { id: sender.agentId, effective: sender.effective }, { title: "Other coordinator thread" });
  await sb.sendRequest(db, sender, { ...request, thread: other.slug, idempotencyKey: "request-other-thread" });

  const view = { sentInThread: thread.slug };
  const page = await sb.listInbox(db, sender, { ...view, limit: 2 });
  assert.deepEqual(page.items.map(({ request_id, outcome, direction, response_acknowledged }) =>
    [request_id, outcome, direction, response_acknowledged]), [
    [third.request_id, "pending", "outgoing", false],
    [second.request_id, "refused", "outgoing", true],
  ]);
  assert.equal(page.next_before_seq, second.request_seq);
  assert.equal(page.items[1].reply_seq, 4);
  assert.ok(page.items.every(item => !Object.hasOwn(item, "text")));
  const older = await sb.listInbox(db, sender, { ...view, beforeSeq: page.next_before_seq });
  assert.deepEqual(older.items.map(item => item.request_id), [first.request_id]);
  assert.equal(older.next_before_seq, null);
  assert.equal(older.min_provenance, 1);
  assert.deepEqual((await sb.listInbox(db, observer, view)).items, []);
  assert.equal((await sb.listInbox(db, recipient, view)).items.length, 1);
  assert.equal((await sb.listInbox(db, sender, { sentInThread: thread.title })).items.length, 0);

  await db.run("UPDATE threads SET archived_at = 1 WHERE id = ?", thread.id);
  assert.equal((await sb.listInbox(db, sender, view)).items.length, 3, "archived visible history remains readable");
  await db.run("INSERT INTO grants (gid, account_id, client_id, cap, created_at) VALUES ('limited-sender', ?, 'test', 1, 1)", sender.accountId);
  assert.deepEqual((await sb.listInbox(db, { ...sender, gid: "limited-sender" }, view)).items, []);
  await db.run("UPDATE threads SET min_trust = 3 WHERE id = ?", thread.id);
  assert.deepEqual((await sb.listInbox(db, sender, view)).items, []);
  await db.run("UPDATE threads SET min_trust = 2 WHERE id = ?", thread.id);
  await db.run("UPDATE grants SET revoked_at = 2 WHERE gid = ?", sender.gid);
  assert.deepEqual((await sb.listInbox(db, sender, view)).items, []);
  await assert.rejects(sb.listInbox(db, sender, { ...view, requestId: first.request_id }), /request_id or sent_in_thread/);
  await assert.rejects(sb.listInbox(db, sender, { beforeSeq: 1 }), /requires sent_in_thread/);
  await assert.rejects(sb.listInbox(db, sender, { ...view, beforeSeq: 1.5 }), /positive integer/);
});

test("wait checks revocation and visibility between polls and honors cancellation", async () => {
  const { db, sender, thread, request } = await setup();
  const { request_id: requestId } = await sb.sendRequest(db, sender, request);
  let t = 1;
  const clock = () => t;
  await assert.rejects(sb.waitReply(db, sender, { requestId, timeoutMs: 4000 }, {
    clock,
    sleep: async (ms) => { t += ms; await db.run("UPDATE threads SET min_trust = 3 WHERE id = ?", thread.id); },
  }), /no such request/);
  await db.run("UPDATE threads SET min_trust = 2 WHERE id = ?", thread.id);
  const abort = new AbortController();
  const wait = sb.waitReply(db, sender, { requestId, timeoutMs: 25000 }, { signal: abort.signal });
  abort.abort();
  assert.deepEqual(await wait, { status: "cancelled" });
  await assert.rejects(sb.waitReply(db, sender, { requestId, timeoutMs: 4000 }, {
    clock,
    sleep: async (ms) => { t += ms; await db.run("UPDATE grants SET revoked_at = ? WHERE gid = ?", t, sender.gid); },
  }), /no such request/);
});

test("dispatch is explicit, scoped to the origin grant, and ambiguous outcomes never retry", async () => {
  const { db, sender, recipient, request } = await setup();
  const { request_id: deferred } = await sb.sendRequest(db, sender, request);
  const { request_id: requestId } = await sb.sendRequest(db, sender, { ...request, intent: "async", idempotencyKey: "request-async-1" });
  const wrongGrant = { ...sender, gid: "additional-grant" };
  await db.run("INSERT INTO grants (gid, account_id, client_id, created_at) VALUES (?, ?, 'test', 1)", wrongGrant.gid, sender.accountId);
  let calls = 0;
  const deps = { dispatch: async (target) => {
    calls++;
    assert.equal(target.requestId, requestId);
    assert.equal(target.recipientId, recipient.agentId);
    assert.equal(target.ceiling, 2);
    assert.ok(!Object.hasOwn(target, "text"));
    throw new Error("outcome unavailable");
  } };
  assert.equal((await sb.dispatchRequest(db, sender, { requestId: deferred }, deps)).dispatch, "deferred");
  assert.equal((await sb.dispatchRequest(db, wrongGrant, { requestId }, deps)).dispatch, "queued");
  const result = await Promise.all([sb.dispatchRequest(db, sender, { requestId }, deps), sb.dispatchRequest(db, sender, { requestId }, deps)]);
  assert.equal(calls, 1);
  assert.ok(result.some((r) => r.dispatch === "unknown"));
  assert.equal((await sb.dispatchRequest(db, sender, { requestId }, deps)).dispatch, "unknown");
  assert.equal(calls, 1);
  assert.equal((await sb.waitReply(db, sender, { requestId, timeoutMs: 0 })).status, "timeout");
  await sb.replyRequest(db, recipient, { requestId, outcome: "refused" });
  const refused = await sb.waitReply(db, sender, { requestId, timeoutMs: 0 });
  assert.equal(refused.status, "refused");
  assert.equal(refused.dispatch, "unknown", "recipient's reported decision does not overwrite transport evidence");
});

test("target loss blocks dispatch before the adapter is called", async () => {
  const { db, sender, recipient, request } = await setup();
  const { request_id: requestId } = await sb.sendRequest(db, sender, { ...request, intent: "async" });
  await db.run("UPDATE accounts SET status = 'paused' WHERE id = ?", recipient.accountId);
  const out = await sb.dispatchRequest(db, sender, { requestId }, { dispatch: async () => { assert.fail("target authorization was lost"); } });
  assert.equal(out.dispatch, "blocked");
});

test("a pending wait cannot resume under a later attempt of the same source task", async () => {
  const { db, sender, request } = await setup();
  let t = 1;
  const clock = () => t;
  const task = await sb.createTask({ db, clock }, { kind: "owner" }, { assignee: sender.agentId, title: "Fixtures", text: "Check the current fixtures" });
  await db.run("UPDATE tasks SET status = 'claimed', claimed_by = ?, attempts = 1, lease_until = 1000 WHERE id = ?", sender.agentId, task.task_id);
  const origin = { ...sender, taskId: task.task_id, taskAttempt: 1 };
  const input = { ...request, intent: "async" };
  const { request_id: requestId } = await sb.sendRequest(db, origin, input, clock);
  await assert.rejects(sb.waitReply(db, origin, { requestId, timeoutMs: 4000 }, {
    clock,
    sleep: async (ms) => {
      t += ms;
      await db.run("UPDATE tasks SET attempts = 2, lease_until = 10000 WHERE id = ?", task.task_id);
    },
  }), /no such request/);
  const next = { ...origin, taskAttempt: 2 };
  await assert.rejects(sb.sendRequest(db, next, input, clock), /different request/);
  const out = await sb.dispatchRequest(db, next, { requestId }, { clock, dispatch: async () => { assert.fail("old attempt is fenced"); } });
  assert.equal(out.dispatch, "queued");
});

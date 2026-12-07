import assert from "node:assert/strict";
import { test } from "node:test";
import { waitInTerminal } from "./fixtures/terminal-wait.mjs";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

async function setup() {
  const db = await freshDb();
  const e = env();
  const recorder = fireRecorder();
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 2 });
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  const sender = await connect(db, e, { accountId: "chatgpt-personal" });
  const receiver = await connect(db, e, { accountId: "claude-work", cap: 2 });
  const s = mcp(db, e, sender.token, "/api/mcp/chatgpt-personal", recorder.fire);
  const r = mcp(db, e, receiver.token, "/api/mcp/claude-work/cap/2", recorder.fire);
  const { data: { created: thread } } = await s.tool("thread_create", { title: "Transport fixture" });
  return { db, e, s, r, sender, recorder, thread, to: "main.work.claude" };
}

test("correlated deferred questions work over authenticated legacy MCP and the terminal uses the same wait", async () => {
  const { db, e, s, r, sender, recorder, thread, to } = await setup();
  const args = { thread, to, text: "Which label is active?", idempotency_key: "test-deferred" };
  const { data: { request_id } } = await s.tool("request_send", args);
  assert.ok(request_id);
  assert.equal((await s.tool("request_send", args)).data.request_id, request_id);
  assert.equal((await s.tool("request_dispatch", { request_id })).data.dispatch, "deferred");
  assert.equal(recorder.calls.length, 0);
  assert.equal((await r.tool("inbox_list")).data.items[0].text, args.text);
  await s.tool("thread_post", { thread, text: "Unrelated thread event" });
  assert.equal((await s.tool("request_wait", { request_id, timeout_seconds: 0 })).data.status, "timeout");
  assert.equal((await r.tool("request_reply", { request_id, outcome: "refused" })).data.outcome, "refused");
  const terminal = await waitInTerminal({
    mcpUrl: e.PUBLIC_URL + "/api/mcp/chatgpt-personal", requestId: request_id, token: sender.token,
    fetcher: (url, init) => sb.oauthFetch(new Request(url, init), e, { waitUntil() {} }, { db, fire: recorder.fire }),
  });
  assert.equal(terminal.status, "refused");
  assert.equal((await s.tool("inbox_list")).data.items[0].request_id, request_id);
  assert.equal((await s.tool("inbox_ack", { request_id })).data.acknowledged, "response");
  assert.deepEqual((await s.tool("inbox_list")).data.items, []);
});

test("a resumed coordinator recovers its pending join and handled result in one inbox call", async () => {
  const { db, e, s, r, sender, recorder, thread, to } = await setup();
  const { data: pending } = await s.tool("request_send", {
    thread, to, text: "Review the candidate when ready", idempotency_key: "test-resume-pending",
  });
  const { data: completed } = await s.tool("request_send", {
    thread, to, text: "Confirm the checks finished", idempotency_key: "test-resume-done",
  });
  assert.deepEqual((await s.tool("inbox_list", { request_id: pending.request_id })).data.items, []);
  await r.tool("request_reply", { request_id: completed.request_id, text: "Checks passed" });
  await s.tool("inbox_ack", { request_id: completed.request_id });

  const resumed = mcp(db, e, sender.token, "/api/mcp/chatgpt-personal", recorder.fire);
  await resumed.init();
  const { data } = await resumed.tool("inbox_list", { sent_in_thread: thread });
  assert.deepEqual(data.items.map(({ request_id, outcome, reply_seq }) => [request_id, outcome, reply_seq]), [
    [completed.request_id, "replied", 3],
    [pending.request_id, "pending", undefined],
  ]);
  assert.ok(data.items.every(item => !Object.hasOwn(item, "text")));
  const { data: exact } = await resumed.tool("thread_read", { thread, seq: data.items[0].reply_seq });
  assert.equal(exact.message.body, "Checks passed");
  assert.deepEqual((await resumed.tool("inbox_list")).data.items, []);
  assert.equal(recorder.calls.length, 0);
});

test("an async intent needs explicit dispatch, which sends a pointer once through the capped wake", async () => {
  const { db, s, r, recorder, thread, to } = await setup();
  await sb.addWake(db, SECRET, {
    agentId: to, cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/fixture/fire", token: "fixture",
  });
  const text = "Synthetic payload available only through the thread.";
  const { data: { request_id, dispatch } } = await s.tool("request_send", { thread, to, text, idempotency_key: "test-async", intent: "async" });
  assert.equal(dispatch, "queued");
  assert.equal(recorder.calls.length, 0);
  assert.equal((await s.tool("request_dispatch", { request_id })).data.dispatch, "accepted");
  assert.equal((await s.tool("request_dispatch", { request_id })).data.dispatch, "accepted");
  assert.equal(recorder.calls.length, 1);
  assert.match(recorder.calls[0].body.text, new RegExp(request_id));
  assert.ok(!recorder.calls[0].body.text.includes(text));
  const waiting = s.tool("request_wait", { request_id, timeout_seconds: 0.4 });
  assert.equal((await r.tool("request_reply", { request_id, text: "Fixture label A" })).data.outcome, "replied");
  assert.equal((await waiting).data.text, "Fixture label A");
});

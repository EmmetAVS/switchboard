// Urgent wake approvals, enforceable capped wakes, and safe retirement of legacy D-27 approvals.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

const DOMAIN = "agents.example.test", MUSE = "ann@muse.example";
const url = (n) => `https://api.anthropic.com/v1/claude_code/routines/${n}/fire`;

/** chatgpt-main is Limited; muse-ann (Trusted) is woken by email; claude-work (Core) has only a normal webhook wake. */
async function world() {
  const db = await freshDb(), e = env(), rec = fireRecorder(), sent = [];
  const mail = { domain: DOMAIN, outside: "resend", async send(_a, m) { sent.push(m); return {}; } };
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  await sb.createAccount(db, { provider: "chatgpt", label: "other", trust: 1 });
  await sb.createAccount(db, { provider: "chatgpt", label: "plus", trust: 2 });
  await sb.setAccountMailbox(db, "muse-ann", MUSE);
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: MUSE });
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: null, target: url("work-full"), token: "t" });
  const connectors = {};
  let now = Date.now();
  const clock = () => now;
  const client = async (account, { cap = null, session = true } = {}) => {
    const key = `${account}/${cap}`;
    connectors[key] ??= await connect(db, e, { accountId: account, cap });
    const c = mcp(db, e, connectors[key].token, `/api/mcp/${account}${cap ? `/cap/${cap}` : ""}`, rec.fire, mail, clock);
    if (session) await c.init();
    return c;
  };
  return { db, e, rec, mail, sent, client, clock, later: (ms) => { now += ms; } };
}
const count = async (db, table, where = "1") => (await db.first(`SELECT COUNT(*) n FROM ${table} WHERE ${where}`)).n;
const REQUEST = "Please add oat milk to the shopping list.\nThanks!";

test("a request below the target without a capped wake does not dispatch or create an approval", async () => {
  const { db, client, rec, sent } = await world();
  const gpt = await client("chatgpt-main");
  const result = await gpt.tool("wake", { agent: "main.ann.muse", request: REQUEST });
  assert.equal(result.data.status, "needs capped connector");
  assert.equal(result.data.effective, "limited");
  assert.equal(result.data.approval_id, undefined);
  assert.equal(await count(db, "runs"), 0);
  assert.equal(await count(db, "messages"), 0);
  assert.equal(await count(db, "approvals"), 0);
  assert.equal(rec.calls.length + sent.length, 0);
  assert.equal(await count(db, "audit", "action = 'wake' AND decision = 'allow'"), 0);
});

test("a legacy lowered normal-wake approval cannot launch the target's full connector", async () => {
  const { db, client, sent } = await world();
  const gpt = await client("chatgpt-main");
  const { gid } = await db.first("SELECT gid FROM grants WHERE account_id = 'chatgpt-main'");
  const card = await sb.requestApproval(db, { tool: "wake", accountId: "chatgpt-main", gid, requestedBy: "main.main.chatgpt",
    runId: null, perm: "wake", reason: "A legacy approval", args: {
      agent: "main.ann.muse", request: REQUEST, urgent: false, thread: null,
      requester_level: "limited", chain: ["main.main.chatgpt"], run_capped_at: "limited", vouched_at: "trusted",
    } });
  await sb.decideApproval(db, card.approval_id, true);
  const result = await gpt.tool("wake", { agent: "main.ann.muse", request: REQUEST, approval_id: card.approval_id });
  assert.equal(result.data.status, "needs capped connector");
  assert.equal(sent.length, 0);
  assert.equal((await db.first("SELECT status FROM approvals WHERE id = ?", card.approval_id)).status, "approved");
});

test("urgent approvals bind the target, request, thread and requesting grant and are single use", async () => {
  const { db, client, sent, clock, later } = await world();
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: 2, target: url("work-capped"), token: "t" });
  const caller = await client("claude-personal", { cap: 2 }), other = await client("claude-work", { cap: 2 });
  const ask = async (args = {}, c = caller) => (await c.tool("wake", { agent: "main.ann.muse", request: REQUEST, urgent: true, ...args })).data;
  const first = await ask();
  assert.equal(first.status, "needs owner");
  assert.equal((await ask()).approval_id, first.approval_id);
  assert.equal((await ask({ approval_id: first.approval_id })).status, "needs owner");
  await sb.decideApproval(db, first.approval_id, true, clock);
  later(11 * 60 * 1000);
  const card = await ask({ approval_id: first.approval_id });
  assert.notEqual(card.approval_id, first.approval_id);
  const id = card.approval_id;
  await sb.decideApproval(db, id, true, clock);
  const board = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Board", minTrust: 2 });
  for (const [args, c] of [
    [{ request: "Another request" }],
    [{ agent: "main.work.claude" }],
    [{ thread: board.slug }],
    [{}, other],
  ]) {
    const result = await ask({ ...args, approval_id: id }, c);
    assert.equal(result.status, "needs owner");
    assert.notEqual(result.approval_id, id);
  }
  assert.equal(await count(db, "runs"), 0);
  const allowed = await ask({ approval_id: id });
  assert.equal(allowed.fire_status, "202 mailed");
  assert.equal(allowed.cap, "trusted");
  assert.equal((await ask({ approval_id: id })).status, "needs owner");
  assert.equal(await count(db, "runs"), 1);
  assert.equal(sent.length, 1);
  assert.equal(await count(db, "messages", "vouched_by IS NOT NULL"), 0);
});

test("an urgent approval does not survive a lower effective requester level", async () => {
  const { db, client, rec } = await world();
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: 2, target: url("work-cap2"), token: "t" });
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: 1, target: url("work-cap1"), token: "t" });
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 1 }, { path: "concepts/outside", description: "d", body: "b" });
  const caller = await client("claude-personal", { cap: 2 });
  const args = { agent: "main.work.claude", request: "check the build", urgent: true };
  const card = (await caller.tool("wake", args)).data;
  assert.equal(card.effective, "trusted");
  await sb.decideApproval(db, card.approval_id, true);
  await caller.tool("notes_read", { path: "concepts/outside" });
  const result = (await caller.tool("wake", { ...args, approval_id: card.approval_id })).data;
  assert.equal(result.status, "needs owner");
  assert.equal(result.effective, "limited");
  assert.notEqual(result.approval_id, card.approval_id);
  assert.equal(rec.calls.length, 0);
});

test("an account can have only five urgent wake cards waiting", async () => {
  const { db, client } = await world();
  const caller = await client("claude-personal", { cap: 2 });
  const ask = async (request) => (await caller.tool("wake", { agent: "main.ann.muse", request, urgent: true })).data;
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await ask(`n${i}`)).approval_id);
  assert.equal(new Set(ids).size, 5);
  const sixth = await ask("n5");
  assert.equal(sixth.status, "needs owner");
  assert.equal(sixth.approval_id, undefined);
  assert.match(sixth.reason, /already waiting/);
  assert.equal((await ask("n0")).approval_id, ids[0]);
  await sb.decideApproval(db, ids[0], false);
  assert.ok((await ask("n5")).approval_id);
});

test("a lower requester without an enforceable wake can leave a pull task", async () => {
  const { db, client } = await world();
  await sb.setAllowList(db, "chatgpt-plus", ["*"]);
  const plus = await client("chatgpt-plus");
  const task = (await plus.tool("task_create", { assignee: "main.work.claude", title: "t", text: "do it" })).data;
  assert.match(task.wake, /no wake on a connector capped/);
  assert.ok(task.task_id);
  assert.equal(await count(db, "runs"), 0);
  assert.equal(await count(db, "approvals"), 0);
});

test("a requester at or above an agent with no normal wake uses its highest capped wake that fits", async () => {
  const { db, client, rec, mail, clock } = await world();
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: 1, target: url("cap1"), token: "t" });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: 2, target: url("cap2"), token: "t" });
  const work = await client("claude-work");
  const r = (await work.tool("wake", { agent: "main.personal.claude", request: "hi" })).data;
  assert.equal(r.cap, "trusted"); assert.equal(rec.calls.at(-1).url, url("cap2"));
  assert.equal(await count(db, "approvals"), 0);
  const capped = await client("claude-personal", { cap: 2 });
  assert.deepEqual((await capped.tool("run_begin", { run_id: r.run_id, tools: ["whoami"] })).data.warnings, [], "a capped wake's run belongs on the capped connector");
  // The owner's task, too.
  const task = await sb.createTask({ db, mail, master: SECRET, fire: rec.fire, clock }, { kind: "owner" }, { assignee: "main.personal.claude", title: "Tidy", text: "tidy up" });
  assert.equal(task.wake, "200", JSON.stringify(task)); assert.equal(rec.calls.at(-1).url, url("cap2"));
  // With a normal wake, a requester that is high enough uses it as before.
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: null, target: url("full"), token: "t" });
  assert.equal((await work.tool("wake", { agent: "main.personal.claude", request: "hi again" })).data.cap, "core");
  assert.equal(rec.calls.at(-1).url, url("full"));
});

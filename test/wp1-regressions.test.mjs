import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, memBucket, SECRET } from "./helpers.mjs";

async function world(cap = 2) {
  const db = await freshDb(), e = env(), rec = fireRecorder();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 2 });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap, target: "https://api.anthropic.com/v1/claude_code/routines/example/fire", token: "test-token" });
  const client = async (account, grantCap = null) => {
    const grant = await connect(db, e, { accountId: account, cap: grantCap });
    const c = mcp(db, e, grant.token, `/api/mcp/${account}${grantCap ? `/cap/${grantCap}` : ""}`, rec.fire);
    await c.init();
    return c;
  };
  return { db, client, rec };
}

test("run call admission is bounded under concurrent requests", async () => {
  const { db, client } = await world();
  const from = await client("chatgpt-personal");
  const { data: { run_id } } = await from.tool("wake", { agent: "main.personal.claude", request: "Read the fixture" });
  const worker = await client("claude-personal", 2);
  await worker.tool("run_begin", { run_id, tools: ["whoami"] });
  await db.run("UPDATE runs SET budget = ?, used = '{}' WHERE id = ?", JSON.stringify({ calls: 1, wakes: 2 }), run_id);
  const outcomes = await Promise.all(Array.from({ length: 8 }, () => worker.tool("whoami")));
  assert.equal(outcomes.filter((entry) => !entry.isError).length, 1);
  assert.equal((await db.first("SELECT json_extract(used, '$.calls') AS n FROM runs WHERE id = ?", run_id)).n, 1);
});

test("only one MCP session wins concurrent run check-in", async () => {
  const { db, client } = await world();
  const from = await client("chatgpt-personal");
  const { data: { run_id } } = await from.tool("wake", { agent: "main.personal.claude", request: "Read the fixture" });
  const first = await client("claude-personal", 2), second = await client("claude-personal", 2);
  const outcomes = await Promise.all([first, second].map((worker) => worker.tool("run_begin", { run_id, tools: ["whoami"] })));
  assert.equal(outcomes.filter((entry) => !entry.isError).length, 1);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM mcp_sessions WHERE run_id = ?", run_id)).n, 1);
});

test("a concurrent document upload keeps the surviving version's object", async () => {
  const db = await freshDb(), bucket = memBucket();
  const rawPut = bucket.put.bind(bucket);
  let waiting = 0, release;
  const ready = new Promise((resolve) => { release = resolve; });
  bucket.put = async (...args) => {
    const result = await rawPut(...args);
    if (++waiting === 2) release();
    await ready;
    return result;
  };
  const actor = { id: "owner", effective: 3, provenance: 3, canPrivate: true };
  const input = { name: "fixture.txt", bytes: new TextEncoder().encode("Synthetic source."), minRead: 2 };
  const outcomes = await Promise.allSettled([sb.storeDoc({ db, bucket }, actor, input), sb.storeDoc({ db, bucket }, actor, input)]);
  assert.equal(outcomes.filter((entry) => entry.status === "fulfilled").length, 1);
  const version = await db.first("SELECT r2_key FROM doc_versions WHERE slug = 'fixture'");
  assert.ok(await bucket.get(version.r2_key));
});

test("a task requested within a run remains durable when the run cannot afford its notification", async () => {
  const { db, client, rec } = await world();
  await sb.createAccount(db, { provider: "claude", label: "target", trust: 2 });
  await sb.addWake(db, SECRET, { agentId: "main.target.claude", cap: null,
    target: "https://api.anthropic.com/v1/claude_code/routines/target/fire", token: "fixture" });
  await sb.setAllowList(db, "claude-personal", ["main.target.claude"]);
  const initiator = await client("chatgpt-personal");
  const { data: { run_id } } = await initiator.tool("wake", { agent: "main.personal.claude", request: "Check a fixture" });
  const worker = await client("claude-personal", 2);
  await worker.tool("run_begin", { run_id, tools: ["whoami"] });
  await db.run("UPDATE runs SET budget = ? WHERE id = ?", JSON.stringify({ calls: 60, wakes: 0 }), run_id);
  const created = await worker.tool("task_create", { assignee: "main.target.claude", title: "Fixture check", text: "Check the value." });
  assert.ok(created.data.task_id);
  assert.match(created.data.wake, /wake budget/);
  assert.equal((await db.first("SELECT status FROM tasks WHERE id = ?", created.data.task_id)).status, "open");
  assert.equal(rec.calls.length, 1, "only the parent activation reached the provider");
});

test("a new capped run between caller resolution and tool admission blocks stale authority", async () => {
  const { db, client } = await world();
  const recipient = await client("claude-personal");
  const original = db.first.bind(db);
  db.first = async (sql, ...params) => {
    const snapshot = await original(sql, ...params);
    if (sql.includes("AS active_cap")) {
      db.first = original;
      await db.run(`INSERT INTO runs (id,account_id,agent_id,chain,cap,request,budget,used,fired_at,ends_at)
        VALUES ('scope-transition','claude-personal','main.personal.claude','[]',2,'fixture','{"calls":4,"wakes":0}','{}',?,?)`,
        Date.now(), Date.now() + 60_000);
    }
    return snapshot;
  };
  const result = await recipient.tool("whoami");
  assert.equal(result.data.status, "denied");
  assert.equal((await recipient.tool("whoami")).data.reads_at, "trusted");
});

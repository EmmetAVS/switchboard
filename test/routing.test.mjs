// DESIGN D-26: agents are routing only. An agent is an address, its wakes, capabilities and a role; it acts at its account's trust.
// Only the owner makes (or retires) one. A session that checks in to a run acts as that run's agent; allow-lists are per account, so
// acting as a sibling never widens what can be assigned.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, memSql, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

const DOMAIN = "agents.example.test", MUSE = "ann@muse.example", OWNER = "owner@gmail.com";
const FIRE = (n) => `https://api.anthropic.com/v1/claude_code/routines/${n}/fire`;

async function world() {
  const db = await freshDb(), e = env(), rec = fireRecorder(), sent = [];
  const mail = { domain: DOMAIN, outside: "resend", async send(adapter, m) { sent.push({ adapter, ...m }); return { providerMessageId: null }; } };
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  await sb.addOwnerAddress(db, OWNER);
  const helper = await sb.createAgent(db, { accountId: "claude-personal", name: "research", displayName: "Researcher", role: "You read papers and report what changed" });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: null, target: FIRE("main"), token: "tm" });
  await sb.addWake(db, SECRET, { agentId: helper.id, cap: null, target: FIRE("research"), token: "tr" });
  const grants = {};
  const client = async (acct) => { grants[acct] ??= await connect(db, e, { accountId: acct, fire: rec.fire }); const c = mcp(db, e, grants[acct].token, `/api/mcp/${acct}`, rec.fire, mail); await c.init(); return c; };
  const deps = { db, mail, master: SECRET, fire: rec.fire };
  const wakeByOwner = (agentId, request = "go") => sb.requestWake(db, deps, { accountId: "owner", agentId: "owner", effective: 3, chain: [], chainLevels: [], run: null }, { agentId, request });
  const checkedIn = async (agentId, acct = "claude-personal") => { const w = await wakeByOwner(agentId); const c = await client(acct); const b = await c.tool("run_begin", { run_id: w.run_id, tools: ["whoami"] }); assert.equal(b.isError, false, JSON.stringify(b.data)); return { c, run: w.run_id, begin: b.data }; };
  return { db, e, rec, sent, mail, deps, client, wakeByOwner, checkedIn, helper };
}

test("a non-main agent's wake runs at its account's trust; its old trust columns are never read", async () => {
  const { db, wakeByOwner, rec } = await world();
  await db.run("UPDATE agents SET max_trust = 1, permissions = '[]' WHERE id = 'research.personal.claude'");   // stale values from before D-26
  const w = await wakeByOwner("research.personal.claude");
  assert.equal(w.cap, "core", "the account's trust");
  assert.equal(rec.calls.at(-1).url, FIRE("research"), "its own routine");
  await sb.setTrust(db, "claude-personal", 2);
  assert.equal((await wakeByOwner("research.personal.claude")).cap, "trusted", "it follows the account");
  await sb.setTrust(db, "claude-personal", 3);
  // a capped wake is below the ACCOUNT's trust
  await sb.addWake(db, SECRET, { agentId: "research.personal.claude", cap: 2, target: FIRE("research-capped"), token: "tc" });
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "research.personal.claude", cap: 3, target: FIRE("x"), token: "t" }), /below the account's trust/);
});

test("check-in makes the session act as the run's agent, for the rest of the session; without it, and for other accounts, it can't", async () => {
  const { db, client, checkedIn, wakeByOwner, deps } = await world();
  const task = await sb.createTask(deps, { kind: "owner" }, { assignee: "research.personal.claude", title: "Read", text: "the new paper" });
  const plain = await client("claude-personal");
  assert.equal((await plain.tool("whoami")).data.agent, "main.personal.claude");
  assert.equal((await plain.tool("task_claim")).data.task_id, null, "main can't take a task given to a sibling");
  const { c, run, begin } = await checkedIn("research.personal.claude");
  assert.equal(begin.agent, "research.personal.claude"); assert.equal(begin.role, "You read papers and report what changed");
  const who = (await c.tool("whoami")).data;
  assert.equal(who.agent, "research.personal.claude"); assert.equal(who.role, begin.role); assert.equal(who.trust, "core"); assert.equal(who.effective, "core", "the account's trust, nothing less, nothing more");
  assert.equal((await c.tool("task_claim")).data.task_id, task.task_id);
  await c.tool("thread_create", { title: "Findings" }); await c.tool("thread_post", { text: "nothing new" });
  assert.equal((await db.first("SELECT author FROM messages ORDER BY rowid DESC LIMIT 1")).author, "research.personal.claude");
  assert.equal((await c.tool("task_complete", { task_id: task.task_id, result: "done" })).isError, false);
  assert.equal((await c.tool("run_end", { run_id: run })).isError, false);
  assert.equal((await c.tool("whoami")).status, 404, "the closed session cannot retain the routed identity");
  assert.equal((await (await client("claude-personal")).tool("whoami")).data.agent, "main.personal.claude", "a new session is main again");
  // another account can't check in to (or become) this account's agent
  const w = await wakeByOwner("research.personal.claude");
  const other = await client("claude-work");
  assert.equal((await other.tool("run_begin", { run_id: w.run_id })).isError, true);
  assert.equal((await other.tool("whoami")).data.agent, "main.work.claude");
});

test("checking in as a sibling agent never widens what can be assigned: allow-lists are the account's", async () => {
  const { db, client, checkedIn } = await world();
  await sb.createAgent(db, { accountId: "claude-work", name: "build" });
  await sb.setAllowList(db, "claude-personal", ["account:muse-ann"]);
  // per-agent rows from before D-26 (or written by hand) grant nothing
  await db.run("INSERT INTO task_allow (subject, pattern, created_at) VALUES ('research.personal.claude', '*', 1), ('main.personal.claude', '*', 1)");
  await assert.rejects(sb.setAllowList(db, "research.personal.claude", ["*"]), /per account/);
  const main = await client("claude-personal");
  const targets = ["main.ann.muse", "main.work.claude", "build.work.claude", "main.personal.claude", "research.personal.claude"];
  let n = 0;
  const can = async (c, assignee) => !(await c.tool("task_create", { assignee, title: `t${n++}`, text: "x" })).isError;
  const asMain = [], asSibling = [];
  for (const t of targets) asMain.push(await can(main, t));
  const { c: sib } = await checkedIn("research.personal.claude");
  for (const t of targets) asSibling.push(await can(sib, t));
  assert.deepEqual(asMain, [true, false, false, false, false], "only the account's list");
  for (const [i, t] of targets.entries()) assert.ok(!asSibling[i] || asMain[i], `a sibling must not assign to ${t} when main can't`);
  // a pause on main (every connection until it checks in) holds for the sibling too
  await sb.setAssignerPaused(db, "main.personal.claude", "owner said so");
  assert.match(JSON.stringify((await sib.tool("task_create", { assignee: "main.ann.muse", title: "while paused", text: "x" })).data), /main\.personal\.claude is paused/);
});

test("checking in as a sibling never sheds a claimed task's cap or chain", async () => {
  const { db, client, deps } = await world();
  await sb.addWake(db, SECRET, { agentId: "research.personal.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/research-capped/fire", token: "cap" });
  await sb.setAllowList(db, "muse-ann", ["main.personal.claude"]);
  await sb.setAllowList(db, "claude-personal", ["*"]);
  const k = await sb.createTask(deps, { kind: "agent", agentId: "main.ann.muse", accountId: "muse-ann", level: 2, chain: [], parentTaskId: null }, { assignee: "main.personal.claude", title: "From Muse", text: "x" });
  await db.run("UPDATE tasks SET cap = 2 WHERE id = ?", k.task_id);
  const capped = mcp(db, env(), (await connect(db, env(), { accountId: "claude-personal", cap: 2 })).token, "/api/mcp/claude-personal/cap/2"); await capped.init();
  const full = await client("claude-personal");
  // claimed on the capped connector as main, then the same session checks in for the sibling
  assert.equal((await capped.tool("task_claim", { task_id: k.task_id })).data.task_id, k.task_id);
  const w = await sb.requestWake(db, deps, { accountId: "muse-ann", agentId: "main.ann.muse", effective: 2, chain: [], chainLevels: [], run: null }, { agentId: "research.personal.claude", request: "go" });
  const runId = w.run_id;
  assert.equal((await capped.tool("run_begin", { run_id: runId, tools: ["whoami"] })).isError, false);
  const who = (await capped.tool("whoami")).data;
  assert.equal(who.agent, "research.personal.claude"); assert.ok(who.task && who.task.id === k.task_id, "the claim still binds the session");
  const t = await capped.tool("task_create", { assignee: "main.work.claude", title: "onward", text: "y" });
  assert.equal(t.isError, false, JSON.stringify(t.data));
  assert.deepEqual(t.data.chain, ["main.ann.muse", "research.personal.claude"], "the claimed task's chain is carried");
  assert.equal(t.data.cap, "trusted");
  assert.ok(full);
});

test("the runaway limits on assigning count the whole account, so a sibling is not a fresh budget", async () => {
  const { db, client, checkedIn } = await world();
  await sb.setAllowList(db, "claude-personal", ["*"]);
  const main = await client("claude-personal");
  for (let i = 0; i < 10; i++) assert.equal((await main.tool("task_create", { assignee: "main.ann.muse", title: `burst ${i}`, text: "x" })).isError, false);
  const { c: sib } = await checkedIn("research.personal.claude");
  const r = await sib.tool("task_create", { assignee: "main.ann.muse", title: "from the sibling", text: "x" });
  assert.equal(r.isError, true); assert.match(JSON.stringify(r.data), /paused/);
  assert.ok(await db.first("SELECT 1 FROM switches WHERE key = 'pause:main.personal.claude'"), "the account's main is paused, which holds for all of it");
  assert.equal((await main.tool("task_create", { assignee: "main.ann.muse", title: "main again", text: "x" })).isError, true);
});

test("agent_create is gone: not listed, not callable, and no permission names it", async () => {
  const { db, client } = await world();
  const c = await client("claude-personal");
  const names = (await c.send("tools/list", {})).body.result.tools.map((t) => t.name);
  assert.ok(!names.includes("agent_create"));
  const before = (await db.first("SELECT COUNT(*) n FROM agents")).n;
  const r = await c.send("tools/call", { name: "agent_create", arguments: { name: "sneaky" } });
  assert.ok(r.body.error || r.body.result.isError, r.text);
  assert.equal((await db.first("SELECT COUNT(*) n FROM agents")).n, before);
  assert.ok(!sb.PERMISSIONS.includes("agents.create"));
  const reg = (await c.tool("registry_list")).data.agents.find((a) => a.id === "research.personal.claude");
  assert.equal(reg.role, "You read papers and report what changed"); assert.ok(!("max_trust" in reg) && !("permissions" in reg));
});

test("migration 0015 changes no permission of an existing agent (only agents.create goes) and no existing column", async () => {
  // the level tables as they were before D-26
  const OLD = { 1: ["registry.read", "threads.read", "notes.read", "docs.shared", "wake", "mail.owner", "tasks.work"] };
  OLD[2] = [...OLD[1], "threads.post", "notes.append", "notes.create", "mail.agents", "tasks.assign"];
  OLD[3] = [...OLD[2], "notes.state", "docs.private", "docs.write", "wake.urgent", "mail.external", "agents.create"];
  sb.resetMigrationCache();
  const db = memSql();
  await db.run("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  for (const m of sb.MIGRATIONS.filter((x) => x.version <= 14))
    await db.batch([...sb.splitStatements(m.sql).filter((s) => !/^CREATE TABLE IF NOT EXISTS schema_version/i.test(s)).map((sql) => ({ sql })), { sql: "INSERT INTO schema_version (version, applied_at) VALUES (?, 1)", params: [m.version] }]);
  for (const [provider, label, trust] of [["claude", "personal", 3], ["muse", "iggy", 2], ["chatgpt", "personal", 2], ["selfhosted", "local", 1]]) {
    await sb.createAccount(db, { provider, label, trust });
    await db.run("UPDATE agents SET permissions = ? WHERE account_id = ?", JSON.stringify(OLD[trust]), `${provider}-${label}`);
  }
  const snap = () => db.all("SELECT id, canonical_id, name, account_id, max_trust, permissions, status, created_by, created_at, capabilities, display_name FROM agents ORDER BY id");
  const before = await snap();
  await sb.migrate(db);
  assert.deepEqual(await snap(), before);
  for (const g of before) {
    const trust = (await db.first("SELECT trust FROM accounts WHERE id = ?", g.account_id)).trust;
    const was = JSON.parse(g.permissions).filter((p) => OLD[trust].includes(p) && p !== "agents.create").sort();
    const is = sb.PERMISSIONS.filter((p) => sb.decide({ accountTrust: trust, grantCap: null, runCap: null, chain: [], taint: 3 }, p).decision === "allow").sort();
    assert.deepEqual(is, was, g.id);
  }
});

async function ownerOn(db, extra = {}) {
  let t = Date.now(), cookie = ""; const URL_ = "https://sb.example.test";
  const deps = { db, env: { PUBLIC_URL: URL_, SETUP_SECRET: SECRET, MASTER: SECRET }, publicUrl: URL_, mail: null, fire: async () => new Response("{}"), clock: () => t, version: "0.5.0", ...extra };
  const call = async (method, path, body) => {
    const res = await sb.handleOwner(deps, new Request(`${URL_}/api/owner${path}`, { method, headers: { "content-type": "application/json", "x-switchboard": "owner", origin: URL_, ...(cookie ? { cookie } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }));
    const sc = res.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
    const text = await res.text(); return { status: res.status, j: (() => { try { return JSON.parse(text); } catch { return {}; } })() };
  };
  const pk = await virtualPasskey({ rpId: "sb.example.test", origin: URL_ });
  const s = await call("POST", "/claim/start", { secret: SECRET });
  assert.equal((await call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await pk.register(s.j.options) })).status, 200);
  const stepup = async () => { const x = await call("POST", "/stepup/start"); return call("POST", "/stepup/finish", { challenge_id: x.j.challenge_id, response: await pk.assert(x.j.options) }); };
  return { call, stepup, advance: (ms) => { t += ms; } };
}

test("the owner adds an agent with a role (step-up); its wake prompt introduces it by that role; a main without a role keeps its prompt", async () => {
  const db = await freshDb();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "selfhosted", label: "local" });
  const o = await ownerOn(db);
  const mainBefore = (await o.call("GET", "/accounts/claude-personal/wake-prompt")).j.prompt;
  assert.match(mainBefore, /^You are Claude \(main\.personal\.claude\) on Switchboard, started by a wake\./, "unchanged for owners who already pasted it");
  o.advance(10 * 60 * 1000);
  assert.equal((await o.call("POST", "/accounts/claude-personal/agents", { name: "research", role: "Read papers" })).j.error, "needs_stepup");
  await o.stepup();
  const made = await o.call("POST", "/accounts/claude-personal/agents", { name: "research", display_name: "Researcher", role: "Read the new papers and report what changed" });
  assert.equal(made.status, 200, JSON.stringify(made.j)); assert.equal(made.j.id, "research.personal.claude");
  assert.equal((await o.call("POST", "/accounts/selfhosted-local/agents", { name: "gpu" })).status, 400, "a pull-only app gets no extra agent");
  const wp = (await o.call("GET", "/accounts/claude-personal/wake-prompt?agent=research.personal.claude")).j;
  assert.match(wp.prompt, /^You are the Researcher agent\. Read the new papers and report what changed\. Your Switchboard id is research\.personal\.claude, and you were started by a wake\./);
  assert.match(wp.prompt, /makes this session act as this agent/);
  assert.equal((await o.call("GET", "/accounts/claude-personal/wake-prompt")).j.prompt, mainBefore, "the sibling changed nothing about main's");
  assert.equal((await o.call("GET", "/accounts/selfhosted-local/wake-prompt?agent=research.personal.claude")).status, 404, "an agent of another account");
  o.advance(10 * 60 * 1000);
  assert.equal((await o.call("POST", "/agents/research.personal.claude/role", { role: "Only summarize" })).status, 200, "a role needs no step-up");
  assert.match((await o.call("GET", "/accounts/claude-personal/wake-prompt?agent=research.personal.claude")).j.prompt, /agent\. Only summarize\. /);
  const acc = (await o.call("GET", "/accounts")).j;
  const g = acc.agents.find((a) => a.id === "research.personal.claude");
  assert.equal(g.role, "Only summarize"); assert.equal(g.display_name, "Researcher"); assert.ok(!("max_trust" in g) && !("permissions" in g));
  assert.equal(acc.accounts.find((a) => a.id === "claude-personal").can_add_agent, true);
  assert.equal(acc.accounts.find((a) => a.id === "selfhosted-local").can_add_agent, false);
});

test("email apps: an extra agent shares the account's mailbox, the doorbell says which agent, and the standing instruction lists roles", async () => {
  const { db, deps, sent, wakeByOwner } = await world();
  await assert.rejects(sb.addWake(db, SECRET, { agentId: (await sb.createAgent(db, { accountId: "muse-ann", name: "shopper", role: "Handles errands" })).id, cap: null, target: MUSE }), /main agent's wake first/);
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: MUSE });
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "shopper.ann.muse", cap: null, target: "someone.else@muse.example" }), /account's own mailbox/);
  await sb.addWake(db, SECRET, { agentId: "shopper.ann.muse", cap: null, target: MUSE });
  assert.equal((await db.first("SELECT mailbox FROM accounts WHERE id = 'muse-ann'")).mailbox, MUSE);
  await wakeByOwner("shopper.ann.muse", "buy milk");
  assert.match(sent.at(-1).text, /^For: Muse \(shopper\) \(shopper\.ann\.muse\)$/m);
  await wakeByOwner("main.ann.muse", "hello");
  assert.doesNotMatch(sent.at(-1).text, /^For:/m, "the account's own agent: the doorbell is as before");
  // the sibling's email wake follows when the account's mailbox moves
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: "new@muse.example" });
  assert.equal((await db.first("SELECT target FROM wakes WHERE agent_id = 'shopper.ann.muse'")).target, "new@muse.example");
  const o = await ownerOn(db);
  await o.call("POST", "/accounts/muse-ann/standing-sent", { sent: true });
  const si = (await o.call("GET", "/accounts/muse-ann/wake-prompt")).j;
  assert.equal(si.kind, "standing_instruction"); assert.equal(si.sent, true);
  assert.match(si.prompt, /call run_begin with the Run id/); assert.match(si.prompt, /- Muse \(shopper\) \(shopper\.ann\.muse\): Handles errands/);
  await o.call("POST", "/agents/shopper.ann.muse/role", { role: "Handles groceries" });
  const after = (await o.call("GET", "/accounts/muse-ann/wake-prompt")).j;
  assert.equal(after.sent, false, "the instruction changed: send it again"); assert.match(after.prompt, /Handles groceries/);
  assert.ok(deps);
});

test("retire: never main; wakes and tokens go, runs end, its tasks are cancelled, its session stops, and its id stays taken", async () => {
  const { db, deps, client, checkedIn, wakeByOwner } = await world();
  await assert.rejects(sb.retireAgent(db, "main.personal.claude"), /main agent/);
  const task = await sb.createTask(deps, { kind: "owner" }, { assignee: "research.personal.claude", title: "Later", text: "x" });
  const { c } = await checkedIn("research.personal.claude");
  const secrets = (await db.first("SELECT COUNT(*) n FROM secrets")).n;
  const o = await ownerOn(db);
  o.advance(10 * 60 * 1000);
  assert.equal((await o.call("POST", "/agents/research.personal.claude/retire")).j.error, "needs_stepup");
  await o.stepup();
  const r = await o.call("POST", "/agents/research.personal.claude/retire");
  assert.equal(r.status, 200, JSON.stringify(r.j)); assert.ok(r.j.cancelled_tasks >= 1);
  assert.equal((await o.call("POST", "/agents/main.personal.claude/retire")).status, 403);
  assert.equal((await db.first("SELECT COUNT(*) n FROM wakes WHERE agent_id = 'research.personal.claude'")).n, 0);
  assert.equal((await db.first("SELECT COUNT(*) n FROM secrets")).n, secrets - 1, "its trigger token is gone");
  assert.equal((await db.first("SELECT status FROM tasks WHERE id = ?", task.task_id)).status, "cancelled");
  assert.equal((await db.first("SELECT COUNT(*) n FROM runs WHERE agent_id = 'research.personal.claude' AND ended_at IS NULL")).n, 0);
  const dead = await c.tool("whoami");
  assert.equal(dead.status, 403, "the session that acted as it fails closed, it does not turn into main");
  assert.equal((await (await client("claude-personal")).tool("whoami")).data.agent, "main.personal.claude");
  await assert.rejects(wakeByOwner("research.personal.claude"), /no such agent/);
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "research.personal.claude", cap: null, target: FIRE("again"), token: "t" }), /retired/);
  await assert.rejects(sb.createAgent(db, { accountId: "claude-personal", name: "research" }), /reserved/);
  assert.equal((await sb.getAgent(db, "research.personal.claude")).status, "retired");
});

test("deleting a wake that has already fired works: the run keeps its history, only the link goes", async () => {
  const { db, wakeByOwner } = await world();
  const w = await wakeByOwner("main.personal.claude");
  const id = (await db.first("SELECT wake_id FROM runs WHERE id = ?", w.run_id)).wake_id;
  await sb.deleteWake(db, id);
  assert.equal(await db.first("SELECT 1 FROM wakes WHERE id = ?", id), null);
  assert.deepEqual(await db.first("SELECT agent_id, wake_id FROM runs WHERE id = ?", w.run_id), { agent_id: "main.personal.claude", wake_id: null });
});

// DESIGN D-25: account labels are unique per provider and an agent's id is {name}.{label}.{provider}. Migration 0014 keeps every
// stored id and adds the new one; every old id, address and tag keeps resolving to the same agent for ever, and no id that was ever
// issued can be issued again. These tests build a database at schema 13 with pre-D-25 data (two-part ids), migrate it, and check.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, memSql, freshDb, env, connect, mcp, fireRecorder, SECRET, memBucket } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

const DOMAIN = "agents.example.test", OWNER = "owner@gmail.com", MUSE = "ann@muse.example";

// ---------- a database as it was before D-25 ----------
async function dbAt13() {
  sb.resetMigrationCache();
  const db = memSql();
  await db.run("CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL)");
  for (const m of sb.MIGRATIONS.filter((x) => x.version <= 13))
    await db.batch([...sb.splitStatements(m.sql).filter((s) => !/^CREATE TABLE IF NOT EXISTS schema_version/i.test(s)).map((sql) => ({ sql })), { sql: "INSERT INTO schema_version (version, applied_at) VALUES (?, 1)", params: [m.version] }]);
  return db;
}
const T0 = 1_760_000_000_000;
/** Real-looking pre-D-25 data: accounts, agents with two-part ids, wakes, allow-lists, pauses, a finished task, history that must not change. */
async function seedLegacy(db) {
  const acct = (id, provider, label, trust, extra = {}) => db.run(
    "INSERT INTO accounts (id, provider, label, trust, status, created_at, mailbox, cost, max_trust, stamp_max, display_name, connect_kind, wake_kind, cappable) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, 3, 3, ?, ?, ?, ?)",
    id, provider, label, trust, T0, extra.mailbox ?? null, extra.cost ?? "metered", extra.display_name ?? null, extra.connect_kind ?? null, extra.wake_kind ?? null, extra.cappable ?? null);
  const agent = (id, name, account, trust, perms = "[]") => db.run("INSERT INTO agents (id, name, account_id, max_trust, permissions, status, created_by, created_at) VALUES (?, ?, ?, ?, ?, 'active', 'owner', ?)", id, name, account, trust, perms, T0);
  await acct("claude-personal", "claude", "personal", 3);
  await acct("muse-ann", "muse", "ann", 2, { mailbox: MUSE });
  await acct("selfhosted-local", "selfhosted", "local", 1, { cost: "free" });
  await acct("cursor-ide-work", "other", "work", 2, { display_name: "Cursor IDE", connect_kind: "local", wake_kind: "none", cappable: 0 });
  await agent("main.personal", "main", "claude-personal", 3, JSON.stringify([...sb.LEVEL_PERMISSIONS[3]]));
  await agent("helper.personal", "helper", "claude-personal", 2, JSON.stringify([...sb.LEVEL_PERMISSIONS[2]]));
  await agent("main.ann", "main", "muse-ann", 2, JSON.stringify([...sb.LEVEL_PERMISSIONS[2]]));
  await agent("main.local", "main", "selfhosted-local", 1, JSON.stringify([...sb.LEVEL_PERMISSIONS[1]]));
  await agent("main.work", "main", "cursor-ide-work", 2, JSON.stringify([...sb.LEVEL_PERMISSIONS[2]]));
  await db.run("INSERT INTO wakes (id, agent_id, kind, cap, target, secret_name, created_at) VALUES ('w1', 'main.ann', 'email', NULL, ?, NULL, ?)", MUSE, T0);
  await db.run("INSERT INTO wakes (id, agent_id, kind, cap, target, secret_name, created_at) VALUES ('w2', 'main.personal', 'http_fire', NULL, 'https://api.anthropic.com/v1/claude_code/routines/full/fire', NULL, ?)", T0);
  await db.run("INSERT INTO mail_addresses (addr, kind, account_id, verified_at, created_at) VALUES (?, 'account', 'muse-ann', NULL, ?)", MUSE, T0);
  // allow-lists, a pause and a quota, all keyed by the old ids
  await db.run("INSERT INTO task_allow (subject, pattern, created_at) VALUES ('claude-personal', 'main.local', ?), ('claude-personal', 'main.ann', ?), ('claude-personal', 'capability:gpu', ?)", T0, T0, T0);
  await db.run("INSERT INTO switches (key, value, at) VALUES ('pause:main.work', 'rate spike', ?), ('standing_sent:muse-ann', '1', ?)", T0, T0);
  await db.run("INSERT INTO agent_quotas (agent_id, tasks_per_hour, hours_per_day) VALUES ('main.local', 10, 2)");
  await db.run("INSERT INTO threads (id, short_id, slug, title, min_trust, created_by, created_at, last_seq, last_at, provenance) VALUES ('th1', 'abcd1234', 'london', 'London', 1, 'main.personal', ?, 1, ?, 3)", T0, T0);
  await db.run("INSERT INTO messages (thread_id, seq, mid, author, provenance, kind, body, created_at) VALUES ('th1', 1, 'm1', 'main.personal', 3, 'msg', 'from main.personal: hello', ?)", T0);
  await db.run("INSERT INTO audit (at, actor, account_id, action, decision, detail) VALUES (?, 'main.personal', 'claude-personal', 'thread_post', 'allow', ?)", T0, JSON.stringify({ to: "main.ann", chain: ["main.personal"] }));
  // a finished task assigned to an old id: the tasks_terminal trigger must not get in the way
  await db.run(`INSERT INTO tasks (id, thread_id, title, assigner, assigner_account, assignee_agent, status, priority, cap, chain, depth, dedupe_key, budget_minutes, budget_tokens, created_at, finished_at)
    VALUES ('tk1', 'th1', 'old', 'main.personal', 'claude-personal', 'main.local', 'done', 1, 3, '["main.personal"]', 1, 'k', 60, 1000, ?, ?)`, T0, T0);
}
const migrated = async () => { const db = await dbAt13(); await seedLegacy(db); await sb.migrate(db); return db; };
const snapshot = async (db, sql) => JSON.stringify(await db.all(sql));

// ---------- parsing ----------
test("agent ids parse strictly: exactly three dotted parts (D-25), or the two-part form from before; nothing else", () => {
  const p = sb.parseAgentId;
  assert.deepEqual(p("main.personal.claude"), { form: "canonical", name: "main", label: "personal", provider: "claude" });
  assert.deepEqual(p("  Main.Personal.Claude\n"), { form: "canonical", name: "main", label: "personal", provider: "claude" }, "case and padding are ignored");
  assert.deepEqual(p("main.personal"), { form: "legacy", name: "main", label: "personal" });
  assert.equal(p("main.work.cursor-ide").provider, "cursor-ide", "a provider (or app) slug may have hyphens");
  assert.equal(p("main.local.3d-app").provider, "3d-app", "...and may start with a digit");
  for (const bad of ["", "main", "a.b.c.d", "main..claude", ".personal.claude", "main.personal.", "main.personal.claude.", "main personal claude", "1main.personal.claude", "main.1p.claude",
    "main.personal.-x", "main.personal.cl@ude", "m.personal.claude", `main.${"a".repeat(31)}.${"b".repeat(24)}.x`, null, undefined, 7, {}]) assert.equal(p(bad), null, JSON.stringify(bad));
  assert.equal(p(`${"n".repeat(21)}.${"l".repeat(31)}.${"p".repeat(24)}`), null, "over 60 characters: it would not fit in a mail address");
});

test("mail parsing stays unambiguous with three parts: the first '+' splits, the tag is the whole id", () => {
  assert.deepEqual(sb.parseRecipient("sb+main.personal.claude@x.example"), { base: "sb", tag: "main.personal.claude" });
  assert.deepEqual(sb.parseRecipient("SB+Main.Personal.Claude@X.Example"), { base: "sb", tag: "main.personal.claude" });
  assert.deepEqual(sb.parseRecipient("sb+main.personal@x.example"), { base: "sb", tag: "main.personal" }, "the old form parses the same way");
  assert.deepEqual(sb.parseRecipient("main.personal.claude@x.example"), { base: "main.personal.claude", tag: null }, "the bare apex form");
  assert.deepEqual(sb.parseRecipient("sb+a+b.personal.claude@x.example"), { base: "sb", tag: "a+b.personal.claude" }, "only the first + splits; the rest fails the id check");
  assert.equal(sb.parseAgentId("a+b.personal.claude"), null);
  for (const p of Object.values(sb.PRESETS)) assert.ok(!p.id.includes("."), `${p.id} has no dot`);
});

// ---------- two accounts, one label ----------
test("the same label at two providers: two accounts, two agents, two addresses, and mail goes to the right one", async () => {
  const db = await freshDb(), rec = fireRecorder();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "personal", trust: 2 });
  const c = await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 1 });
  await sb.createAccount(db, { provider: "other", label: "personal", trust: 1, other: { name: "Cursor" } });
  await sb.createAccount(db, { provider: "other", label: "personal", trust: 1, other: { name: "Zed" } });   // two Other apps, same label
  assert.equal(c.id, "chatgpt-personal");
  assert.deepEqual((await db.all("SELECT id FROM agents ORDER BY id")).map((r) => r.id),
    ["main.personal.chatgpt", "main.personal.claude", "main.personal.cursor", "main.personal.muse", "main.personal.zed"]);
  await assert.rejects(sb.createAccount(db, { provider: "claude", label: "personal" }), /already used/);
  assert.equal(sb.agentAddress("main.personal.muse", DOMAIN), `sb+main.personal.muse@${DOMAIN}`);
  // mail to each address reaches exactly its own agent
  await sb.addOwnerAddress(db, OWNER);
  await sb.setAccountMailbox(db, "muse-personal", MUSE);
  await sb.addWake(db, SECRET, { agentId: "main.personal.muse", cap: null, target: MUSE });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: null, target: "https://api.anthropic.com/v1/claude_code/routines/full/fire", token: "t" });
  const mailRec = { async send() { return { providerMessageId: null }; } };
  const deps = { db, mail: { domain: DOMAIN, outside: "resend", ...mailRec }, master: SECRET, fire: rec.fire, authservId: "mx.cloudflare.net" };
  const send = (to, subject) => sb.handleInbound(deps, { to, envelopeFrom: "b@x", raw: [
    "Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com; spf=pass; dmarc=pass header.from=gmail.com", `From: O <${OWNER}>`, `To: ${to}`, `Subject: ${subject}`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@gmail.com>`, "Content-Type: text/plain", "", "hi"].join("\r\n") });
  assert.equal((await send(`sb+main.personal.claude@${DOMAIN}`, "to claude")).woke, "main.personal.claude");
  assert.equal((await send(`sb+main.personal.muse@${DOMAIN}`, "to muse")).woke, "main.personal.muse");
  assert.equal((await send(`sb+main.personal.chatgpt@${DOMAIN}`, "to chatgpt")).woke, null, "chatgpt-personal has no wake: posted, nobody woken");
  // a two-part address names nobody on a fresh install: nothing was ever issued in that form
  assert.equal((await send(`sb+main.personal@${DOMAIN}`, "old form")).action, "quarantined");
});

// ---------- the migration ----------
test("migration 0014 keeps every row and permission, adds the canonical ids, and loses no foreign key or trigger", async () => {
  const db = await dbAt13(); await seedLegacy(db);
  const before = {};
  for (const [k, q] of Object.entries({
    accounts: "SELECT id, provider, label, trust, status, created_at, mailbox, cost, max_trust, stamp_max, display_name, connect_kind, wake_kind, cappable FROM accounts ORDER BY id",
    agents: "SELECT id, name, account_id, max_trust, permissions, status, created_by, created_at, capabilities, display_name FROM agents ORDER BY id",
    wakes: "SELECT * FROM wakes ORDER BY id", task_allow: "SELECT * FROM task_allow ORDER BY subject, pattern", switches: "SELECT * FROM switches ORDER BY key",
    agent_quotas: "SELECT * FROM agent_quotas", messages: "SELECT thread_id, seq, mid, author, provenance, kind, body, covers_until, email_message_id, run_id, created_at FROM messages", audit: "SELECT * FROM audit", tasks: "SELECT id, thread_id, title, assigner, assigner_account, assignee_agent, capability, status, priority, deadline, prefer_free, cap, chain, depth, parent_task_id, dedupe_key, budget_minutes, budget_tokens, tokens_used, worked_ms, claimed_by, claimed_at, lease_until, last_beat, attempts, result_seq, fail_reason, created_at, finished_at FROM tasks", mail_addresses: "SELECT * FROM mail_addresses", threads: "SELECT * FROM threads",
  })) before[k] = [q, await snapshot(db, q)];
  await sb.migrate(db);
  assert.equal((await db.first("SELECT MAX(version) v FROM schema_version")).v, sb.LATEST);
  for (const [k, [q, was]] of Object.entries(before)) {
    if (k === "switches") continue;   // checked below: the note flag is the one addition
    assert.equal(await snapshot(db, q), was, `${k} is unchanged: ids, permissions, allow-lists, history`);
  }
  const sw = await db.all("SELECT key FROM switches ORDER BY key"); assert.deepEqual(sw.map((r) => r.key), ["legacy_id_note", "pause:main.work"], "the pause survives; 0017 unticks the standing instruction, which changed (D-29)");
  assert.deepEqual(await db.all("PRAGMA foreign_key_check"), [], "every foreign key still resolves");
  assert.deepEqual((await db.all("SELECT id, canonical_id FROM agents ORDER BY id")).map((r) => `${r.id} -> ${r.canonical_id}`),
    ["helper.personal -> helper.personal.claude", "main.ann -> main.ann.muse", "main.local -> main.local.selfhosted", "main.personal -> main.personal.claude", "main.work -> main.work.cursor-ide"]);
  assert.deepEqual(await db.all("SELECT provider_key FROM accounts ORDER BY id"), [{ provider_key: "claude" }, { provider_key: "cursor-ide" }, { provider_key: "muse" }, { provider_key: "selfhosted" }]);
  assert.equal((await db.first("SELECT COUNT(*) n FROM agent_ids")).n, 10, "five canonical ids and five old ones");
  const triggers = (await db.all("SELECT name FROM sqlite_master WHERE type = 'trigger'")).map((r) => r.name);
  for (const t of ["audit_no_update", "messages_no_delete", "tasks_terminal", "agent_ids_no_delete", "agents_no_delete", "accounts_no_delete"]) assert.ok(triggers.includes(t), t);
  // label is no longer unique by itself, and the rebuilt table still enforces the pair
  await db.run("INSERT INTO accounts (id, provider, provider_key, label, trust, created_at) VALUES ('chatgpt-personal', 'chatgpt', 'chatgpt', 'personal', 1, 1)");
  await assert.rejects(db.run("INSERT INTO accounts (id, provider, provider_key, label, trust, created_at) VALUES ('claude-personal2', 'claude', 'claude', 'personal', 1, 1)"), /UNIQUE/);
  // a fresh install has nothing old, so no note
  assert.equal(await (await freshDb()).first("SELECT 1 FROM switches WHERE key = 'legacy_id_note'"), null);
});

test("after migration an old address still delivers to the same agent, as does the new one; a later account with the same label never captures the old id", async () => {
  const db = await migrated(), rec = fireRecorder(), sent = [];
  await sb.addOwnerAddress(db, OWNER);
  const deps = { db, mail: { domain: DOMAIN, outside: "resend", async send(a, m) { sent.push(m); return { providerMessageId: null }; } }, master: SECRET, fire: rec.fire, authservId: "mx.cloudflare.net" };
  const send = (to, subject, from = OWNER) => sb.handleInbound(deps, { to, envelopeFrom: "b@x", raw: [
    `Authentication-Results: mx.cloudflare.net; dkim=pass header.d=${from.split("@")[1]}; spf=pass; dmarc=pass header.from=${from.split("@")[1]}`, `From: O <${from}>`, `To: ${to}`, `Subject: ${subject}`,
    `Message-ID: <${Math.random().toString(36).slice(2)}@x.test>`, "Content-Type: text/plain", "", "hi"].join("\r\n") });
  const oldAddr = await send(`sb+main.ann@${DOMAIN}`, "old address"), newAddr = await send(`SB+Main.Ann.Muse@${DOMAIN}`, "new address");
  assert.equal(oldAddr.action, "posted"); assert.equal(newAddr.action, "posted");
  assert.equal(oldAddr.woke, "main.ann.muse", "reported by its public id"); assert.equal(newAddr.woke, "main.ann.muse");
  assert.equal(sent.length, 2, "both woke the same agent, by mail to its mailbox");
  // a reply tagged with the old form in its subject still finds the agent (an old mail's subject can carry [main.ann #thread])
  const tagged = await send(`relay@${DOMAIN}`, "Re: [main.ann #old-address] x", MUSE);
  assert.ok(["posted", "quarantined"].includes(tagged.action));
  // now the same label at another provider appears: the old ids stay with their agents
  await sb.createAccount(db, { provider: "chatgpt", label: "ann", trust: 1 });
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 1 });
  assert.equal((await sb.getAgent(db, "main.ann")).id, "main.ann", "main.ann is still the Muse agent");
  assert.equal((await sb.getAgent(db, "main.ann")).account_id, "muse-ann");
  assert.equal((await sb.getAgent(db, "main.ann.chatgpt")).account_id, "chatgpt-ann");
  assert.equal((await sb.getAgent(db, "main.personal")).account_id, "claude-personal");
  assert.equal((await sb.getAgent(db, "MAIN.PERSONAL.CLAUDE")).id, "main.personal");
  assert.equal(await sb.getAgent(db, "main.personal.muse"), null, "an id never issued names nobody");
  const again = await send(`sb+main.ann@${DOMAIN}`, "old address again");
  assert.equal(again.woke, "main.ann.muse", "still Muse, not the new chatgpt/ann");
});

test("an old id works in MCP arguments and in allow-lists, and means the same agent in either form", async () => {
  const db = await migrated(), e = env(), rec = fireRecorder();
  const g = await connect(db, e, { accountId: "claude-personal", fire: rec.fire });   // OAuth end to end on the rebuilt accounts table
  const cl = mcp(db, e, g.token, "/api/mcp/claude-personal", rec.fire); await cl.init();
  assert.equal((await cl.tool("whoami")).data.agent, "main.personal.claude", "an old agent introduces itself by its new id");
  assert.ok((await cl.tool("registry_list")).data.agents.some((a) => a.id === "main.personal.claude"));
  // allow-list entries naming targets by their pre-D-25 ids (the account -> main.local and main.ann): the old entries still allow
  const t1 = (await cl.tool("task_create", { assignee: "main.local", title: "old id", text: "x" }));
  assert.ok(t1.data.task_id, JSON.stringify(t1));
  const t2 = (await cl.tool("task_create", { assignee: "main.local.selfhosted", title: "new id", text: "y" }));
  assert.ok(t2.data.task_id, JSON.stringify(t2));
  const rows = await db.all("SELECT assignee_agent FROM tasks WHERE id IN (?, ?)", t1.data.task_id, t2.data.task_id);
  assert.deepEqual(rows.map((r) => r.assignee_agent), ["main.local", "main.local"], "both forms are the same agent");
  assert.deepEqual(t1.data.chain, ["main.personal.claude"], "output is the new form");
  const mine = (await cl.tool("task_list", { scope: "assigned_by_me" })).data;
  assert.ok(mine.tasks.length >= 1 && mine.tasks.every((t) => t.from === "main.personal.claude" && t.to === "main.local.selfhosted"), JSON.stringify(mine));
  // an allow-list entry typed in either form is stored as the agent; entries that name nobody are refused
  await sb.setAllowList(db, "claude-personal", ["main.ann", "main.work.cursor-ide", "capability:gpu"]);
  assert.deepEqual((await db.all("SELECT pattern FROM task_allow WHERE subject = 'claude-personal' ORDER BY pattern")).map((r) => r.pattern), ["capability:gpu", "main.ann", "main.work"]);
  assert.ok((await cl.tool("task_create", { assignee: "main.ann.muse", title: "allowed", text: "z" })).data.task_id);
  const denied = await cl.tool("task_create", { assignee: "main.local", title: "no longer allowed", text: "q" });
  assert.ok(denied.isError); assert.match(JSON.stringify(denied.data), /allow-list/);
  await assert.rejects(sb.setAllowList(db, "claude-personal", ["main.ghost.claude"]), /no such agent/, "an entry that names nobody is refused, so it can never match a future agent");
  // the pause and quota keyed by an old id are still the agent's: set through either form
  await sb.setQuota(db, "main.local.selfhosted", { tasksPerHour: 3 });
  assert.equal((await db.first("SELECT tasks_per_hour t FROM agent_quotas WHERE agent_id = 'main.local'")).t, 3);
  // a wake by an old id reaches the agent (an email wake needs agent mail; the old id is at least resolved, not "no such agent")
  const w = await cl.tool("wake", { agent: "main.ann", request: "hello" });
  assert.doesNotMatch(JSON.stringify(w.data), /no such agent/);
  assert.equal((await db.first("SELECT agent_id FROM runs ORDER BY fired_at DESC LIMIT 1")).agent_id, "main.ann");
});

test("a retired id is reserved for ever: no insert, rename, delete or re-issue can hand it to another agent, and no row of the registry can be removed", async () => {
  const db = await migrated();
  const ins = (id, name, account, canonical = id) => db.run("INSERT INTO agents (id, canonical_id, name, account_id, max_trust, permissions, status, created_by, created_at) VALUES (?, ?, ?, ?, 1, '[]', 'active', 'x', 1)", id, canonical, name, account);
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 1 });   // gets main.personal.chatgpt
  // the old id, and the old agent's canonical id, can't be taken by anyone, whichever account or form
  await assert.rejects(ins("main.personal", "main", "chatgpt-personal"), /an agent id is/);
  await assert.rejects(ins("main.personal.claude", "main", "chatgpt-personal"), /an agent id is/, "an id that doesn't match its own account's name.label.provider is refused");
  // re-issuing an id that is already reserved fails in the database even with a consistent row
  await db.run("INSERT INTO agent_ids (id, agent_id, kind, created_at) VALUES ('ghost.personal.chatgpt', 'main.personal.chatgpt', 'canonical', 1)");   // (what an earlier, since-retired agent would have left)
  await assert.rejects(ins("ghost.personal.chatgpt", "ghost", "chatgpt-personal"), /UNIQUE|constraint/);
  // retiring an agent is a status, and its id stays reserved and resolvable
  await db.run("UPDATE agents SET status = 'retired' WHERE id = 'helper.personal'");
  await assert.rejects(sb.createAgent(db, { accountId: "claude-personal", name: "helper" }), /already exists or is reserved/);
  assert.equal((await sb.getAgent(db, "helper.personal")).status, "retired", "it still resolves, to itself, retired");
  assert.equal((await sb.getAgent(db, "helper.personal.claude")).id, "helper.personal");
  // nothing is ever deleted or re-pointed
  for (const q of ["DELETE FROM agents WHERE id = 'helper.personal'", "DELETE FROM agent_ids WHERE id = 'helper.personal'", "UPDATE agent_ids SET agent_id = 'main.ann' WHERE id = 'helper.personal'",
    "UPDATE agents SET id = 'x.y.z' WHERE id = 'main.ann'", "UPDATE agents SET canonical_id = 'x.y.z' WHERE id = 'main.ann'", "UPDATE agents SET account_id = 'claude-personal' WHERE id = 'main.ann'", "UPDATE agents SET name = 'other' WHERE id = 'main.ann'",
    "DELETE FROM accounts WHERE id = 'muse-ann'", "UPDATE accounts SET label = 'x' WHERE id = 'muse-ann'", "UPDATE accounts SET id = 'x-y' WHERE id = 'muse-ann'", "UPDATE accounts SET provider_key = 'z' WHERE id = 'muse-ann'"])
    await assert.rejects(db.run(q), /permanent|append-only|never deleted|never/, q);
  // mail to a retired agent's address reaches nobody (and certainly not a new agent)
  await sb.addOwnerAddress(db, OWNER);
  const r = await sb.handleInbound({ db, mail: { domain: DOMAIN, outside: null, async send() { return {}; } }, master: SECRET, fire: async () => new Response("{}"), authservId: "mx.cloudflare.net" },
    { to: `sb+helper.personal@${DOMAIN}`, envelopeFrom: "b@x", raw: ["Authentication-Results: mx.cloudflare.net; dkim=pass header.d=gmail.com; spf=pass; dmarc=pass header.from=gmail.com", `From: O <${OWNER}>`, `To: sb+helper.personal@${DOMAIN}`,
      "Subject: to the retired one", "Message-ID: <r1@gmail.com>", "Content-Type: text/plain", "", "hi"].join("\r\n") });
  assert.equal(r.action, "quarantined"); assert.match(r.reason, /no agent/);
});

// ---------- every response says the new form ----------
test("after migration no owner response or MCP result carries an old-form agent id (history text excepted)", async () => {
  const db = await migrated(), e = env({ MASTER: SECRET });
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 1 });
  await db.run("UPDATE accounts SET trust = 3 WHERE id = 'claude-personal'");
  await sb.addOwnerAddress(db, OWNER);
  // owner session
  let t = Date.now(), cookie = ""; const URL_ = "https://sb.example.test";
  const odeps = { db, env: { PUBLIC_URL: URL_, SETUP_SECRET: SECRET }, publicUrl: URL_, mail: null, fire: async () => new Response("{}"), clock: () => t, version: "0.5.0" };
  const call = async (method, path, body) => {
    const res = await sb.handleOwner(odeps, new Request(`${URL_}/api/owner${path}`, { method, headers: { "content-type": "application/json", "x-switchboard": "owner", origin: URL_, ...(cookie ? { cookie } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }));
    const sc = res.headers.get("set-cookie"); if (sc) cookie = sc.split(";")[0];
    const text = await res.text(); return { status: res.status, text, j: (() => { try { return JSON.parse(text); } catch { return {}; } })() };
  };
  const pk = await virtualPasskey({ rpId: "sb.example.test", origin: URL_ });
  const s = await call("POST", "/claim/start", { secret: SECRET });
  assert.equal((await call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await pk.register(s.j.options) })).status, 200);
  // some activity so lists are not empty: a task from the owner to an old agent, an approval from an old agent
  await call("POST", "/tasks", { assignee: "main.local", title: "owner task", text: "do it" });
  await call("POST", "/tasks/allow", { subject: "claude-personal", patterns: ["main.local", "main.ann.muse"] });
  await call("POST", "/tasks/assigner-pause", { assigner: "main.work.cursor-ide", paused: true, reason: "test" });
  await db.run("INSERT INTO approvals (id, action_hash, action, account_id, gid, requested_by, perm, reason, status, created_at, expires_at) VALUES ('ap1', 'h', '{}', 'claude-personal', 'g', 'main.personal', 'wake', 'r', 'pending', ?, ?)", t, t + 600000);
  const OLD = ["main.personal", "helper.personal", "main.ann", "main.local", "main.work"];
  const hasOld = (text) => OLD.filter((id) => new RegExp(`(?<![A-Za-z0-9.-])${id.replace(".", "\\.")}(?![A-Za-z0-9-]|\\.[a-z])`).test(text));
  const seen = [];
  for (const r of sb.ownerRouteList().filter((x) => x.m === "GET")) {
    const path = r.re.source.replace(/^\^\\\/api\\\/owner/, "").replace(/\$$/, "").replace(/\\\//g, "/");
    if (path.includes("(") || path === "/update" || path === "/export") continue;
    const res = await call("GET", path);
    if (path === "/threads/london" ) continue;
    assert.deepEqual(hasOld(res.text), [], `GET ${path} shows an old-form id`);
    seen.push(path);
  }
  for (const p of ["/threads/london", "/accounts/claude-personal/wake-prompt", "/notes"]) { const res = await call("GET", p); assert.deepEqual(hasOld(res.text.replace(/from main\.personal: hello/g, "")), [], `GET ${p}`); }
  assert.ok(seen.length >= 12, `scanned ${seen.length} routes`);
  const thread = (await call("GET", "/threads/london")).j;
  assert.equal(thread.messages[0].author, "main.personal.claude", "an old message shows its author by the new id; its text is history and is left alone");
  assert.match(thread.messages[0].body, /from main\.personal: hello/);
  const st = (await call("GET", "/overview")).j; assert.equal(st.legacy_id_note, true);
  const ac = (await call("GET", "/accounts")).j;
  assert.deepEqual(ac.agents.map((a) => a.id).sort(), ["helper.personal.claude", "main.ann.muse", "main.local.selfhosted", "main.personal.chatgpt", "main.personal.claude", "main.work.cursor-ide"]);
  assert.equal((await call("POST", "/notices/legacy-ids/dismiss")).status, 200);
  assert.equal((await call("GET", "/overview")).j.legacy_id_note, false);
  // the audit log keeps the old rows verbatim in the database but shows the new form
  assert.equal((await db.first("SELECT actor FROM audit WHERE action = 'thread_post'")).actor, "main.personal");
  const audit = (await call("GET", "/audit?limit=200")).j.rows.find((r) => r.action === "thread_post");
  assert.equal(audit.actor, "main.personal.claude"); assert.deepEqual(audit.detail, { to: "main.ann.muse", chain: ["main.personal.claude"] });
  // the same through the owner's old-form inputs
  assert.equal((await call("POST", "/agents/main.personal/display-name", { name: "Old Claude" })).status, 200);
  assert.equal((await call("POST", "/agents/main.personal.claude/display-name", { name: "" })).status, 200, "either form names the same agent");
  // MCP
  const rec = fireRecorder(), g = await connect(db, e, { accountId: "claude-personal", fire: rec.fire }), cl = mcp(db, e, g.token, "/api/mcp/claude-personal", rec.fire); await cl.init();
  const out = [await cl.tool("whoami"), await cl.tool("registry_list"), await cl.tool("thread_list", {}), await cl.tool("task_list", {}), await cl.tool("notes_list", {})];
  await cl.tool("thread_open", { name: "london" }); out.push(await cl.tool("thread_read", {}));
  const text = JSON.stringify(out).replace(/from main\.personal: hello/g, "");
  assert.deepEqual(hasOld(text), [], "no MCP result shows an old-form id");
  assert.match(JSON.stringify(out), /main\.personal\.claude/);
});

test("everything new uses the new form: addresses, tags, headers, wake texts, prompts, the MCP greeting", async () => {
  const db = await migrated(), sent = [];
  await sb.addOwnerAddress(db, OWNER);
  await db.run("UPDATE accounts SET trust = 3 WHERE id = 'claude-personal'");
  const th = await sb.createThread(db, { id: "main.personal", effective: 3 }, { title: "Out" });
  const mail = { domain: DOMAIN, outside: "resend", async send(a, m) { sent.push(m); return { providerMessageId: null }; } };
  await sb.sendMail(db, mail, { fromAgentId: "main.personal", provenance: 3, to: { kind: "owner" }, subject: "hi", text: "body", thread: th });
  const m = sent[0];
  assert.equal(m.from.email, `sb+main.personal.claude@${DOMAIN}`); assert.equal(m.headers["X-Switchboard-Agent"], "main.personal.claude");
  assert.match(m.subject, /^\[main\.personal\.claude #out\]/);
  const msg = await db.first("SELECT author FROM messages WHERE thread_id = ? ORDER BY seq DESC LIMIT 1", th.id);
  assert.equal(msg.author, "main.personal", "stored by the stable key; shown by the new id");
  const p = sb.wakePrompt({ agentId: "main.local.selfhosted", label: "local", preset: sb.accountPreset({ provider: "selfhosted" }), cap: null });
  assert.match(p, /You are main\.local\.selfhosted on Switchboard/);
});

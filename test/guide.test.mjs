// SETUP-REDESIGN.md B6: the setup guide (served at /setup/v1.md and as an MCP tool) and the Home setup checklist.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, memSql, env, connect, mcp } from "./helpers.mjs";

function d1() {
  const raw = memSql();
  const stmt = (sql, p = []) => ({ bind: (...q) => stmt(sql, q), all: async () => ({ results: await raw.all(sql, ...p) }), first: async () => raw.first(sql, ...p),
    run: async () => ({ meta: { changes: (await raw.run(sql, ...p)).changes } }), _s: { sql, p } });
  return { prepare: (sql) => stmt(sql), batch: async (ps) => (await raw.batch(ps.map((x) => ({ sql: x._s.sql, params: x._s.p })))).map((results) => ({ results })) };
}

test("GET /setup/v1.md: public markdown, the same text as docs/setup-guide.md, with the rules for the AI; /setup redirects", async () => {
  sb.resetMigrationCache();
  const e = { DB: d1(), PUBLIC_URL: "auto" };
  const r = await sb.worker.fetch(new Request("https://sb.example.test/setup/v1.md"), e, { waitUntil() {} });
  assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/markdown/);
  const text = await r.text();
  const { readFileSync } = await import("node:fs");
  assert.equal(text, readFileSync(new URL("../docs/setup-guide.md", import.meta.url), "utf8").replaceAll("{relay}", "relay@<your agent mail domain>"), "the served guide is the repo's file, with the relay address left generic");
  assert.doesNotMatch(text, /\{relay\}/);
  assert.match(text, /Never ask for a passkey, code, password, token or secret/);
  assert.doesNotMatch(text, /sb\.example\.test/, "no instance data in the guide");
  const red = await sb.worker.fetch(new Request("https://sb.example.test/setup"), e, { waitUntil() {} });
  assert.equal(red.status, 302); assert.equal(red.headers.get("location"), "/setup/v1.md");
});

test("the setup_guide tool: any level may read it, it taints nothing and writes no audit row", async () => {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  const g = await connect(db, e, { accountId: "chatgpt-main" });
  const m = mcp(db, e, g.token, "/api/mcp/chatgpt-main"); await m.init();
  const before = (await db.first("SELECT COUNT(*) AS n FROM audit")).n;
  const r = await m.tool("setup_guide", {});
  assert.equal(r.isError, false); assert.equal(r.data.version, "v1"); assert.match(r.data.guide, /# Switchboard setup guide/); assert.match(r.data.guide, /relay@<your agent mail domain>/, "no mail domain yet: generic");
  await sb.setSetting(db, "mail_domain", "agents.example.com");
  const r2 = await m.tool("setup_guide", {}); assert.match(r2.data.guide, /verify relay@agents\.example\.com once in Muse/); assert.doesNotMatch(r2.data.guide, /\{relay\}/);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM audit")).n, before);
});

test("the Home checklist tracks no-domain backup codes, account, connection and first post", async () => {
  const db = await freshDb(), e = env(), URL_ = "https://sb.example.test";
  const token = await sb.newSession(db, "full", Date.now(), true);
  const ov = async () => (await (await sb.handleOwner({ db, env: { PUBLIC_URL: URL_ }, publicUrl: URL_, mail: null, fire: async () => new Response("{}"), version: "x" },
    new Request(`${URL_}/api/owner/overview`, { headers: { cookie: `sb_owner=${token}` } }))).json()).setup;
  assert.deepEqual(await ov(), { recovery_email: false, backup_codes: false, account: false, connected: false, first_thread: false, wakes: false, mail: false, notify: null });
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  const c = await connect(db, e, { accountId: "claude-personal" });
  const m = mcp(db, e, c.token, "/api/mcp/claude-personal"); await m.init();
  await m.tool("thread_create", { title: "hello" }); await m.tool("thread_post", { text: "it works" });
  const backup = await sb.handleOwner({ db, env: { PUBLIC_URL: URL_ }, publicUrl: URL_, mail: null, fire: async () => new Response("{}"), version: "x" },
    new Request(`${URL_}/api/owner/backup-codes`, { method: "POST", headers: { cookie: `sb_owner=${token}`, origin: URL_, "content-type": "application/json", "x-switchboard": "owner" }, body: "{}" }));
  assert.equal(backup.status, 200);
  assert.deepEqual(await ov(), { recovery_email: false, backup_codes: true, account: true, connected: true, first_thread: true, wakes: false, mail: false, notify: null }, "no app wakes by email: the notifications step does not apply");
});

test("the D1-only Worker can bootstrap from cron and serve the unclaimed dashboard", async () => {
  sb.resetMigrationCache();
  const e = { DB: d1(), PUBLIC_URL: "auto", SETUP_SECRET: "local-fixture-secret-1234567890" };
  const scheduled = [];
  await sb.worker.scheduled({}, e, { waitUntil(promise) { scheduled.push(promise); } });
  await Promise.all(scheduled);
  const base = "https://sb.example.test";
  const home = await sb.worker.fetch(new Request(base), e, { waitUntil() {} });
  assert.equal(home.status, 200);
  const health = await sb.worker.fetch(new Request(base + "/api/health"), e, { waitUntil() {} });
  assert.equal((await health.json()).ok, true);
});

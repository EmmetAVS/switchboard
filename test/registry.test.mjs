import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb } from "./helpers.mjs";

test("accounts: per-account trust, a label is unique per provider, a main agent comes with each", async () => {
  const db = await freshDb();
  const a = await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  const b = await sb.createAccount(db, { provider: "claude", label: "school" });
  assert.equal(a.id, "claude-personal"); assert.equal(a.trust, 3); assert.equal(b.trust, 1, "new accounts start Limited");
  assert.equal((await sb.getAgent(db, "main.school.claude")).max_trust, 1);
  for (const label of ["relay", "x", "Bad Label", "a.b", "-lead"]) await assert.rejects(sb.createAccount(db, { provider: "chatgpt", label }), undefined, label);
  await assert.rejects(sb.createAccount(db, { provider: "claude", label: "school" }), /already used/, "a label is unique per provider...");
  const cs = await sb.createAccount(db, { provider: "chatgpt", label: "school" });   // ...not across providers (D-25)
  assert.equal(cs.id, "chatgpt-school"); assert.ok(await sb.getAgent(db, "main.school.chatgpt"));
  assert.notEqual((await sb.getAgent(db, "main.school.chatgpt")).id, (await sb.getAgent(db, "main.school.claude")).id);
  await assert.rejects(sb.createAccount(db, { provider: "nope", label: "zz" }), /unknown provider/);
  const c = await sb.createAccount(db, { provider: "chatgpt", label: "main" });
  assert.equal(c.id, "chatgpt-main");
});

test("registry: only the owner makes an extra agent; it is routing only, for an app that can be woken (D-26)", async () => {
  const db = await freshDb();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  const t = await sb.createAgent(db, { accountId: "claude-personal", name: "London", displayName: "London desk", role: "  Watches   London.  " });
  assert.equal(t.id, "london.personal.claude"); assert.equal(t.role, "Watches London."); assert.equal(t.display_name, "London desk");
  await assert.rejects(sb.createAgent(db, { accountId: "chatgpt-main", name: "spy" }), /can't be woken/);
  for (const name of ["relay", "owner", "main", "london", "x", "Bad Name"]) await assert.rejects(sb.createAgent(db, { accountId: "claude-personal", name }), undefined, name);
  await assert.rejects(sb.createAgent(db, { accountId: "claude-personal", name: "long", role: "r".repeat(501) }), /at most 500/);
  assert.equal((await sb.createAgent(db, { accountId: "claude-personal", name: "edge", role: "r".repeat(500) })).role.length, 500);
  await assert.rejects(sb.createAgent(db, { accountId: "claude-personal", name: "ctl", role: "a\u0000b" }), /control/);
  assert.ok(!sb.TOOL_NAMES.includes("agent_create"), "there is no MCP tool for it");
});

test("changing an account's trust changes no agent row: every agent acts at the account's level (D-26)", async () => {
  const db = await freshDb();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAgent(db, { accountId: "claude-personal", name: "side" });
  const snap = () => db.all("SELECT id, status, max_trust, permissions, role FROM agents ORDER BY id");
  const before = JSON.stringify(await snap());
  await sb.setTrust(db, "claude-personal", 1);
  await sb.setTrust(db, "claude-personal", 3);
  assert.equal(JSON.stringify(await snap()), before);
  const audit = await db.all("SELECT action FROM audit ORDER BY id");
  assert.deepEqual(audit.map((r) => r.action), ["accounts.add", "agents.add", "trust.change", "trust.change"]);
});

test("wakes: a capped wake must be below the account, and only on providers with per-task connectors", async () => {
  const db = await freshDb(), m = "a-long-enough-master-secret-xyz";
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  await sb.addWake(db, m, { agentId: "main.personal.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/trig_capped/fire", token: "t" });
  await assert.rejects(sb.addWake(db, m, { agentId: "main.personal.claude", cap: 3, target: "https://x.example/fire", token: "t" }), /below/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.ann.muse", cap: 1, target: "ann@muse.example" }), /can't be capped/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.main.chatgpt", cap: null, target: "https://x.example" }), /pull-only/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.personal.claude", cap: null, target: "http://insecure.example/fire", token: "t" }), /https/);
});

test("wake targets are validated: an email wake needs an address, a fire URL only fits a webhook agent, and a wake can be deleted", async () => {
  const db = await freshDb(), m = "x".repeat(32);
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 }); await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  const fire = "https://api.anthropic.com/v1/claude_code/routines/trig_abc/fire";
  await assert.rejects(sb.addWake(db, m, { agentId: "main.ann.muse", cap: null, target: fire }), /wakes by email.*fire URL/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.ann.muse", cap: null, target: "not an address" }), /email address/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.ann.muse", cap: null, target: "ann@muse.example", token: "t" }), /no trigger token/);
  assert.equal((await db.all("SELECT 1 FROM wakes")).length, 0, "nothing was saved");
  await assert.rejects(sb.addWake(db, m, { agentId: "main.personal.claude", cap: 2, target: "https://evil.example/v1/claude_code/routines/x/fire", token: "t" }), /api\.anthropic\.com fire URL/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.personal.claude", cap: 2, target: "https://api.anthropic.com/other", token: "t" }), /fire URL/);
  await assert.rejects(sb.addWake(db, m, { agentId: "main.personal.claude", cap: 2, target: "ann@muse.example", token: "t" }), /URL/);
  const ok = await sb.addWake(db, m, { agentId: "main.personal.claude", cap: 2, target: fire, token: "tok" });
  await sb.addWake(db, m, { agentId: "main.ann.muse", cap: null, target: "ann@muse.example" });
  assert.ok(await db.first("SELECT 1 FROM secrets WHERE name = ?", `wake:${ok}`));
  await sb.deleteWake(db, ok);
  assert.equal(await db.first("SELECT 1 FROM wakes WHERE id = ?", ok), null); assert.equal(await db.first("SELECT 1 FROM secrets WHERE name = ?", `wake:${ok}`), null, "the stored token goes too");
  assert.ok(await db.first("SELECT 1 FROM audit WHERE action = 'registry.config' AND detail LIKE '%wake_removed%'"));
  await assert.rejects(sb.deleteWake(db, "nope"), /no such wake/);
});

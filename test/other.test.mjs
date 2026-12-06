// SETUP-REDESIGN.md B3: "Other" accounts (any MCP client). The owner says the app's name, how it connects, how it's
// woken and whether its runs can be limited to one connector; the core reads those like a preset's capabilities.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

test("an Other account: named by the owner, its id from the name; its label may repeat the app's name (D-25: a label is never an address on its own)", async () => {
  const db = await freshDb();
  await assert.rejects(sb.createAccount(db, { provider: "other", label: "work", trust: 2, other: {} }), /give the app a name/);
  await assert.rejects(sb.createAccount(db, { provider: "other", label: "work", trust: 2, other: { name: "Other" } }), /its own name/);
  const cw = await sb.createAccount(db, { provider: "other", label: "cursor-work", trust: 2, other: { name: "Cursor" } });
  assert.equal(cw.id, "cursor-cursor-work"); assert.equal(cw.provider_key, "cursor");
  assert.ok(await db.first("SELECT 1 FROM agents WHERE id = 'main.cursor-work.cursor'"), "the agent id carries the app's slug, not the word 'other'");
  await assert.rejects(sb.createAccount(db, { provider: "other", label: "work", trust: 2, other: { name: "Cursor", wake: "pigeon" } }), /how it's woken/);
  const a = await sb.createAccount(db, { provider: "other", label: "work", trust: 2, other: { name: "Cursor IDE", connect: "local", wake: "none" } });
  assert.equal(a.id, "cursor-ide-work"); assert.equal(a.display_name, "Cursor IDE"); assert.equal(a.connect_kind, "local"); assert.equal(a.wake_kind, "none");
  const p = sb.accountPreset(a);
  assert.equal(p.name, "Cursor IDE"); assert.equal(p.wake, null); assert.equal(p.cappable, "none");
  assert.match(p.connector.add_steps.join(" "), /on your computer/, "local apps get the loopback instructions");
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.work.cursor-ide", cap: null, target: "https://x.example/hook", token: "t" }), /pull-only/);
  // a preset account is unchanged by any of this
  const c = await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  assert.equal(c.display_name, null); assert.equal(sb.accountPreset(c).name, "Claude");
});

test("Other webhook wakes: any https URL with a token; the body carries the run id; capped only if the owner said runs can be limited", async () => {
  const db = await freshDb(), e = env(), rec = fireRecorder();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "other", label: "lab", trust: 2, other: { name: "AgentLab", wake: "webhook" } });
  await sb.createAccount(db, { provider: "other", label: "box", trust: 3, other: { name: "Robo", wake: "webhook", cappable: true } });
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.lab.agentlab", cap: null, target: "http://x.example/hook", token: "t" }), /https/);
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.lab.agentlab", cap: null, target: "https://x.example/hook" }), /token/);
  await sb.addWake(db, SECRET, { agentId: "main.lab.agentlab", cap: null, target: "https://hooks.agentlab.example/run/42", token: "tok-lab" });
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.lab.agentlab", cap: 1, target: "https://hooks.agentlab.example/run/43", token: "t" }), /can't be capped/);
  await sb.addWake(db, SECRET, { agentId: "main.box.robo", cap: 2, target: "https://robo.example/fire", token: "tok-box" });
  // Claude's fire URL rule is unchanged
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: null, target: "https://hooks.agentlab.example/run/42", token: "t" }), /fire URL/);
  const cl = await connect(db, e, { accountId: "claude-personal" });
  const m = mcp(db, e, cl.token, "/api/mcp/claude-personal", rec.fire); await m.init();
  const r = await m.tool("wake", { agent: "main.lab.agentlab", request: "check the build" });
  assert.equal(r.isError, false, JSON.stringify(r));
  const call = rec.calls.at(-1);
  assert.equal(call.url, "https://hooks.agentlab.example/run/42"); assert.equal(call.init.headers.authorization, "Bearer tok-lab");
  assert.equal(call.body.run_id, r.data.run_id); assert.match(call.body.text, /run_begin/);
  assert.equal(call.init.headers["anthropic-beta"], undefined, "no Claude headers on a generic webhook");
  // a Trusted requester waking the Core 'box' gets its capped wake
  const lab = await connect(db, e, { accountId: "agentlab-lab" });
  const l = mcp(db, e, lab.token, "/api/mcp/agentlab-lab", rec.fire); await l.init();
  await l.tool("run_begin", { run_id: r.data.run_id, tools: ["wake"] });
  const r2 = await l.tool("wake", { agent: "main.box.robo", request: "hi" });
  assert.equal(r2.data.cap, "trusted"); assert.equal(rec.calls.at(-1).url, "https://robo.example/fire");
});

test("Other email wakes take a mailbox, never a URL", async () => {
  const db = await freshDb();
  await sb.createAccount(db, { provider: "other", label: "pal", trust: 2, other: { name: "PalMail", wake: "email" } });
  await assert.rejects(sb.addWake(db, SECRET, { agentId: "main.pal.palmail", cap: null, target: "https://x.example/" }), /email address/);
  await sb.addWake(db, SECRET, { agentId: "main.pal.palmail", cap: null, target: "pal@palmail.example" });
  assert.equal((await db.first("SELECT kind FROM wakes WHERE agent_id = 'main.pal.palmail'")).kind, "email");
});

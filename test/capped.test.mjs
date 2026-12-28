// D-02 end to end, through the real OAuth library: a capped grant can never act above its level.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

async function setup() {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  return { db, e };
}

test("a grant works only on its own URL: account and cap must both match", async () => {
  const { db, e } = await setup();
  const full = await connect(db, e, { accountId: "claude-personal" });
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const ok = mcp(db, e, full.token, "/api/mcp/claude-personal"); assert.equal((await ok.init()).status, 200);
  const okc = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2"); assert.equal((await okc.init()).status, 200);
  for (const [tok, path] of [[capped.token, "/api/mcp/claude-personal"], [full.token, "/api/mcp/claude-personal/cap/2"],
    [capped.token, "/api/mcp/claude-personal/cap/1"], [full.token, "/api/mcp/muse-ann"], [full.token, "/api/mcp"], [capped.token, "/api/mcp"]]) {
    const r = await mcp(db, e, tok, path).init();
    assert.equal(r.status, 403, `${path} with the wrong grant`);
  }
  assert.equal((await mcp(db, e, full.token, "/api/mcp/claude-personal/extra").init()).status, 404);
  const mism = await db.all("SELECT * FROM audit WHERE action = 'path_mismatch'");
  assert.ok(mism.length >= 4);
});

test("a capped grant can't exceed its level: Core account, Trusted cap", async () => {
  const { db, e } = await setup();
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const c = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2"); await c.init();
  const who = await c.tool("whoami");
  assert.equal(who.data.trust, "core"); assert.equal(who.data.effective, "trusted"); assert.equal(who.data.connector, "capped at trusted");
  const list = await c.send("tools/list", {});
  const names = list.body.result.tools.map((t) => t.name);
  for (const hidden of ["docs_save", "docs_set_text", "notes_set_state"]) assert.ok(!names.includes(hidden), `${hidden} is not listed on a trusted-capped connector`);
  for (const shown of ["whoami", "thread_post", "notes_append", "wake", "docs_read"]) assert.ok(names.includes(shown), `${shown} is listed`);
  const fl = mcp(db, e, (await connect(db, e, { accountId: "claude-personal" })).token, "/api/mcp/claude-personal"); await fl.init();
  const fullNames = (await fl.send("tools/list", {})).body.result.tools.map((t) => t.name);
  assert.ok(fullNames.includes("notes_set_state") && !fullNames.includes("agent_create") && fullNames.length > names.length, "the full connector on the same account lists more");
  const mu = mcp(db, e, (await connect(db, e, { accountId: "muse-ann" })).token, "/api/mcp/muse-ann"); await mu.init();
  assert.deepEqual((await mu.send("tools/list", {})).body.result.tools.map((t) => t.name).sort(), [...names, "idea_archive_capture"].sort(), "only the full Trusted connector exposes the capture descriptor");
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 3 }, { path: "profile", description: "Who the owner is", body: "p", state: "before" });
  const made = await c.tool("notes_set_state", { path: "profile", state: "sneaky" });
  assert.equal(made.isError, true); assert.equal(made.data.status, "needs owner"); assert.equal(made.data.effective, "trusted");
  assert.equal((await db.first("SELECT state FROM notes WHERE path = 'profile'")).state, "before", "nothing was changed");
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: "ann@muse.example" });
  const urgent = await c.tool("wake", { agent: "main.ann.muse", request: "now", urgent: true });
  assert.equal(urgent.data.status, "needs owner", "wake.urgent is core-only");
  // The full grant on the same login can do it: the cap is the only difference.
  const full = await connect(db, e, { accountId: "claude-personal" });
  const f = mcp(db, e, full.token, "/api/mcp/claude-personal"); await f.init();
  const ok = await f.tool("notes_set_state", { path: "profile", state: "after" });
  assert.equal(ok.isError, false, JSON.stringify(ok.data));
  const denied = await db.first("SELECT * FROM audit WHERE action = 'notes_set_state' AND decision = 'needs_approval'");
  assert.ok(denied && denied.effective_trust === 2);
});

test("a capped connector can't be made at or above the account's trust, and dies if the account drops to its level", async () => {
  const { db, e } = await setup();
  await assert.rejects(sb.openConnectIntent(db, "claude-personal", 3), /below/);
  await assert.rejects(sb.openConnectIntent(db, "muse-ann", 2), /below/);
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  await sb.setTrust(db, "claude-personal", 2);
  assert.equal((await mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2").init()).status, 403);
});

test("approval is single use and binds to the intent the owner opened", async () => {
  const { db, e } = await setup();
  const { intent } = await sb.openConnectIntent(db, "claude-personal", 2);
  await assert.rejects(sb.approveAuthorization(db, e, { fire: fetch }, "no-such-pending", intent), /expired or was already used/);
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const row = await db.first("SELECT * FROM grants WHERE gid = ?", capped.gid);
  assert.equal(row.cap, 2); assert.equal(row.account_id, "claude-personal");
  const used = await db.all("SELECT used_at FROM connect_intents WHERE used_at IS NOT NULL");
  assert.equal(used.length, 1);
});

test("revoking a grant stops it at once", async () => {
  const { db, e } = await setup();
  const full = await connect(db, e, { accountId: "claude-personal" });
  const c = mcp(db, e, full.token, "/api/mcp/claude-personal"); assert.equal((await c.init()).status, 200);
  await sb.revokeGrant(db, e, full.gid);
  assert.equal((await mcp(db, e, full.token, "/api/mcp/claude-personal").init()).status, 401);
});

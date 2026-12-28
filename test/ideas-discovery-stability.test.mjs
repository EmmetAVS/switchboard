import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp } from "./helpers.mjs";

const CAPTURE = "idea_archive_capture";
const HISTORY = "idea_archive_search";
const observation = {
  title: "Wind driven shade for rooftop seedlings",
  summary: "Use a small roof vane to rotate a shade panel over seedlings during hot afternoons.",
  attribution: "user", conversation_id: "archive-17", event_id: "turn-4",
};

async function setup() {
  const db = await freshDb(), e = env();
  const clock = () => Date.now();
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 2 });
  await sb.setIdeaAccessEnabled(db, true, clock);
  const grant = await connect(db, e, { accountId: "chatgpt-personal" });
  const legacy = mcp(db, e, grant.token, "/api/mcp/chatgpt-personal", undefined, null, clock);
  const modernCall = async (method, params = {}) => {
    const revision = "2026-07-28";
    const body = { jsonrpc: "2.0", id: 1, method, params: { ...params, _meta: {
      "io.modelcontextprotocol/protocolVersion": revision,
      "io.modelcontextprotocol/clientCapabilities": {},
    } } };
    const headers = {
      "content-type": "application/json", accept: "application/json, text/event-stream",
      authorization: `Bearer ${grant.token}`, "mcp-protocol-version": revision, "mcp-method": method,
      ...(params.name ? { "mcp-name": params.name } : {}),
    };
    const response = await sb.oauthFetch(new Request(`${e.PUBLIC_URL}/api/mcp/chatgpt-personal`, {
      method: "POST", headers, body: JSON.stringify(body),
    }), e, { waitUntil() {} }, { db, fire: async () => new Response("{}"), clock });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.equal((await db.first("SELECT trust FROM accounts WHERE id = 'chatgpt-personal'")).trust, 2);
  return { db, e, grant, legacy, modernCall, clock };
}

async function listLegacy(client, noSession = false) {
  const response = await client.send("tools/list", {}, { noSession });
  assert.equal(response.status, 200, response.text);
  return response.body.result.tools.map(({ name }) => name);
}

test("capture inventory is stable across permission transitions on both MCP transports", async () => {
  const w = await setup();

  // Discovery can happen before a session is initialized or capture permission is granted.
  const earlyLegacy = await listLegacy(w.legacy, true);
  assert.ok(earlyLegacy.includes(CAPTURE));
  assert.ok(!earlyLegacy.includes(HISTORY));
  assert.ok(!earlyLegacy.includes("idea_capture"));
  const earlyModern = (await w.modernCall("tools/list")).result.tools.map(({ name }) => name);
  assert.ok(earlyModern.includes(CAPTURE));
  assert.ok(!earlyModern.includes(HISTORY));
  const identity = (await w.modernCall("tools/call", { name: "whoami", arguments: { ideas_diagnostics: true } })).result;
  const diagnostics = JSON.parse(identity.content[0].text);
  assert.equal(diagnostics.trust, "trusted");
  assert.equal(diagnostics.connector, "full");
  assert.equal(diagnostics.ideas.feature_enabled, true);
  assert.equal(diagnostics.ideas.automatic_capture_permission, false);
  assert.ok(diagnostics.ideas.discoverable_tools.includes(CAPTURE));
  assert.equal(diagnostics.ideas.tools[CAPTURE].invocable, false);
  assert.ok(diagnostics.ideas.tools[CAPTURE].reasons.includes("permission_missing"));

  // Discovery does not grant authority: an unauthorized call is denied and writes nothing.
  const denied = await w.legacy.tool(CAPTURE, { ideas: [observation] });
  assert.equal(denied.isError, true);
  assert.deepEqual(denied.data, { status: "denied", reason: "Automatic Ideas capture is unavailable in this connection or context." });
  assert.equal((await w.db.first("SELECT COUNT(*) AS n FROM ideas")).n, 0);

  // Permission is mutable after connector registration and after discovery.
  await sb.setAutonomousIdeaAccess(w.db, w.grant.gid, { capture: true, history: false }, true, w.clock);
  assert.ok((await listLegacy(w.legacy)).includes(CAPTURE));
  assert.ok((await w.modernCall("tools/list")).result.tools.some(({ name }) => name === CAPTURE));
  const receipt = await w.legacy.tool(CAPTURE, { mode: "backfill", ideas: [observation] });
  assert.equal(receipt.isError, false);
  assert.deepEqual(receipt.data, { status: "received" });
  assert.equal((await w.db.first("SELECT COUNT(*) AS n FROM ideas")).n, 1);

  // Revocation blocks use immediately while leaving the stable descriptor discoverable.
  await sb.setAutonomousIdeaAccess(w.db, w.grant.gid, { capture: false, history: false }, true, w.clock);
  assert.ok((await listLegacy(w.legacy)).includes(CAPTURE));
  assert.ok((await w.modernCall("tools/list")).result.tools.some(({ name }) => name === CAPTURE));
  const revokedLegacy = await w.legacy.tool(CAPTURE, { ideas: [{ ...observation, event_id: "turn-5" }] });
  assert.equal(revokedLegacy.isError, true);
  const revokedModern = await w.modernCall("tools/call", { name: CAPTURE, arguments: { ideas: [{ ...observation, event_id: "turn-6" }] } });
  assert.ok(revokedModern.result?.isError || revokedModern.error, JSON.stringify(revokedModern));
  assert.equal((await w.db.first("SELECT COUNT(*) AS n FROM ideas")).n, 1);
});

test("capture descriptor stays available through an active task while invocation remains denied", async () => {
  const w = await setup();
  await sb.setAutonomousIdeaAccess(w.db, w.grant.gid, { capture: true, history: false }, true, w.clock);
  await w.legacy.init();
  const baseline = await listLegacy(w.legacy);
  assert.ok(baseline.includes(CAPTURE));

  // The session can become task-bound after discovery; the fixed discovery inventory
  // must not depend on task state, while call-time eligibility still rejects capture.
  await w.db.run("UPDATE mcp_sessions SET task_id = 'task-fixture' WHERE id = ?", w.legacy.session);
  const names = await listLegacy(w.legacy);
  assert.ok(names.includes(CAPTURE));
  const result = await w.legacy.tool(CAPTURE, { ideas: [observation] });
  assert.equal(result.isError, true);
  assert.equal((await w.db.first("SELECT COUNT(*) AS n FROM ideas")).n, 0);
});

test("replacement OAuth grant has independent access and matches the owner's diagnostic fingerprint", async () => {
  const w = await setup();
  await sb.setAutonomousIdeaAccess(w.db, w.grant.gid, { capture: true, history: true }, true, w.clock);
  const replacement = await connect(w.db, w.e, { accountId: "chatgpt-personal" });
  assert.notEqual(replacement.gid, w.grant.gid);
  const client = mcp(w.db, w.e, replacement.token, "/api/mcp/chatgpt-personal");
  await client.init();
  const diagnose = async () => (await client.tool("whoami", { ideas_diagnostics: true })).data.ideas;
  const before = await diagnose();
  assert.equal(before.automatic_capture_permission, false);
  assert.equal(before.historical_search_permission, false);
  assert.ok(!JSON.stringify(before).includes(replacement.gid));
  assert.ok((await listLegacy(client)).includes(CAPTURE));
  assert.equal((await client.tool(CAPTURE, { ideas: [observation] })).isError, true);
  await sb.setAutonomousIdeaAccess(w.db, replacement.gid, { capture: true, history: false }, true, w.clock);
  const after = await diagnose();
  assert.equal(after.grant_fingerprint, before.grant_fingerprint);
  assert.equal(after.tools[CAPTURE].invocable, true);
  const owner = await sb.getIdeaAccess(w.db);
  assert.equal(owner.grants.find(g => g.gid === replacement.gid).grant_fingerprint, after.grant_fingerprint);
  const ideas = [observation, { ...observation, title: "Plant tray reservoir", event_id: "turn-5" }];
  assert.deepEqual((await client.tool(CAPTURE, { mode: "backfill", ideas })).data, { status: "received" });
  assert.equal((await w.db.first("SELECT COUNT(*) AS n FROM ideas")).n, 2);
  await sb.setIdeaAccessEnabled(w.db, false, w.clock);
  assert.ok((await listLegacy(client)).includes(CAPTURE));
  assert.ok((await diagnose()).tools[CAPTURE].reasons.includes("feature_disabled"));
  assert.equal((await client.tool(CAPTURE, { ideas })).isError, true);
});

test("stateless ChatGPT can capture at Limited provenance while granted history is floor-blocked", async () => {
  const w = await setup();
  await sb.createNote(w.db, { id: "owner", effective: 3, provenance: 1 }, {
    path: "concepts/external-stateless", description: "External", body: "Synthetic fixture",
  }, w.clock);
  await sb.setAutonomousIdeaAccess(w.db, w.grant.gid, { capture: true, history: true }, true, w.clock);
  const invoke = async (name, args) => {
    const { result } = await w.modernCall("tools/call", { name, arguments: args });
    assert.ok(!result.isError);
    return JSON.parse(result.content[0].text);
  };
  const who = await invoke("whoami", { ideas_diagnostics: true });
  assert.equal(who.effective, "limited");
  assert.equal(who.tainted, true);
  assert.equal(who.ideas.historical_search_permission, true);
  assert.deepEqual(who.ideas.tools[HISTORY].reasons, ["account_provenance_floor_below_account_trust"]);
  const listed = (await w.modernCall("tools/list")).result.tools.map(t => t.name).filter(n => n.startsWith("idea_"));
  assert.deepEqual(listed, [CAPTURE]);
  assert.deepEqual(who.ideas.discoverable_tools, listed);
  assert.deepEqual(await invoke(CAPTURE, { ideas: [observation] }), { status: "received" });
  const [row] = await sb.searchIdeas(w.db, { intent: "history", query: observation.title }, w.clock);
  assert.equal((await sb.getIdea(w.db, row.id)).evidence[0].autonomous.effective_trust, 1);
});

import assert from "node:assert/strict";
import test from "node:test";
import { sb, freshDb, env, connect, mcp, pkce, SECRET } from "./helpers.mjs";

const REVISION = "2026-07-28";
const VERSION_META = "io.modelcontextprotocol/protocolVersion";
const CAPABILITIES_META = "io.modelcontextprotocol/clientCapabilities";
const SERVER_META = "io.modelcontextprotocol/serverInfo";
const PATH = "/api/mcp/claude-personal";
const CAPPED = `${PATH}/cap/2`;
const CIMD_ID = "https://connector.example.test/metadata.json";
const REDIRECT = "https://connector.example.test/callback";
const fire = async () => new Response("{}");
const ctx = { waitUntil() {} };

async function setup() {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  const call = (path, options) => sb.oauthFetch(new Request(`${e.PUBLIC_URL}${path}`, options), e, ctx, { db, fire });
  return { db, e, call };
}

function request(revision = REVISION, method = "server/discover", params = {}) {
  return { jsonrpc: "2.0", id: 4, method, params: { ...params, _meta: { [VERSION_META]: revision, [CAPABILITIES_META]: {} } } };
}

async function send(call, token, body, override = {}, path = CAPPED) {
  const name = body?.method === "tools/call" ? { "mcp-name": body.params.name } : {};
  const headers = new Headers({ "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": REVISION,
    "mcp-method": body?.method ?? "server/discover", ...name, ...(token ? { authorization: `Bearer ${token}` } : {}) });
  for (const [key, value] of Object.entries(override)) {
    if (value === null) headers.delete(key);
    else headers.set(key, value);
  }
  const response = await call(path, { method: "POST", headers, body: JSON.stringify(body) });
  const text = await response.text();
  return { response, body: text && response.headers.get("content-type")?.includes("application/json") ? JSON.parse(text) : null };
}

test("modern MCP shares authenticated tool policy with legacy without creating or using a session", async () => {
  const { db, e, call } = await setup();
  const { token } = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const whoami = request(REVISION, "tools/call", { name: "whoami" });
  const first = await send(call, token, whoami);
  assert.equal(first.response.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.result.resultType, "complete");
  assert.equal(first.response.headers.get("cache-control"), "no-store");
  assert.equal(JSON.parse(first.body.result.content[0].text).connector, "capped at trusted");
  assert.equal(first.response.headers.has("mcp-session-id"), false);
  const discovery = await send(call, token, request());
  assert.equal(discovery.response.status, 200);
  assert.deepEqual(discovery.body.result.supportedVersions, [REVISION, "2025-11-25", "2025-06-18", "2025-03-26"]);
  assert.deepEqual(discovery.body.result.capabilities, { tools: { listChanged: false } });
  assert.match(discovery.body.result.instructions, /explicit/i);
  assert.equal(discovery.body.result.resultType, "complete");
  assert.equal(discovery.body.result.ttlMs, 0);
  assert.equal(discovery.body.result.cacheScope, "private");
  assert.equal(discovery.body.result._meta[SERVER_META].name, "agent-switchboard");
  const listing = (await send(call, token, request(REVISION, "tools/list"))).body.result;
  assert.equal(listing.resultType, "complete");
  assert.equal(listing.ttlMs, 0);
  assert.equal(listing.cacheScope, "private");
  assert.ok(listing.tools.some((tool) => tool.name === "thread_wait"));
  assert.ok(listing.tools.some((tool) => tool.name === "thread_search"));
  assert.ok(listing.tools.some((tool) => tool.name === "request_wait"));
  assert.ok(!listing.tools.some((tool) => tool.name === "task_claim"));
  assert.ok(listing.tools.find((tool) => tool.name === "thread_wait").inputSchema.required.includes("thread"));
  const search = (await send(call, token, request(REVISION, "tools/call", {
    name: "thread_search", arguments: { query: "missing text" },
  }))).body.result;
  const searchData = JSON.parse(search.content[0].text);
  assert.deepEqual(searchData.matches, []);
  assert.equal(searchData.min_provenance, 3);
  assert.equal(searchData.coverage.next_before, null);
  assert.equal((await db.first("SELECT count(*) AS n FROM mcp_sessions")).n, 0);
  const legacy = mcp(db, e, token, CAPPED);
  assert.equal((await legacy.init()).body.result.protocolVersion, "2025-11-25");
  assert.ok(legacy.session);
  assert.equal((await send(call, token, whoami, { "mcp-session-id": legacy.session })).response.status, 400);
  assert.equal((await legacy.tool("whoami")).data.connector, "capped at trusted");
  assert.equal((await send(call, token, request(), {}, PATH)).response.status, 403);
  assert.equal((await send(call, null, request())).response.status, 401);
});

test("modern MCP validates mirrored metadata and distinguishes transport, method and tool errors", async () => {
  const { db, e, call } = await setup();
  const { token } = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const unknownRevision = "2099-01-01";
  const unsupported = await send(call, token, request(unknownRevision), { "mcp-protocol-version": unknownRevision });
  assert.equal(unsupported.response.status, 400);
  assert.equal(unsupported.body.error.code, -32022);
  assert.equal(unsupported.body.error.data.requested, unknownRevision);
  assert.ok(unsupported.body.error.data.supported.includes(REVISION));
  const whoami = request(REVISION, "tools/call", { name: "whoami" });
  for (const headers of [{ "mcp-name": "other" }, { "mcp-name": null }, { "mcp-method": "tools/list" }, { "mcp-method": null }, { "mcp-protocol-version": null }]) {
    const invalid = await send(call, token, whoami, headers);
    assert.equal(invalid.response.status, 400);
    assert.equal(invalid.body.error.code, -32020);
  }
  const encoded = `=?base64?${Buffer.from("whoami").toString("base64")}?=`;
  assert.equal((await send(call, token, whoami, { "mcp-name": encoded })).body.result.resultType, "complete");
  assert.equal((await send(call, token, request(REVISION, "initialize"))).response.status, 404);
  assert.equal((await send(call, token, request(REVISION, "tools/call", { name: "no-such-tool" }))).body.error.code, -32602);
  assert.equal((await send(call, token, [whoami])).body.error.code, -32600);
});

function mockMetadata(t) {
  const previous = globalThis.Cloudflare;
  globalThis.Cloudflare = { compatibilityFlags: { global_fetch_strictly_public: true } };
  t.after(() => { if (previous === undefined) delete globalThis.Cloudflare; else globalThis.Cloudflare = previous; });
  return t.mock.method(globalThis, "fetch", async (url) => {
    assert.equal(String(url), CIMD_ID);
    return Response.json({ client_id: CIMD_ID, client_name: "Test metadata client", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }, { headers: { "cache-control": "no-store" } });
  });
}

async function beginMetadata(e, call, path, clientId = CIMD_ID) {
  const { verifier, challenge } = await pkce();
  const resource = `${e.PUBLIC_URL}${path}`;
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", scope: "switchboard", state: "cimd-state", resource });
  return { response: await call(`/api/oauth/authorize?${q}`), verifier, resource };
}

test("CIMD uses existing consent, PKCE, issuer and connector caps while coexisting with legacy DCR", async (t) => {
  mockMetadata(t);
  const { db, e, call } = await setup();
  const metadata = await (await call("/.well-known/oauth-authorization-server")).json();
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  assert.equal(metadata.registration_endpoint, `${e.PUBLIC_URL}/api/oauth/register`);
  async function authorize(path, cap) {
    const { response, verifier, resource } = await beginMetadata(e, call, path);
    assert.equal(response.status, 302);
    const pending = new URL(response.headers.get("location")).searchParams.get("authorize");
    assert.equal((await sb.pendingApprovals(db)).pending.find(({ id }) => id === pending).metadata_host, "connector.example.test");
    await assert.rejects(sb.approveAuthorization(db, e, { fire }, pending), /No Connect is open/);
    await sb.openConnectIntent(db, "claude-personal", cap);
    const approval = await sb.approveAuthorization(db, e, { fire }, pending);
    const back = new URL(approval.redirectTo).searchParams;
    assert.equal(back.get("iss"), metadata.issuer);
    assert.equal(back.get("state"), "cimd-state");
    const res = await call("/api/oauth/token", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code: back.get("code"), redirect_uri: REDIRECT, client_id: CIMD_ID, code_verifier: verifier, resource }) });
    const exchange = await res.json();
    assert.equal(res.status, 200, exchange.error);
    return exchange.access_token;
  }
  const full = await authorize(PATH, null);
  const capped = await authorize(CAPPED, 2);
  assert.equal((await mcp(db, e, full, PATH).init()).status, 200, "the independently approved full grant stays connected");
  assert.equal((await mcp(db, e, capped, CAPPED).init()).status, 200);
  assert.equal((await mcp(db, e, capped, PATH).init()).status, 403);
  const legacy = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  assert.equal((await mcp(db, e, legacy.token, CAPPED).init()).status, 200);
});

test("CIMD bounds authorization lookups and rejects credential-bearing metadata URLs before fetching", async (t) => {
  const fetch = mockMetadata(t);
  const { e, call } = await setup();
  assert.equal((await beginMetadata(e, call, PATH, `${CIMD_ID}?untrusted=fixture`)).response.status, 400);
  assert.equal(fetch.mock.callCount(), 0);
  for (let i = 0; i < 10; i++) assert.equal((await beginMetadata(e, call, PATH)).response.status, 302);
  const before = fetch.mock.callCount();
  assert.equal((await beginMetadata(e, call, PATH)).response.status, 429);
  assert.equal(fetch.mock.callCount(), before);
});

test("normal and capped wake accounting survives overlap, alternate grants and transport changes", async () => {
  const { db, e, call } = await setup();
  await sb.createAgent(db, { accountId: "claude-personal", name: "research" });
  const main = "main.personal.claude", sibling = "research.personal.claude";
  const target = (key) => `https://api.anthropic.com/v1/claude_code/routines/${key}/fire`;
  for (const [agentId, cap, key] of [[main, null, "normal"], [main, 2, "capped"], [sibling, 2, "sibling"]]) {
    await sb.addWake(db, SECRET, { agentId, cap, target: target(key), token: "fixture" });
  }
  const wake = (agentId, effective) => sb.requestWake(db, { master: SECRET, fire },
    { accountId: "owner", agentId: "owner", effective, chain: [], chainLevels: [], run: null },
    { agentId, request: "Synthetic check" });
  const full = await connect(db, e, { accountId: "claude-personal" });
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const modern = async (name, args = {}, grant = full, path = PATH) => {
    const res = await send(call, grant.token, request(REVISION, "tools/call", { name, arguments: args }),
      { "x-openai-session": "fixture-correlation" }, path);
    assert.equal(res.response.status, 200);
    return JSON.parse(res.body.result.content[0].text);
  };
  const normal = await wake(main, 3);
  assert.deepEqual((await modern("whoami")).run, null);
  assert.equal((await modern("run_begin", { run_id: normal.run_id })).status, "unbound");
  assert.equal((await db.first("SELECT begun_at FROM runs WHERE id = ?", normal.run_id)).begun_at, null);
  assert.equal((await modern("run_end", { run_id: normal.run_id })).status, "error");
  assert.equal((await modern("wake", { agent: sibling, request: "No delegated activation" })).status, "denied");
  const legacy = mcp(db, e, full.token, PATH);
  await legacy.init();
  assert.equal((await legacy.tool("task_create", { assignee: sibling, title: "Fixture", text: "No delegation" })).data.status, "denied");
  assert.equal((await db.first("SELECT json_extract(used, '$.calls') AS used FROM runs WHERE id = ?", normal.run_id)).used, 4);
  assert.equal((await legacy.tool("run_begin", { run_id: normal.run_id })).isError, false, "stateless diagnostic did not consume the binding");
  await db.run("UPDATE runs SET ended_at = 1 WHERE id = ?", normal.run_id);

  const a = await wake(main, 2);
  const bound = mcp(db, e, capped.token, CAPPED);
  await bound.init();
  assert.equal((await bound.tool("run_begin", { run_id: a.run_id })).isError, false);
  await db.run("UPDATE runs SET budget = ? WHERE id = ?", JSON.stringify({calls: 6, wakes: 2}), a.run_id);
  const b = await wake(sibling, 2);
  assert.equal((await modern("run_begin", { run_id: b.run_id }, capped, CAPPED)).status, "error");
  const identity = await modern("whoami");
  assert.equal(identity.agent, main);
  assert.equal(identity.reads_at, "trusted");
  assert.equal(identity.run, null);
  assert.equal((await bound.tool("wake", { agent: sibling, request: "Ambiguous delegation" })).data.status, "denied");
  const parallel = await Promise.all([modern("whoami"), modern("whoami", {}, capped, CAPPED), bound.tool("whoami").then(r => r.data)]);
  assert.equal(parallel.filter(result => result.agent === main).length, 2);
  assert.deepEqual((await db.all("SELECT json_extract(used, '$.calls') AS used FROM runs WHERE ended_at IS NULL")).map(r => r.used), [6, 6]);
  const overlap = await wake(main, 2);
  await db.run("UPDATE runs SET ends_at = 1 WHERE id IN (?, ?)", a.run_id, b.run_id);
  assert.equal((await bound.tool("whoami")).status, 404);
  assert.equal((await modern("whoami")).status, "denied", "overlap cannot replenish the exhausted allowance");
  await db.run("UPDATE runs SET ends_at = 1 WHERE id = ?", overlap.run_id);
  assert.equal((await modern("whoami")).reads_at, "core");
});

// RFC 8252 (OAuth for native apps), for every account: loopback IP-literal redirects with any port, PKCE always.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, pkce, mcp } from "./helpers.mjs";

const ctx = { waitUntil() {} };
async function setup() {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "selfhosted", label: "rig" });
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  const call = (req) => sb.oauthFetch(req, e, ctx, { db, fire: async () => new Response("{}") });
  let ipN = 0;
  const register = async (redirect_uris, extra = {}) => call(new Request(`${e.PUBLIC_URL}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": `198.51.100.${++ipN}` },
    body: JSON.stringify({ client_name: "Rig worker", redirect_uris, token_endpoint_auth_method: "none", ...extra }) }));
  const authorize = (params) => call(new Request(`${e.PUBLIC_URL}/api/oauth/authorize?${new URLSearchParams({ response_type: "code", scope: "switchboard", state: "s", resource: `${e.PUBLIC_URL}/api/mcp`, ...params })}`));
  return { db, e, call, register, authorize };
}

test("registration: loopback IP literals with any port are accepted; localhost and other http hosts are not", async () => {
  const { register } = await setup();
  for (const ok of [["http://127.0.0.1:43123/callback"], ["http://[::1]:8080/cb"], ["http://127.0.0.1/cb"], ["https://claude.ai/api/mcp/auth_callback"], ["http://127.0.0.1:1/a", "https://example.com/b"]])
    assert.equal((await register(ok)).status, 201, JSON.stringify(ok));
  for (const bad of [["http://localhost:8080/cb"], ["http://LOCALHOST/cb"], ["http://127.0.0.2:8080/cb"], ["http://0.0.0.0:8080/cb"], ["http://example.com/cb"],
    ["http://192.168.1.10:8080/cb"], ["https://127.0.0.1/cb"], ["http://127.0.0.1:8080/cb#frag"], ["http://user:pw@127.0.0.1:8080/cb"], ["myapp://callback"], ["https://intranet/cb"]]) {
    const r = await register(bad);
    assert.equal(r.status, 400, JSON.stringify(bad)); assert.equal((await r.json()).error, "invalid_redirect_uri");
  }
});

test("authorization: a loopback redirect matches whatever port the app uses now, but not another path or host", async () => {
  const { register, authorize } = await setup();
  const client = await (await register(["http://127.0.0.1:43123/callback"])).json();
  const { challenge } = await pkce();
  const base = { client_id: client.client_id, code_challenge: challenge, code_challenge_method: "S256" };
  const ok = await authorize({ ...base, redirect_uri: "http://127.0.0.1:51515/callback" });
  assert.equal(ok.status, 302); assert.match(ok.headers.get("location"), /\/\?authorize=/);
  for (const other of ["http://127.0.0.1:51515/other", "http://[::1]:51515/callback", "http://localhost:51515/callback", "https://127.0.0.1:51515/callback"]) {
    const r = await authorize({ ...base, redirect_uri: other });
    assert.notEqual(r.status, 302, other);
  }
});

test("PKCE (S256) is required for every client, public or confidential", async () => {
  const { register, authorize } = await setup();
  const pub = await (await register(["http://127.0.0.1:43123/callback"])).json();
  const conf = await (await register(["https://app.example.com/cb"], { token_endpoint_auth_method: "client_secret_post" })).json();
  assert.ok(conf.client_secret, "a confidential client");
  const { challenge } = await pkce();
  const none1 = await authorize({ client_id: pub.client_id, redirect_uri: "http://127.0.0.1:5000/callback" });
  const none2 = await authorize({ client_id: conf.client_id, redirect_uri: "https://app.example.com/cb" });
  for (const r of [none1, none2]) {
    assert.notEqual(r.headers.get("location")?.includes("authorize="), true, "never reaches the approval screen");
    if (r.status === 302) assert.match(r.headers.get("location"), /error=invalid_request/);
  }
  const plain = await authorize({ client_id: conf.client_id, redirect_uri: "https://app.example.com/cb", code_challenge: "x".repeat(43), code_challenge_method: "plain" });
  assert.ok(!plain.headers.get("location")?.includes("authorize="), "plain PKCE is refused");
  const ok = await authorize({ client_id: conf.client_id, redirect_uri: "https://app.example.com/cb", code_challenge: challenge, code_challenge_method: "S256" });
  assert.match(ok.headers.get("location"), /\/\?authorize=/);
});

test("end to end: a native app on any account connects through loopback; the approval screen labels it", async () => {
  const { db, e, call, register, authorize } = await setup();
  const client = await (await register(["http://127.0.0.1:43123/callback"])).json();
  const { verifier, challenge } = await pkce();
  const a = await authorize({ client_id: client.client_id, redirect_uri: "http://127.0.0.1:60001/callback", code_challenge: challenge, code_challenge_method: "S256", resource: `${e.PUBLIC_URL}/api/mcp/claude-personal` });
  const pendingId = new URL(a.headers.get("location")).searchParams.get("authorize");
  const p = await sb.pendingApprovals(db);
  assert.equal(p.pending[0].kind, "native"); assert.equal(p.pending[0].redirect_host, "127.0.0.1");
  // Any account, not just the self-hosted one.
  await sb.openConnectIntent(db, "claude-personal", null);
  const approved = await sb.approveAuthorization(db, e, { fire: fetch }, pendingId);
  assert.match(approved.redirectTo, /^http:\/\/127\.0\.0\.1:60001\/callback\?code=/, "back to the port the app is listening on now");
  const code = new URL(approved.redirectTo).searchParams.get("code");
  const tok = await call(new Request(`${e.PUBLIC_URL}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: "http://127.0.0.1:60001/callback", client_id: client.client_id, code_verifier: verifier, resource: `${e.PUBLIC_URL}/api/mcp` }) }));
  assert.equal(tok.status, 200);
  const c = mcp(db, e, (await tok.json()).access_token, "/api/mcp/claude-personal"); await c.init();
  assert.equal((await c.tool("whoami")).data.account, "claude-personal");
  // A web client stays "web" with its host shown.
  const web = await (await register(["https://claude.ai/api/mcp/auth_callback"])).json();
  await authorize({ client_id: web.client_id, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256" });
  const p2 = await sb.pendingApprovals(db);
  assert.equal(p2.pending.find((x) => x.kind === "web").redirect_host, "claude.ai");
});

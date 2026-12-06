// What Google's connected apps (Gemini) need from the server: developers.google.com/connected-apps/mcp/oauth.
// The registration body is the one Gemini sends (as captured by other MCP servers), with a made-up callback id; at 773
// bytes it is the size production refused on 2026-12-03.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, pkce, mcp } from "./helpers.mjs";

const ctx = { waitUntil() {} };
const ID = "user_bound_custom-mcp-0123456789abcdef-sbtest0";
const CALLBACKS = ["r", "a"].flatMap((p) => ["oauth-redirect-sandbox", "oauth-redirect-test", "oauth-redirect"]
  .map((h) => `https://${h}.googleusercontent.com/${p}/${ID}`));
const registration = (redirect_uris = CALLBACKS) => ({ client_name: "Google", redirect_uris, response_types: ["code"],
  grant_types: ["authorization_code", "refresh_token"], token_endpoint_auth_method: "client_secret_post" });

async function setup() {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "gemini", label: "personal" });
  const call = (path, init) => sb.oauthFetch(new Request(`${e.PUBLIC_URL}${path}`, init), e, ctx, { db, fire: async () => new Response("{}") });
  let ipN = 0;
  const register = (body, ip = `203.0.113.${++ipN}`) => call("/api/oauth/register", { method: "POST", headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: typeof body === "string" ? body : JSON.stringify(body) });
  const form = (path, fields) => call(path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(fields) });
  return { db, e, call, register, form };
}

/** Registers as Gemini does, gets the owner's approval and exchanges the code: client_secret_post plus PKCE S256. */
async function link(t, redirect = CALLBACKS[2]) {
  const client = await (await t.register(registration())).json();
  const { verifier, challenge } = await pkce();
  const resource = `${t.e.PUBLIC_URL}/api/mcp/gemini-personal`;
  const a = await t.call(`/api/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: redirect,
    code_challenge: challenge, code_challenge_method: "S256", scope: "switchboard", state: "s", resource })}`);
  assert.equal(a.status, 302);
  await sb.openConnectIntent(t.db, "gemini-personal", null);
  const approved = await sb.approveAuthorization(t.db, t.e, { fire: fetch }, new URL(a.headers.get("location")).searchParams.get("authorize"));
  assert.ok(approved.redirectTo.startsWith(`${redirect}?`), "back to the callback this request used");
  const back = new URL(approved.redirectTo).searchParams;
  assert.equal(back.get("state"), "s");
  const token = (fields) => t.form("/api/oauth/token", { client_id: client.client_id, client_secret: client.client_secret, ...fields });
  const exchange = { grant_type: "authorization_code", code: back.get("code"), redirect_uri: redirect, resource };
  return { client, token, exchange, verifier };
}

test("registration: Gemini's six callbacks register, as a confidential client", async () => {
  const { register } = await setup();
  assert.equal(JSON.stringify(registration()).length, 773);
  const res = await register(registration());
  assert.equal(res.status, 201);
  const client = await res.json();
  assert.deepEqual(client.redirect_uris, CALLBACKS);
  assert.equal(client.token_endpoint_auth_method, "client_secret_post");
  assert.ok(client.client_secret);
});

test("registration: ten callbacks at most; every other rule still applies to each of them", async () => {
  const { register } = await setup();
  const many = (n) => Array.from({ length: n }, (_, i) => `https://app.example.com/cb/${i}`);
  assert.equal((await register(registration(many(10)))).status, 201);
  const over = await register(registration(many(11)));
  assert.equal(over.status, 400);
  assert.deepEqual(await over.json(), { error: "invalid_redirect_uri", error_description: "at most 10 redirect_uris per app" });
  // One bad callback among good ones refuses the whole registration, wherever it sits in a long list.
  for (const bad of ["http://oauth-redirect.googleusercontent.com/r/x", "http://localhost:8080/cb", "https://intranet/cb",
    "https://user:pw@app.example.com/cb", "https://app.example.com/cb#frag", "myapp://callback", 7]) {
    const r = await register(registration([...many(9), bad]));
    assert.equal(r.status, 400, String(bad)); assert.equal((await r.json()).error, "invalid_redirect_uri");
  }
  assert.equal((await register(registration([]))).status, 400);
  const big = await register(registration(many(10).map((u) => u + "x".repeat(800))));
  assert.equal(big.status, 400); assert.equal((await big.json()).error_description, "metadata too large");
});

test("registration: the hourly limit per address is unchanged", async () => {
  const { register } = await setup();
  for (let i = 0; i < 10; i++) assert.equal((await register(registration(), "198.51.100.7")).status, 201);
  assert.equal((await register(registration(), "198.51.100.7")).status, 429);
});

test("a refused registration leaves its reason in the log, with callback origins and no paths or names", async (t) => {
  const { register } = await setup();
  const warn = t.mock.method(console, "warn", () => {});
  const refused = () => warn.mock.calls.filter((c) => c.arguments[0] === "oauth registration refused").map((c) => c.arguments[1]);
  assert.equal((await register(registration())).status, 201);
  assert.equal(refused().length, 0, "nothing for a registration that works");
  await register(registration([...CALLBACKS, "http://localhost:9/cb"]));
  // One the library refuses, after our own checks passed.
  const lib = await register({ ...registration(), grant_types: ["password"] });
  assert.equal(lib.status, 400);
  const [ours, theirs] = refused().map((s) => JSON.parse(s));
  assert.equal(ours.error, "invalid_redirect_uri"); assert.equal(ours.redirect_uris, 7); assert.equal(ours.auth_method, "client_secret_post");
  assert.ok(ours.redirect_origins.includes("https://oauth-redirect.googleusercontent.com") && ours.redirect_origins.includes("http://localhost:9"));
  assert.equal(theirs.error, "invalid_client_metadata");
  for (const line of refused()) assert.ok(!line.includes("user_bound") && !line.includes("Google\""), line);
});

test("discovery: what Google requires is on the first well-known URL it reaches", async () => {
  const { call, e } = await setup();
  const prm = await (await call("/.well-known/oauth-protected-resource/api/mcp/gemini-personal")).json();
  assert.equal(prm.resource, `${e.PUBLIC_URL}/api/mcp/gemini-personal`);
  // A top-level issuer: Google then asks /.well-known/oauth-authorization-server first, and stops at whatever answers.
  assert.deepEqual(prm.authorization_servers, [e.PUBLIC_URL]);
  const res = await call("/.well-known/oauth-authorization-server");
  assert.equal(res.status, 200);
  const as = await res.json();
  for (const k of ["authorization_endpoint", "token_endpoint", "registration_endpoint"]) assert.ok(as[k].startsWith(`${e.PUBLIC_URL}/`), k);
  assert.ok(as.response_types_supported.includes("code"));
  for (const g of ["authorization_code", "refresh_token"]) assert.ok(as.grant_types_supported.includes(g), g);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);
  assert.ok(as.token_endpoint_auth_methods_supported.includes("client_secret_post"));
  assert.deepEqual(as.scopes_supported, ["switchboard"]);
});

test("end to end: Gemini links the per-account connector with its secret and PKCE", async () => {
  const t = await setup();
  for (const redirect of [CALLBACKS[2], CALLBACKS[5]]) {
    const { token, exchange, verifier } = await link(t, redirect);
    assert.notEqual((await token(exchange)).status, 200, "no code_verifier, no token");
    const second = await link(t, redirect);
    assert.notEqual((await second.token({ ...second.exchange, code_verifier: verifier })).status, 200, "another request's verifier");
    const third = await link(t, redirect);
    assert.notEqual((await third.token({ ...third.exchange, code_verifier: third.verifier, client_secret: "wrong" })).status, 200);
    const ok = await third.token({ ...third.exchange, code_verifier: third.verifier });
    assert.equal(ok.status, 200);
    const tokens = await ok.json();
    assert.ok(tokens.refresh_token);
    const c = mcp(t.db, t.e, tokens.access_token, "/api/mcp/gemini-personal"); await c.init();
    assert.equal((await c.tool("whoami")).data.account, "gemini-personal");
  }
});

// Google asks for the same refresh token back, with a later expiry. The library always returns a new one and has no
// switch for that. What it does give: the token a client presented keeps working until a newer one is used, and every
// refresh pushes the expiry out. A client that keeps its first token therefore stays linked. These pin that behaviour,
// so a library upgrade that changes it fails here.
test("refresh: the first token keeps working while its replacements go unused, and each refresh extends the grant", async () => {
  const t = await setup();
  const { token, exchange, verifier } = await link(t);
  const first = (await (await token({ ...exchange, code_verifier: verifier })).json()).refresh_token;
  const grant = async () => { const r = await t.db.first("SELECT k, v FROM oauth_kv WHERE k LIKE 'grant:%'"); return { k: r.k, v: JSON.parse(r.v) }; };
  const days = async () => ((await grant()).v.expiresAt - Date.now() / 1000) / 86400;
  let newest;
  for (let i = 0; i < 3; i++) {
    const g = await grant();   // as if the grant were a day from expiring
    await t.db.run("UPDATE oauth_kv SET v = ? WHERE k = ?", JSON.stringify({ ...g.v, expiresAt: Math.floor(Date.now() / 1000) + 86400 }), g.k);
    const r = await token({ grant_type: "refresh_token", refresh_token: first });
    assert.equal(r.status, 200, `refresh ${i + 1} with the first token`);
    const next = (await r.json()).refresh_token;
    assert.notEqual(next, first, "the library rotates");
    newest = next;
    assert.ok(Math.abs(await days() - 60) < 0.01, "60 days from this refresh");
  }
  // A client that moves to the new token ends the old one: ordinary rotation.
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: newest })).status, 200);
  assert.equal((await token({ grant_type: "refresh_token", refresh_token: first })).status, 400);
});

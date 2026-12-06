// Consent binds to the connector the app asked for (its per-account OAuth resource), never to a choice on the page.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, pkce, REDIRECT, mcp } from "./helpers.mjs";

const ctx = { waitUntil() {}, passThroughOnException() {} };
async function setup() {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  const call = (req) => sb.oauthFetch(req, e, ctx, { db, fire: async () => new Response("{}") });
  const client = await (await call(new Request(`${e.PUBLIC_URL}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }))).json();
  const { verifier, challenge } = await pkce();
  const authorize = async (resource) => {
    const q = { response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", scope: "switchboard", state: "s" };
    const r = await call(new Request(`${e.PUBLIC_URL}/api/oauth/authorize?${new URLSearchParams(resource === undefined ? q : { ...q, resource })}`));
    return { r, pending: r.headers.get("location") && new URL(r.headers.get("location")).searchParams.get("authorize") };
  };
  return { db, e, call, client, verifier, authorize };
}

test("a Claude client authorizing /api/mcp/claude-personal can never be bound to muse-ann", async () => {
  const { db, e, authorize } = await setup();
  const { pending } = await authorize(`${e.PUBLIC_URL}/api/mcp/claude-personal`);
  const p = (await sb.pendingApprovals(db)).pending.find((x) => x.id === pending);
  assert.equal(p.account_id, "claude-personal"); assert.equal(p.cap, null); assert.equal(p.connect_open, false);
  // Only a Connect for muse-ann is open: the approval is refused, nothing is consumed or granted.
  await sb.openConnectIntent(db, "muse-ann", null);
  await assert.rejects(sb.approveAuthorization(db, e, { fire: fetch }, pending), /No Connect is open for claude-personal/);
  // A stale argument naming muse's intent changes nothing: the page has no say.
  const museIntent = (await db.first("SELECT id FROM connect_intents WHERE account_id = 'muse-ann'")).id;
  await assert.rejects(sb.approveAuthorization(db, e, { fire: fetch }, pending, museIntent), /No Connect is open for claude-personal/);
  assert.equal((await db.all("SELECT 1 FROM grants")).length, 0);
  assert.ok(await db.first("SELECT 1 FROM oauth_pending WHERE id = ?", pending), "the request is still waiting");
  assert.equal((await db.first("SELECT used_at FROM connect_intents WHERE id = ?", museIntent)).used_at, null, "muse's Connect was not used up");
  // A capped Connect on the right account is not the same connector either.
  await sb.openConnectIntent(db, "claude-personal", 2);
  await assert.rejects(sb.approveAuthorization(db, e, { fire: fetch }, pending), /No Connect is open for claude-personal\./);
  // With the matching Connect it binds to claude-personal, full.
  await sb.openConnectIntent(db, "claude-personal", null);
  const ok = await sb.approveAuthorization(db, e, { fire: fetch }, pending);
  assert.equal(ok.account, "claude-personal"); assert.equal(ok.cap, null);
  const g = await db.first("SELECT account_id, cap FROM grants");
  assert.equal(g.account_id, "claude-personal"); assert.equal(g.cap, null);
  assert.equal((await db.first("SELECT used_at FROM connect_intents WHERE id = ?", museIntent)).used_at, null);
});

test("the cap comes from the resource too, and the token works only on that connector", async () => {
  const { db, e, call, client, verifier, authorize } = await setup();
  const { pending } = await authorize(`${e.PUBLIC_URL}/api/mcp/claude-personal/cap/2`);
  await sb.openConnectIntent(db, "claude-personal", 2);
  const ok = await sb.approveAuthorization(db, e, { fire: fetch }, pending);
  assert.equal(ok.cap, 2);
  // The token request names the same per-account resource; the library still sees its canonical one.
  const tok = await call(new Request(`${e.PUBLIC_URL}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code: new URL(ok.redirectTo).searchParams.get("code"), redirect_uri: REDIRECT, client_id: client.client_id,
      code_verifier: verifier, resource: `${e.PUBLIC_URL}/api/mcp/claude-personal/cap/2` }) }));
  assert.equal(tok.status, 200);
  const token = (await tok.json()).access_token;
  const c = mcp(db, e, token, "/api/mcp/claude-personal/cap/2"); assert.equal((await c.init()).status, 200);
  assert.equal((await c.tool("whoami")).data.effective, "trusted");
  assert.equal((await mcp(db, e, token, "/api/mcp/claude-personal").init()).status, 403, "not on the full connector");
});

test("an app that names no connector, or a foreign one, cannot be approved", async () => {
  const { db, e, authorize } = await setup();
  await sb.openConnectIntent(db, "claude-personal", null);
  for (const resource of [undefined, `${e.PUBLIC_URL}/api/mcp`]) {
    const { pending } = await authorize(resource);
    assert.ok(pending, "parked");
    assert.equal((await sb.pendingApprovals(db)).pending.find((x) => x.id === pending).account_id, null);
    await assert.rejects(sb.approveAuthorization(db, e, { fire: fetch }, pending), /did not say which connector/);
  }
  for (const resource of ["https://evil.example/api/mcp/claude-personal", `${e.PUBLIC_URL}/api/mcp/claude-personal/extra`, `${e.PUBLIC_URL}/api/mcp/claude-personal?x=1`]) {
    const { r, pending } = await authorize(resource);
    assert.ok(!pending, `${resource} is not parked`); assert.ok([302, 400].includes(r.status));
  }
  assert.equal((await db.all("SELECT 1 FROM grants")).length, 0);
});

test("each connector URL advertises its own resource, and its 401 points at that metadata", async () => {
  const { e, call } = await setup();
  const meta = async (p) => (await call(new Request(`${e.PUBLIC_URL}/.well-known/oauth-protected-resource${p}`))).json();
  assert.equal((await meta("/api/mcp")).resource, `${e.PUBLIC_URL}/api/mcp`);
  assert.equal((await meta("/api/mcp/claude-personal")).resource, `${e.PUBLIC_URL}/api/mcp/claude-personal`);
  assert.equal((await meta("/api/mcp/claude-personal/cap/2")).resource, `${e.PUBLIC_URL}/api/mcp/claude-personal/cap/2`);
  assert.equal((await meta("")).resource, `${e.PUBLIC_URL}/api/mcp`);
  const r = await call(new Request(`${e.PUBLIC_URL}/api/mcp/claude-personal/cap/2`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }));
  assert.equal(r.status, 401);
  assert.match(r.headers.get("www-authenticate"), new RegExp(`resource_metadata="${e.PUBLIC_URL}/\\.well-known/oauth-protected-resource/api/mcp/claude-personal/cap/2"`));
});

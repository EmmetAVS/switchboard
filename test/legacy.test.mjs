// D-05: Ada's migration path. An agent-infra OAUTH_KV, made by the same library version under user "olduser" with
// props { identity, gid } on the resource https://hq.example.test/api/mcp, imports and keeps working on the same URL.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, memSql, connect, mcp, pkce, REDIRECT } from "./helpers.mjs";
const { OAuthProvider, getOAuthApi } = sb;

import { agentInfraGrant, HQ, ctx } from "./oldkv.mjs";

test("imported OAUTH_KV grants keep working on hq.example.test/api/mcp, mapped to an account", async () => {
  const old = await agentInfraGrant();
  const db = await freshDb(), e = { PUBLIC_URL: HQ, SETUP_SECRET: "test-setup-secret-0123456789-abcdef" };
  await sb.setSetting(db, "owner_id", "olduser");   // agent-infra's OAuth user id, kept in D1 (the import sets it)
  const res = await sb.importOauthKv(db, old.dump);
  assert.ok(res.imported >= 3);
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  // Before the alias exists, the legacy grant is refused, not guessed.
  assert.equal((await mcp(db, e, old.access, "/api/mcp").init()).status, 403);
  await sb.setIdentityAlias(db, "claude-main", "claude-personal");
  const c = mcp(db, e, old.access, "/api/mcp"); assert.equal((await c.init()).status, 200);
  const who = await c.tool("whoami");
  assert.equal(who.data.account, "claude-personal"); assert.equal(who.data.effective, "core");
  // The old refresh token still refreshes against the new Worker.
  const r = await sb.oauthFetch(new Request(`${HQ}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: old.refresh, client_id: old.clientId }) }), e, ctx, { db, fire: fetch });
  assert.equal(r.status, 200, await r.clone().text());
  // A legacy grant can't wander onto per-account URLs.
  assert.equal((await mcp(db, e, old.access, "/api/mcp/claude-personal").init()).status, 403);
  // New grants on the same instance get per-account URLs as usual.
  const fresh = await connect(db, e, { accountId: "claude-personal" });
  assert.equal((await mcp(db, e, fresh.token, "/api/mcp/claude-personal").init()).status, 200);
  assert.equal((await mcp(db, e, fresh.token, "/api/mcp").init()).status, 403);
});

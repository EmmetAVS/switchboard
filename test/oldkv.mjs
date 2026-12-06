// A stand-in for agent-infra's OAuth store: its provider options and KV, with one approved grant as identity "claude-main".
import { sb, memSql, pkce, REDIRECT } from "./helpers.mjs";
const { OAuthProvider, getOAuthApi } = sb;

export const HQ = "https://hq.example.test";
export const ctx = { waitUntil() {}, passThroughOnException() {} };

/** Plays agent-infra: its provider options, its KV, approves a grant as identity "claude-main". Returns the KV dump and token. */
export async function agentInfraGrant() {
  const src = memSql();
  await src.run("CREATE TABLE oauth_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, metadata TEXT, expires_at INTEGER)");
  const OAUTH_KV = sb.oauthKv(src);
  const opts = { apiRoute: "/api/mcp", apiHandler: { fetch: () => new Response("old") }, defaultHandler: { fetch: () => new Response("x") },
    authorizeEndpoint: "/api/oauth/authorize", tokenEndpoint: "/api/oauth/token", clientRegistrationEndpoint: "/api/oauth/register",
    scopesSupported: ["mailroom"], requiredScopes: ["mailroom"],
    resourceMetadata: { resource: `${HQ}/api/mcp`, authorization_servers: [HQ], bearer_methods_supported: ["header"], resource_name: "Mailroom" },
    accessTokenTTL: 900, refreshTokenTTL: 180 * 86400, refreshTokenIdleTTL: 60 * 86400 };
  const p = new OAuthProvider(opts), env = { OAUTH_KV };
  const reg = await (await p.fetch(new Request(`${HQ}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }), env, ctx)).json();
  const { verifier, challenge } = await pkce();
  const authReq = { responseType: "code", clientId: reg.client_id, redirectUri: REDIRECT, scope: ["mailroom"], state: "s", codeChallenge: challenge, codeChallengeMethod: "S256", resource: `${HQ}/api/mcp` };
  const { redirectTo } = await getOAuthApi(opts, env).completeAuthorization({ request: authReq, userId: "olduser", scope: ["mailroom"],
    props: { identity: "claude-main", gid: "legacygid01" }, metadata: { identity: "claude-main", gid: "legacygid01", clientName: "Claude" } });
  const code = new URL(redirectTo).searchParams.get("code");
  const tok = await (await p.fetch(new Request(`${HQ}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: reg.client_id, code_verifier: verifier, resource: `${HQ}/api/mcp` }) }), env, ctx)).json();
  const dump = (await src.all("SELECT k, v, metadata, expires_at FROM oauth_kv")).map((r) => ({ name: r.k, value: r.v,
    ...(r.metadata ? { metadata: JSON.parse(r.metadata) } : {}), ...(r.expires_at ? { expiration: r.expires_at } : {}) }));
  return { dump, access: tok.access_token, refresh: tok.refresh_token, clientId: reg.client_id };
}

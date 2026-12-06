// OAuth 2.1 for the MCP connector, on @cloudflare/workers-oauth-provider 1.3.0 (the version agent-infra runs, so an
// imported OAUTH_KV keeps working). Rules carried over from agent-infra: DCR with https-only redirect URIs and rate
// limits, PKCE, RFC 8707 resource binding, 15-minute access tokens, 180-day refresh sliding 60 days, a 24-hour sweep
// of clients nobody approved.
//
// The library binds every token to one canonical resource, `${PUBLIC_URL}/api/mcp`. Per-account URLs
// (/api/mcp/{account}, /api/mcp/{account}/cap/{n}) are path descendants of it; the switchboard binds a grant to its
// account and cap at consent (props) and refuses it on any other path (src/mcp/server.ts).
import { OAuthProvider, getOAuthApi, AuthorizationError, CimdFetchError, authorizationErrorRedirect } from "@cloudflare/workers-oauth-provider";
import type { Sql } from "../storage/sql";
import { oauthKv } from "../storage/oauth-kv";
import { MCP_BASE, handleMcp, GrantProps, parseMcpPath } from "../mcp/server";
import type { DocsBucket } from "../core/docs";
import type { FireFn } from "../core/runs";
import type { MailDeps } from "../mail/outbound";
import { auditStmt } from "../core/audit";
import { getAccount } from "../core/registry";
import { isLevel, LEVEL_NAMES } from "../policy/levels";
import { now, randomId, UserError } from "../core/ids";
import { ownerIdFor } from "../core/settings";

import type { Master } from "../core/secrets";
/** MASTER is the encryption root (core/secrets.ts masterFrom); SETUP_SECRET alone still works (tests, older callers). */
export interface OAuthEnv { PUBLIC_URL: string; SETUP_SECRET?: string; MASTER?: Master }
export const masterOf = (env: OAuthEnv): Master => env.MASTER ?? env.SETUP_SECRET ?? "";
export const SCOPE = "switchboard";
const PENDING_MS = 10 * 60 * 1000, INTENT_MS = 30 * 60 * 1000, UNAPPROVED_CLIENT_MS = 24 * 3600 * 1000;
const REG_PER_IP_HOUR = 10, REG_GLOBAL_HOUR = 60, REG_MAX_BODY = 8000;
// Callbacks one registration may list. Google's connected apps (Gemini) send six at once: /r/ and /a/ on each of three
// oauth-redirect*.googleusercontent.com hosts (developers.google.com/connected-apps/mcp/oauth). Each must still pass
// redirectAllowed, and the whole body stays under REG_MAX_BODY.
const REG_MAX_REDIRECT_URIS = 10;

// The OAuth library's user id for the owner: "owner", or the id an imported OAUTH_KV was made under (the old system's
// user id), kept as a D1 setting (set by the import), never as a Worker variable.
export const resourceUrl = (env: OAuthEnv) => `${env.PUBLIC_URL.replace(/\/$/, "")}${MCP_BASE}`;

/**
 * Per-account resources. The library binds tokens to the one canonical resource (`/api/mcp`), but each connector URL
 * advertises its own resource (RFC 9728 path-suffixed metadata), so a client's authorization request names the account
 * and cap it is connecting to. The switchboard reads that, binds the consent to it, and hands the library the
 * canonical resource. A grant still only works on its own path (src/mcp/server.ts).
 */
export const accountResourceUrl = (env: OAuthEnv, account: string, cap: number | null) => `${resourceUrl(env)}/${account}${cap ? `/cap/${cap}` : ""}`;
/** The account and cap a resource indicator names; null for the canonical resource; undefined if it is not ours. */
export function resourceTarget(env: OAuthEnv, r: string): { account: string; cap: number | null } | null | undefined {
  let u: URL; try { u = new URL(r); } catch { return undefined; }
  if (u.origin !== new URL(env.PUBLIC_URL).origin || u.search || u.hash) return undefined;
  const p = parseMcpPath(u.pathname.replace(/\/$/, "") || "/");
  if (!p) return undefined;
  return p.legacy ? null : { account: p.account, cap: p.cap };
}
/** Replaces per-account resource indicators with the canonical one the library knows. Unknown values are left for the library to refuse. */
function canonicalizeResources(env: OAuthEnv, params: URLSearchParams) {
  const vals = params.getAll("resource");
  if (!vals.length) return;
  params.delete("resource");
  for (const v of vals) params.append("resource", resourceTarget(env, v) ? resourceUrl(env) : v);
}

export interface ProviderDeps { db: Sql; fire: FireFn; clock?: () => number; mail?: MailDeps | null; sleep?: (ms: number) => Promise<void>; docs?: DocsBucket | null }

export function providerOptions(env: OAuthEnv, deps: ProviderDeps) {
  return {
    apiRoute: MCP_BASE,
    apiHandler: { fetch: (req: Request, _env: unknown, ctx: { props?: GrantProps }) =>
      handleMcp({ db: deps.db, master: masterOf(env), fire: deps.fire, clock: deps.clock, mail: deps.mail, sleep: deps.sleep, docs: deps.docs, publicUrl: env.PUBLIC_URL }, req, (ctx as any)?.props ?? {}) },
    // The library puts its helpers on the env it passes here (env.OAUTH_PROVIDER), so use that env, not ours.
    defaultHandler: { fetch: (req: Request, libEnv: OAuthEnv) => authorize(req, libEnv, deps.db) },
    authorizeEndpoint: "/api/oauth/authorize",
    tokenEndpoint: "/api/oauth/token",
    clientRegistrationEndpoint: "/api/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    clientIdMetadataDocumentFallback: false,
    scopesSupported: [SCOPE],
    requiredScopes: [SCOPE],
    resourceMetadata: { resource: resourceUrl(env), authorization_servers: [env.PUBLIC_URL.replace(/\/$/, "")], bearer_methods_supported: ["header"], resource_name: "Switchboard" },
    accessTokenTTL: 900,
    refreshTokenTTL: 180 * 86400, refreshTokenIdleTTL: 60 * 86400,
  };
}

/** The library reads env.OAUTH_KV; we hand it the D1-backed shim. */
export const oauthEnv = (env: OAuthEnv, db: Sql) => ({ ...env, OAUTH_KV: oauthKv(db) } as any);

export function isOAuthPath(p: string) {
  return p === MCP_BASE || p.startsWith(`${MCP_BASE}/`) || p.startsWith("/api/oauth/") || p.startsWith("/.well-known/oauth-");
}

export async function oauthFetch(req: Request, env: OAuthEnv, ctx: ExecutionContext, deps: ProviderDeps) {
  const url = new URL(req.url);
  const opts = providerOptions(env, deps);
  const provider = new OAuthProvider(opts as any);
  const kvEnv = oauthEnv(env, deps.db);
  if (url.pathname === "/api/oauth/revoke") req = new Request(new URL("/api/oauth/token", url), req);
  if (url.pathname === "/api/oauth/register" && req.method === "POST") {
    const sent = req.clone();
    const out = await regGuard(req, deps.db) ?? await provider.fetch(req, kvEnv, ctx);
    console.info("oauth registration", { method: "dcr", status: out.status });
    if (out.status >= 400) await logRefusedRegistration(sent, out);
    return out;
  }
  if (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname.startsWith(`/.well-known/oauth-protected-resource${MCP_BASE}`)) {
    const canonical = await provider.fetch(new Request(`${env.PUBLIC_URL.replace(/\/$/, "")}/.well-known/oauth-protected-resource${MCP_BASE}`, { headers: req.headers }), kvEnv, ctx);
    // A connector URL's own metadata names that connector as the resource, so the client asks for exactly it.
    const target = parseMcpPath(url.pathname.slice("/.well-known/oauth-protected-resource".length));
    if (!target || target.legacy || canonical.status !== 200) return canonical;
    const doc = await canonical.json() as Record<string, unknown>;
    return jsonRes({ ...doc, resource: accountResourceUrl(env, target.account, target.cap) }, 200, { "cache-control": "public, max-age=300" });
  }
  const isAuthorize = url.pathname === "/api/oauth/authorize" && req.method === "GET";
  const metadataId = isAuthorize ? metadataClientUrl(url.searchParams.get("client_id")) : null;
  if (metadataId && !publicMetadataId(metadataId)) return jsonRes({ error: "invalid_client", error_description: "Use a public HTTPS metadata URL without credentials, a query, or a fragment" }, 400);
  if (metadataId && await metadataLimited(req, deps.db, "authorize", 10, 60)) return metadataRateResponse();

  const contentType = req.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if ((url.pathname === "/api/oauth/token" || url.pathname === "/api/oauth/revoke") && req.method === "POST" && contentType === "application/x-www-form-urlencoded") {
    const form = new URLSearchParams(await req.clone().text());
    const clientIds = form.getAll("client_id").filter(Boolean);
    if (clientIds.length > 1) return jsonRes({ error: "invalid_request", error_description: "client_id must not be repeated" }, 400);
    // This authorization server requires the identifier alongside an assertion,
    // so issuer lookups go through the same validation as public client requests.
    if (form.has("client_assertion") && !clientIds.length) return jsonRes({ error: "invalid_client", error_description: "client_id is required with a client assertion" }, 400);
    const tokenMetadataId = metadataClientUrl(clientIds[0] ?? null) ?? metadataClientUrl(basicClientId(req));
    if (tokenMetadataId && !publicMetadataId(tokenMetadataId)) return jsonRes({ error: "invalid_client" }, 400);
    if (tokenMetadataId && await metadataLimited(req, deps.db, "token", 60, 180)) return metadataRateResponse();
    if (form.getAll("resource").some((r) => resourceTarget(env, r))) {
      canonicalizeResources(env, form);
      req = new Request(req.url, { method: "POST", headers: req.headers, body: form.toString() });
    }
  }
  const res = await provider.fetch(req, kvEnv, ctx);
  if (metadataId) console.info("oauth registration", { method: "cimd", status: res.status });
  // An unauthenticated call on a connector URL points the client at that connector's own metadata.
  const target = res.status === 401 && url.pathname.startsWith(`${MCP_BASE}/`) ? parseMcpPath(url.pathname) : null;
  const wa = res.headers.get("www-authenticate");
  if (target && !target.legacy && wa) {
    const h = new Headers(res.headers);
    h.set("www-authenticate", wa.replace(/resource_metadata="[^"]*"/, `resource_metadata="${env.PUBLIC_URL.replace(/\/$/, "")}/.well-known/oauth-protected-resource${url.pathname}"`));
    return exposeSessionId(url, new Response(res.body, { status: res.status, statusText: res.statusText, headers: h }));
  }
  return exposeSessionId(url, res);
}

/** A browser-based MCP client can only send the session id back if CORS lets its script read it; the library's list leaves it out. */
function exposeSessionId(url: URL, res: Response): Response {
  if (!(url.pathname === MCP_BASE || url.pathname.startsWith(`${MCP_BASE}/`)) || !res.headers.has("access-control-allow-origin")) return res;
  const h = new Headers(res.headers);
  h.set("access-control-expose-headers", [h.get("access-control-expose-headers"), "Mcp-Session-Id"].filter(Boolean).join(", "));
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers: h });
}

const jsonRes = (o: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const esc = (s: string) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function metadataClientUrl(clientId: string | null): URL | null {
  if (!clientId) return null;
  try {
    const url = new URL(clientId);
    return url.protocol === "https:" ? url : null;
  } catch { return null; }
}

function publicMetadataId(url: URL) {
  return url.href.length <= 512 && !url.username && !url.password && !url.href.includes("#") && !url.href.includes("?");
}

function basicClientId(req: Request): string | null {
  const auth = req.headers.get("authorization");
  const match = auth?.match(/^Basic[ \t]+([^ \t]+)$/i);
  if (!match) return null;
  try { return decodeURIComponent(atob(match[1]).split(":", 1)[0].replace(/\+/g, " ")); }
  catch { return null; }
}

/** Bound unauthenticated metadata work before the library can fetch a remote document. */
async function metadataLimited(req: Request, db: Sql, path: "authorize" | "token", perIp: number, global: number) {
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  const hour = Math.floor(now() / 3600000);
  const expiresAt = (hour + 2) * 3600;
  const bump = (bucket: string, max: number) => db.first<{ v: string }>(
    `INSERT INTO oauth_kv (k, v, expires_at) VALUES (?, '1', ?)
     ON CONFLICT(k) DO UPDATE SET v = CAST(v AS INTEGER) + 1 WHERE CAST(v AS INTEGER) < ? RETURNING v`,
    `rl:cimd:${path}:${hour}:${bucket}`, expiresAt, max,
  );
  return !await bump(`ip:${ip}`, perIp) || !await bump("all", global);
}

const metadataRateResponse = () => jsonRes({ error: "temporarily_unavailable", error_description: "too many metadata requests; try again later" }, 429, { "retry-after": "3600" });

async function regGuard(req: Request, db: Sql): Promise<Response | null> {
  const ip = req.headers.get("cf-connecting-ip") || "unknown", hour = Math.floor(Date.now() / 3600000);
  const kv = oauthKv(db);
  const bump = async (k: string, limit: number) => { const n = (+(await kv.get(k)) || 0) + 1; await kv.put(k, String(n), { expirationTtl: 7200 }); return n > limit; };
  if ((await bump(`rl:reg:${hour}:${ip}`, REG_PER_IP_HOUR)) || (await bump(`rl:reg:${hour}:all`, REG_GLOBAL_HOUR)))
    return jsonRes({ error: "temporarily_unavailable", error_description: "too many registrations; try again later" }, 429, { "retry-after": "3600" });
  const text = await req.clone().text();
  if (text.length > REG_MAX_BODY) return jsonRes({ error: "invalid_client_metadata", error_description: "metadata too large" }, 400);
  let meta: any; try { meta = JSON.parse(text); } catch { return jsonRes({ error: "invalid_client_metadata", error_description: "body must be JSON" }, 400); }
  const uris = meta?.redirect_uris;
  if (Array.isArray(uris) && uris.length > REG_MAX_REDIRECT_URIS)
    return jsonRes({ error: "invalid_redirect_uri", error_description: `at most ${REG_MAX_REDIRECT_URIS} redirect_uris per app` }, 400);
  const bad = !Array.isArray(uris) || !uris.length || uris.some((u: unknown) => typeof u !== "string" || !redirectAllowed(u));
  if (bad) return jsonRes({ error: "invalid_redirect_uri", error_description: "redirect_uris must be https URLs, or loopback http://127.0.0.1:{port}/… or http://[::1]:{port}/… for apps on a computer (RFC 8252); never 'localhost', credentials or fragments" }, 400);
  return null;
}

/**
 * One line in Workers Logs for a refused registration (ours or the library's): the logs keep no bodies, and the app
 * that was refused usually shows a vaguer reason. Callbacks are logged as origins only (a path can carry a user's id);
 * never the body, the client's name or a secret.
 */
async function logRefusedRegistration(sent: Request, res: Response) {
  const why = await res.clone().json().catch(() => null) as { error?: string; error_description?: string } | null;
  const text = await sent.text().catch(() => "");
  let meta: any = null; if (text.length <= REG_MAX_BODY) try { meta = JSON.parse(text); } catch { /* logged without it */ }
  const uris: unknown[] = Array.isArray(meta?.redirect_uris) ? meta.redirect_uris : [];
  const origin = (u: unknown) => { try { const x = new URL(String(u)); return (x.origin === "null" ? x.protocol : x.origin).slice(0, 100); } catch { return "(not a URL)"; } };
  console.warn("oauth registration refused", JSON.stringify({
    status: res.status, error: why?.error, reason: why?.error_description?.slice(0, 300), body_length: text.length,
    redirect_uris: uris.length, redirect_origins: [...new Set(uris.slice(0, 20).map(origin))],
    auth_method: typeof meta?.token_endpoint_auth_method === "string" ? meta.token_endpoint_auth_method.slice(0, 40) : undefined,
  }));
}

/** RFC 8252 §7.3 loopback: the IP literals only. "localhost" can be resolved elsewhere (§8.3), so it is refused. */
export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);
export function isLoopbackRedirect(u: string): boolean {
  try { const x = new URL(u); return x.protocol === "http:" && LOOPBACK_HOSTS.has(x.hostname); } catch { return false; }
}

/** https anywhere (with a dotted host), or http only on a loopback IP literal. Any port; no credentials or fragment. */
export function redirectAllowed(u: string): boolean {
  let x: URL;
  try { x = new URL(u); } catch { return false; }
  if (x.username || x.password || x.hash || u.includes("#")) return false;
  if (x.protocol === "https:") return x.hostname.includes(".") && !LOOPBACK_HOSTS.has(x.hostname);
  return isLoopbackRedirect(u);
}

/** /api/oauth/authorize: validate, park the request (single use, 10 minutes), send the browser to the owner's approval screen. */
async function authorize(req: Request, env: OAuthEnv, db: Sql): Promise<Response> {
  const url = new URL(req.url);
  if (url.pathname !== "/api/oauth/authorize" || req.method !== "GET") return new Response("not found", { status: 404 });
  const oauth = (env as any).OAUTH_PROVIDER;
  // The connector the client asked for (its per-account resource); the library itself only sees the canonical one.
  const asked = url.searchParams.getAll("resource").map((r) => resourceTarget(env, r));
  const target = asked.length === 1 && asked[0] ? asked[0] : null;
  if (asked.some((a) => a)) { const q = new URLSearchParams(url.search); canonicalizeResources(env, q); req = new Request(`${url.origin}${url.pathname}?${q}`, req); }
  try {
    const authReq = await oauth.parseAuthRequest(req);   // the library matches loopback redirects ignoring the port (RFC 8252 §7.3)
    // Defense in depth: the redirect this request uses must itself be allowed, and PKCE (S256) is required for every
    // client, confidential or not (the library requires it only for public clients).
    if (!redirectAllowed(authReq.redirectUri)) throw new AuthorizationError("invalid_request", { description: "redirect_uri is not allowed" });
    if (!authReq.codeChallenge || authReq.codeChallengeMethod !== "S256")
      throw new AuthorizationError("invalid_request", { description: "PKCE with S256 is required", redirectUri: authReq.redirectUri, state: authReq.state, issuer: authReq.issuer });
    const res = resourceUrl(env);
    if (authReq.resource && ![].concat(authReq.resource).every((r: string) => r === res))
      // (agent-infra passed one object here; 1.3.0's constructor takes (code, options).)
      throw new AuthorizationError("invalid_target", { description: "unknown resource", redirectUri: authReq.redirectUri, state: authReq.state, issuer: authReq.issuer });
    const client = await oauth.lookupClient(authReq.clientId);
    if (metadataClientUrl(authReq.clientId) && (!client || client.redirectUris.length > REG_MAX_REDIRECT_URIS || !client.redirectUris.every(redirectAllowed))) {
      throw new AuthorizationError("invalid_request", { description: "Client metadata lists invalid redirects" });
    }
    const id = randomId(32), t = now();
    await db.run("INSERT INTO oauth_pending (id, auth_request, client_id, client_name, redirect_host, account_id, cap, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      id, JSON.stringify(authReq), authReq.clientId, client?.clientName ?? "(unnamed app)", new URL(authReq.redirectUri).host, target?.account ?? null, target?.cap ?? null, t, t + PENDING_MS);
    return new Response(null, { status: 302, headers: { location: `${env.PUBLIC_URL.replace(/\/$/, "")}/?authorize=${id}`, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  } catch (e: any) {
    if (e instanceof CimdFetchError) return jsonRes({ error: "invalid_client", error_description: "Could not load valid client metadata" }, 400);
    if (e instanceof AuthorizationError && (e as any).redirectTo) return new Response(null, { status: 302, headers: { location: (e as any).redirectTo } });
    if (e instanceof AuthorizationError) return new Response(`<!doctype html><meta charset=utf-8><title>Sign-in error</title><p>${esc((e as any).description || "Invalid authorization request")}</p>`,
      { status: 400, headers: { "content-type": "text/html; charset=utf-8" } });
    throw e;
  }
}

// ---------- owner-side operations (called by the signed-in owner surface; phase 2 adds passkeys and the UI) ----------

/** Owner: "I'm about to add the connector for this account" (optionally capped). The next approval binds to it. */
export async function openConnectIntent(db: Sql, accountId: string, cap: number | null) {
  const acct = await getAccount(db, accountId);
  if (!acct || acct.status !== "active") throw new UserError("no such active account", "not_found");
  if (cap !== null && (!isLevel(cap) || cap >= acct.trust)) throw new UserError("a capped connector must be below the account's trust");
  const id = randomId(18), t = now();
  await db.run("INSERT INTO connect_intents (id, account_id, cap, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", id, accountId, cap, t, t + INTENT_MS);
  return { intent: id, connector_url_path: `${MCP_BASE}/${accountId}${cap ? `/cap/${cap}` : ""}`, expires_in_minutes: INTENT_MS / 60000 };
}

/** The newest open Connect intent for exactly this account and cap, if any. */
const MATCHING_INTENT_SQL = "SELECT id, account_id, cap FROM connect_intents WHERE used_at IS NULL AND expires_at > ? AND account_id = ? AND cap IS ? ORDER BY created_at DESC LIMIT 1";

/** Owner: what is waiting for approval. Each request carries the account and cap its app asked for, and whether a Connect is open for it. */
export async function pendingApprovals(db: Sql) {
  const t = now();
  const rows = await db.all<{ id: string; client_name: string; redirect_host: string; auth_request: string; account_id: string | null; cap: number | null; created_at: number }>(
    "SELECT id, client_name, redirect_host, auth_request, account_id, cap, created_at FROM oauth_pending WHERE expires_at > ? ORDER BY created_at", t);
  // A loopback redirect means an app on a computer (RFC 8252), not a website: the approval screen says so.
  const pending = [];
  for (const { auth_request, ...r } of rows) {
    const { redirectUri: uri, clientId } = JSON.parse(auth_request) as { redirectUri: string; clientId?: string };
    const loopback = isLoopbackRedirect(uri);
    const intent = r.account_id ? await db.first(MATCHING_INTENT_SQL, t, r.account_id, r.cap) : null;
    pending.push({ ...r, kind: loopback ? "native" : "web", redirect_host: loopback ? new URL(uri).hostname : r.redirect_host,
      metadata_host: metadataClientUrl(clientId ?? null)?.host ?? null,
      cap_name: r.cap ? LEVEL_NAMES[r.cap as 1 | 2] : null, connect_open: !!intent });
  }
  return { pending };
}

/**
 * Owner approves one parked request. It binds to the account and cap the app's own request named (its resource), never to
 * a choice made on the page, and only if the owner opened Connect for exactly that account and cap. Both are single use.
 */
export async function approveAuthorization(db: Sql, env: OAuthEnv, deps: { fire: FireFn }, pendingId: string) {
  const t = now();
  const p = await db.first<{ id: string; auth_request: string; client_id: string; client_name: string; redirect_host: string; account_id: string | null; cap: number | null; expires_at: number }>(
    "SELECT * FROM oauth_pending WHERE id = ?", pendingId);
  if (!p || p.expires_at <= t) throw new UserError("This approval request expired or was already used. Start the connection again from the app.", "not_found");
  if (!p.account_id) throw new UserError("This app did not say which connector it is connecting to. Add the connector with its full URL (…/api/mcp/<account>) and try again.", "forbidden");
  const intent = await db.first<{ id: string; account_id: string; cap: number | null }>(MATCHING_INTENT_SQL, t, p.account_id, p.cap);
  if (!intent) throw new UserError(`No Connect is open for ${p.account_id}${p.cap ? ` capped at ${LEVEL_NAMES[p.cap as 1 | 2]}` : ""}. Choose Connect${p.cap ? " (capped)" : ""} on that account in the dashboard, then retry from the app.`, "forbidden");
  const acct = await getAccount(db, intent.account_id);
  if (!acct || acct.status !== "active") throw new UserError("account is not active", "not_found");
  if (intent.cap !== null && intent.cap >= acct.trust) throw new UserError("a capped connector must be below the account's trust");
  // Consume both first (single use even under concurrency): the deletes/updates must each hit exactly one row.
  const del = await db.run("DELETE FROM oauth_pending WHERE id = ?", p.id);
  const use = await db.run("UPDATE connect_intents SET used_at = ? WHERE id = ? AND used_at IS NULL", t, intent.id);
  if (!del.changes || !use.changes) throw new UserError("already used", "conflict");
  const gid = randomId(12);
  const props: GrantProps = { gid, account: acct.id, cap: intent.cap };
  const helpers = getOAuthApi(providerOptions(env, { db, fire: deps.fire }) as any, oauthEnv(env, db));
  const { redirectTo } = await helpers.completeAuthorization({
    request: JSON.parse(p.auth_request), userId: await ownerIdFor(db), scope: [SCOPE], props,
    // Reusing a public CIMD identifier is normal across separately approved account and cap routes.
    revokeExistingGrants: !metadataClientUrl(p.client_id),
    metadata: { gid, account: acct.id, cap: intent.cap, clientName: p.client_name, redirectHost: p.redirect_host, approvedAt: new Date(t).toISOString() },
  });
  await db.batch([
    { sql: "INSERT INTO grants (gid, account_id, cap, client_id, client_name, legacy, created_at) VALUES (?, ?, ?, ?, ?, 0, ?)", params: [gid, acct.id, intent.cap, p.client_id, p.client_name, t] },
    auditStmt({ actor: "owner", account_id: acct.id, action: "grants.approve", decision: "allow", detail: { gid, cap: intent.cap ? LEVEL_NAMES[intent.cap as 1 | 2] : null, client: p.client_name, host: p.redirect_host } }, t),
  ]);
  return { redirectTo, gid, account: acct.id, cap: intent.cap };
}

export async function denyAuthorization(db: Sql, pendingId: string) {
  const p = await db.first<{ auth_request: string }>("SELECT auth_request FROM oauth_pending WHERE id = ?", pendingId);
  if (!p) throw new UserError("no such request", "not_found");
  await db.run("DELETE FROM oauth_pending WHERE id = ?", pendingId);
  return { redirectTo: authorizationErrorRedirect(JSON.parse(p.auth_request), "access_denied") };
}

/** Owner: revoking a grant stops its tokens at once (library revoke) and in the switchboard (grants.revoked_at). */
export async function revokeGrant(db: Sql, env: OAuthEnv, gid: string) {
  const helpers = getOAuthApi(providerOptions(env, { db, fire: fetch }) as any, oauthEnv(env, db));
  let cursor: string | undefined, found = false;
  do {
    const r = await helpers.listUserGrants(await ownerIdFor(db), { cursor, limit: 100 });
    for (const g of r.items) if ((g.metadata as any)?.gid === gid) { await helpers.revokeGrant(g.id, await ownerIdFor(db)); found = true; }
    cursor = r.cursor;
  } while (cursor);
  await db.batch([
    { sql: "UPDATE grants SET revoked_at = ? WHERE gid = ?", params: [now(), gid] },
    auditStmt({ actor: "owner", action: "grants.revoke", decision: "allow", detail: { gid, library_grant_found: found } }),
  ]);
  return { revoked: gid };
}

// (the cron's client sweep lives in core/housekeeping.ts: one SQL statement per page, no library calls)

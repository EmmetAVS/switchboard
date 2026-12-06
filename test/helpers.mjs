import { DatabaseSync } from "node:sqlite";
import * as sb from "./.build/sb.mjs";
export { sb };

/** The Sql interface over node:sqlite: the same adapter shape the exit path (DESIGN D-16) uses. */
export function memSql(filename = ":memory:") {
  const db = new DatabaseSync(filename);
  const norm = (rows) => rows.map((r) => ({ ...r }));
  const sql = {
    raw: db,
    async all(q, ...p) { return norm(db.prepare(q).all(...p)); },
    async first(q, ...p) { const r = db.prepare(q).get(...p); return r ? { ...r } : null; },
    async run(q, ...p) { const r = db.prepare(q).run(...p); return { changes: Number(r.changes) }; },
    async batch(stmts) {
      db.exec("BEGIN");
      try { const out = []; for (const s of stmts) out.push(norm(db.prepare(s.sql).all(...(s.params ?? [])))); db.exec("COMMIT"); return out; }
      catch (e) { db.exec("ROLLBACK"); throw e; }
    },
  };
  return sql;
}

export async function freshDb() { sb.resetMigrationCache(); const db = memSql(); await sb.migrate(db); return db; }

export const SECRET = "test-setup-secret-0123456789-abcdef";
export const PUBLIC_URL = "https://sb.example.test";
export const env = (extra = {}) => ({ PUBLIC_URL, SETUP_SECRET: SECRET, ...extra });

/** A fetch stub that records wake fires. */
export function fireRecorder(status = 200) {
  const calls = [];
  const fire = async (url, init) => { calls.push({ url, init, body: JSON.parse(init.body) }); return new Response("{}", { status }); };
  return { fire, calls };
}

const b64u = (u8) => Buffer.from(u8).toString("base64url");
export async function pkce() {
  const verifier = b64u(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64u(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

const ctx = { waitUntil() {}, passThroughOnException() {} };
export const REDIRECT = "https://claude.ai/api/mcp/auth_callback";

/** Drives the real OAuth library end to end and returns an access token bound to (account, cap). */
export async function connect(db, e, { accountId, cap = null, fire = async () => new Response("{}") }) {
  const call = (req) => sb.oauthFetch(req, e, ctx, { db, fire });
  const reg = await call(new Request(`${e.PUBLIC_URL}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }) }));
  if (reg.status !== 201) throw new Error(`register ${reg.status} ${await reg.text()}`);
  const client = await reg.json();
  const { verifier, challenge } = await pkce();
  // What a real client sends: the resource its connector URL's metadata names (per account, per cap).
  const resource = `${e.PUBLIC_URL}/api/mcp/${accountId}${cap ? `/cap/${cap}` : ""}`;
  const q = new URLSearchParams({ response_type: "code", client_id: client.client_id, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: "S256", scope: "switchboard", state: "s1", resource });
  const auth = await call(new Request(`${e.PUBLIC_URL}/api/oauth/authorize?${q}`));
  if (auth.status !== 302) throw new Error(`authorize ${auth.status} ${await auth.text()}`);
  const pendingId = new URL(auth.headers.get("location")).searchParams.get("authorize");
  await sb.openConnectIntent(db, accountId, cap);
  const approved = await sb.approveAuthorization(db, e, { fire }, pendingId);
  const code = new URL(approved.redirectTo).searchParams.get("code");
  const tok = await call(new Request(`${e.PUBLIC_URL}/api/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: client.client_id, code_verifier: verifier, resource }) }));
  if (tok.status !== 200) throw new Error(`token ${tok.status} ${await tok.text()}`);
  const t = await tok.json();
  return { token: t.access_token, refresh: t.refresh_token, gid: approved.gid, clientId: client.client_id };
}

/** An MCP client for one token and path: initialize once, then call tools. */
export function mcp(db, e, token, pathname, fire = async () => new Response("{}"), mail = null, clock = undefined, docs = null, initialSession = null) {
  let session = initialSession, id = 0;
  const send = async (method, params, { noSession = false } = {}) => {
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}`, "mcp-protocol-version": "2025-11-25" };
    if (session && !noSession) headers["mcp-session-id"] = session;
    const res = await sb.oauthFetch(new Request(`${e.PUBLIC_URL}${pathname}`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) }), e, ctx, { db, fire, mail, clock, docs });
    const text = await res.text();
    let body = null; try { body = JSON.parse(text); } catch {}
    if (method === "initialize" && res.headers.get("mcp-session-id")) session = res.headers.get("mcp-session-id");
    return { status: res.status, body, text };
  };
  return {
    send,
    async init() { return send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "test", version: "1" } }); },
    async tool(name, args = {}, opts) {
      const r = await send("tools/call", { name, arguments: args }, opts);
      if (r.status !== 200) return { status: r.status, error: r.body ?? r.text };
      const res = r.body.result;
      return { status: 200, isError: !!res.isError, data: JSON.parse(res.content[0].text) };
    },
    get session() { return session; },
  };
}

/** An in-memory R2 bucket: the four calls the docs store makes. */
export function memBucket() {
  const m = new Map();
  return {
    m,
    async put(key, value) { m.set(key, value instanceof Uint8Array ? value : new TextEncoder().encode(String(value))); return {}; },
    async get(key) { const v = m.get(key); return v ? { body: new Response(v).body, arrayBuffer: async () => v.buffer, text: async () => new TextDecoder().decode(v) } : null; },
    async delete(keys) { for (const k of Array.isArray(keys) ? keys : [keys]) m.delete(k); },
    async list({ prefix = "", delimiter } = {}) {
      const keys = [...m.keys()].filter((k) => k.startsWith(prefix)).sort(), objects = [], pre = new Set();
      for (const key of keys) { const i = delimiter ? key.slice(prefix.length).indexOf(delimiter) : -1; if (i >= 0) pre.add(prefix + key.slice(prefix.length, prefix.length + i + 1)); else objects.push({ key, size: m.get(key).length }); }
      return { objects, delimitedPrefixes: [...pre], truncated: false };
    },
  };
}

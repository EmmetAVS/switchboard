// The cron must stay under Workers Free's 10 ms CPU regardless of how many OAuth clients exist (DESIGN D-04):
// one D1 round trip per run, bounded statements, and a cursor in D1 that walks the clients a page at a time.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect } from "./helpers.mjs";

const ctx = { waitUntil() {} }, DAY = 86400;
function counting(raw) {
  const c = { n: 0 };
  const w = (f) => (...a) => { c.n++; return f(...a); };
  return { c, db: { ...raw, all: w(raw.all), first: w(raw.first), run: w(raw.run), batch: w(raw.batch) } };
}
// One client is registered through the real library (so the stored record shape is the library's own); the rest are
// copies of that record under other ids, because registration is rate limited per IP.
async function register(db, e, i) {
  const id = (await db.first("SELECT v FROM oauth_kv WHERE k >= 'client:' AND k < 'client;' LIMIT 1")) ? null : "real";
  if (id === "real") {
    const r = await sb.oauthFetch(new Request(`${e.PUBLIC_URL}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "c0", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"], token_endpoint_auth_method: "none" }) }), e, ctx, { db, fire: async () => new Response("{}") });
    assert.equal(r.status, 201); return (await r.json()).client_id;
  }
  const tpl = await db.first("SELECT v FROM oauth_kv WHERE k >= 'client:' AND k < 'client;' LIMIT 1"), rec = JSON.parse(tpl.v);
  const cid = `clone-${i}`; rec.clientId = cid;
  await db.run("INSERT INTO oauth_kv (k, v) VALUES (?, ?)", `client:${cid}`, JSON.stringify(rec)); return cid;
}
const backdate = (db, id, secs) => db.run("UPDATE oauth_kv SET v = json_set(v, '$.registrationDate', ?) WHERE k = ?", Math.floor(Date.now() / 1000) - secs, `client:${id}`);
const exists = async (db, id) => !!(await db.first("SELECT 1 FROM oauth_kv WHERE k = ?", `client:${id}`));

test("client sweep: old never-approved clients go, approved and recent ones stay, in pages with a D1 cursor, one round trip per run", async () => {
  const raw = await freshDb(), e = env(), { c, db } = counting(raw);
  await sb.createAccount(raw, { provider: "claude", label: "personal", trust: 3 });
  const granted = (await connect(raw, e, { accountId: "claude-personal" })).clientId;
  const ids = []; for (let i = 0; i < 130; i++) ids.push(await register(raw, e, i));
  const recent = ids.slice(0, 10), old = ids.slice(10);
  for (const id of old) await backdate(raw, id, 2 * DAY);
  await backdate(raw, granted, 5 * DAY);   // old but holds a grant

  const seen = [];
  for (let run = 1; run <= 4; run++) {
    c.n = 0; const r = await sb.runHousekeeping(db);
    assert.equal(c.n, 1, `run ${run}: one round trip`); assert.equal(r.round_trips, 1);
    seen.push(r.client_cursor);
  }
  for (const id of old) assert.equal(await exists(raw, id), false, "old client without a grant is deleted");
  for (const id of [...recent, granted]) assert.equal(await exists(raw, id), true, "recent or granted client is kept");
  assert.ok(seen.some((s) => s === ""), "the cursor wrapped to the start after the last page");
  assert.ok(seen[0] !== "", "the first run only covered a page, not every client");
});

test("a run touches at most one page of clients, however many exist", async () => {
  const raw = await freshDb(), e = env();
  const ids = []; for (let i = 0; i < 120; i++) { const id = await register(raw, e, i); ids.push(id); await backdate(raw, id, 2 * DAY); }
  await sb.runHousekeeping(raw);
  const left = (await raw.all("SELECT k FROM oauth_kv WHERE k >= 'client:' AND k < 'client;'")).length;
  assert.equal(left, 120 - sb.CLIENT_PAGE, "exactly one page (50) was swept in the first run");
});

test("expiry work is bounded and cheap: approvals, deadlines, expired KV rows, old sessions, parked authorizations", async () => {
  const raw = await freshDb(), { c, db } = counting(raw), t = Date.now();
  for (let i = 0; i < 20; i++) await raw.run("INSERT INTO oauth_kv (k, v, expires_at) VALUES (?, 'x', ?)", `tmp:${i}`, Math.floor(t / 1000) - 5);
  await raw.run("INSERT INTO oauth_kv (k, v, expires_at) VALUES ('tmp:live', 'x', ?)", Math.floor(t / 1000) + 600);
  await raw.run("INSERT INTO oauth_pending (id, auth_request, client_id, redirect_host, created_at, expires_at) VALUES ('p1', '{}', 'c', 'h', ?, ?)", t - 9e5, t - 1);
  await raw.run("INSERT INTO oauth_pending (id, auth_request, client_id, redirect_host, created_at, expires_at) VALUES ('p2', '{}', 'c', 'h', ?, ?)", t, t + 9e5);
  c.n = 0; await sb.runHousekeeping(db); assert.equal(c.n, 1);
  assert.equal((await raw.all("SELECT k FROM oauth_kv WHERE k LIKE 'tmp:%'")).length, 1);
  assert.deepEqual((await raw.all("SELECT id FROM oauth_pending")).map((r) => r.id), ["p2"]);
  assert.ok(sb.housekeepingStmts(t).length <= 11, "a fixed number of statements");   // 11th: is an owner request due to expire (D-29)
});

test("cron entry: a first run before any request migrates and succeeds", async () => {
  sb.resetMigrationCache();
  const { memSql } = await import("./helpers.mjs"); const raw = memSql();
  const d1 = { prepare: (sql) => ({ bind: (...p) => ({ all: async () => ({ results: await raw.all(sql, ...p) }), first: async () => raw.first(sql, ...p), run: async () => ({ meta: { changes: (await raw.run(sql, ...p)).changes } }), _s: { sql, p } }) }),
    batch: async (ps) => (await raw.batch(ps.map((x) => ({ sql: x._s.sql, params: x._s.p })))).map((results) => ({ results })) };
  await sb.worker.scheduled({}, { DB: d1, SETUP_SECRET: "x".repeat(32), PUBLIC_URL: "auto" }, { waitUntil: (p) => (ctx.p = p) });
  await ctx.p;
  assert.ok(await raw.first("SELECT 1 FROM schema_version"));
});

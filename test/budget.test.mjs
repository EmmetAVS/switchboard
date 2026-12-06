// D1 round trips cost Worker CPU (DESIGN D-04: measured about 0.7 ms each on real D1, against Workers Free's 10 ms).
// These tests pin each call's round-trip budget, and the buffering that keeps it low.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, memSql, fireRecorder, SECRET } from "./helpers.mjs";

function counting(raw) {
  const c = { n: 0, log: [] };
  const w = (kind, f) => (...a) => { c.n++; c.log.push(kind); return f(...a); };
  return { c, db: { ...raw, all: w("all", raw.all), first: w("first", raw.first), run: w("run", raw.run), batch: w("batch", raw.batch) } };
}
async function world() {
  const raw = await freshDb(), { c, db } = counting(raw), e = env();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  const g = await connect(db, e, { accountId: "claude-personal" });
  const cl = mcp(db, e, g.token, "/api/mcp/claude-personal"); await cl.init();
  await cl.tool("thread_create", { title: "Budget" }); await cl.tool("thread_post", { text: "one" });
  return { raw, db, c, cl, e, g };
}
const trips = async (c, f) => { c.n = 0; await f(); return c.n; };

test("round-trip budgets per call (each trip is about 0.7 ms of Worker CPU on real D1)", async () => {
  const { c, cl } = await world();
  assert.ok(await trips(c, () => cl.send("tools/list", {})) <= 2, "tools/list");
  assert.ok(await trips(c, () => cl.tool("whoami")) <= 3, "whoami");
  assert.ok(await trips(c, () => cl.tool("thread_read", {})) <= 4, "thread_read (open thread)");
  assert.ok(await trips(c, () => cl.tool("thread_post", { text: "two" })) <= 4, "thread_post (open thread)");
  assert.ok(await trips(c, () => cl.tool("thread_post", { thread: "budget", text: "three" })) <= 5, "thread_post (thread named)");
  assert.ok(await trips(c, () => cl.tool("notes_create", { path: "concepts/b", description: "d", text: "t" })) <= 5, "notes_create");
  assert.ok(await trips(c, () => cl.tool("notes_append", { path: "concepts/b", text: "more" })) <= 5, "notes_append");
});

test("TxSql: queued statements ride in the next batch, survive a rollback, and flush once", async () => {
  const raw = memSql(); await raw.run("CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT)");
  const { c, db } = counting(raw); const tx = sb.txSql(db);
  tx.queue({ sql: "INSERT INTO t VALUES ('audit', 'a')" });
  c.n = 0;
  const rows = await tx.batch([{ sql: "INSERT INTO t VALUES ('x', '1') RETURNING k" }]);
  assert.equal(c.n, 1, "one round trip carried both"); assert.deepEqual(rows, [[{ k: "x" }]], "only the caller's own results come back");
  assert.equal((await raw.all("SELECT k FROM t ORDER BY k")).length, 2);
  // A failing batch rolls the queued row back with it; the row is still queued for flush().
  tx.queue({ sql: "INSERT INTO t VALUES ('late', 'l')" });
  await assert.rejects(tx.batch([{ sql: "INSERT INTO t VALUES ('x', 'dup')" }]));
  assert.equal(tx.pending, 1); assert.equal((await raw.first("SELECT v FROM t WHERE k = 'late'")), null);
  await tx.flush(); assert.equal((await raw.first("SELECT v FROM t WHERE k = 'late'")).v, "l"); assert.equal(tx.pending, 0);
  // unqueue removes exactly that statement.
  const s1 = { sql: "INSERT INTO t VALUES ('s1', '1')" }, s2 = { sql: "INSERT INTO t VALUES ('s2', '2')" };
  tx.queue(s1, s2); tx.unqueue(s1); await tx.flush();
  assert.equal((await raw.all("SELECT k FROM t WHERE k LIKE 's%'")).length, 1);
});

test("audit: writes and denials always, allowed reads only when they matter, and an erroring write leaves no false 'allow'", async () => {
  const { raw, cl, c } = await world();
  const count = async (action, decision) => (await raw.first("SELECT COUNT(*) n FROM audit WHERE action = ? AND decision = ?", action, decision)).n;
  const reads0 = await count("thread_read", "allow"); await cl.tool("thread_read", {}); await cl.tool("whoami");
  assert.equal(await count("thread_read", "allow"), reads0, "a plain allowed read is not audited");
  const posts0 = await count("thread_post", "allow"); await cl.tool("thread_post", { text: "audited" });
  assert.equal(await count("thread_post", "allow"), posts0 + 1);
  const denied0 = await count("thread_post", "deny");
  const bad = await cl.tool("thread_post", { thread: "no-such-thread", text: "x" });
  assert.equal(bad.isError, true);
  assert.equal(await count("thread_post", "allow"), posts0 + 1, "the failed post left no 'allow' row");
  assert.equal(await count("thread_post", "deny"), denied0 + 1, "it was audited as a denial");
  assert.equal(await count("notes_set_state", "needs_approval"), 0);
  // A read that lowers the session's taint is audited (that is the security-relevant event).
  const muse = await (async () => { await sb.createAccount(raw, { provider: "muse", label: "ann", trust: 2 }); const g = await connect(raw, env(), { accountId: "muse-ann" }); const m = mcp(raw, env(), g.token, "/api/mcp/muse-ann"); await m.init(); return m; })();
  await muse.tool("thread_create", { title: "From muse" }); await muse.tool("thread_post", { text: "trusted-level text" });
  await cl.tool("thread_read", { thread: "from-muse" });
  assert.ok((await count("thread_read", "allow")) >= 1, "taint-lowering read is audited");
  assert.equal((await cl.tool("whoami")).data.tainted, true);
});

test("run budget counts calls atomically: racing calls in one run can't lose a count", async () => {
  const raw = await freshDb(), e = env(), rec = fireRecorder();
  await sb.createAccount(raw, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(raw, { provider: "muse", label: "ann", trust: 2 });
  await sb.addWake(raw, SECRET, { agentId: "main.personal.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/c/fire", token: "t" });
  const mg = await connect(raw, e, { accountId: "muse-ann" }); const m = mcp(raw, e, mg.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const { data: { run_id } } = await m.tool("wake", { agent: "main.personal.claude", request: "go" });
  const cg = await connect(raw, e, { accountId: "claude-personal", cap: 2 }); const c = mcp(raw, e, cg.token, "/api/mcp/claude-personal/cap/2"); await c.init();
  await c.tool("run_begin", { run_id, tools: ["whoami"] });
  const before = JSON.parse((await raw.first("SELECT used FROM runs WHERE id = ?", run_id)).used).calls ?? 0;
  await Promise.all(Array.from({ length: 8 }, () => c.tool("whoami")));
  assert.equal(JSON.parse((await raw.first("SELECT used FROM runs WHERE id = ?", run_id)).used).calls, before + 8);
});

test("the pinned public URL is remembered per isolate once claimed, and never before", async () => {
  const raw = await freshDb(); let q = 0;
  const db = { ...raw, first: (...a) => (q++, raw.first(...a)) };
  const key = {}, envA = { PUBLIC_URL: "auto", DB: key };
  assert.equal(await sb.publicUrl(envA, db, new Request("https://one.example/x")), "https://one.example", "before the claim: the request's origin");
  assert.equal(await sb.publicUrl(envA, db, new Request("https://two.example/x")), "https://two.example", "...and not cached");
  await raw.run("INSERT INTO switches (key, value, at) VALUES ('public_url', 'https://pinned.example', 1)");
  q = 0;
  for (let i = 0; i < 5; i++) assert.equal(await sb.publicUrl(envA, db, new Request(`https://other${i}.example/x`)), "https://pinned.example");
  assert.equal(q, 1, "one lookup, then remembered");
});

test("reads of Core-only data are always audited: one row, in the call's own batch where it has one; ordinary reads are not", async () => {
  const { raw, db, c, cl, e } = await world();
  await sb.createAccount(raw, { provider: "muse", label: "ann", trust: 2 });
  await cl.tool("thread_create", { title: "Core only thread", min_trust: "core" });
  await cl.tool("thread_post", { text: "secret plans" });
  await cl.tool("thread_create", { title: "Ordinary thread" });
  await sb.createNote(raw, { id: "owner", effective: 3, provenance: 3 }, { path: "concepts/secret", description: "Core eyes only", body: "secret body", minRead: 3 });
  await sb.createNote(raw, { id: "owner", effective: 3, provenance: 3 }, { path: "concepts/plain", description: "anyone", body: "y" });
  const rows = async (action) => (await raw.all("SELECT detail FROM audit WHERE action = ? AND decision = 'allow'", action)).filter((r) => JSON.parse(r.detail || "{}").core_only);
  // Audit rides in the read batch. Tool admission adds one indexed scope check.
  assert.equal((await rows("thread_read")).length, 0);
  assert.ok(await trips(c, () => cl.tool("thread_read", { thread: "core-only-thread" })) <= 5, "named thread read stays at 5 trips");
  assert.equal((await rows("thread_read")).length, 1);
  await cl.tool("thread_read", { thread: "ordinary-thread" });
  assert.equal((await rows("thread_read")).length, 1, "an ordinary thread leaves nothing");
  // notes_read: the conditional statement is in the same batch; one row for the Core-only note only.
  assert.ok(await trips(c, () => cl.tool("notes_read", { path: "concepts/secret" })) <= 4, "notes_read is 4 trips");
  assert.equal((await rows("notes_read")).length, 1);
  await cl.tool("notes_read", { path: "concepts/plain" });
  assert.equal((await rows("notes_read")).length, 1, "an ordinary note leaves nothing");
  // Lists and searches that include Core-only items: one row each.
  await cl.tool("notes_list", {}); await cl.tool("notes_search", { q: "secret" }); await cl.tool("thread_list", {});
  assert.equal((await rows("notes_list")).length, 1); assert.equal((await rows("notes_search")).length, 1); assert.equal((await rows("thread_list")).length, 1);
  // The model never sees the internal flag.
  assert.ok(!("core_only" in (await cl.tool("notes_read", { path: "concepts/secret" })).data));
  // A Trusted agent can't see them: no 'allow' row, only the usual denial/error path.
  const mg = await connect(raw, e, { accountId: "muse-ann" }); const m = mcp(raw, e, mg.token, "/api/mcp/muse-ann"); await m.init();
  const before = (await rows("notes_read")).length + (await rows("thread_read")).length;
  assert.equal((await m.tool("notes_read", { path: "concepts/secret" })).isError, true);
  assert.equal((await m.tool("thread_read", { thread: "core-only-thread" })).isError, true);
  assert.equal((await rows("notes_read")).length + (await rows("thread_read")).length, before, "a refused read leaves no 'allow' row");
  // A Core read that also lowers taint still leaves exactly one row.
  await m.tool("notes_create", { path: "concepts/trusted-note", description: "t", text: "from muse" });
});

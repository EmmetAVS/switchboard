// The sessionless floor (DESIGN D-27): without an Mcp-Session-Id, writes are judged and stamped at the lowest trust of
// anything the account could have read.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

const MUSE = "ann@muse.example", CAP_URL = "https://api.anthropic.com/v1/claude_code/routines/capped/fire";

async function world() {
  const db = await freshDb(), e = env(), rec = fireRecorder();
  const mail = { domain: "agents.example.test", outside: "resend", async send() { return {}; } };
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "chatgpt", label: "personal", trust: 2 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.setAccountMailbox(db, "muse-ann", MUSE);
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: MUSE });
  const connectors = {};
  const client = async (account, { cap = null, session = true } = {}) => {
    const key = `${account}/${cap}`;
    connectors[key] ??= await connect(db, e, { accountId: account, cap });
    const c = mcp(db, e, connectors[key].token, `/api/mcp/${account}${cap ? `/cap/${cap}` : ""}`, rec.fire, mail);
    if (session) await c.init();
    return c;
  };
  /** What a sessionless write by this account would be judged and stamped at. */
  const floor = async (account) => (await (await client(account, { session: false })).tool("whoami")).data.effective;
  return { db, e, rec, mail, client, floor };
}
const low = (db) => db.first(`SELECT (SELECT COUNT(*) FROM threads WHERE provenance < 2) + (SELECT COUNT(*) FROM messages WHERE provenance < 2)
  + (SELECT COUNT(*) FROM entries WHERE provenance < 2) AS n`).then((r) => r.n);

test("a sessionless wake from a Trusted account to a Trusted agent is allowed while no Limited content exists, and requires a genuine cap once some is visible", async () => {
  const { db, rec, client, floor } = await world();
  const bare = await client("chatgpt-personal", { session: false });
  assert.equal(await floor("chatgpt-personal"), "trusted");
  const ok = await bare.tool("wake", { agent: "main.ann.muse", request: "hello" });
  assert.equal(ok.isError, false, JSON.stringify(ok.data)); assert.equal(ok.data.cap, "trusted");
  assert.equal((await db.first("SELECT provenance FROM messages WHERE run_id = ? ORDER BY seq LIMIT 1", ok.data.run_id)).provenance, 2, "stamped at the floor");
  assert.equal(await low(db), 0, "this path creates no Limited content");
  assert.equal((await db.first("SELECT COUNT(*) n FROM approvals")).n, 0);

  await sb.createNote(db, { id: "owner", effective: 3, provenance: 1 }, { path: "concepts/outside", description: "from outside", body: "b" });
  assert.equal(await floor("chatgpt-personal"), "limited");
  const n = rec.calls.length;
  const held = await bare.tool("wake", { agent: "main.ann.muse", request: "hello again" });
  assert.equal(held.data.status, "needs capped connector"); assert.equal(held.data.effective, "limited"); assert.equal(held.data.approval_id, undefined);
  assert.equal(rec.calls.length, n);
  assert.equal((await db.first("SELECT COUNT(*) n FROM runs")).n, 1, "nothing fired");
});

test("sessionless writes are judged and stamped at the floor; whoami and tools/list say so", async () => {
  const { db, client } = await world();
  await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Board", minTrust: 1 });
  const core = await client("claude-personal", { session: false });
  // Nothing below Core yet: a Core account writes at Core without a session.
  assert.equal((await core.tool("notes_create", { path: "concepts/a", description: "d", text: "t" })).isError, false);
  assert.equal((await db.first("SELECT provenance FROM entries WHERE note_path = 'concepts/a'")).provenance, 3);
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 2 }, { path: "concepts/trusted", description: "d", body: "b" });
  const who = (await core.tool("whoami")).data;
  assert.equal(who.effective, "trusted"); assert.equal(who.tainted, true);
  assert.equal((await core.tool("thread_post", { thread: "board", text: "hi" })).isError, false);
  assert.equal((await db.first("SELECT provenance FROM messages ORDER BY rowid DESC LIMIT 1")).provenance, 2);
  const state = await core.tool("notes_set_state", { path: "concepts/a", state: "s" });
  assert.equal(state.data.status, "needs owner"); assert.equal(state.data.effective, "trusted");
  const listed = (await core.send("tools/list", {})).body.result.tools.find((x) => x.name === "notes_set_state");
  assert.match(listed.description, /needs the owner's approval/);
  // A Trusted account at floor Limited: appends nothing it may not, and what it may post is stamped Limited.
  await sb.createThread(db, { id: "owner", effective: 1 }, { title: "Low", minTrust: 1 });
  const gpt = await client("chatgpt-personal", { session: false });
  assert.equal((await gpt.tool("notes_create", { path: "concepts/b", description: "d", text: "t" })).data.status, "needs owner");
  assert.equal((await gpt.tool("thread_post", { thread: "board", text: "from gpt" })).isError, false);
  assert.equal((await db.first("SELECT provenance FROM messages ORDER BY rowid DESC LIMIT 1")).provenance, 1);
});

test("session behaviour is unchanged: a session is held to what it read, not to what it could have read", async () => {
  const { db, client } = await world();
  await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Board", minTrust: 1 });
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 1 }, { path: "concepts/outside", description: "d", body: "b" });
  const c = await client("claude-personal");
  assert.equal((await c.tool("whoami")).data.effective, "core");
  assert.equal((await c.tool("thread_post", { thread: "board", text: "unread" })).isError, false);
  assert.equal((await db.first("SELECT provenance FROM messages ORDER BY rowid DESC LIMIT 1")).provenance, 3);
  await c.tool("notes_read", { path: "concepts/outside" });
  assert.equal((await c.tool("whoami")).data.effective, "limited");
});

// One row of every kind of content, all at Core; then each trust column in turn is lowered on its own.
const SEED = [
  "INSERT INTO threads (id, short_id, slug, title, min_trust, created_by, created_at, last_seq, provenance) VALUES ('t1', 's1', 'one', 'One', {min}, 'owner', 1, 0, {threads.provenance})",
  "INSERT INTO messages (thread_id, seq, mid, author, provenance, kind, body, created_at) VALUES ('t1', 1, 'm1', 'owner', {messages.provenance}, 'msg', 'x', 1)",
  "INSERT INTO notes (path, description, description_provenance, state, state_provenance, min_read, created_by, created_at, updated_at) VALUES ('concepts/x', 'd', {notes.description_provenance}, 's', {notes.state_provenance}, {min}, 'owner', 1, 1)",
  "INSERT INTO entries (note_path, author, provenance, source, body, created_at) VALUES ('concepts/x', 'owner', {entries.provenance}, 'chat', 'b', 1)",
  "INSERT INTO docs (slug, title, min_read, provenance, created_by, created_at, updated_at) VALUES ('d1', 'D', {min}, {docs.provenance}, 'owner', 1, 1)",
  "INSERT INTO doc_versions (slug, version, name, type, size, sha256, r2_key, text_status, text_source, text_provenance, by, provenance, created_at) VALUES ('d1', 1, 'd.md', 'text/markdown', 1, 'x', 'k', 'ok', 'supplied', {doc_versions.text_provenance}, 'owner', {doc_versions.provenance}, 1)",
];
const seed = async (db, lowered, level, min) => {
  for (const sql of SEED) await db.run(sql.replace(/\{min\}/g, min).replace(/\{([a-z_]+\.[a-z_]+)\}/g, (_, k) => (k === lowered ? level : 3)));
};

test("every kind of content an agent can read lowers the floor, only where the account can see it", async () => {
  const columns = sb.FLOOR_SOURCES.map(([col, table]) => `${table}.${col}`);
  for (const column of columns) {
    const visible = await world(); await seed(visible.db, column, 1, 1);
    assert.equal(await visible.floor("chatgpt-personal"), "limited", `${column}, visible to everyone`);
    assert.equal(await visible.floor("claude-personal"), "limited", column);
    const hidden = await world(); await seed(hidden.db, column, 1, 3);
    assert.equal(await hidden.floor("chatgpt-personal"), "trusted", `${column}, in a Core-only item`);
    assert.equal(await hidden.floor("claude-personal"), "limited", `${column}, which a Core account can see`);
    const trusted = await world(); await seed(trusted.db, column, 2, 1);
    assert.equal(await trusted.floor("claude-personal"), "trusted", `${column} at Trusted`);
  }
  const none = await world(); await seed(none.db, null, 3, 1);
  assert.equal(await none.floor("claude-personal"), "core");
});

test("the floor covers every provenance column in the schema, and every probe goes through an index", async () => {
  const { db } = await world();
  const found = [];
  for (const { name } of await db.all("SELECT name FROM sqlite_master WHERE type = 'table'"))
    for (const c of await db.all(`PRAGMA table_info(${name})`)) if (/provenance/.test(c.name)) found.push(`${name}.${c.name}`);
  assert.deepEqual(found.sort(), sb.FLOOR_SOURCES.map(([col, table]) => `${table}.${col}`).sort(), "a new trust column must join the floor (src/core/floor.ts)");
  const plan = await db.all(`EXPLAIN QUERY PLAN SELECT ${sb.floorSql("0")} AS f FROM accounts a WHERE a.id = 'chatgpt-personal'`);
  const reads = plan.map((r) => r.detail).filter((d) => /^(SCAN|SEARCH) /.test(d));
  assert.ok(reads.length > sb.FLOOR_SOURCES.length, reads.join("\n"));
  for (const d of reads) assert.match(d, /USING (COVERING |INTEGER PRIMARY KEY|PRIMARY KEY|INDEX)/, d);
});

test("an archived thread's messages still count, and the floor rises when Limited content stops being visible", async () => {
  const { db, floor } = await world();
  const th = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Old", minTrust: 1 });
  await sb.postMessage(db, th, { author: "owner", provenance: 1, body: "from outside" });
  await sb.archiveThread(db, th.slug);
  assert.equal(await floor("chatgpt-personal"), "limited", "still readable by name");
  const other = await world();
  await seed(other.db, "docs.provenance", 1, 1);
  assert.equal(await other.floor("chatgpt-personal"), "limited");
  await other.db.run("UPDATE docs SET min_read = 3 WHERE slug = 'd1'");
  assert.equal(await other.floor("chatgpt-personal"), "trusted", "nothing is stored, so nothing is left behind");
});

test("an open capped run holds the account's sessionless writes at its cap until it ends", async () => {
  const { db, client, floor } = await world();
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: 2, target: CAP_URL, token: "tc" });
  const muse = await client("muse-ann");
  const w = await muse.tool("wake", { agent: "main.personal.claude", request: "go" });
  assert.equal(await floor("claude-personal"), "trusted", "the request reached the run outside any thread");
  assert.equal(await floor("chatgpt-personal"), "trusted");
  await db.run("UPDATE runs SET ended_at = 1 WHERE id = ?", w.data.run_id);
  await db.run("DELETE FROM mcp_sessions");
  assert.equal(await floor("claude-personal"), "core");
});

test("a browser-based client can read the session id from initialize", async () => {
  const { db, e, rec } = await world();
  const g = await connect(db, e, { accountId: "chatgpt-personal" });
  const res = await sb.oauthFetch(new Request(`${e.PUBLIC_URL}/api/mcp/chatgpt-personal`, { method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${g.token}`, origin: "https://browser.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }) }), e, { waitUntil() {} }, { db, fire: rec.fire });
  assert.ok(res.headers.get("mcp-session-id"));
  assert.match(res.headers.get("access-control-expose-headers"), /Mcp-Session-Id/i);
  assert.match(res.headers.get("access-control-expose-headers"), /WWW-Authenticate/i, "the library's own list is kept");
});

// Phase 1b: threads as the source of truth (names, list, open, read, post, summaries, wait), over the real MCP path.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp } from "./helpers.mjs";

async function setup() {
  const db = await freshDb(), e = env();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  const claude = await connect(db, e, { accountId: "claude-personal" });
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const gpt = await connect(db, e, { accountId: "chatgpt-main" });
  const c = mcp(db, e, claude.token, "/api/mcp/claude-personal"); await c.init();
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann"); await m.init();
  const g = mcp(db, e, gpt.token, "/api/mcp/chatgpt-main"); await g.init();
  return { db, e, c, m, g };
}

test("create, list and open threads by readable name; the open thread is remembered by the session", async () => {
  const { c, m } = await setup();
  const made = await c.tool("thread_create", { title: "London bot!" });
  assert.equal(made.data.created, "london-bot"); assert.equal(made.data.min_trust, "trusted");
  assert.equal((await c.tool("thread_create", { title: "London bot" })).data.created, "london-bot-2", "names stay unique");
  await c.tool("thread_create", { title: "Exam prep CS31" });
  const list = await m.tool("thread_list", {});
  assert.deepEqual(list.data.threads.map((t) => t.name).sort(), ["exam-prep-cs31", "london-bot", "london-bot-2"]);
  const amb = await m.tool("thread_open", { name: "london" });
  assert.equal(amb.data.ambiguous, true); assert.equal(amb.data.candidates.length, 2);
  assert.equal((await m.tool("thread_open", { name: "exam" })).data.opened, "exam-prep-cs31");
  assert.equal((await m.tool("thread_post", { text: "Midterm is Friday" })).data.seq, 1, "posts to the open thread with no id");
  assert.equal((await m.tool("thread_open", { name: "nothing-like-this" })).data.status, "error");
});

test("a thread above your level does not exist for you; Limited can read but not post", async () => {
  const { c, g } = await setup();
  await c.tool("thread_create", { title: "Private plans", min_trust: "core" });
  await c.tool("thread_create", { title: "Public notes", min_trust: "limited" });
  assert.deepEqual((await g.tool("thread_list", {})).data.threads.map((t) => t.name), ["public-notes"]);
  const r = await g.tool("thread_read", { thread: "private-plans" });
  assert.equal(r.data.reason, "no such thread", "same answer as a missing thread");
  assert.equal((await g.tool("thread_read", { thread: "public-notes" })).isError, false);
  const p = await g.tool("thread_post", { thread: "public-notes", text: "hi" });
  assert.equal(p.data.status, "denied", "threads.post is above Limited");
  const tooHigh = await g.tool("thread_create", { title: "x", min_trust: "core" });
  assert.equal(tooHigh.data.status, "denied");
});

test("message search hides private matches, audits Core lookups, and carries match provenance", async () => {
  const { db, e, c, g, m } = await setup();
  const visible = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Shared bulletin", minTrust: 1 });
  const privateThread = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Restricted bulletin", minTrust: 3 });
  await sb.postMessage(db, visible, { author: "fixture", provenance: 1, body: "Status Beacon_100% details from the café" });
  const args = { query: "bEaCon_100%" };
  const before = await g.tool("thread_search", args);
  assert.deepEqual(before.data.matches, [{ thread: visible.slug, seq: 1 }]);
  assert.equal(before.data.min_provenance, 1);
  for (let i = 0; i < 14; i++) {
    const hidden = i === 0 ? privateThread : await sb.createThread(db, { id: "owner", effective: 3 }, { title: `Other private ${i}`, minTrust: 3 });
    await sb.postMessage(db, hidden, { author: "owner", provenance: 3, body: "Beacon_100% private-only evidence" });
  }
  assert.deepEqual(await g.tool("thread_search", args), before, "new private matches cannot displace or change low-scope results");
  assert.deepEqual(await m.tool("thread_search", args), before);
  const cap = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const capped = mcp(db, e, cap.token, "/api/mcp/claude-personal/cap/2");
  await capped.init();
  assert.deepEqual(await capped.tool("thread_search", args), before);
  await sb.revokeGrant(db, e, cap.gid);
  const revoked = await capped.tool("thread_read", { thread: visible.slug, after_seq: 0 });
  assert.ok([401, 403].includes(revoked.status), "a saved pointer cannot outlive its grant");
  assert.deepEqual(await g.tool("thread_search", { ...args, thread: privateThread.slug }),
    await g.tool("thread_search", { ...args, thread: "missing-thread" }));
  assert.deepEqual((await g.tool("thread_search", { query: "beaconX100Y" })).data.matches, [], "wildcards are literal");
  assert.deepEqual((await g.tool("thread_search", { query: "café" })).data.matches, before.data.matches);
  const hit = await c.tool("thread_search", { ...args, thread: privateThread.short_id });
  assert.deepEqual(hit.data.matches, [{ thread: privateThread.slug, seq: 1 }]);
  assert.equal(hit.data.min_provenance, 3);
  assert.equal((await m.tool("thread_read", hit.data.matches[0])).data.reason, "no such thread");
  assert.deepEqual((await c.tool("thread_search", { query: "no-match", thread: privateThread.id })).data.matches, []);
  const audits = await db.all("SELECT detail FROM audit WHERE action='thread_search' AND json_extract(detail, '$.core_only')=1");
  assert.equal(audits.length, 2);
  assert.ok(audits.every(({ detail }) => !detail.includes("Beacon") && !detail.includes("no-match")));
  await c.tool("thread_search", { ...args, thread: visible.slug });
  assert.equal((await db.first("SELECT taint FROM mcp_sessions WHERE id=?", c.session)).taint, 1);
  const miss = await c.tool("thread_search", { query: "not in the body", thread: visible.slug });
  assert.deepEqual(miss.data.matches, []);
  assert.equal(miss.data.min_provenance, 3, "coverage and negative matches do not add search taint");
  assert.ok((await c.tool("thread_search", { ...args, before: { created_at: "invalid" } })).isError);
  db.raw.exec(`CREATE TRIGGER reject_search_audit BEFORE INSERT ON audit
    WHEN NEW.action = 'thread_search' BEGIN SELECT RAISE(ABORT, 'search audit unavailable'); END`);
  await assert.rejects(c.tool("thread_search", { ...args, thread: privateThread.slug }), /search audit unavailable/);
});

test("only returned and truncation matches lower search provenance without changing action policy", async () => {
  const { db, c } = await setup();
  const thread = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Canonical decision", minTrust: 1 });
  for (const [body, provenance, at] of [
    ["Unrelated low-provenance content", 1, 50],
    ["canonical alias pair-result group-result", 3, 40],
    ["group-result", 3, 30],
    ["pair-result group-result", 1, 20],
  ]) {
    await sb.postMessage(db, thread, { author: "owner", provenance, body }, () => at);
  }
  assert.equal((await c.tool("notes_create", { path: "concepts/search-policy", description: "fixture", text: "initial" })).isError, false);
  for (const [query, expectedHits, truncated] of [["canonical alias", 1, false], ["missing proof", 0, false], ["group-result", 1, true]]) {
    const page = await c.tool("thread_search", { query, limit: 1, thread: thread.slug });
    assert.equal(page.data.matches.length, expectedHits);
    assert.equal(page.data.coverage.matches_truncated, truncated);
    assert.equal(page.data.min_provenance, 3, "unmatched and later omitted content do not add taint");
  }
  const allowed = await c.tool("notes_set_state", { path: "concepts/search-policy", state: "clean session" });
  assert.equal(allowed.isError, false);

  const stateless = { noSession: true };
  assert.equal((await c.tool("thread_search", { query: "missing proof" }, stateless)).data.min_provenance, 3);
  assert.equal((await c.tool("notes_set_state", { path: "concepts/search-policy", state: "stateless" }, stateless)).data.status, "needs owner");

  const page = await c.tool("thread_search", { query: "pair-result", limit: 1, thread: thread.slug });
  assert.deepEqual(page.data.matches, [{ thread: thread.slug, seq: 2 }]);
  assert.equal(page.data.coverage.matches_truncated, true);
  assert.equal(page.data.min_provenance, 1, "the first omitted match influenced the truncation bit");
  assert.equal((await c.tool("notes_set_state", { path: "concepts/search-policy", state: "tainted" })).data.status, "needs owner");

  await c.init();
  assert.equal((await c.tool("thread_read", { thread: thread.slug, seq: 4 })).data.min_provenance, 1);
  assert.equal((await c.tool("whoami")).data.effective, "limited", "exact content dereference still taints");
});

test("chronological search reaches quiet and deep evidence with exact dereference", async () => {
  const { db, c, m } = await setup();
  const owner = { id: "owner", effective: 3 };
  const quiet = await sb.createThread(db, owner, { title: "Quiet source" }, () => 1);
  const long = await sb.createThread(db, owner, { title: "Deep source" }, () => 2);
  await sb.postMessage(db, quiet, { author: "owner", provenance: 3, body: "older proof" }, () => 10);
  await sb.postMessage(db, long, { author: "owner", provenance: 3, body: "older proof" }, () => 10);
  for (let i = 0; i < 14; i++) {
    const recent = await sb.createThread(db, owner, { title: `Recent ${i}` }, () => 100 + i);
    await sb.postMessage(db, recent, { author: "owner", provenance: 3, body: "routine activity" }, () => 200 + i);
  }
  await db.run(`WITH RECURSIVE seq(n) AS (SELECT 2 UNION ALL SELECT n+1 FROM seq WHERE n<=1200)
    INSERT INTO messages (thread_id,seq,mid,author,provenance,kind,body,created_at)
    SELECT ?, n, 'fixture-'||printf('%04d',n), 'owner', 3, 'msg', 'recent evidence', 300 FROM seq`, long.id);
  await db.run("UPDATE threads SET last_seq=1201 WHERE id=?", long.id);
  await sb.summarize(db, owner, await sb.getThread(db, 3, long.slug), { coversUntil: 1, body: "fabricated summary token" }, () => 400);
  let plan;
  const measured = { ...db, first(sql, ...params) {
    plan = db.raw.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map((row) => row.detail);
    return db.first(sql, ...params);
  } };
  const first = await sb.searchThreadMessages(measured, 3, { query: "older proof", limit: 1 });
  assert.equal(first.coverage.examined, 1200);
  assert.deepEqual(first.matches, []);
  const second = await sb.searchThreadMessages(measured, 3, { query: "older proof", limit: 1, before: first.coverage.next_before });
  assert.ok(plan.some((line) => /SEARCH thread_search_order USING PRIMARY KEY \(visibility=\? AND \(created_at,mid\)</.test(line)), plan.join("\n"));
  assert.equal(second.coverage.matches_truncated, true);
  const third = await sb.searchThreadMessages(db, 3, { query: "older proof", limit: 1, before: second.coverage.next_before });
  assert.deepEqual([...second.matches, ...third.matches].sort((a, b) => a.thread.localeCompare(b.thread)), [
    { thread: long.slug, seq: 1 }, { thread: quiet.slug, seq: 1 },
  ]);
  assert.equal(third.coverage.next_before, null);
  const exact = await c.tool("thread_read", { thread: long.slug, seq: 1 });
  assert.equal(exact.data.message.body, "older proof", "summary and later messages do not obscure a pointer");
  assert.ok((await c.tool("thread_read", { thread: long.slug, seq: 1, after_seq: 0 })).isError);
  assert.deepEqual((await sb.searchThreadMessages(db, 3, { query: "fabricated summary token", thread: long.slug })).matches, []);
  await sb.postMessage(db, quiet, { author: "owner", provenance: 3, body: "x".repeat(8192) + " outside prefix" });
  assert.deepEqual((await sb.searchThreadMessages(db, 3, { query: "outside prefix", thread: quiet.slug })).matches, []);
  await sb.archiveThread(db, quiet.slug);
  assert.deepEqual((await sb.searchThreadMessages(db, 3, { query: "older proof", thread: quiet.slug })).matches, []);
  assert.equal((await c.tool("thread_read", { thread: quiet.slug, seq: 1 })).data.message.body, "older proof");
  await sb.unarchiveThread(db, quiet.slug);
  assert.equal((await sb.searchThreadMessages(db, 3, { query: "older proof", thread: quiet.slug })).matches.length, 1);
  await db.run("UPDATE threads SET min_trust=3 WHERE id=?", quiet.id);
  assert.deepEqual((await m.tool("thread_search", { query: "older proof", thread: quiet.slug })).data.matches, []);
  assert.equal((await m.tool("thread_read", { thread: quiet.slug, seq: 1 })).data.reason, "no such thread");
});

test("messages record provenance; reads are bounded and start from the newest summary", async () => {
  const { db, c, m } = await setup();
  await c.tool("thread_create", { title: "Long thread" });
  await m.tool("thread_open", { name: "long-thread" });
  for (let i = 1; i <= 35; i++) await (i % 2 ? c : m).tool("thread_post", { thread: "long-thread", text: `message ${i}` });
  const rows = await db.all("SELECT seq, author, provenance FROM messages ORDER BY seq LIMIT 2");
  assert.deepEqual(rows.map((r) => [r.author, r.provenance]), [["main.personal.claude", 3], ["main.ann.muse", 2]]);
  const r1 = await c.tool("thread_read", { thread: "long-thread" });
  assert.equal(r1.data.summary, null); assert.equal(r1.data.messages.length, 35); assert.equal(r1.data.summary_due, true);
  assert.equal(r1.data.min_provenance, 2);
  const s = await c.tool("thread_summarize", { thread: "long-thread", covers_until: 30, text: "Thirty messages about the bot." });
  assert.equal(s.data.provenance, 2, "a summary of Trusted messages is Trusted, even when Core writes it");
  const r2 = await c.tool("thread_read", { thread: "long-thread" });
  assert.equal(r2.data.summary.covers_until, 30);
  assert.deepEqual(r2.data.messages.map((x) => x.seq), [31, 32, 33, 34, 35], "only the delta after the summary");
  assert.equal(r2.data.summary_due, false);
  const again = await c.tool("thread_summarize", { thread: "long-thread", covers_until: 20, text: "older" });
  assert.match(again.data.reason, /already covers up to 30/);
  const after = await c.tool("thread_read", { thread: "long-thread", after_seq: 33 });
  assert.deepEqual(after.data.messages.map((x) => x.seq), [34, 35, 36]);
  await assert.rejects(db.run("UPDATE messages SET body = 'edited'"), /append-only/);
  await assert.rejects(db.run("DELETE FROM messages"), /append-only/);
});

test("reads stop at the size budget and give a cursor", async () => {
  const { c } = await setup();
  await c.tool("thread_create", { title: "Big" });
  for (let i = 0; i < 4; i++) await c.tool("thread_post", { thread: "big", text: "x".repeat(15000) });
  const r = await c.tool("thread_read", { thread: "big" });
  assert.equal(r.data.messages.length, 2); assert.deepEqual(r.data.more, { after_seq: 2 });
  const r2 = await c.tool("thread_read", { thread: "big", after_seq: 2 });
  assert.deepEqual(r2.data.messages.map((x) => x.seq), [3, 4]); assert.equal(r2.data.more, null);
});

test("thread_wait returns new messages or a timeout, within the poll budget", async () => {
  const db = await freshDb();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "Live" });
  let t = 0; const clock = () => t; let polls = 0;
  const sleep = async (ms) => { t += ms; polls++; if (polls === 3) await sb.postMessage(db, th, { author: "owner", provenance: 3, body: "hello" }); };
  const r = await sb.waitThread(db, th, 0, 25000, { sleep, clock });
  assert.equal(r.status, "new"); assert.equal(r.last_seq, 1);
  t = 0; polls = 0;
  const r2 = await sb.waitThread(db, th, 1, 60000, { sleep: async (ms) => { t += ms; polls++; }, clock });
  assert.equal(r2.status, "timeout"); assert.ok(polls <= 12, `${polls} polls`);
});

test("the owner can archive a thread: it leaves the list, takes no new posts, keeps its messages, and is audited", async () => {
  const db = await freshDb();
  const th = await sb.createThread(db, { id: "main.personal.claude", effective: 3 }, { title: "scratch" });
  await sb.postMessage(db, th, { author: "main.personal.claude", provenance: 3, body: "hello" });
  assert.equal((await sb.listThreads(db, 3)).length, 1);
  await sb.archiveThread(db, th.slug);
  assert.equal((await sb.listThreads(db, 3)).length, 0, "gone from the list");
  assert.equal((await db.all("SELECT 1 FROM messages WHERE thread_id = ?", th.id)).length, 1, "nothing erased");
  await assert.rejects(sb.postMessage(db, (await sb.getThread(db, 3, th.slug)), { author: "main.personal.claude", provenance: 3, body: "more" }), /archived/);
  assert.ok(await db.first("SELECT 1 FROM audit WHERE action = 'thread_archive'"));
  assert.equal((await sb.archiveThread(db, th.slug)).already, true);
  await assert.rejects(sb.archiveThread(db, "nope"), /no such thread/);
});

test("an archived thread is read-only for everyone who can read it, and the owner can unarchive it", async () => {
  const { db, c, m } = await setup();
  await c.tool("thread_create", { title: "Old plan" });
  await m.tool("thread_post", { thread: "old-plan", text: "first" });
  await sb.archiveThread(db, "old-plan");
  assert.equal((await m.tool("thread_read", { thread: "old-plan" })).data.messages[0].body, "first", "still readable");
  for (const who of [c, m]) {
    const p = await who.tool("thread_post", { thread: "old-plan", text: "more" });
    assert.equal(p.isError, true); assert.match(p.data.reason, /archived/);
  }
  const s = await c.tool("thread_summarize", { thread: "old-plan", covers_until: 1, text: "summary" });
  assert.equal(s.isError, true, "no summaries either");
  assert.ok(!(await m.tool("thread_list", {})).data.threads.some((t) => t.name === "old-plan"), "not listed");
  await sb.unarchiveThread(db, "old-plan");
  assert.equal((await m.tool("thread_post", { thread: "old-plan", text: "back" })).isError, false);
  assert.ok(await db.first("SELECT 1 FROM audit WHERE action = 'thread_unarchive'"));
});

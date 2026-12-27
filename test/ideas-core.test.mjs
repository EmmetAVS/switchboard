import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, memSql } from "./helpers.mjs";

const clock = () => Date.UTC(2026, 5, 1);

test("capture compares both normalized fields and scopes retry keys by source", async () => {
  const db = await freshDb();
  const input = { title: "Evening moth atlas", summary: "Photograph wings by lamplight.", source: "one", event: "same", episode: "first" };
  const first = await sb.captureIdea(db, input, clock);
  const replay = await sb.captureIdea(db, { ...input, title: "Different proposal" }, clock);
  assert.deepEqual(replay, { id: first.id, duplicate: true });
  const otherSource = await sb.captureIdea(db, { ...input, source: "two", title: "EVENING  moth atlas", episode: "second" }, clock);
  assert.deepEqual(otherSource, { id: first.id, duplicate: false });
  const otherIdea = await sb.captureIdea(db, { ...input, event: "other", summary: "Map regional flight seasons." }, clock);
  assert.notEqual(otherIdea.id, first.id);
  const record = await sb.getIdea(db, first.id);
  assert.equal(record.status, "unknown");
  assert.equal(record.episodes, 2);
  assert.deepEqual(record.evidence.map((event) => event.source).sort(), ["one", "two"]);
});

test("strict bounded capture cannot set lifecycle, share flags or malformed provenance", async () => {
  const db = await freshDb(), title = "Workshop supply ledger";
  for (const item of [
    { title, status: "active" }, { title, suppressed: false }, { title, share: true },
    { title: 7 }, { title: "x".repeat(241) }, { title, summary: "x".repeat(4001) },
    { title, attribution: "owner" }, { title, at: clock() + 1 }, { title, at: -1 },
    { title, event: "without-source" }, { title, source: "bad\nreference" }, { title, episode: "" },
  ]) await assert.rejects(sb.captureIdea(db, item, clock), { code: "invalid" });
  assert.deepEqual(await sb.searchIdeas(db, { intent: "history" }, clock), []);
  const captured = await sb.captureIdea(db, { title }, clock);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "recommend", query: title }, clock), []);
  assert.equal((await sb.getIdea(db, captured.id)).episodes, 0, "no explicit episode was available");
});

test("a failed batch leaves neither identity nor evidence; the retry is a fresh capture", async () => {
  const db = await freshDb();
  const failure = { ...db, batch: (stmts) => db.batch([...stmts, { sql: "INSERT INTO nonexistent_idea_test_table VALUES (0)" }]) };
  const input = { title: "Shadow map for the greenhouse", source: "synthetic", event: "capture-1", episode: "first" };
  await assert.rejects(sb.captureIdea(failure, input, clock), /no such table/);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM idea_identities")).n, 0);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "history" }, clock), []);
  const captured = await sb.captureIdea(db, input, clock);
  assert.equal(captured.duplicate, false);
  assert.equal((await sb.getIdea(db, captured.id)).evidence.length, 1);
});

test("concurrent owner edits compose; unseen source events cannot restore prior canonical text or status", async () => {
  const db = await freshDb();
  const original = { title: "Urban honey inventory", summary: "Map apiary equipment", source: "synthetic", event: "1", episode: "intro" };
  const { id } = await sb.captureIdea(db, original, clock);
  await Promise.all([
    sb.editIdea(db, id, { summary: "Study native bee habitat" }, clock),
    sb.editIdea(db, id, { status: "abandoned", suppressed: true }, clock),
  ]);
  assert.deepEqual(await sb.captureIdea(db, { ...original, event: "2", episode: "return" }, clock), { id, duplicate: false });
  const idea = await sb.getIdea(db, id);
  assert.equal(idea.summary, "Study native bee habitat");
  assert.equal(idea.status, "abandoned");
  assert.equal(idea.suppressed, true);
  assert.equal(idea.evidence.length, 2);
  assert.equal(idea.edits.length, 2);
  assert.ok(idea.edits.every((edit) => edit.kind === "edit"));
  assert.equal(idea.edits[0].summary, original.summary);
  assert.equal((await sb.searchIdeas(db, { intent: "history", query: "apiary equipment" }, clock))[0].id, id);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "related", query: original.title }, clock), []);
});

test("split and merge preserve source events, disambiguate equal wording and recompute episodes", async () => {
  const db = await freshDb();
  const first = { title: "Lantern battery inventory", source: "test", event: "a", episode: "first" };
  const second = { ...first, event: "b", episode: "second" };
  const { id } = await sb.captureIdea(db, first, clock);
  await sb.captureIdea(db, second, clock);
  const evidence = (await sb.getIdea(db, id)).evidence.find((item) => item.event === "b");
  const split = (await sb.splitIdea(db, id, evidence.id, clock)).id;
  assert.notEqual(id, split);
  assert.equal((await sb.getIdea(db, id)).episodes, 1);
  const separated = await sb.getIdea(db, split);
  assert.equal(separated.episodes, 1);
  assert.equal(separated.evidence[0].original_idea_id, id);
  assert.equal(separated.evidence[0].anchor, true);
  assert.deepEqual(await sb.captureIdea(db, second, clock), { id: split, duplicate: true });
  await assert.rejects(sb.captureIdea(db, { ...first, event: "c" }, clock), { code: "conflict" });
  await sb.editIdea(db, split, { summary: "Order spare cells", status: "deferred" }, clock);
  await sb.mergeIdeas(db, id, split, clock);
  assert.equal(await sb.getIdea(db, split), null);
  const merged = await sb.getIdea(db, id);
  assert.equal(merged.episodes, 2);
  assert.equal(merged.status, "deferred", "a merge preserves the more restrictive decision");
  assert.ok(merged.edits.some((edit) => edit.kind === "merge" && edit.original_idea_id === split));
  assert.ok(merged.edits.some((edit) => edit.kind === "merge" && edit.original_idea_id === id && edit.status === "unknown"));
  assert.deepEqual(await sb.captureIdea(db, second, clock), { id, duplicate: true });
  await sb.deleteIdea(db, id, clock);
  assert.deepEqual(await sb.captureIdea(db, first, clock), { id: null, duplicate: true });
  assert.deepEqual(await sb.captureIdea(db, second, clock), { id: null, duplicate: true });
  for (const table of ["ideas", "idea_evidence", "idea_edits", "idea_identities"]) assert.equal((await db.first(`SELECT COUNT(*) AS n FROM ${table}`)).n, 0);
  assert.ok((await db.all("SELECT * FROM idea_tombstones")).every(({ event_hash }) => /^[0-9a-f]{64}$/.test(event_hash)));
});

test("the founding capture stays anchored across correction and older linked evidence", async () => {
  const db = await freshDb();
  const { id } = await sb.captureIdea(db, { title: "Outdoor tile measurements", source: "test", event: "founder" }, clock);
  await sb.captureIdea(db, { title: "Glaze spectrum chart", source: "test", event: "older", at: clock() - 100, idea_id: id }, clock);
  await sb.editIdea(db, id, { title: "Outdoor brick measurements" }, clock);
  const original = await sb.getIdea(db, id);
  const founder = original.evidence.find((e) => e.event === "founder");
  assert.equal(founder.anchor, true);
  assert.equal(original.evidence[0].anchor, false);
  await assert.rejects(sb.splitIdea(db, id, founder.id, clock), { code: "conflict", message: /choose another/i });
  assert.deepEqual(await sb.getIdea(db, id), original);
  const separated = await sb.splitIdea(db, id, original.evidence[0].id, clock);
  assert.equal((await sb.getIdea(db, separated.id)).evidence[0].anchor, true);
});

test("pausing capture and consuming an inbox suggestion are atomic archive guards", async () => {
  const db = await freshDb();
  const suggestionId = "synthetic-suggestion";
  const input = { title: "Summer water testing", source: "connector-suggestion", event: suggestionId, attribution: "assistant" };
  const options = { suggestionId, requireEnabled: true };
  await db.run("INSERT INTO idea_suggestions (id, gid, agent_id, title, summary, created_at) VALUES (?, 'g', 'a', ?, '', ?)", suggestionId, input.title, clock());
  await assert.rejects(sb.captureIdea(db, input, clock, options), { code: "conflict" });
  assert.ok(await db.first("SELECT 1 FROM idea_suggestions WHERE id = ?", suggestionId));
  await sb.setIdeaAccessEnabled(db, true, clock);
  const attempts = await Promise.allSettled([sb.captureIdea(db, input, clock, options), sb.captureIdea(db, input, clock, options)]);
  assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(attempts.find((result) => result.status === "rejected").reason.code, "not_found");
  assert.equal(await db.first("SELECT 1 FROM idea_suggestions WHERE id = ?", suggestionId), null);
  const { id } = attempts.find((result) => result.status === "fulfilled").value;
  const idea = await sb.getIdea(db, id);
  assert.equal(idea.attribution, "assistant");
  assert.equal(idea.evidence.length, 1);
  assert.equal(idea.episodes, 0);
});

test("the archive upgrade rolls back a failed migration and preserves prior-version queries", async () => {
  const db = memSql();
  for (const prior of sb.MIGRATIONS.filter((migration) => migration.version <= 17)) {
    await db.batch([
      ...sb.splitStatements(prior.sql).map((sql) => ({ sql })),
      { sql: "INSERT INTO schema_version (version, applied_at) VALUES (?, ?)", params: [prior.version, clock()] },
    ]);
  }
  await db.run("INSERT INTO switches (key, value, at) VALUES ('previous-version', 'sentinel', ?)", clock());
  sb.resetMigrationCache();
  const failure = {
    ...db,
    batch: (stmts) => db.batch(stmts.at(-1)?.params?.[0] === 19 ? [...stmts, { sql: "INSERT INTO nonexistent_idea_test_table VALUES (0)" }] : stmts),
  };
  await assert.rejects(sb.migrate(failure, clock()), /no such table/);
  assert.equal((await db.first("SELECT MAX(version) AS v FROM schema_version")).v, 18);
  assert.equal(await db.first("SELECT name FROM sqlite_master WHERE name = 'idea_share_cards'"), null);
  assert.equal(await sb.migrate(db, clock()), sb.LATEST);
  await sb.captureIdea(db, { title: "Ready to inspect after upgrade" }, clock);
  assert.equal((await db.first("SELECT value FROM switches WHERE key = 'previous-version'")).value, "sentinel");
  assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
});

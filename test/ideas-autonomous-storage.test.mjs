import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb } from "./helpers.mjs";

const now = Date.UTC(2026, 5, 1);
const clock = () => now;
const a = { gid: "g-a", accountId: "account-a", agentId: "agent-a" };
const b = { gid: "g-b", accountId: "account-b", agentId: "agent-b" };
const title = "Moth pressure sensor survey";
const summary = "Associate pressure changes with nighttime moth flight.";
const capture = (db, caller, items, mode = "live") => sb.captureAutonomousIdeas(db, caller, { mode, ideas: items }, now, {
  sql: "WITH eligible(gid, effective_trust) AS (VALUES (?, 1))",
  params: [caller.gid],
});

test("anonymous normalized repeats converge in a single receipt, including concurrently and across connectors", async () => {
  const db = await freshDb();
  const item = { title, summary, attribution: "user" };
  const variants = [item, { ...item, title: title.toUpperCase(), summary: summary.replace(" ", "   ") }];
  assert.deepEqual(await Promise.all([
    capture(db, a, [item]),
    capture(db, a, variants),
    capture(db, b, variants),
  ]), Array(3).fill({ status: "received" }));
  const [result] = await sb.searchIdeas(db, { intent: "history", query: "pressure sensor" }, clock);
  const idea = await sb.getIdea(db, result.id);
  assert.equal(idea.evidence.length, 1);
  assert.equal(idea.autonomous_origin, true);
  assert.equal(idea.autonomous_episodes, 0);
  assert.equal(idea.episodes, 0);
  assert.equal(idea.last_user_at, null);
  assert.equal(idea.independently_endorsed, false);
  assert.equal(idea.status, "unknown");
  assert.equal(idea.evidence[0].autonomous.effective_trust, 1);
});

test("actual development links are account scoped, stay unverified, and coexist with owner import", async () => {
  const db = await freshDb();
  const original = { title, summary, conversation_id: "conversation-1", event_id: "initial", attribution: "user" };
  const development = {
    title: "Nighttime pressure sensor calibration",
    summary: "Add a reference sensor to account for thermal drift.",
    conversation_id: "conversation-1", event_id: "revision", previous_event_id: "initial",
  };
  await capture(db, a, [original, development]);
  await capture(db, b, [development]);
  const [result] = await sb.searchIdeas(db, { intent: "history", query: "calibration" }, clock);
  assert.equal(result.title, title);
  assert.equal((await sb.getIdea(db, result.id)).evidence.length, 2);
  const source = "connector-autonomous";
  const importResult = await sb.captureIdea(db, { title, summary, source, event: "initial", episode: "owner-reviewed" }, clock);
  assert.equal(importResult.id, result.id);
  assert.equal(importResult.duplicate, false);
  await capture(db, b, [{ ...original, conversation_id: "conversation-2", event_id: "initial" }]);
  const idea = await sb.getIdea(db, result.id);
  assert.equal(idea.evidence.length, 4);
  assert.equal(idea.autonomous_episodes, 2);
  assert.equal(idea.episodes, 1);
  assert.equal(idea.evidence.filter((item) => item.autonomous === null).length, 1);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "recommend", query: "pressure sensor" }, clock), []);
});

test("undated backfill keeps occurrence unknown across lists, details and independent discussions", async () => {
  const db = await freshDb();
  await capture(db, a, [
    { title, summary, event_id: "unknown", attribution: "assistant" },
    { title: "Vineyard shade map", at: 0, event_id: "epoch" },
    { title: "Thermal drift study", at: now - 100, event_id: "dated" },
  ], "backfill");
  const rows = await sb.listAutonomousIdeas(db);
  const byEvent = Object.fromEntries(rows.map((row) => [row.event, row]));
  assert.equal(byEvent.unknown.at, null);
  assert.equal(byEvent.unknown.captured_at, now);
  assert.equal(byEvent.epoch.at, 0);
  assert.equal(byEvent.dated.at, now - 100);
  assert.equal(Object.keys(byEvent).length, 3);
  assert.equal(new Set(rows.map((row) => row.batch_id)).size, 1);
  const undated = await sb.getIdea(db, byEvent.unknown.idea_id);
  assert.equal(undated.created_at, null);
  assert.equal(undated.evidence[0].at, null);
  assert.equal(undated.evidence[0].autonomous.mode, "backfill");
  assert.equal(undated.evidence[0].attribution, "assistant");
});

test("owner suppression and deleted fingerprints block replays without leaking archive state", async () => {
  const db = await freshDb();
  const initial = { title, summary, event_id: "initial" };
  const replay = { ...initial, event_id: "different-key", conversation_id: "other-session" };
  await capture(db, a, [initial]);
  const [row] = await sb.listAutonomousIdeas(db);
  await sb.editIdea(db, row.idea_id, { suppressed: true }, clock);
  assert.deepEqual(await capture(db, b, [replay]), { status: "received" });
  assert.equal((await sb.getIdea(db, row.idea_id)).evidence.length, 1);
  await sb.deleteIdea(db, row.idea_id, clock);
  assert.deepEqual(await capture(db, b, [replay]), { status: "received" });
  assert.deepEqual(await capture(db, a, [{ title: "Fresh wording for deleted idea", event_id: "new", previous_event_id: "initial" }]), { status: "received" });
  assert.deepEqual(await sb.listAutonomousIdeas(db), []);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "history" }, clock), []);
  assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
});

test("per-account budget caps a batch without orphaned ideas and resets after the rolling window", async () => {
  const db = await freshDb();
  for (let index = 0; index < 104; index += 8) {
    const items = Array.from({ length: 8 }, (_, offset) => ({ title: `Pressure sensor proposal ${index + offset}` }));
    await capture(db, a, items);
  }
  await capture(db, { ...a, gid: "g-a-rotated" }, [{ title: "Fuel distribution survey" }]);
  await capture(db, b, [{ title: "Fuel distribution survey" }]);
  const count = (table) => db.first(`SELECT COUNT(*) AS n FROM ${table}`).then(({ n }) => n);
  assert.equal(await count("idea_autonomous_evidence"), 101);
  assert.equal(await count("ideas"), 101);
  await sb.captureAutonomousIdeas(db, a, { ideas: [{ title: "Fuel distribution follow-up" }] }, now + 86_400_000, {
    sql: "WITH eligible(gid, effective_trust) AS (VALUES (?, 2))",
    params: [a.gid],
  });
  assert.equal(await count("idea_autonomous_evidence"), 102);
  assert.equal(await count("ideas"), 102);
});

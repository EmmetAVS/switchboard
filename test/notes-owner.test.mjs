// The owner's full note view for the Graph panel: state and every entry, paginated, and "as of" a time.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb } from "./helpers.mjs";

const core = { id: "main.personal.claude", effective: 3, provenance: 3 }, muse = { id: "main.ann.muse", effective: 2, provenance: 2 };

test("owner note read: full entries newest first with a cursor, state and entries as of a time, Core-only reads audited", async () => {
  const db = await freshDb(), T0 = Date.UTC(2026, 10, 1), at = (h) => () => T0 + h * 3600_000;
  await sb.createNote(db, core, { path: "concepts/plan", description: "A plan", body: "first [[profile]]", state: "v1" }, at(0));
  for (let i = 1; i <= 7; i++) await sb.appendEntry(db, i % 2 ? muse : core, { path: "concepts/plan", body: `entry ${i} ` + "x".repeat(9000 - 9000 + 10) }, at(i));
  await sb.setState(db, core, { path: "concepts/plan", state: "v2" }, at(8));
  await sb.appendEntry(db, core, { path: "concepts/plan", body: "after v2" }, at(9));
  await sb.setState(db, core, { path: "concepts/plan", state: "v3" }, at(10));
  const now = () => T0 + 100 * 3600_000;

  const full = await sb.ownerReadNote(db, "concepts/plan", { clock: now });
  assert.equal(full.state, "v3"); assert.equal(full.state_by, "main.personal.claude"); assert.equal(full.at, null);
  assert.equal(full.entries.length, 11, "first + 7 + 2 state records + 1"); assert.equal(full.more, null);
  assert.equal(full.entries[0].source, "state"); assert.match(full.entries.at(-1).body, /^first/);
  assert.deepEqual(full.entries.map((e) => e.provenance).slice(-3), [3, 2, 3]);
  assert.ok(full.entries.every((e) => typeof e.author === "string" && typeof e.at === "number" && e.source));

  // pages of 4, newest first, no overlap, nothing missed
  const seen = []; let before = null, pages = 0;
  do { const r = await sb.ownerReadNote(db, "concepts/plan", { limit: 4, before, clock: now }); seen.push(...r.entries.map((e) => e.id)); before = r.more?.before ?? null; pages++; } while (before);
  assert.equal(pages, 3); assert.deepEqual(seen, full.entries.map((e) => e.id));

  // as of hour 5: entries up to then, the state as it was (v1)
  const h5 = await sb.ownerReadNote(db, "concepts/plan", { at: T0 + 5 * 3600_000, clock: now });
  assert.equal(h5.state, "v1"); assert.equal(h5.entries.length, 6); assert.equal(h5.at, T0 + 5 * 3600_000);
  // between the two rewrites: v2
  assert.equal((await sb.ownerReadNote(db, "concepts/plan", { at: T0 + 9 * 3600_000, clock: now })).state, "v2");
  // before the note existed
  await assert.rejects(sb.ownerReadNote(db, "concepts/plan", { at: T0 - 1, clock: now }), /no note 'concepts\/plan' at that time/);

  // Core-only notes: the owner reads them, and each read leaves one audit row; ordinary notes leave none
  const before0 = (await db.all("SELECT 1 FROM audit WHERE action = 'notes_read'")).length;
  await sb.createNote(db, core, { path: "people/x", description: "Private", body: "secret", minRead: 3 }, at(1));
  await sb.ownerReadNote(db, "people/x", { clock: now });
  await sb.ownerReadNote(db, "concepts/plan", { clock: now });
  const rows = await db.all("SELECT actor, detail FROM audit WHERE action = 'notes_read'");
  assert.equal(rows.length - before0, 1); assert.equal(rows.at(-1).actor, "owner"); assert.match(rows.at(-1).detail, /people\/x/);
});

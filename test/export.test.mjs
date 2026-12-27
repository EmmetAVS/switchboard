// The nightly export (D-14): complete, credential-free, sliced for Workers Free, and usable without the switchboard.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { sb, freshDb, memBucket } from "./helpers.mjs";

const owner = { id: "owner", effective: 3, provenance: 3 };
const T = (day, hour = 11) => Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);

async function seeded() {
  const db = await freshDb(), bucket = memBucket();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createNote(db, owner, { path: "concepts/a", description: "A", body: "see [[b]]", state: "now" });
  await sb.createNote(db, owner, { path: "concepts/b", description: "B", body: "second" });
  for (let i = 0; i < 90; i++) await sb.appendEntry(db, owner, { path: "concepts/a", body: `entry ${i} ` + "x".repeat(200) });
  await sb.storeDoc({ db, bucket, clock: () => 5 }, { id: "owner", effective: 3, provenance: 3, canPrivate: true }, { name: "d.txt", bytes: new TextEncoder().encode("doc text"), links: ["concepts/a"] });
  await db.run("INSERT INTO secrets (name, ciphertext, created_at) VALUES ('wake:x', 'SEALED', 1)");
  await db.run("INSERT INTO oauth_kv (k, v) VALUES ('token:abc', 'SEALED2')");
  return { db, bucket };
}
/** Runs cron-style ticks until the day's export finishes; returns how many it took. */
async function runDay(db, bucket, t, max = 400) {
  for (let n = 1; n <= max; n++) {
    const raw = (await db.first("SELECT value FROM switches WHERE key = 'export:state'"))?.value;
    const r = await sb.exportTick({ db, bucket, clock: () => t + n * 300_000 }, raw);
    if (r.did === "finished") return n;
  }
  throw new Error("export did not finish");
}

test("every table is either exported or excluded with a reason, and the ordering columns are the primary key", async () => {
  const db = await freshDb();
  const tables = (await db.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")).map((r) => r.name);
  const listed = [...sb.EXPORT_TABLES.map((x) => x.t), ...Object.keys(sb.EXPORT_EXCLUDED)];
  assert.deepEqual(tables.filter((t) => !listed.includes(t)), [], "a new table needs a decision: add it to EXPORT_TABLES or EXPORT_EXCLUDED");
  assert.deepEqual(listed.filter((t) => !tables.includes(t)), [], "listed but not in the schema");
  assert.equal(new Set(listed).size, listed.length);
  for (const s of sb.EXPORT_TABLES) {
    const pk = (await db.all(`PRAGMA table_info(${s.t})`)).filter((c) => c.pk).sort((a, b) => a.pk - b.pk).map((c) => c.name);
    assert.deepEqual(s.pk, pk, `${s.t}: slices are ordered by the primary key`);
  }
  for (const secret of ["secrets", "oauth_kv", "owner_passkeys", "recovery_codes", "owner_sessions"]) assert.ok(sb.EXPORT_EXCLUDED[secret], `${secret} is never exported`);
});

test("a night's export is complete, sliced, credential-free and has a manifest; the next night replaces it", async () => {
  const { db, bucket } = await seeded();
  const archive = await sb.captureIdea(db, { title: "PRIVATE_CAPTION", summary: "PRIVATE_EVIDENCE", source: "synthetic", event: "private-event" });
  await sb.editIdea(db, archive.id, { summary: "PRIVATE_CORRECTION" });
  assert.equal((await sb.exportTick({ db, bucket, clock: () => T("2026-12-01", 3) }, undefined)).did, "waiting for the night", "not before 02:00 Pacific");
  const ticks = await runDay(db, bucket, T("2026-12-01"));
  assert.ok(ticks > 3 && ticks < 60, `sliced over ${ticks} runs`);
  const files = [...bucket.m.keys()].filter((k) => k.startsWith("export/2026-12-01/"));
  assert.ok(files.includes("export/2026-12-01/MANIFEST.json"));
  const manifest = JSON.parse(new TextDecoder().decode(bucket.m.get("export/2026-12-01/MANIFEST.json")));
  assert.equal(manifest.format, "switchboard-export-1");
  for (const s of sb.EXPORT_TABLES) assert.equal(manifest.tables[s.t].rows, (await db.first(`SELECT count(*) AS n FROM ${s.t}`)).n, s.t);
  assert.ok(manifest.tables.entries.files >= 3, "entries needed more than one slice");
  const text = files.filter((f) => f.endsWith(".jsonl")).map((f) => new TextDecoder().decode(bucket.m.get(f))).join("");
  assert.ok(!text.includes("SEALED") && !text.includes("SEALED2") && !/"t":"(secrets|oauth_kv|owner_passkeys)"/.test(text), "no credentials in the export");
  assert.doesNotMatch(text, /PRIVATE_CAPTION|PRIVATE_EVIDENCE|PRIVATE_CORRECTION|private-event|"t":"ideas?[_"]/);
  assert.match(text, /"t":"notes"/); assert.match(text, /"t":"doc_texts"/);

  assert.deepEqual(await sb.exportTick({ db, bucket, clock: () => T("2026-12-01", 20) }, (await db.first("SELECT value FROM switches WHERE key = 'export:state'")).value), { did: "done for today", queries: 0 });
  const next = await runDay(db, bucket, T("2026-12-02"));
  assert.ok(next > 3); assert.ok([...bucket.m.keys()].some((k) => k.startsWith("export/2026-12-02/MANIFEST")));
});

test("each run is one slice: at most 3 D1 queries plus the state write, and one R2 put", async () => {
  const { db, bucket } = await seeded(); let n = 0, puts = 0;
  const counted = { ...db, all: (...a) => (n++, db.all(...a)), first: (...a) => (n++, db.first(...a)), run: (...a) => (n++, db.run(...a)), batch: (...a) => (n++, db.batch(...a)) };
  const spy = { ...bucket, put: (...a) => (puts++, bucket.put(...a)) };
  let raw, worst = 0, worstPuts = 0;
  for (let i = 1; i < 200; i++) {
    n = 0; puts = 0;
    const r = await sb.exportTick({ db: counted, bucket: spy, clock: () => T("2026-12-01") + i * 300_000 }, raw);
    worst = Math.max(worst, n); worstPuts = Math.max(worstPuts, puts);
    raw = (await db.first("SELECT value FROM switches WHERE key = 'export:state'")).value;
    if (r.did === "finished") break;
  }
  assert.ok(worst <= 4, `D1 round trips in a run: ${worst}`);
  assert.ok(worstPuts <= 2, `R2 puts in a run: ${worstPuts} (a slice, or the manifest on the last run)`);
});

test("the cron gives the export only a run with nothing heavier to do", async () => {
  const { db, bucket } = await seeded();
  const t = T("2026-12-01");
  const r = await sb.runHousekeeping(db, () => t, { docs: bucket });
  assert.equal(r.exported, "slice of schema_version", "a quiet run exports");
  const before = r.round_trips;
  assert.ok(before <= 5, `a quiet run with an export slice costs ${before} round trips`);
  // a deferred document waiting for extraction: that run extracts and does not export
  await sb.storeDoc({ db, bucket, clock: () => t }, { id: "owner", effective: 3, provenance: 3, canPrivate: true }, { name: "late.txt", bytes: new TextEncoder().encode("later"), defer: true });
  const r2 = await sb.runHousekeeping(db, () => t + 1000, { docs: bucket });
  assert.ok(r2.extracted && !r2.exported, "extraction run skips the export");
});

test("keeps the newest 14 days", async () => {
  const { db, bucket } = await seeded();
  for (let d = 1; d <= 16; d++) await runDay(db, bucket, T(`2026-12-${String(d).padStart(2, "0")}`));
  const days = await sb.listExports(bucket);
  assert.equal(days.length, 14); assert.equal(days[0], "2026-12-16"); assert.equal(days[13], "2026-12-03");
  assert.deepEqual((await sb.listExportFiles(bucket, "2026-12-16")).filter((f) => f.name === "MANIFEST.json").length, 1);
});

test("an owner can ask for one now, and a stuck export restarts after two days", async () => {
  const { db, bucket } = await seeded();
  assert.equal((await sb.requestExport(db, T("2026-12-01", 3))).state, "started");
  assert.equal((await sb.requestExport(db, T("2026-12-01", 3))).state, "started", "a request that has not begun yet can be repeated");
  const raw = (await db.first("SELECT value FROM switches WHERE key = 'export:state'")).value;
  assert.equal((await sb.exportTick({ db, bucket, clock: () => T("2026-12-01", 3) + 1000 }, raw)).did, "slice of schema_version", "a request runs at any hour");
  const mid = (await db.first("SELECT value FROM switches WHERE key = 'export:state'")).value;
  assert.equal((await sb.requestExport(db, T("2026-12-01", 3) + 5000)).state, "already running");
  const r = await sb.exportTick({ db, bucket, clock: () => T("2026-12-04", 12) }, mid);
  assert.equal(JSON.parse((await db.first("SELECT value FROM switches WHERE key = 'export:state'")).value).day, "2026-12-04", "restarted on the new day");
  assert.ok(r.did.startsWith("slice"));
});

test("without a bucket there is no export, and an error is kept in the state, not thrown", async () => {
  const { db, bucket } = await seeded();
  assert.deepEqual(await sb.exportTick({ db, bucket: null, clock: () => T("2026-12-01") }, undefined), { did: "no bucket", queries: 0 });
  const bad = { ...bucket, put: async () => { throw new Error("R2 is down"); } };
  const r = await sb.exportTick({ db, bucket: bad, clock: () => T("2026-12-01") }, undefined);
  assert.equal(r.did, "error"); assert.match(JSON.parse((await db.first("SELECT value FROM switches WHERE key = 'export:state'")).value).error, /R2 is down/);
});

test("leaving works without the switchboard: the folder becomes a SQLite file, or SQL for a fresh database", async () => {
  const { db, bucket } = await seeded();
  await runDay(db, bucket, T("2026-12-01"));
  const dir = mkdtempSync(path.join(tmpdir(), "exp-"));
  for (const k of bucket.m.keys()) if (k.startsWith("export/2026-12-01/")) writeFileSync(path.join(dir, k.split("/").pop()), bucket.m.get(k));
  const dbFile = path.join(dir, "out.db"), sqlFile = path.join(dir, "out.sql");
  execFileSync(process.execPath, [path.resolve("scripts/export-to-sqlite.mjs"), dir, dbFile]);
  const lite = new DatabaseSync(dbFile);
  assert.equal(lite.prepare("SELECT count(*) AS n FROM entries").get().n, (await db.first("SELECT count(*) AS n FROM entries")).n);
  assert.equal(lite.prepare("SELECT state FROM notes WHERE path = 'concepts/a'").get().state, "now");
  assert.equal(lite.prepare("SELECT text FROM doc_texts").get().text, "doc text");
  assert.throws(() => lite.prepare("SELECT 1 FROM secrets").get(), /no such table/);
  // into a fresh, migrated database: the notes read back through the normal code
  execFileSync(process.execPath, [path.resolve("scripts/export-to-sqlite.mjs"), dir, sqlFile, "--sql"]);
  const fresh = await freshDb(); fresh.raw.exec("DELETE FROM schema_version"); fresh.raw.exec((await import("node:fs")).readFileSync(sqlFile, "utf8"));
  const note = await sb.readNote(fresh, 3, "concepts/a");
  assert.equal(note.state, "now"); assert.ok(note.entries.length > 0);
  assert.equal((await sb.graphAt(fresh, Date.now())).edges.length, 2, "links and the graph come back too (a-b, and the document card to a)");
  // an incomplete folder is refused, not half-loaded
  const half = mkdtempSync(path.join(tmpdir(), "half-")); writeFileSync(path.join(half, "MANIFEST.json"), (await import("node:fs")).readFileSync(path.join(dir, "MANIFEST.json")));
  assert.throws(() => execFileSync(process.execPath, [path.resolve("scripts/export-to-sqlite.mjs"), half, path.join(half, "x.db")], { stdio: "pipe" }), /incomplete/);
});

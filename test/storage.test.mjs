import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, memSql } from "./helpers.mjs";

test("migrations apply once, are recorded, and audit is append-only", async () => {
  const db = await freshDb();
  assert.equal((await db.first("SELECT MAX(version) v FROM schema_version")).v, sb.LATEST);
  sb.resetMigrationCache(); assert.equal(await sb.migrate(db), sb.LATEST);   // idempotent
  await db.run("INSERT INTO audit (at, actor, action, decision) VALUES (1, 'x', 'y', 'info')");
  await assert.rejects(db.run("UPDATE audit SET actor = 'z'"), /append-only/);
  await assert.rejects(db.run("DELETE FROM audit"), /append-only/);
});

test("migrate() checks the schema once per isolate, and concurrent first calls share one check", async () => {
  sb.resetMigrationCache();
  const db = memSql(); let queries = 0;
  const counting = { ...db, all: (...a) => (queries++, db.all(...a)), first: (...a) => (queries++, db.first(...a)), run: (...a) => (queries++, db.run(...a)), batch: (...a) => (queries++, db.batch(...a)) };
  await Promise.all([sb.migrate(counting), sb.migrate(counting), sb.migrate(counting)]);
  const afterFirst = queries;
  for (let i = 0; i < 20; i++) await sb.migrate(counting);
  assert.equal(queries, afterFirst, "no D1 queries once the schema is known current");
  assert.ok(afterFirst <= 2 + sb.MIGRATIONS.length, `one check, not three (${afterFirst} queries)`);
});

test("splitStatements keeps triggers whole", () => {
  const s = sb.splitStatements("CREATE TABLE a (x);\n-- c\nCREATE TRIGGER t BEFORE UPDATE ON a BEGIN SELECT RAISE(ABORT, 'no'); END;\nCREATE INDEX i ON a (x);");
  assert.equal(s.length, 3); assert.match(s[1], /BEGIN SELECT RAISE\(ABORT, 'no'\); END$/);
});

test("oauth_kv shim: get/put/ttl/metadata/list pages like KV", async () => {
  const db = await freshDb(); let t = 1000;
  const kv = sb.oauthKv(db, () => t);
  await kv.put("grant:u:1", JSON.stringify({ a: 1 }), { metadata: { m: 1 } });
  await kv.put("grant:u:2", "two", { expirationTtl: 10 });
  await kv.put("grant:u%x", "pct");   // '%' must not act as a wildcard
  await kv.put("client:c", "c");
  assert.deepEqual(await kv.get("grant:u:1", { type: "json" }), { a: 1 });
  assert.equal(await kv.get("grant:u:2"), "two");
  t = 1011; assert.equal(await kv.get("grant:u:2"), null, "expired");
  const all = await kv.list({ prefix: "grant:u:" });
  assert.deepEqual(all.keys.map((k) => k.name), ["grant:u:1"]); assert.deepEqual(all.keys[0].metadata, { m: 1 }); assert.equal(all.list_complete, true);
  for (let i = 0; i < 5; i++) await kv.put(`p:${i}`, "v");
  const p1 = await kv.list({ prefix: "p:", limit: 2 }); assert.equal(p1.list_complete, false);
  const p2 = await kv.list({ prefix: "p:", limit: 2, cursor: p1.cursor });
  const p3 = await kv.list({ prefix: "p:", limit: 2, cursor: p2.cursor });
  assert.deepEqual([...p1.keys, ...p2.keys, ...p3.keys].map((k) => k.name), ["p:0", "p:1", "p:2", "p:3", "p:4"]); assert.equal(p3.list_complete, true);
  assert.equal(await sb.sweepOauthKv(db, () => t), 1);
});

test("keys are derived per purpose: the claim verifier is not the secrets key, and neither is the raw secret", async () => {
  const m = "a-long-enough-master-secret-xyz";
  const v1 = await sb.claimVerifier(m), v2 = await sb.claimVerifier(m);
  assert.equal(v1, v2); assert.equal(v1.length, 64); assert.ok(!v1.includes(Buffer.from(m).toString("hex")));
  assert.notEqual(v1, await sb.claimVerifier(m + "!"));
  assert.notEqual(sb.LABELS.claim, sb.LABELS.secrets);
  assert.ok(sb.timingSafeEqualHex(v1, v2)); assert.ok(!sb.timingSafeEqualHex(v1, v1.replace(/.$/, "0") === v1 ? v1.replace(/.$/, "1") : v1.replace(/.$/, "0")));
});

test("secrets round-trip and are bound to their name", async () => {
  const db = await freshDb(), m = "a-long-enough-master-secret-xyz";
  await sb.putSecret(db, m, "wake:1", "sk-ant-oat01-test");
  assert.equal(await sb.getSecret(db, m, "wake:1"), "sk-ant-oat01-test");
  const row = await db.first("SELECT ciphertext FROM secrets WHERE name = 'wake:1'");
  assert.ok(!row.ciphertext.includes("sk-ant"));
  await db.run("INSERT INTO secrets (name, ciphertext, created_at) VALUES ('wake:2', ?, 0)", row.ciphertext);   // moved ciphertext
  await assert.rejects(sb.getSecret(db, m, "wake:2"));
  await assert.rejects(sb.getSecret(db, "wrong-master-secret-but-long", "wake:1"));
  await assert.rejects(sb.putSecret(db, "short", "x", "y"), /SETUP_SECRET/);
});

test("synthetic schema 17 upgrades once with foreign keys active and keeps existing records", async () => {
  const db = memSql();
  await db.run("PRAGMA foreign_keys = ON");
  for (const {version, sql} of sb.MIGRATIONS.filter(m => m.version <= 17)) {
    await db.batch([...sb.splitStatements(sql).map(sql => ({sql})),
      {sql: "INSERT INTO schema_version VALUES (?, 1)", params: [version]}]);
  }
  const account = await sb.createAccount(db, { provider: "claude", label: "fixture", trust: 3 });
  await db.run("INSERT INTO grants (gid, account_id, client_id, created_at) VALUES ('fixture', ?, 'fixture', 1)", account.id);
  const thread = await sb.createThread(db, { id: "owner", effective: 3 }, { title: "Synthetic source" });
  await sb.postMessage(db, thread, { author: "owner", provenance: 3, body: "Fixture only" });
  const task = await sb.createTask({db}, {kind: "owner"}, {assignee: "main.fixture.claude", title: "Fixture task", text: "Synthetic task"});
  sb.resetMigrationCache();
  assert.deepEqual(await Promise.all([sb.migrate(db), sb.migrate(db)]), [sb.LATEST, sb.LATEST]);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM schema_version WHERE version = 18")).n, 1);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM schema_version WHERE version = 19")).n, 1);
  assert.equal((await db.first("SELECT body FROM messages WHERE thread_id = ?", thread.id)).body, "Fixture only");
  assert.ok(await db.first("SELECT * FROM tasks WHERE id = ?", task.task_id));
  assert.ok(await db.first("SELECT * FROM grants WHERE gid = 'fixture'"));
  assert.deepEqual(await db.all("PRAGMA foreign_key_check"), []);
});

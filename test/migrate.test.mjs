// The migration tools (scripts/migrate): they read the old system and write SQL; this applies that SQL to a fresh database
// and checks it through the real core code. Synthetic data only: nothing here reads a real repository or bucket.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { sb, freshDb, memBucket, mcp, env } from "./helpers.mjs";
import { agentInfraGrant, HQ } from "./oldkv.mjs";

const CFG = path.resolve("test/fixtures/migrate-test.json");
const tool = (n) => path.resolve("scripts/migrate", n);
const run = (script, ...a) => JSON.parse(execFileSync(process.execPath, [tool(script), ...a], { encoding: "utf8" }));
const apply = (db, ...files) => { for (const f of files) { db.raw.exec("BEGIN"); db.raw.exec(readFileSync(f, "utf8")); db.raw.exec("COMMIT"); } };

/** A little Agent-Memory: three commits, dated, with the repo's own note format (PROTOCOL v2). */
function memoryRepo() {
  const dir = mkdtempSync(path.join(tmpdir(), "am-")), g = (date, ...a) => execFileSync("git", ["-C", dir, "-c", "user.name=Mailroom", "-c", "user.email=m@example.test", ...a],
    { env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date }, encoding: "utf8" });
  execFileSync("git", ["init", "-q", dir]);
  const put = (f, t) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), t); };
  put("areas/school.md", `---\ndescription: School and classes.\n---\n\n# School\n\n<!-- state -->\nTaking CS 31.\n<!-- /state -->\n\n## 2026-11-22 18:20 · claude-main · from chat "setup"\nFirst entry. Links: [[cactus]]\n`);
  put("areas/cactus.md", `---\ndescription: An open source project.\n---\n\n# Cactus\n\n<!-- state -->\nActive.\n<!-- /state -->\n\n## 2026-11-22 18:25 · muse · from email "hello"\nMuse says hi.\n`);
  put("profile.md", `---\ndescription: Who the owner is.\n---\n\n# Profile\n\n<!-- state -->\nStudent.\n<!-- /state -->\n`);
  put("log/2026-11.md", `---\ndescription: November log.\n---\n\n# 2026-11\n\n- 2026-11-22 [school] set up.\n`);
  put("index.md", "# index\n"); put("docs/old-card.md", `---\ndescription: a card\n---\n\n# Card\n`);
  g("2026-11-22T18:30:00-08:00", "add", "-A"); g("2026-11-22T18:30:00-08:00", "commit", "-qm", "claude-main: seed");
  put("areas/school.md", `---\ndescription: School and classes.\n---\n\n# School\n\n<!-- state -->\nTaking CS 31 and CS 32. See [[profile]].\n<!-- /state -->\n\n## 2026-11-22 18:20 · claude-main · from chat "setup"\nFirst entry. Links: [[cactus]]\n\n## 2026-11-25 09:00 · claude-main · from chat "update"\nSecond entry.\n`);
  put("log/2026-11.md", `---\ndescription: November log.\n---\n\n# 2026-11\n\n- 2026-11-22 [school] set up.\n- 2026-11-25 [school] updated.\n`);
  g("2026-11-25T09:05:00-08:00", "add", "-A"); g("2026-11-25T09:05:00-08:00", "commit", "-qm", "claude-main: areas/school: append");
  return dir;
}

test("notes: history, authors, provenance, levels and the graph come through; applying twice is refused", async () => {
  const repo = memoryRepo(), out = mkdtempSync(path.join(tmpdir(), "out-")), sql = path.join(out, "notes.sql");
  const rep = run("notes.mjs", repo, "--out", sql, "--config", CFG);
  assert.equal(rep.notes, 4, "school, cactus, profile, log; index.md and docs/ are skipped");
  assert.equal(rep.entries, 2 + 1 + 0 + 2 + 1, "school 2 + cactus 1 + log 2 bullets + 1 state rewrite");
  const db = await freshDb(); apply(db, sql);

  const school = await sb.readNote(db, 3, "areas/school");
  assert.match(school.state, /CS 32/);
  const entries = await db.all("SELECT author, provenance, source, body, created_at FROM entries WHERE note_path = 'areas/school' ORDER BY id");
  assert.equal(entries.length, 3, "two entries plus the earlier state, kept as an entry like a v2 rewrite");
  assert.equal(entries[0].created_at, Date.parse("2026-11-23T02:20:00Z"), "18:20 Pacific in November is 02:20 UTC the next day");
  assert.equal(entries[0].author, "main.personal.claude"); assert.equal(entries[0].provenance, 3);
  assert.match(entries[0].source, /^import: chat "setup"/);
  assert.match(entries.find((e) => /rewritten/.test(e.body)).body, /Taking CS 31\.$/, "the old state is in the history");
  assert.equal((await db.first("SELECT author, provenance FROM entries WHERE note_path = 'areas/cactus'")).provenance, 2, "Muse's writing is Trusted");
  assert.equal((await db.first("SELECT min_read FROM notes WHERE path = 'profile'")).min_read, 2, "profile needs Trusted by default");
  assert.equal((await db.first("SELECT min_read FROM notes WHERE path = 'areas/school'")).min_read, 1);
  const ids = (await db.all("SELECT created_at FROM entries ORDER BY id")).map((r) => r.created_at);
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b), "entry ids follow time");

  // links keep the time they first appeared; the slider replays them
  const before = await sb.graphAt(db, Date.parse("2026-11-23T03:00:00Z")), after = await sb.graphAt(db, Date.now());
  assert.deepEqual(before.edges, [["cactus", "school"]], "the [[cactus]] link existed from the first commit; [[profile]] came later");
  assert.deepEqual(after.edges, [["cactus", "school"], ["profile", "school"]]);
  assert.ok((await sb.graphAt(db, Date.parse("2026-11-22T00:00:00Z"))).nodes.length === 0, "nothing before the first commit");
  assert.equal(after.nodes.find((n) => n.id === "profile").min_read, 2);

  // the imported note works with the normal tools: the new entries land after it and Trusted reads it
  await sb.appendEntry(db, { id: "main.personal.claude", effective: 3, provenance: 3 }, { path: "areas/school", body: "Written after the import." });
  assert.ok((await sb.readNote(db, 2, "areas/school")).entries.some((e) => /after the import/.test(e.body)));
  assert.equal(await sb.readNote(db, 1, "profile").catch(() => null), null, "Limited can't read the profile");
  assert.throws(() => apply(db, sql), /UNIQUE|constraint/i, "the guard row makes a second import fail");
});

function backupDir() {
  const dir = mkdtempSync(path.join(tmpdir(), "bk-")), put = (f, t) => { mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); writeFileSync(path.join(dir, f), t); };
  const text = "Plain notes about the syllabus.", pdf = "%PDF-1.4 not really a pdf";
  put("docs/syllabus/1-aaaaaaaa.txt", text); put("docs/syllabus/1-aaaaaaaa.txt.txt", text);   // original and its extracted text
  put("docs/syllabus/2-bbbbbbbb.pdf", pdf);
  put("docs/resume/1-cccccccc.txt", "Resume text."); put("docs/resume/1-cccccccc.txt.txt", "Resume text.");
  put("docs/passport-scan/1-dddddddd.pdf", "x");
  const v = (n, key, name, size, at, textKey, summary) => ({ n, key, textKey, name, size, type: name.endsWith(".pdf") ? "application/pdf" : "text/plain", sha256: "ab".repeat(32), at, by: "claude-main", summary });
  put("meta/syllabus.json", JSON.stringify({ slug: "syllabus", title: "CS 31 syllabus", level: "shared", created: "2026-11-23T01:00:00Z", links: ["school", "nope"],
    versions: [v(1, "docs/syllabus/1-aaaaaaaa.txt", "syllabus.txt", Buffer.byteLength(text), "2026-11-23T01:00:00.000Z", "docs/syllabus/1-aaaaaaaa.txt.txt", "The syllabus."),
      v(2, "docs/syllabus/2-bbbbbbbb.pdf", "syllabus.pdf", Buffer.byteLength(pdf), "2026-11-24T01:00:00.000Z", null, "")] }));
  put("meta/resume.json", JSON.stringify({ slug: "resume", title: "Resume", level: "private", created: "2026-11-23T03:00:00Z", links: [],
    versions: [v(1, "docs/resume/1-cccccccc.txt", "resume.txt", 12, "2026-11-23T03:00:00.000Z", "docs/resume/1-cccccccc.txt.txt", "")] }));
  put("meta/passport-scan.json", JSON.stringify({ slug: "passport-scan", title: "x", level: "private", versions: [v(1, "docs/passport-scan/1-dddddddd.pdf", "passport.pdf", 1, "2026-11-23T03:00:00.000Z", null, "")] }));
  return dir;
}

test("docs: versions, levels, text, links, cards and files come through; refused names are left out", async () => {
  const repo = memoryRepo(), out = mkdtempSync(path.join(tmpdir(), "out-")), nsql = path.join(out, "notes.sql"), dsql = path.join(out, "docs.sql"), bk = backupDir();
  run("notes.mjs", repo, "--out", nsql, "--config", CFG);
  const rep = run("docs.mjs", bk, "--out", dsql, "--paths", nsql + ".paths.json", "--bucket", "switchboard", "--r2-script", path.join(out, "upload.sh"), "--config", CFG);
  assert.equal(rep.docs, 2); assert.equal(rep.versions, 3); assert.equal(rep.private_docs, 1);
  assert.match(rep.refused.join(), /passport-scan/); assert.deepEqual(rep.unresolved_links, { syllabus: ["nope"] });
  assert.equal(rep.text_ok, 2); assert.equal(rep.text_pending, 1, "the PDF without old text is queued for the cron");
  const upload = readFileSync(path.join(out, "upload.sh"), "utf8");
  assert.match(upload, /r2 object put 'switchboard\/docs\/syllabus\/2-bbbbbbbb\.pdf'/); assert.ok(!/passport/.test(upload));

  const db = await freshDb(); apply(db, nsql, dsql);
  const bucket = memBucket(); for (const f of ["docs/syllabus/1-aaaaaaaa.txt", "docs/syllabus/2-bbbbbbbb.pdf", "docs/resume/1-cccccccc.txt"]) await bucket.put(f, readFileSync(path.join(bk, f)));
  const deps = { db, bucket }, core = { id: "owner", effective: 3, provenance: 3, canPrivate: true }, trusted = { id: "x", effective: 2, provenance: 2, canPrivate: false };

  const list = await sb.listDocs(deps, trusted);
  assert.deepEqual((list.docs ?? list).map((d) => d.slug), ["syllabus"], "the private resume is invisible below Core");
  assert.equal((await sb.listDocs(deps, core).then((r) => r.docs ?? r)).length, 2);
  const read = await sb.readDoc(deps, core, { slug: "syllabus", version: 1 });
  assert.equal(read.text, "Plain notes about the syllabus."); assert.equal(read.min_provenance, 3);
  assert.equal((await sb.readDoc(deps, core, { slug: "syllabus" })).version, 2, "latest is v2");
  const link = await sb.docLink(deps, core, "m".repeat(32), "https://x.test", { slug: "resume" });
  assert.ok(link, "a download link is made for an imported doc");
  assert.deepEqual((await db.all("SELECT note_path FROM doc_links WHERE slug = 'syllabus'")).map((r) => r.note_path), ["areas/school"], "bare name resolved to a path");

  // cards: a note per doc, owned by the docs store, one entry per version; the private card is Core-only
  const card = await db.first("SELECT * FROM notes WHERE path = 'docs/syllabus'");
  assert.equal(card.created_by, "docs:store"); assert.match(card.state, /^Latest: v2 \(syllabus\.pdf, 25 B, 2026-11-24\)\. Text is pending extraction\. Related: \[\[areas\/school\]\]\./);
  assert.equal((await db.all("SELECT 1 FROM entries WHERE note_path = 'docs/syllabus'")).length, 2);
  assert.equal((await db.first("SELECT min_read FROM notes WHERE path = 'docs/resume'")).min_read, 3);
  assert.ok((await sb.graphAt(db, Date.now())).edges.some((e) => e.join() === "school,syllabus"), "the card shows in the graph, linked to its note");

  // the cron fills the queued text with the normal extractor (here the fake PDF has none, which is a clean 'none')
  const claimed = (await db.batch([{ sql: sb.CLAIM_PENDING_SQL }]))[0][0];
  assert.equal(claimed.slug, "syllabus"); assert.equal(await sb.extractPending(deps, claimed), "none");
  assert.throws(() => apply(db, dsql), /UNIQUE|constraint/i, "the guard row makes a second import fail");
});

test("docs: the imported card reads exactly like one the docs store writes itself", async () => {
  const live = await freshDb(), bytes = new TextEncoder().encode("Plain notes about the syllabus."), t = Date.parse("2026-11-23T01:00:00Z");
  await sb.storeDoc({ db: live, bucket: memBucket(), clock: () => t }, { id: "main.personal.claude", effective: 3, provenance: 3, canPrivate: true }, { name: "syllabus.txt", bytes, summary: "The syllabus.", title: "CS 31 syllabus" });
  const a = await live.first("SELECT state FROM notes WHERE path = 'docs/syllabus'"), aLine = (await live.first("SELECT body FROM entries WHERE note_path = 'docs/syllabus'")).body;
  const repo = memoryRepo(), out = mkdtempSync(path.join(tmpdir(), "out-")), bk = mkdtempSync(path.join(tmpdir(), "bk-"));
  mkdirSync(path.join(bk, "meta"), { recursive: true }); mkdirSync(path.join(bk, "docs/syllabus"), { recursive: true });
  const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("");
  writeFileSync(path.join(bk, "docs/syllabus/1-" + sha.slice(0, 8) + ".txt"), bytes);
  writeFileSync(path.join(bk, "docs/syllabus/1-" + sha.slice(0, 8) + ".txt.txt"), bytes);
  writeFileSync(path.join(bk, "meta/syllabus.json"), JSON.stringify({ slug: "syllabus", title: "CS 31 syllabus", level: "shared", links: [], versions: [{ n: 1, key: `docs/syllabus/1-${sha.slice(0, 8)}.txt`, textKey: `docs/syllabus/1-${sha.slice(0, 8)}.txt.txt`, name: "syllabus.txt", size: bytes.length, type: "text/plain", sha256: sha, at: new Date(t).toISOString(), by: "claude-main", summary: "The syllabus." }] }));
  run("docs.mjs", bk, "--out", path.join(out, "d.sql"), "--bucket", "b", "--config", CFG);
  const db = await freshDb(); apply(db, path.join(out, "d.sql"));
  assert.equal((await db.first("SELECT state FROM notes WHERE path = 'docs/syllabus'")).state, a.state);
  assert.equal((await db.first("SELECT body FROM entries WHERE note_path = 'docs/syllabus'")).body, aLine);
});

test("oauth: a KV dump becomes SQL; old grants keep working on /api/mcp once an alias maps them", async () => {
  const old = await agentInfraGrant(), out = mkdtempSync(path.join(tmpdir(), "out-")), dump = path.join(out, "kv.json"), sql = path.join(out, "oauth.sql");
  writeFileSync(dump, JSON.stringify([...old.dump, { name: "stale", value: "x", expiration: 5 }, { name: 7, value: "bad" }]));
  const rep = run("oauth.mjs", dump, "--out", sql, "--owner-id", "olduser", "--alias", "claude-main=claude-personal");
  assert.equal(rep.expired_skipped, 1); assert.equal(rep.malformed_skipped, 1); assert.equal(rep.imported, old.dump.length);
  const db = await freshDb(), e = { PUBLIC_URL: HQ, SETUP_SECRET: "test-setup-secret-0123456789-abcdef" };
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });   // the alias points at it: create accounts first
  apply(db, sql);
  assert.equal((await sb.getSettings(db)).owner_id, "olduser");
  const c = mcp(db, e, old.access, "/api/mcp"); assert.equal((await c.init()).status, 200);
  assert.equal((await c.tool("whoami")).data.account, "claude-personal");
  assert.throws(() => apply(db, sql), /UNIQUE|constraint/i, "the guard row makes a second import fail");
});

test("the importer refuses to run without an explicit config, and the shipped example is valid JSON with the required keys", () => {
  assert.throws(() => execFileSync(process.execPath, [tool("notes.mjs"), "/nonexistent", "--out", "/tmp/x.sql"], { stdio: "pipe" }), /--config/);
  const ex = JSON.parse(readFileSync(tool("migrate.example.json"), "utf8"));
  assert.ok(ex.authors && Object.keys(ex.authors).length && ex.timezone);
});

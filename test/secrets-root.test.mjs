// Existing D1 roots and the verifier for setup-secret claims stay private. Email-only claims create a D1 root.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, SECRET, memBucket } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

const URL_ = "https://sb.example.test";

test("root resolution needs the original setup secret or an existing D1 root", async () => {
  const db = await freshDb();
  await assert.rejects(sb.masterFrom({}, db)(), { code: "not_configured" });
  assert.equal(await sb.masterFrom({ SETUP_SECRET: SECRET }, db)(), SECRET);
  const legacy = sb.masterFrom({ SETUP_SECRET: SECRET }, db);
  const token = await sb.signLink(legacy, { k: "docs/fixture/1-aabbccdd.txt", n: "example.txt", t: "text/plain" }, Date.now());
  assert.ok(await sb.verifyLink(legacy, token, Date.now()));
  assert.equal(await db.first("SELECT * FROM secrets_root"), null);
  assert.equal(await db.first("SELECT * FROM setup_root_check"), null);

  const generated = "legacy-d1-root-fixture-only-do-not-use";
  await db.run("INSERT INTO secrets_root (id, key, created_at) VALUES (1, ?, 0)", generated);
  await sb.putSecret(db, sb.masterFrom({}, db), "wake:t", "synthetic-data");
  const withLaterSecret = sb.masterFrom({ SETUP_SECRET: SECRET }, db);
  assert.equal(await withLaterSecret(), generated);
  assert.equal(await sb.getSecret(db, withLaterSecret, "wake:t"), "synthetic-data");
  assert.equal(await db.first("SELECT * FROM setup_root_check"), null);
});

test("a legacy setup-secret install validates its key before pinning on a write", async () => {
  const db = await freshDb();
  await sb.putSecret(db, SECRET, "wake:legacy", "synthetic-existing");
  await assert.rejects(sb.putSecret(db, sb.masterFrom({}, db), "wake:new", "missing"), { code: "not_configured" });
  await assert.rejects(sb.putSecret(db, sb.masterFrom({ SETUP_SECRET: "changed-setup-secret-fixture-value" }, db), "wake:new", "changed"), { code: "not_configured" });
  assert.equal(await db.first("SELECT * FROM setup_root_check"), null);
  assert.equal(await db.first("SELECT * FROM secrets_root"), null);
  const original = sb.masterFrom({ SETUP_SECRET: SECRET }, db);
  await sb.putSecret(db, original, "wake:new", "synthetic-new");
  assert.ok(await db.first("SELECT 1 FROM setup_root_check"));
  assert.equal(await sb.getSecret(db, original, "wake:legacy"), "synthetic-existing");
  assert.equal(await sb.getSecret(db, original, "wake:new"), "synthetic-new");
});

test("a previously claimed legacy email-only install can explicitly configure its first root", async () => {
  const db = await freshDb(), rp = sb.rpFrom(URL_);
  const passkey = await virtualPasskey({ rpId: rp.id, origin: rp.origin });
  const clock = Date.now();
  const claim = await sb.registrationOptions(db, rp, "claim", clock);
  // Model a legacy claim that finished without initializing a root.
  await sb.storeCredential(db, rp, "claim", {
    challenge_id: claim.challenge_id, response: await passkey.register(claim.options),
  }, clock);

  const item = { k: "docs/fixture/1-aabbccdd.txt", n: "example.txt", t: "text/plain" };
  const guidance = /If this installation has never had a SETUP_SECRET or used encryption, add a new SETUP_SECRET/;
  await assert.rejects(sb.masterFrom({}, db)(), /Restore the original SETUP_SECRET/);
  await assert.rejects(sb.putSecret(db, sb.masterFrom({}, db), "wake:first", "synthetic"), guidance);
  await assert.rejects(sb.signLink(sb.masterFrom({}, db), item, clock), guidance);
  assert.equal(await db.first("SELECT * FROM secrets_root"), null);
  assert.equal(await db.first("SELECT * FROM setup_root_check"), null);

  const configured = sb.masterFrom({ SETUP_SECRET: SECRET }, db);
  const link = await sb.signLink(configured, item, clock);
  assert.ok(await sb.verifyLink(configured, link, clock));
  assert.equal(await db.first("SELECT * FROM setup_root_check"), null);
  await sb.putSecret(db, configured, "wake:first", "synthetic");
  assert.ok(await db.first("SELECT 1 FROM setup_root_check"));
  assert.equal(await sb.getSecret(db, configured, "wake:first"), "synthetic");
  await assert.rejects(sb.signLink(sb.masterFrom({}, db), item, clock), /Restore the original SETUP_SECRET/);
});

test("the download handler skips key resolution when document storage is disabled", async () => {
  let resolved = false;
  const key = async () => { resolved = true; throw new Error("key unavailable"); };
  const result = await sb.serveDownload(null, key, "unused");
  assert.equal(result.status, 404);
  assert.equal(resolved, false);
});

test("the generated root is in no export file, no owner download and no owner API response", async () => {
  const db = await freshDb(), bucket = memBucket();
  let t = Date.UTC(2026, 11, 1, 11); const clock = () => t;
  const env = { PUBLIC_URL: URL_, MASTER: sb.masterFrom({}, db), OWNER_EMAIL: "me2@home.test" };
  const pk = await virtualPasskey({ rpId: "sb.example.test", origin: URL_ });
  const mail = { domain: null, outside: null, send: async () => ({}) };
  const deps = { db, env, publicUrl: URL_, mail, fire: async () => new Response("{}"), clock, version: "0.6.0", docs: bucket };
  let cookie = "";
  const call = async (method, path, body) => {
    const res = await sb.handleOwner(deps, new Request(`${URL_}/api/owner${path}`, { method, headers: { "content-type": "application/json", "x-switchboard": "owner", origin: URL_, ...(cookie ? { cookie } : {}) }, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }));
    const sc = res.headers.get("set-cookie"); if (sc && /^sb_owner=/.test(sc)) cookie = sc.split(";")[0];
    return { status: res.status, text: await res.text(), headers: [...res.headers].join("\n") };
  };
  // claim by email (no SETUP_SECRET anywhere); the fake mail accepts everything, so the code is read from what was sent
  const sent = []; mail.send = async (_a, m) => { sent.push(m); return {}; };
  const s2 = JSON.parse((await call("POST", "/claim/email/start", { email: "me2@home.test" })).text);
  const v = JSON.parse((await call("POST", "/claim/email/verify", { id: s2.id, code: /code: (\d{6})/.exec(sent[0].text)[1] })).text);
  assert.equal((await call("POST", "/claim/email/finish", { ticket: v.ticket, challenge_id: v.challenge_id, response: await pk.register(v.options) })).status, 200);
  const root = await env.MASTER();
  assert.ok(await db.first("SELECT 1 FROM secrets_root"));
  assert.equal(await db.first("SELECT * FROM setup_root_check"), null);
  // give every page something to show: an account, an agent, a wake (encrypted), a doc, a note, the owner
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.addWake(db, env.MASTER, { agentId: "main.personal.claude", cap: null, target: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", token: "tok-abc" });
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 3 }, { path: "concepts/a", description: "A", body: "x" });
  await sb.storeDoc({ db, bucket, clock }, { id: "owner", effective: 3, provenance: 3, canPrivate: true }, { name: "d.txt", bytes: new TextEncoder().encode("doc"), minRead: 3 });
  // run a whole night's export (asked for right after the claim, while the passkey check is fresh)
  assert.equal((await call("POST", "/export/run")).status, 200);
  for (let n = 1; n <= 400; n++) {
    const raw = (await db.first("SELECT value FROM switches WHERE key = 'export:state'"))?.value;
    const r = await sb.exportTick({ db, bucket, clock: () => t + n * 300_000 }, raw);
    if (r.did === "finished") break;
  }
  const files = [...bucket.m.keys()].filter((k) => k.startsWith("export/"));
  assert.ok(files.some((k) => k.endsWith("MANIFEST.json")), "the export finished");
  for (const k of files) assert.ok(!new TextDecoder().decode(bucket.m.get(k)).includes(root), `${k} must not hold the root`);
  assert.ok(sb.EXPORT_EXCLUDED.secrets_root, "excluded with a reason");
  // every owner GET route without parameters, then each export download
  const seen = [];
  for (const r of sb.ownerRouteList().filter((x) => x.m === "GET")) {
    const path = r.re.source.replace(/^\^\\\/api\\\/owner/, "").replace(/\$$/, "").replace(/\\\//g, "/");
    if (path.includes("(") || path === "/update") continue;   // parameterised routes are covered below; /update calls GitHub
    const res = await call("GET", path);
    assert.ok(!res.text.includes(root) && !res.headers.includes(root), `GET ${path} must not return the root`);
    seen.push(path);
  }
  assert.ok(seen.length >= 15, `scanned ${seen.length} routes`);
  const day = JSON.parse((await call("GET", "/export")).text).days[0];
  const list = JSON.parse((await call("GET", `/export/${day.day ?? day}`)).text).files;
  assert.ok(list.length > 3);
  for (const f of list) { const res = await call("GET", `/export/${day.day ?? day}/${encodeURIComponent(f.name)}`); assert.equal(res.status, 200); assert.ok(!res.text.includes(root), `download ${f.name}`); }
  // and the root still works: the wake token decrypts
  assert.equal(await sb.getSecret(db, env.MASTER, (await db.first("SELECT secret_name FROM wakes")).secret_name), "tok-abc");
});

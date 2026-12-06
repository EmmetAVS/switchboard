// The generated encryption root (SETUP-REDESIGN.md B1.4, decided 2026-11-30): made on first use when there is no
// SETUP_SECRET, kept in D1, and NEVER in the nightly export, any owner download, or any owner API response.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, SECRET, memBucket } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

const URL_ = "https://sb.example.test";

test("which root: an existing D1 root wins; else SETUP_SECRET (no row is made); else one is generated, once", async () => {
  const db = await freshDb();
  const withSecret = sb.masterFrom({ SETUP_SECRET: SECRET }, db);
  assert.equal(await withSecret(), SECRET);
  assert.ok(!(await db.first("SELECT * FROM secrets_root")), "production never gets a generated root");
  const m1 = sb.masterFrom({}, db), m2 = sb.masterFrom({}, db);
  const [a, b] = await Promise.all([m1(), m2()]);
  assert.equal(a, b, "two racing first uses agree on one root"); assert.ok(a.length >= 40);
  assert.equal((await db.first("SELECT COUNT(*) AS n FROM secrets_root")).n, 1);
  assert.equal(await sb.masterFrom({ SETUP_SECRET: SECRET }, db)(), a, "a SETUP_SECRET added later doesn't orphan what the root encrypted");
  // what was encrypted under it decrypts under it, and only under it
  await sb.putSecret(db, m1, "wake:t", "fire-token-123");
  assert.equal(await sb.getSecret(db, sb.masterFrom({}, db), "wake:t"), "fire-token-123");
  await assert.rejects(sb.getSecret(db, SECRET, "wake:t"));
});

test("the generated root is in no export file, no owner download and no owner API response", async () => {
  const db = await freshDb(), bucket = memBucket();
  let t = Date.UTC(2026, 11, 1, 11); const clock = () => t;
  const root = await sb.masterFrom({}, db)();
  const env = { PUBLIC_URL: URL_, MASTER: sb.masterFrom({}, db), OWNER_EMAIL: "me2@home.test" };
  // give every page something to show: an account, an agent, a wake (encrypted), a doc, a note, the owner
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.addWake(db, env.MASTER, { agentId: "main.personal.claude", cap: null, target: "https://api.anthropic.com/v1/claude_code/routines/trig_1/fire", token: "tok-abc" });
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 3 }, { path: "concepts/a", description: "A", body: "x" });
  await sb.storeDoc({ db, bucket, clock }, { id: "owner", effective: 3, provenance: 3, canPrivate: true }, { name: "d.txt", bytes: new TextEncoder().encode("doc"), minRead: 3 });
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

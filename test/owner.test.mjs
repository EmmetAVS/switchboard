// Phase 2: claim, passkeys, sessions, step-up, recovery, CSRF, consent, and the owner controls for tasks.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, SECRET, REDIRECT, pkce, memBucket, connect, mcp } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

const URL_ = "https://sb.example.test", ORIGIN = URL_;
async function owner() {
  const db = await freshDb();
  let t = Date.now(); const clock = () => t;
  const env = { PUBLIC_URL: URL_, SETUP_SECRET: SECRET };
  const deps = { db, env, publicUrl: URL_, mail: null, fire: async () => new Response("{}"), clock, version: "0.5.0" };
  let cookie = "";
  const call = async (method, path, body, o = {}) => {
    const headers = { "content-type": "application/json", ...(o.noHeader ? {} : { "x-switchboard": "owner" }), origin: o.origin ?? ORIGIN, ...(cookie && !o.noCookie ? { cookie } : {}) };
    const res = await sb.handleOwner(deps, new Request(`${URL_}/api/owner${path}`, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }));
    const sc = res.headers.get("set-cookie"); if (sc && !o.keepCookie) cookie = sc.split(";")[0].endsWith("=") ? "" : sc.split(";")[0];
    const text = await res.text(); let j = {}; try { j = JSON.parse(text); } catch {}
    return { status: res.status, j, text, setCookie: sc };
  };
  const pk = await virtualPasskey({ rpId: "sb.example.test", origin: ORIGIN });
  const claim = async (key = pk) => {
    const s = await call("POST", "/claim/start", { secret: SECRET });
    return call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await key.register(s.j.options) });
  };
  const stepup = async (key = pk) => { const s = await call("POST", "/stepup/start"); return call("POST", "/stepup/finish", { challenge_id: s.j.challenge_id, response: await key.assert(s.j.options) }); };
  const login = async (key = pk) => { const s = await call("POST", "/login/start"); return call("POST", "/login/finish", { challenge_id: s.j.challenge_id, response: await key.assert(s.j.options) }); };
  return { db, deps, call, pk, claim, stepup, login, advance: (ms) => { t += ms; }, clearCookie: () => { cookie = ""; } };
}

test("claim: the setup secret, then a passkey; recovery codes once; can't claim twice; the public URL is pinned", async () => {
  const o = await owner();
  assert.equal((await o.call("GET", "/state")).j.claimed, false);
  assert.equal((await o.call("POST", "/claim/start", { secret: "wrong-secret-wrong-secret" })).status, 403);
  const r = await o.claim();
  assert.equal(r.status, 200); assert.equal(r.j.recovery_codes.length, 10);
  assert.match(r.setCookie, /sb_owner=[A-Za-z0-9_-]{20,}; Path=\/; HttpOnly; SameSite=Strict; Max-Age=43200; Secure/);
  const st = await o.call("GET", "/state");
  assert.equal(st.j.claimed, true); assert.equal(st.j.signed_in, true);
  assert.equal((await o.call("POST", "/claim/start", { secret: SECRET })).status, 409, "the secret stops working once claimed");
  assert.equal((await o.db.first("SELECT value FROM switches WHERE key = 'public_url'")).value, ORIGIN);
  assert.equal(await sb.publicUrl({ PUBLIC_URL: "auto" }, o.db, new Request("https://other.example.test/x")), ORIGIN, "pinned, whatever host a request uses");
  const codes = await o.db.all("SELECT code_hash FROM recovery_codes");
  assert.ok(codes.every((c) => !r.j.recovery_codes.includes(c.code_hash)), "codes are stored hashed");
  // A passkey made for another site is refused.
  const o2 = await owner(); const evil = await virtualPasskey({ rpId: "evil.example", origin: "https://evil.example" });
  const s = await o2.call("POST", "/claim/start", { secret: SECRET });
  assert.equal((await o2.call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await evil.register(s.j.options) })).status, 403);
});

test("setup-code claim pins its key and restoration recovers protected operations", async () => {
  const o = await owner();
  assert.equal(await o.db.first("SELECT * FROM setup_root_check"), null);
  await o.claim();
  const row = await o.db.first("SELECT verifier FROM setup_root_check");
  assert.ok(row?.verifier);
  assert.notEqual(row.verifier, SECRET);
  assert.equal(await o.db.first("SELECT * FROM secrets_root"), null);

  const binding = {};
  const original = () => sb.masterFrom({ SETUP_SECRET: SECRET }, o.db, binding);
  await sb.putSecret(o.db, original(), "wake:fixture", "synthetic-credential");
  const token = await sb.signLink(original(), { k: "docs/fixture/1-aabbccdd.txt", n: "example.txt", t: "text/plain" }, Date.now());
  for (const settings of [{}, { SETUP_SECRET: "different-setup-secret-fixture" }]) {
    const unavailable = sb.masterFrom(settings, o.db, binding);
    await assert.rejects(sb.getSecret(o.db, unavailable, "wake:fixture"), { code: "not_configured" });
    await assert.rejects(sb.putSecret(o.db, unavailable, "wake:fixture", "replacement"), { code: "not_configured" });
    assert.equal(await sb.verifyLink(unavailable, token, Date.now()), null);
  }
  assert.equal(await o.db.first("SELECT * FROM secrets_root"), null);
  assert.deepEqual(await o.db.first("SELECT verifier FROM setup_root_check"), row);
  assert.equal(await sb.getSecret(o.db, original(), "wake:fixture"), "synthetic-credential");
  assert.ok(await sb.verifyLink(original(), token, Date.now()));
});

test("claim with preexisting encrypted data leaves the root unpinned until validated", async () => {
  const o = await owner();
  await sb.putSecret(o.db, "earlier-setup-secret-fixture", "wake:imported", "synthetic-imported-data");
  assert.equal((await o.claim()).status, 200);
  assert.equal(await o.db.first("SELECT * FROM setup_root_check"), null);
  assert.equal(await o.db.first("SELECT * FROM secrets_root"), null);
  await assert.rejects(sb.putSecret(o.db, sb.masterFrom({ SETUP_SECRET: SECRET }, o.db), "wake:imported", "replacement"), { code: "not_configured" });
  const original = sb.masterFrom({ SETUP_SECRET: "earlier-setup-secret-fixture" }, o.db);
  assert.equal(await sb.getSecret(o.db, original, "wake:imported"), "synthetic-imported-data");
});

test("sessions and CSRF: no cookie, no header, or a foreign Origin is refused", async () => {
  const o = await owner(); await o.claim();
  assert.equal((await o.call("GET", "/overview")).status, 200);
  assert.equal((await o.call("GET", "/overview", null, { noCookie: true })).status, 401);
  assert.equal((await o.call("POST", "/tasks/pause", { paused: true }, { noHeader: true })).status, 403);
  assert.equal((await o.call("POST", "/tasks/pause", { paused: true }, { origin: "https://evil.example" })).status, 403);
  o.advance(13 * 3600_000);
  assert.equal((await o.call("GET", "/overview")).status, 401, "sessions expire after 12 hours");
  await o.call("POST", "/logout", {}, { keepCookie: true });
});

test("sign-in with a passkey; a used challenge can't be replayed; user verification is required", async () => {
  const o = await owner(); await o.claim(); o.clearCookie();
  const s = await o.call("POST", "/login/start");
  const resp = await o.pk.assert(s.j.options);
  assert.equal((await o.call("POST", "/login/finish", { challenge_id: s.j.challenge_id, response: resp })).status, 200);
  assert.equal((await o.call("GET", "/overview")).status, 200);
  o.clearCookie();
  assert.equal((await o.call("POST", "/login/finish", { challenge_id: s.j.challenge_id, response: resp })).status, 410, "challenge is single use");
  const s2 = await o.call("POST", "/login/start");
  assert.equal((await o.call("POST", "/login/finish", { challenge_id: s2.j.challenge_id, response: await o.pk.assert(s2.j.options, { noUV: true }) })).status, 403);
  const s3 = await o.call("POST", "/login/start");
  assert.equal((await o.call("POST", "/login/finish", { challenge_id: s3.j.challenge_id, response: await o.pk.assert(s3.j.options, { origin: "https://evil.example" }) })).status, 403);
});

test("step-up: sensitive changes need a passkey within 5 minutes", async () => {
  const o = await owner(); await o.claim();
  assert.equal((await o.call("POST", "/accounts", { provider: "claude", label: "personal", trust: 3 })).status, 200, "fresh from the claim");
  o.advance(6 * 60_000);
  const r = await o.call("POST", "/accounts", { provider: "muse", label: "ann", trust: 2 });
  assert.equal(r.status, 401); assert.equal(r.j.error, "needs_stepup");
  assert.equal((await o.stepup()).status, 200);
  assert.equal((await o.call("POST", "/accounts", { provider: "muse", label: "ann", trust: 2 })).status, 200);
});

test("recovery: a code gives a session that can only add a passkey; codes are single use", async () => {
  const o = await owner(); const r = await o.claim(); o.clearCookie();
  const code = r.j.recovery_codes[0];
  assert.equal((await o.call("POST", "/recover", { code })).status, 200);
  assert.equal((await o.call("GET", "/overview")).status, 401, "a recovery session can't use the dashboard");
  const pk2 = await virtualPasskey({ rpId: "sb.example.test", origin: ORIGIN });
  const s = await o.call("POST", "/passkeys/start");
  assert.equal((await o.call("POST", "/passkeys/finish", { challenge_id: s.j.challenge_id, response: await pk2.register(s.j.options), label: "new phone" })).status, 200);
  assert.equal((await o.call("GET", "/overview")).status, 200, "the new passkey's session is a full one");
  o.clearCookie();
  assert.equal((await o.call("POST", "/recover", { code })).status, 403);
  assert.equal((await o.login(pk2)).status, 200);
  assert.equal((await o.call("POST", "/passkeys/" + encodeURIComponent(o.pk.id) + "/remove")).status, 200);
  assert.equal((await o.call("POST", "/passkeys/" + encodeURIComponent(pk2.id) + "/remove")).status, 403, "never the last passkey");
});

test("consent: an app connects only into an account the owner opened, with a step-up", async () => {
  const o = await owner(); await o.claim();
  await o.call("POST", "/accounts", { provider: "claude", label: "personal", trust: 3 });
  const ctx = { waitUntil() {} }, env = { PUBLIC_URL: URL_, SETUP_SECRET: SECRET };
  const oauth = (req) => sb.oauthFetch(req, env, ctx, { db: o.db, fire: o.deps.fire });
  const reg = await (await oauth(new Request(`${URL_}/api/oauth/register`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Claude", redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" }) }))).json();
  const { challenge } = await pkce();
  const a = await oauth(new Request(`${URL_}/api/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256", scope: "switchboard", state: "s", resource: `${URL_}/api/mcp/claude-personal/cap/2` })}`));
  const pending = new URL(a.headers.get("location")).searchParams.get("authorize");
  const p = await o.call("GET", "/oauth/pending");
  assert.equal(p.j.pending[0].client_name, "Claude"); assert.equal(p.j.pending[0].account_id, "claude-personal"); assert.equal(p.j.pending[0].cap_name, "trusted");
  assert.equal(p.j.pending[0].connect_open, false);
  await o.stepup();
  assert.match((await o.call("POST", "/oauth/approve", { pending })).j.error_description, /No Connect is open for claude-personal capped at trusted/);
  const c = await o.call("POST", "/connect", { account: "claude-personal", cap: "trusted" });
  assert.equal(c.j.connector_url, `${URL_}/api/mcp/claude-personal/cap/2`);
  assert.equal((await o.call("GET", "/oauth/pending")).j.pending[0].connect_open, true);
  o.advance(6 * 60_000);
  assert.equal((await o.call("POST", "/oauth/approve", { pending })).j.error, "needs_stepup");
  await o.stepup();
  const ok = await o.call("POST", "/oauth/approve", { pending });
  assert.equal(ok.status, 200); assert.match(ok.j.redirectTo, /^https:\/\/claude\.ai\/api\/mcp\/auth_callback\?code=/);
  assert.equal((await o.db.first("SELECT cap, account_id FROM grants")).cap, 2);
  assert.equal((await o.call("POST", "/oauth/approve", { pending })).status, 404, "single use");
});

test("task controls: pause all (resume needs a step-up), assigner pauses, allow-lists, capabilities, quotas, owner tasks", async () => {
  const o = await owner(); await o.claim();
  await o.call("POST", "/accounts", { provider: "claude", label: "personal", trust: 3 });
  assert.equal((await o.call("POST", "/accounts", { provider: "selfhosted", label: "rig" })).status, 400, "no default trust: the owner must choose");
  assert.equal((await o.call("POST", "/accounts", { provider: "selfhosted", label: "rig", trust: 1 })).status, 200);
  o.advance(6 * 60_000);
  assert.equal((await o.call("POST", "/tasks/pause", { paused: true })).status, 200, "pausing never needs a step-up");
  assert.equal((await o.call("GET", "/overview")).j.tasks_paused, true);
  assert.equal((await o.call("POST", "/tasks/pause", { paused: false })).j.error, "needs_stepup", "resuming does");
  assert.equal((await o.call("POST", "/tasks/assigner-pause", { assigner: "main.personal.claude", paused: true, reason: "testing" })).status, 200);
  assert.equal((await o.call("POST", "/tasks/assigner-pause", { assigner: "main.personal.claude", paused: false })).j.error, "needs_stepup");
  assert.equal((await o.call("POST", "/tasks/allow", { subject: "claude-personal", patterns: ["capability:gpu"] })).j.error, "needs_stepup");
  await o.stepup();
  assert.equal((await o.call("POST", "/tasks/pause", { paused: false })).status, 200);
  await o.call("POST", "/tasks/assigner-pause", { assigner: "main.personal.claude", paused: false });
  assert.equal((await o.call("POST", "/tasks/allow", { subject: "claude-personal", patterns: ["capability:gpu", "account:selfhosted-rig"] })).status, 200);
  assert.equal((await o.call("POST", "/tasks/allow", { subject: "claude-personal", patterns: ["DROP TABLE"] })).status, 400);
  assert.equal((await o.call("POST", "/tasks/capabilities", { agent: "main.rig.selfhosted", capabilities: ["gpu"] })).status, 200);
  assert.equal((await o.call("POST", "/tasks/quota", { agent: "main.rig.selfhosted", tasks_per_hour: 5, hours_per_day: 2 })).status, 200);
  const ctl = await o.call("GET", "/tasks/controls");
  assert.deepEqual(ctl.j.allow_lists["claude-personal"].sort(), ["account:selfhosted-rig", "capability:gpu"]);
  assert.match((await o.call("POST", "/tasks/allow", { subject: "main.personal.claude", patterns: ["*"] })).j.error_description, /per account/, "allow-lists are per account (D-26)");
  assert.deepEqual(ctl.j.capabilities["main.rig.selfhosted"], ["gpu"]); assert.equal(ctl.j.quotas[0].hours_per_day, 2);
  assert.equal(ctl.j.paused, false); assert.equal(ctl.j.assigner_pauses.length, 0);
  const k = await o.call("POST", "/tasks", { capability: "gpu", title: "Embed", text: "Embed the notes", prefer_free: true });
  assert.equal(k.status, 200); assert.equal(k.j.cap, "core");
  const list = await o.call("GET", "/tasks");
  assert.equal(list.j.tasks[0].title, "Embed"); assert.deepEqual(list.j.tasks[0].chain, ["owner"]);
  assert.equal((await o.call("POST", `/tasks/${k.j.task_id}/cancel`)).j.status, "cancelled");
  const lim = await o.call("POST", "/accounts/selfhosted-rig/limits", { max_trust: "core", stamp_max: "trusted", cost: "free" });
  assert.equal(lim.status, 200); assert.equal(lim.j.max_trust, "core");
  const acc = await o.call("GET", "/accounts");
  const rig = acc.j.accounts.find((a) => a.id === "selfhosted-rig");
  assert.deepEqual([rig.cost, rig.max_trust, rig.stamp_max], ["free", 3, 2]);
});

test("the dashboard page: a fresh CSP nonce, no framing, no inline script without it", async () => {
  const a = sb.dashboardResponse(), b = sb.dashboardResponse();
  const csp = a.headers.get("content-security-policy");
  assert.match(csp, /frame-ancestors 'none'/); assert.match(csp, /default-src 'none'/); assert.equal(a.headers.get("x-frame-options"), "DENY");
  const nonce = /'nonce-([^']+)'/.exec(csp)[1];
  assert.notEqual(nonce, /'nonce-([^']+)'/.exec(b.headers.get("content-security-policy"))[1]);
  const html = await a.text();
  assert.equal((html.match(/<script /g) || []).length, 1); assert.ok(html.includes(`<script nonce="${nonce}">`));
  assert.ok(html.includes("/api/owner") && !/https?:\/\/(?!api\.github\.com)[a-z]/.test(html.replace(/https:\/\/claude\.ai[^"'`]*/g, "")), "no third-party URLs");
});

test("a missing or short SETUP_SECRET gives a clear message instead of a crash", async () => {
  for (const bad of [undefined, "", "too-short"]) {
    const o = await owner(); o.deps.env.SETUP_SECRET = bad;
    assert.equal((await o.call("GET", "/state")).j.setup_secret_ok, false);
    const r = await o.call("POST", "/claim/start", { secret: "anything-anything-anything" });
    assert.equal(r.status, 503); assert.equal(r.j.error, "not_configured"); assert.match(r.j.error_description, /SETUP_SECRET/);
  }
  const ok = await owner(); assert.equal((await ok.call("GET", "/state")).j.setup_secret_ok, true);
});

test("settings live in D1: mail domain and outside-mail choice are set from the dashboard API, validated, and survive a redeploy", async () => {
  const o = await owner(); await o.claim();
  assert.equal((await o.call("GET", "/mail")).j.domain, null);
  for (const bad of ["not a domain", "localhost", "-x.example.com", "a..b.com", "http://x.com"])
    assert.equal((await o.call("POST", "/settings/mail", { domain: bad })).status, 400, bad);
  assert.equal((await o.call("POST", "/settings/mail", { outside_mail: "smoke-signals" })).status, 400);
  o.advance(6 * 60_000);
  assert.equal((await o.call("POST", "/settings/mail", { domain: "agents.example.com" })).j.error, "needs_stepup", "a setting change needs the passkey");
  await o.stepup();
  const r = await o.call("POST", "/settings/mail", { domain: "Agents.Example.com", outside_mail: "cloudflare" });
  assert.deepEqual([r.j.mail_domain, r.j.outside_mail], ["agents.example.com", "cloudflare"]);
  // A redeploy replaces the Worker and its variables but not D1: a brand new set of deps over the same database sees it.
  const redeployed = sb.mailDeps({ EMAIL: { send: async () => ({ messageId: "x" }) }, RESEND_API_KEY: "re_secret_test" });
  redeployed.configure(await sb.getSettings(o.db));
  assert.equal(redeployed.domain, "agents.example.com"); assert.equal(redeployed.outside, "cloudflare");
  const auto = sb.mailDeps({ RESEND_API_KEY: "re_secret_test" }); auto.configure({ mail_domain: "agents.example.com", outside_mail: "auto" });
  assert.equal(auto.outside, "resend", "the Resend key is a Worker secret and is picked up when the setting is 'auto'");
  assert.equal(sb.mailDeps({}).domain, null, "a Worker with no settings applied has email off");
  assert.equal((await o.call("GET", "/mail")).j.domain, "agents.example.com");
  assert.equal((await o.call("POST", "/settings/mail", { domain: "" })).j.mail_domain, null, "an empty value turns it off");
});

test("the OAuth owner id is a D1 setting (set by the import), not a Worker variable", async () => {
  const o = await owner();
  assert.equal(await sb.ownerIdFor(o.db), "owner");
  await sb.setSetting(o.db, "owner_id", "olduser"); assert.equal(await sb.ownerIdFor(o.db), "olduser");
  await assert.rejects(sb.setSetting(o.db, "owner_id", "bad id!"), /owner id/);
});

test("export: needs a bucket and a signed-in owner; running and downloading need a fresh passkey check; names are validated", async () => {
  const o = await owner();
  assert.equal((await o.call("GET", "/export")).status, 401, "signed out");
  await o.claim();
  assert.equal((await o.call("GET", "/export")).j.enabled, false, "no bucket: says so");
  o.deps.docs = memBucket();
  const ex = await o.call("GET", "/export"); assert.equal(ex.j.enabled, true); assert.deepEqual(ex.j.days, []);
  o.advance(6 * 60_000);   // the claim's step-up is stale
  assert.equal((await o.call("POST", "/export/run", {})).status, 401, "running needs a fresh passkey check");
  await o.stepup();
  assert.equal((await o.call("POST", "/export/run", {})).j.state, "started");
  assert.equal((await o.call("POST", "/export/run", {})).j.state, "started", "not begun yet, so a repeat is fine");
  // a finished export is listed and downloadable (only with a fresh check), and the download is audited
  const raw = (await o.db.first("SELECT value FROM switches WHERE key = 'export:state'")).value;
  for (let i = 0, r = raw; i < 300; i++) { r = (await o.db.first("SELECT value FROM switches WHERE key = 'export:state'")).value; if ((await sb.exportTick({ db: o.db, bucket: o.deps.docs, clock: () => Date.now() + i * 1000 }, r)).did === "finished") break; }
  const day = (await o.call("GET", "/export")).j.days[0];
  const files = (await o.call("GET", `/export/${day}`)).j.files; assert.ok(files.some((f) => f.name === "MANIFEST.json"));
  const dl = await o.call("GET", `/export/${day}/MANIFEST.json`); assert.equal(dl.status, 200); assert.equal(JSON.parse(dl.text).format, "switchboard-export-1");
  assert.ok(await o.db.first("SELECT 1 FROM audit WHERE action = 'export_download'"));
  assert.equal((await o.call("GET", `/export/${day}/..%2Fsecrets`)).status, 404); assert.equal((await o.call("GET", "/export/not-a-day/MANIFEST.json")).status, 404);
  o.advance(6 * 60_000);
  assert.equal((await o.call("GET", `/export/${day}/MANIFEST.json`)).status, 401, "a download needs a fresh passkey check");
});

test("GET /notes/:path: the owner reads a note in full through the API (encoded path, ?at, ?before), signed in only", async () => {
  const o = await owner(); await o.claim();
  const t0 = Date.now() - 3600_000;
  await sb.createNote(o.db, { id: "main.personal.claude", effective: 3, provenance: 3 }, { path: "areas/cactus", description: "Cactus", body: "one", state: "s1" }, () => t0);
  await sb.appendEntry(o.db, { id: "main.personal.claude", effective: 3, provenance: 3 }, { path: "areas/cactus", body: "two" }, () => t0 + 1000);
  const r = await o.call("GET", `/notes/${encodeURIComponent("areas/cactus")}?limit=1`);
  assert.equal(r.status, 200); assert.equal(r.j.state, "s1"); assert.equal(r.j.entries.length, 1); assert.equal(r.j.entries[0].body, "two");
  const r2 = await o.call("GET", `/notes/${encodeURIComponent("areas/cactus")}?limit=1&before=${encodeURIComponent(r.j.more.before)}`);
  assert.equal(r2.j.entries[0].body, "one"); assert.equal(r2.j.more, null);
  assert.equal((await o.call("GET", `/notes/${encodeURIComponent("areas/cactus")}?at=${t0 + 500}`)).j.entries.length, 1);
  assert.equal((await o.call("GET", "/notes/cactus")).j.path, "areas/cactus", "a bare name resolves");
  assert.equal((await o.call("GET", `/notes/${encodeURIComponent("areas/nope")}`)).status, 404);
  o.clearCookie();
  assert.equal((await o.call("GET", `/notes/${encodeURIComponent("areas/cactus")}`)).status, 401);
});

test("owner threads: the whole conversation from message 1 through 'load more', show archived, unarchive", async () => {
  const o = await owner(); await o.claim();
  const th = await sb.createThread(o.db, { id: "main.personal.claude", effective: 3 }, { title: "Long talk" });
  for (let i = 1; i <= 120; i++) await sb.postMessage(o.db, (await sb.getThread(o.db, 3, th.slug)), { author: i % 2 ? "main.personal.claude" : "main.ann.muse", provenance: i % 2 ? 3 : 2, body: `m${i} ` + "y".repeat(i === 60 ? 15000 : 20) });
  await sb.summarize(o.db, { id: "main.personal.claude", effective: 3 }, (await sb.getThread(o.db, 3, th.slug)), { coversUntil: 100, body: "summary of 1-100" });
  assert.ok(await o.db.first("SELECT 1 FROM messages WHERE kind = 'summary'"), "a summary exists, so starting at 1 is a real check");
  const seqs = []; let r = await o.call("GET", `/threads/${th.slug}`);
  assert.equal(r.j.messages[0].seq, 1, "starts at message 1, not after the summary");
  seqs.push(...r.j.messages.map((x) => x.seq));
  while (r.j.more) { r = await o.call("GET", `/threads/${th.slug}?after=${r.j.more.after_seq}`); seqs.push(...r.j.messages.map((x) => x.seq)); }
  const last = (await sb.getThread(o.db, 3, th.slug)).last_seq;
  assert.deepEqual(seqs, Array.from({ length: last }, (_, i) => i + 1), "every message once, in order");
  const url = `/threads/${th.slug}`;
  const reversed = [];
  r = await o.call("GET", `${url}?order=newest`);
  for (;;) {
    reversed.push(...r.j.messages.map((m) => m.seq));
    if (!r.j.more) break;
    r = await o.call("GET", `${url}?order=newest&before=${r.j.more.before_seq}`);
  }
  assert.deepEqual(reversed, seqs.slice().reverse(), "newest pages also preserve every message");
  const exact = await o.call("GET", `${url}?seq=60`);
  assert.deepEqual(exact.j.messages.map((m) => m.seq), [60]);
  assert.match(exact.j.messages[0].body, /^m60 /);
  assert.equal(exact.j.more, null);
  assert.equal((await o.call("GET", `${url}?seq=${last + 1}`)).status, 404);
  assert.equal((await o.call("GET", `${url}?seq=60&order=newest`)).status, 400);
  // archive, then the list hides it unless asked
  o.advance(6 * 60_000);
  assert.equal((await o.call("POST", `/threads/${th.slug}/archive`)).j.error, "needs_stepup");
  await o.stepup();
  await o.call("POST", `/threads/${th.slug}/archive`);
  assert.equal((await o.call("GET", "/threads")).j.threads.length, 0);
  const all = (await o.call("GET", "/threads?archived=1")).j.threads;
  assert.equal(all.length, 1); assert.equal(all[0].archived, true);
  assert.equal((await o.call("GET", `/threads/${th.slug}`)).j.thread.archived, true, "the owner can still read it");
  assert.equal((await o.call("GET", `${url}?seq=60`)).j.thread.archived, true, "old message links still work after archive");
  assert.equal((await o.call("POST", `/threads/${th.slug}/post`, { text: "hi" })).status, 403, "read-only for the owner too");
  await o.call("POST", `/threads/${th.slug}/unarchive`);
  assert.equal((await o.call("GET", "/threads")).j.threads[0].archived, false);
  assert.equal((await o.call("POST", `/threads/${th.slug}/post`, { text: "hi" })).status, 200);
});

test("owner message search stays in one active thread and carries its bounded cursor", async () => {
  const o = await owner(); await o.claim();
  const creator = { id: "owner", effective: 3 };
  const th = await sb.createThread(o.db, creator, { title: "Searchable conversation" });
  const other = await sb.createThread(o.db, creator, { title: "Other conversation" });
  const post = (thread, body) => sb.postMessage(o.db, thread, { author: "owner", provenance: 3, body });
  await post(other, "Target & example");
  await post(th, "Target & example");
  for (let i = 0; i < 10; i++) await post(th, "Another example");
  const search = `/threads/${th.slug}/search`;
  const hit = await o.call("GET", `${search}?q=Target%20%26%20example`);
  assert.deepEqual(hit.j.matches, [{ thread: th.slug, seq: 1 }]);
  const first = await o.call("GET", `${search}?q=example`);
  const cursor = first.j.coverage.next_before;
  assert.ok(cursor);
  const second = await o.call("GET", `${search}?${new URLSearchParams({ q: "example", before_at: cursor.created_at, before_mid: cursor.mid })}`);
  const found = [...first.j.matches, ...second.j.matches].map(({ seq }) => seq);
  assert.deepEqual(found.sort((a, b) => a - b), Array.from({ length: 11 }, (_, i) => i + 1));
  assert.equal(second.j.coverage.next_before, null);
  assert.equal((await o.call("GET", `${search}?q=example&before_at=1`)).status, 400);
  assert.equal((await o.call("GET", `${search}?q=x`)).status, 400);
  await sb.archiveThread(o.db, th.slug);
  assert.equal((await o.call("GET", `${search}?q=example`)).status, 404);
  o.clearCookie();
  assert.equal((await o.call("GET", `${search}?q=example`)).status, 401);
});

test("owner thread requests link exact evidence without reading or acknowledging message bodies", async () => {
  const o = await owner(); await o.claim();
  const { db, deps } = o;
  await sb.createAccount(db, { provider: "chatgpt", label: "writer", trust: 2 });
  await sb.createAccount(db, { provider: "claude", label: "reviewer", trust: 2 });
  const sender = await connect(db, deps.env, { accountId: "chatgpt-writer" });
  const receiver = await connect(db, deps.env, { accountId: "claude-reviewer" });
  const s = mcp(db, deps.env, sender.token, "/api/mcp/chatgpt-writer");
  const r = mcp(db, deps.env, receiver.token, "/api/mcp/claude-reviewer");
  const { data: { created: thread } } = await s.tool("thread_create", { title: "Workflow requests" });
  const send = async (i) => (await s.tool("request_send", {
    thread, to: "main.reviewer.claude", text: "request body", idempotency_key: `workflow-${i}`,
  })).data;
  const older = await send(0);
  for (let i = 1; i < 15; i++) await send(i);
  const latest = await send(15);
  const reply = (await r.tool("request_reply", { request_id: latest.request_id, outcome: "refused" })).data;
  const path = `/threads/${thread}/requests`;
  const page = await o.call("GET", path);
  assert.equal(page.j.requests.length, 15);
  assert.deepEqual(page.j.requests.map((x) => x.request_seq), Array.from({ length: 15 }, (_, i) => 16 - i));
  assert.equal(page.j.requests[0].state, "refused");
  assert.equal(page.j.requests[0].reply_seq, reply.reply_seq);
  assert.equal(page.j.requests[1].state, "pending");
  assert.doesNotMatch(page.text, /request body/);
  const next = await o.call("GET", `${path}?before=${page.j.next_before}`);
  assert.deepEqual(next.j.requests.map((x) => x.request_seq), [older.request_seq]);
  assert.equal(next.j.next_before, null);
  assert.equal((await s.tool("request_wait", { request_id: latest.request_id, timeout_seconds: 0 })).data.response_acknowledged, false);
  assert.equal((await o.call("GET", `${path}?before=invalid`)).status, 400);
  const decision = (await s.tool("task_create", {
    assignee: "main.reviewer.claude", title: "Check the handoff", text: "Review the fixture", on_behalf_of: "owner",
  })).data;
  const workflow = await o.call("GET", "/workflow");
  assert.equal(workflow.j.requests.length, 8);
  assert.ok(workflow.j.requests.every((row) => row.thread === thread && row.seq !== latest.request_seq));
  assert.deepEqual(workflow.j.decisions.map((r) => r.id), [decision.id]);
  assert.doesNotMatch(workflow.text, /request body|Review the fixture/);
  const cursor = workflow.j.next_before;
  const olderWorkflow = await o.call("GET", `/workflow?${new URLSearchParams({ before_at: cursor.at, before_id: cursor.id })}`);
  const all = [...workflow.j.requests, ...olderWorkflow.j.requests].map((row) => row.seq);
  assert.deepEqual(all.sort((a, b) => a - b), Array.from({ length: 15 }, (_, i) => i + 1));
  assert.equal(olderWorkflow.j.next_before, null);
  assert.equal((await o.call("GET", "/workflow?before_at=4")).status, 400);
  o.clearCookie();
  assert.equal((await o.call("GET", path)).status, 401);
  assert.equal((await o.call("GET", "/workflow")).status, 401);
});

test("warnings: acknowledging one or all drops them from the Home count and the badge; audit rows are untouched; no step-up", async () => {
  const o = await owner(); await o.claim();
  const { db, deps } = o, SEC = SECRET;
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.addWake(db, SEC, { agentId: "main.personal.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/c/fire", token: "t" });
  const woke = await sb.requestWake(db, { master: SEC, fire: deps.fire, clock: deps.clock }, { accountId: "muse-ann", agentId: "main.ann.muse", effective: 2, chain: [], chainLevels: [], run: null }, { agentId: "main.personal.claude", request: "do the thing" });
  assert.equal(woke.fire_status, "200");
  o.advance(11 * 60 * 1000);   // past the check-in grace: the run never called run_begin
  const row = (action, decision, detail, runId = null) => db.run("INSERT INTO audit (at, actor, account_id, run_id, action, effective_trust, decision, detail) VALUES (?, 'main.personal.claude', 'claude-personal', ?, ?, 2, ?, ?)", deps.clock(), runId, action, decision, JSON.stringify(detail));
  await row("run_begin", "warn", { warnings: ["capped run reports tools from other connectors: mcp__gmail (2 tools)"], codes: ["other_connectors"], other_connectors: [{ server: "mcp__gmail", tools: 2 }], tools: 5, expected: "capped", used: "capped" }, woke.run_id);
  await row("capped_call_outside_run", "warn", { why: "a capped connector was used outside any run" });
  await db.run("INSERT INTO audit (at, actor, action, decision, detail) VALUES (?, 'system', 'owner_alert', 'warn', ?)", deps.clock(), JSON.stringify({ subject: "No reply", text: "Muse has not replied" }));
  const auditCount = async () => (await db.first("SELECT COUNT(*) n, SUM(decision = 'warn') w FROM audit"));
  const before = await auditCount();

  let ov = (await o.call("GET", "/overview")).j;
  assert.equal(ov.warnings, 3, "the silent run, the flagged check-in and the outside-run call"); assert.equal(ov.alerts, 1);
  let w = (await o.call("GET", "/warnings")).j;
  assert.equal(w.unacknowledged, 4);
  const checkin = w.runs.find((x) => x.kind === "checkin_warning"), silent = w.runs.find((x) => x.kind === "no_checkin");
  assert.match(checkin.id, /^audit:\d+$/); assert.equal(silent.id, `run:${woke.run_id}`);
  // the "why" line: codes, the other connectors, what the run said, the connector expected and used
  assert.deepEqual(checkin.why.codes, ["other_connectors"]); assert.deepEqual(checkin.why.other_connectors, [{ server: "mcp__gmail", tools: 2 }]);
  assert.equal(checkin.why.connector_expected, "capped"); assert.equal(checkin.why.tools_reported, 5); assert.equal(checkin.agent, "main.personal.claude"); assert.equal(checkin.run_id, woke.run_id);
  assert.equal(checkin.why.request, "do the thing"); assert.equal(checkin.acknowledged, false); assert.ok(checkin.at);
  assert.deepEqual(silent.why.codes, ["no_checkin"]); assert.equal(silent.agent, "main.personal.claude");

  // one acknowledged: no step-up needed (the session alone is enough), a session is
  assert.equal((await o.call("POST", "/warnings/ack", { id: checkin.id }, { noCookie: true })).status, 401);
  const a1 = await o.call("POST", "/warnings/ack", { id: checkin.id });
  assert.equal(a1.status, 200); assert.equal(a1.j.acknowledged, 1);
  assert.equal((await o.call("POST", "/warnings/ack", { id: checkin.id })).j.acknowledged, 0, "idempotent");
  ov = (await o.call("GET", "/overview")).j; assert.equal(ov.warnings, 2);
  w = (await o.call("GET", "/warnings")).j; assert.equal(w.unacknowledged, 3); assert.ok(!w.runs.some((x) => x.id === checkin.id));
  const withAcked = (await o.call("GET", "/warnings?all=1")).j; assert.equal(withAcked.runs.find((x) => x.id === checkin.id).acknowledged, true);
  assert.equal((await o.call("POST", "/warnings/ack", { id: "audit:99999" })).status, 404);
  assert.equal((await o.call("POST", "/warnings/ack", { id: "nonsense" })).status, 400);
  // all
  const all = await o.call("POST", "/warnings/ack", { all: true });
  assert.equal(all.j.acknowledged, 3);   // the silent run, the outside-run call, the alert (the check-in was done)
  ov = (await o.call("GET", "/overview")).j; assert.equal(ov.warnings, 0); assert.equal(ov.alerts, 0);
  w = (await o.call("GET", "/warnings")).j; assert.deepEqual([w.runs.length, w.alerts.length, w.unacknowledged], [0, 0, 0]);
  assert.equal((await o.call("GET", "/warnings?all=1")).j.runs.length, 3);
  // the audit rows are exactly as they were; a new warning after the acknowledgement shows up again
  assert.deepEqual(await auditCount(), before);
  await row("run_begin", "warn", { warnings: ["capped run reported no tool list"], codes: ["no_tools_reported"], tools: 0, expected: "capped", used: "capped" });
  assert.equal((await o.call("GET", "/overview")).j.warnings, 1);
});

test("display names: defaults come from the preset (never the label), the owner can rename accounts and agents without a step-up, ids never change, every owner listing carries the names", async () => {
  const o = await owner(); await o.claim();
  const { db, deps } = o;
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "iggy", trust: 2 });
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: null, target: "https://api.anthropic.com/v1/claude_code/routines/f/fire", token: "t" });
  const list = async () => (await o.call("GET", "/accounts")).j;
  let a = await list();
  const claude = a.accounts.find((x) => x.id === "claude-work"), muse = a.accounts.find((x) => x.id === "muse-iggy");
  assert.deepEqual([claude.display_name, claude.default_display_name, claude.display_name_custom], ["Claude", "Claude", false], "from the preset, not the label 'work'");
  assert.equal(muse.display_name, "Muse");
  const g = a.agents.find((x) => x.id === "main.work.claude");
  assert.deepEqual([g.display_name, g.account_name, g.display_name_custom], ["Claude", "Claude", false]);
  // owner-written things carry names: a thread with messages, an approval, a task
  const th = await sb.createThread(db, { id: "main.work.claude", effective: 3 }, { title: "Plan" });
  await sb.postMessage(db, th, { author: "main.work.claude", provenance: 3, body: "hello" });
  await sb.postMessage(db, th, { author: "owner", provenance: 3, body: "hi" });
  await db.run("INSERT INTO approvals (id, action_hash, action, account_id, gid, requested_by, perm, reason, status, created_at, expires_at) VALUES ('ap1', 'h', '{}', 'claude-work', 'g', 'main.work.claude', 'x', 'r', 'pending', ?, ?)", deps.clock(), deps.clock() + 86400000);
  await sb.createTask({ db, clock: deps.clock, mail: null, master: SECRET, fire: deps.fire }, { kind: "owner" }, { assignee: "main.work.claude", title: "T", text: "do it" });
  await db.run("INSERT INTO audit (at, actor, account_id, action, decision, detail) VALUES (?, 'main.work.claude', 'claude-work', 'run_begin', 'warn', '{}')", deps.clock());

  // rename, no step-up (the session alone), reset with an empty name; refused: too long, markup, control characters, unknown ids
  assert.equal((await o.call("POST", "/accounts/claude-work/display-name", { name: "Work Claude" }, { noCookie: true })).status, 401);
  o.advance(10 * 60 * 1000);   // any step-up has expired by now
  const r1 = await o.call("POST", "/accounts/claude-work/display-name", { name: "  Work   Claude " });
  assert.equal(r1.status, 200); assert.deepEqual(r1.j, { id: "claude-work", display_name: "Work Claude", default_display_name: "Claude", display_name_custom: true });
  assert.equal((await o.call("POST", "/agents/main.work.claude/display-name", { name: "Claude (work)" })).j.display_name, "Claude (work)");
  assert.equal((await o.call("POST", "/agents/main.iggy.muse/display-name", { name: "x".repeat(41) })).status, 400);
  for (const bad of ['a<b', 'say "hi"', "a\u0000b", "back\\slash"]) assert.equal((await o.call("POST", "/accounts/muse-iggy/display-name", { name: bad })).status, 400, bad);
  assert.equal((await o.call("POST", "/accounts/nope/display-name", { name: "x" })).status, 404);
  assert.equal((await o.call("POST", "/agents/nope/display-name", { name: "x" })).status, 404);
  a = await list();
  assert.equal(a.accounts.find((x) => x.id === "claude-work").display_name, "Work Claude");
  assert.equal(a.accounts.find((x) => x.id === "claude-work").label, "work"); assert.ok(a.agents.find((x) => x.id === "main.work.claude"), "ids never change");
  assert.deepEqual(a.agents.find((x) => x.id === "main.work.claude").account_name, "Work Claude");
  assert.equal(a.agents.find((x) => x.id === "main.work.claude").display_name, "Claude (work)");
  assert.equal(a.agents.find((x) => x.id === "main.iggy.muse").display_name, "Muse", "an agent's default is its account's name");
  assert.equal(a.wakes.find((w) => w.agent_id === "main.work.claude").agent_name, "Claude (work)");
  // audited
  const row = await db.first("SELECT detail FROM audit WHERE action = 'registry.config' AND detail LIKE '%display_name%' ORDER BY id LIMIT 1");
  assert.deepEqual(JSON.parse(row.detail).display_name, { account: "claude-work", from: "Claude", to: "Work Claude" });

  // every listing carries the names
  const t = (await o.call("GET", "/tasks")).j.tasks[0];
  assert.equal(t.to, "main.work.claude"); assert.equal(t.to_name, "Claude (work)"); assert.equal(t.from, "owner"); assert.equal(t.from_name, "Owner");
  const msgs = (await o.call("GET", "/threads/plan")).j;
  assert.deepEqual(msgs.messages.map((m) => [m.author, m.author_name]), [["main.work.claude", "Claude (work)"], ["owner", "Owner"]]);
  assert.equal((await o.call("GET", "/threads")).j.threads[0].created_by_name, "Claude (work)");
  assert.equal((await o.call("GET", "/approvals")).j.approvals[0].requested_by_name, "Claude (work)");
  assert.equal((await o.call("GET", "/approvals")).j.approvals[0].account_name, "Work Claude");
  const w = (await o.call("GET", "/warnings")).j.runs.find((x) => x.kind === "outside_run" || x.kind === "checkin_warning");
  assert.equal(w.agent_name, "Claude (work)"); assert.equal(w.account_name, "Work Claude");
  const ctl = (await o.call("GET", "/tasks/controls")).j;
  assert.equal(ctl.names["main.work.claude"], "Claude (work)"); assert.equal(ctl.names["main.iggy.muse"], "Muse");
  assert.ok((await o.call("GET", "/audit")).j.rows.some((r) => r.actor === "main.work.claude" && r.actor_name === "Claude (work)" && r.account_name === "Work Claude"));

  // reset
  const r2 = await o.call("POST", "/accounts/claude-work/display-name", { name: "" });
  assert.deepEqual([r2.j.display_name, r2.j.display_name_custom], ["Claude", false]);
});

test("display names appear where an agent is named to a person: the wake text, the mail sender's display name, the wake prompt and registry_list; ids stay in headers and tags", async () => {
  const db = await freshDb(), rec = { calls: [] };
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "iggy", trust: 2 });
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: 2, target: "https://api.anthropic.com/v1/claude_code/routines/c/fire", token: "t" });
  await sb.setAgentDisplayName(db, "main.iggy.muse", "Iggy at Muse");
  const fire = async (u, i) => { rec.calls.push(JSON.parse(i.body)); return new Response("{}"); };
  await sb.requestWake(db, { master: SECRET, fire }, { accountId: "muse-iggy", agentId: "main.iggy.muse", effective: 2, chain: [], chainLevels: [], run: null }, { agentId: "main.work.claude", request: "ping" });
  assert.match(rec.calls[0].text, /The request below comes from Iggy at Muse \(main\.iggy\.muse\) \(trusted\)\./);
  const sent = [];
  const mail = { domain: "agents.example.test", outside: "resend", async send(adapter, m) { sent.push(m); return {}; } };
  await sb.addWake(db, SECRET, { agentId: "main.iggy.muse", cap: null, target: "iggy@muse.example" });
  const th = await sb.createThread(db, { id: "main.work.claude", effective: 3 }, { title: "Trip" });
  await sb.sendMail(db, mail, { fromAgentId: "main.work.claude", provenance: 3, to: { kind: "account", accountId: "muse-iggy" }, subject: "Flights", text: "hi", thread: th });
  assert.equal(sent[0].from.name, "Switchboard (Claude)"); assert.equal(sent[0].headers["X-Switchboard-Agent"], "main.work.claude"); assert.match(sent[0].subject, /^\[main\.work\.claude #trip\]/);
  assert.match(sent[0].text, /^From agent: main\.work\.claude\n/);
  assert.match(sb.wakePrompt({ agentId: "main.work.claude", agentName: "Claude", label: "work", preset: sb.preset("claude"), cap: 2 }), /^You are Claude \(main\.work\.claude\) on Switchboard/);
  assert.match(sb.wakePrompt({ agentId: "main.work.claude", label: "work", preset: sb.preset("claude"), cap: 2 }), /^You are main\.work\.claude on Switchboard/);
});

test("notes and graph history carry author names beside the author ids (display names, owner-set or default)", async () => {
  const o = await owner(); await o.claim();
  const { db } = o, t0 = Date.now() - 3600_000;
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "iggy", trust: 2 });
  await sb.createNote(db, { id: "main.personal.claude", effective: 3, provenance: 3 }, { path: "areas/cactus", description: "Cactus", body: "one", state: "s1" }, () => t0);
  await sb.appendEntry(db, { id: "main.iggy.muse", effective: 2, provenance: 2 }, { path: "areas/cactus", body: "two" }, () => t0 + 1000);
  await sb.appendEntry(db, { id: "owner", effective: 3, provenance: 3 }, { path: "areas/cactus", body: "three" }, () => t0 + 2000);
  await sb.appendEntry(db, { id: "old-import-name", effective: 1, provenance: 1 }, { path: "areas/cactus", body: "four" }, () => t0 + 3000).catch(() => null);
  const note = async () => (await o.call("GET", `/notes/${encodeURIComponent("areas/cactus")}`)).j;
  let n = await note();
  assert.deepEqual(n.entries.map((e) => [e.author, e.author_name]).filter(([a]) => a !== "old-import-name"), [["owner", "Owner"], ["main.iggy.muse", "Muse"], ["main.personal.claude", "Claude"]]);
  assert.equal(n.state_by, "main.personal.claude"); assert.equal(n.state_by_name, "Claude");
  await o.call("POST", "/agents/main.iggy.muse/display-name", { name: "Iggy" });
  n = await note();
  assert.equal(n.entries.find((e) => e.author === "main.iggy.muse").author_name, "Iggy");
  const h = (await o.call("GET", "/graph/history?limit=50")).j;
  assert.deepEqual(h.events.map((e) => [e.author, e.author_name]).filter(([a]) => a !== "old-import-name"), [["owner", "Owner"], ["main.iggy.muse", "Iggy"], ["main.personal.claude", "Claude"]]);
  // an author that is no account or agent (an imported name) is shown as it is
  assert.equal(sb.cleanDisplayName("  ok  "), "ok");
});

test("Mark done: the owner closes a task whose answer is already in its thread (not a cancel); the answer is linked; terminal tasks refuse; audited; signed in only", async () => {
  const o = await owner(); await o.claim();
  const { db, deps } = o;
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "iggy", trust: 2 });
  const mk = (title) => sb.createTask({ db, clock: deps.clock, mail: null, master: SECRET, fire: deps.fire }, { kind: "owner" }, { assignee: "main.iggy.muse", title, text: `do ${title}` });
  const a = await mk("rain"), b = await mk("sun");
  // Muse answered in the thread but never claimed or completed the task
  const th = await sb.getThread(db, 3, a.thread);
  const reply = await sb.postMessage(db, th, { author: "main.iggy.muse", provenance: 2, body: "no rain tomorrow" });
  const id = (await o.call("GET", "/tasks")).j.tasks.find((t) => t.title === "rain").id, idB = (await o.call("GET", "/tasks")).j.tasks.find((t) => t.title === "sun").id;
  assert.equal((await o.call("POST", `/tasks/${id}/done`, {}, { noCookie: true })).status, 401);
  o.advance(10 * 60 * 1000);   // no step-up needed: the session alone is enough
  const r = await o.call("POST", `/tasks/${id}/done`, {});
  assert.equal(r.status, 200); assert.deepEqual(r.j, { task_id: id, status: "done", result_seq: reply.seq }, "the assignee's latest message is linked as the answer");
  const t = (await o.call("GET", "/tasks")).j.tasks.find((x) => x.id === id);
  assert.equal(t.status, "done"); assert.equal(t.result_seq, reply.seq); assert.ok(t.finished_at); assert.equal(t.to_name, "Muse");
  const row = await db.first("SELECT actor, decision, detail FROM audit WHERE action = 'task_done_by_owner'");
  assert.equal(row.actor, "owner"); assert.deepEqual(JSON.parse(row.detail), { task: id, result_seq: reply.seq });
  assert.equal((await o.call("POST", `/tasks/${id}/done`, {})).status, 403, "already done");
  // a task with no answer yet closes with no linked reply; a cancelled or unknown one is refused
  assert.equal((await o.call("POST", `/tasks/${idB}/done`, {})).j.result_seq, null);
  const c = await mk("moon"); const idC = (await o.call("GET", "/tasks")).j.tasks.find((x) => x.title === "moon").id;
  await o.call("POST", `/tasks/${idC}/cancel`, {});
  assert.equal((await o.call("POST", `/tasks/${idC}/done`, {})).status, 403, "a cancelled task is not turned into done");
  assert.equal((await o.call("POST", "/tasks/nope/done", {})).status, 404);
  assert.equal(c.thread.startsWith("task-moon"), true);
});

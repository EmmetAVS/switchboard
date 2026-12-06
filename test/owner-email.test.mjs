// SETUP-REDESIGN.md B1: claiming by an emailed code, recovering by email after a 24-hour wait, changing the owner
// email, optional backup codes, and the upgrade path for installs claimed with the setup secret (production).
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, SECRET } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

const URL_ = "https://sb.example.test", ORIGIN = URL_;
const H = 3600_000;

/** A fake send_email binding with Cloudflare's rules: only verified destinations (Free), or any address (paid: true, Workers
 * Paid with Email Sending), and only from a routing domain. */
function fakeMail(verified = ["me@home.test"], routingDomain = "example.test", paid = false) {
  const sent = [], v = new Set(verified);
  return {
    sent, verify: (a) => v.add(a),
    deps: { domain: null, outside: null, async send(adapter, m) {
      assert.equal(adapter, "cloudflare");
      if (!m.from.email.endsWith(`@${routingDomain}`)) { const e = new Error("sender domain not configured"); e.code = "E_SENDER_DOMAIN_NOT_CONFIGURED"; throw e; }
      if (!paid && !v.has(m.to)) { const e = new Error("destination address is not a verified address"); e.code = "E_RECIPIENT_NOT_ALLOWED"; throw e; }
      sent.push(m); return {};
    } },
    last: (to) => [...sent].reverse().find((m) => !to || m.to === to),
  };
}
const codeOf = (m) => /code: (\d{6})|\((\d{6})\)/.exec(m.text + m.subject).slice(1).find(Boolean);
const linkOf = (m, p) => new RegExp(`\\?${p}=([A-Za-z0-9_-]+)`).exec(m.text)[1];

async function setup({ secret = undefined, url = URL_, verified, owner = "me@home.test", paid = false } = {}) {
  const db = await freshDb();
  let t = Date.UTC(2026, 11, 1, 12); const clock = () => t;
  const mail = fakeMail(verified, "example.test", paid);
  const env = { PUBLIC_URL: url, ...(secret ? { SETUP_SECRET: secret } : {}), ...(owner ? { OWNER_EMAIL: owner } : {}) };
  const deps = { db, env, publicUrl: url, mail: mail.deps, fire: async () => new Response("{}"), clock, version: "0.6.0" };
  const jars = { a: "", b: "" }; let jar = "a";
  const call = async (method, path, body, o = {}) => {
    const c = jars[o.jar ?? jar];
    const headers = { "content-type": "application/json", "x-switchboard": "owner", origin: new URL(url).origin, ...(c ? { cookie: c } : {}) };
    const res = await sb.handleOwner(deps, new Request(`${url}/api/owner${path}`, { method, headers, body: method === "GET" ? undefined : JSON.stringify(body ?? {}) }));
    for (const sc of (res.headers.get("set-cookie") || "").split(/,(?=\s*\w+=)/).filter(Boolean)) {
      const [kv] = sc.trim().split(";"); const [k, v] = kv.split("=");
      const rest = (jars[o.jar ?? jar] || "").split("; ").filter((x) => x && !x.startsWith(`${k}=`));
      if (v) rest.push(kv); jars[o.jar ?? jar] = rest.join("; ");
    }
    const text = await res.text(); let j = {}; try { j = JSON.parse(text); } catch {}
    return { status: res.status, j };
  };
  const pk = await virtualPasskey({ rpId: new URL(url).hostname, origin: new URL(url).origin });
  const claimByEmail = async (addr = "me@home.test", key = pk, o = {}) => {
    const s = await call("POST", "/claim/email/start", { email: addr }, o);
    assert.equal(s.status, 200, JSON.stringify(s.j));
    const v = await call("POST", "/claim/email/verify", { id: s.j.id, code: codeOf(mail.last(addr.trim().toLowerCase())) }, o);
    assert.equal(v.status, 200, JSON.stringify(v.j));
    return call("POST", "/claim/email/finish", { ticket: v.j.ticket, challenge_id: v.j.challenge_id, response: await key.register(v.j.options) }, o);
  };
  const login = async (key = pk) => { const s = await call("POST", "/login/start"); return call("POST", "/login/finish", { challenge_id: s.j.challenge_id, response: await key.assert(s.j.options) }); };
  const stepup = async (key = pk) => { const s = await call("POST", "/stepup/start"); return call("POST", "/stepup/finish", { challenge_id: s.j.challenge_id, response: await key.assert(s.j.options) }); };
  return { db, deps, mail, call, pk, claimByEmail, login, stepup, advance: (ms) => { t += ms; }, now: () => t, useJar: (j) => { jar = j; }, clearJar: (j = jar) => { jars[j] = ""; } };
}
const audit = (db, action) => db.all("SELECT * FROM audit WHERE action = ? ORDER BY id", action);

test("claim by email: only a verified destination gets a code; code, passkey, done; the address becomes the owner email", async () => {
  const o = await setup();
  const st = (await o.call("GET", "/state")).j;
  assert.deepEqual(st.email_claim, { available: true, why: null }); assert.equal(st.setup_code, false);
  // A stranger types their own address: refused before anything is sent, because it isn't the address pinned at deploy.
  const bad = await o.call("POST", "/claim/email/start", { email: "stranger@evil.test" });
  assert.equal(bad.status, 403); assert.match(bad.j.error_description, /deployed with/);
  assert.equal((await o.db.first("SELECT COUNT(*) AS n FROM owner_codes")).n, 0);
  assert.equal(o.mail.sent.length, 0);
  // The pinned address not yet verified in Cloudflare: Cloudflare's refusal is explained, nothing is stored.
  const u = await setup({ verified: [] });
  const nv = await u.call("POST", "/claim/email/start", { email: "me@home.test" });
  assert.equal(nv.status, 403); assert.match(nv.j.error_description, /Destination addresses/);
  assert.equal((await u.db.first("SELECT COUNT(*) AS n FROM owner_codes")).n, 0);
  const r = await o.claimByEmail();
  assert.equal(r.status, 200); assert.equal(r.j.email, "me@home.test");
  const s2 = (await o.call("GET", "/state")).j;
  assert.equal(s2.claimed, true); assert.equal(s2.signed_in, true); assert.equal(s2.email_recovery, true);
  assert.equal((await o.db.first("SELECT value FROM switches WHERE key = 'setting:owner_email'")).value, "me@home.test");
  assert.equal((await o.db.first("SELECT kind FROM mail_addresses WHERE addr = 'me@home.test'")).kind, "owner", "also the owner's mail address");
  assert.equal((await o.db.first("SELECT value FROM switches WHERE key = 'setting:sender_domain'")).value, "example.test", "the host wasn't a routing domain; its parent was, and is remembered");
  assert.equal((await o.db.first("SELECT value FROM switches WHERE key = 'public_url'")).value, ORIGIN);
  assert.equal((await o.db.first("SELECT COUNT(*) AS n FROM recovery_codes")).n, 0, "no recovery codes forced on an email claim");
  assert.equal((await o.call("POST", "/claim/email/start", { email: "me@home.test" })).status, 409, "claimed: the claim endpoints refuse");
  const stored = await o.db.first("SELECT * FROM owner_codes");
  assert.ok(!JSON.stringify(stored).includes(codeOf(o.mail.sent[0])), "codes are stored hashed");
});

test("claim codes: 5 wrong tries kill a code; codes expire; a link works instead of a code; tickets are single use", async () => {
  const o = await setup();
  const s = await o.call("POST", "/claim/email/start", { email: "me@home.test" });
  for (let i = 0; i < 4; i++) assert.equal((await o.call("POST", "/claim/email/verify", { id: s.j.id, code: "000000" === codeOf(o.mail.last()) ? "111111" : "000000" })).status, 403);
  const fifth = await o.call("POST", "/claim/email/verify", { id: s.j.id, code: "999999" === codeOf(o.mail.last()) ? "888888" : "999999" });
  assert.equal(fifth.status, 403); assert.match(fifth.j.error_description, /too many/);
  assert.equal((await o.call("POST", "/claim/email/verify", { id: s.j.id, code: codeOf(o.mail.last()) })).status, 410, "dead after 5 wrong codes, even with the right one");
  const s2 = await o.call("POST", "/claim/email/start", { email: "me@home.test" });
  o.advance(11 * 60_000);
  assert.equal((await o.call("POST", "/claim/email/verify", { id: s2.j.id, code: codeOf(o.mail.last()) })).status, 410, "expired after 10 minutes");
  await o.call("POST", "/claim/email/start", { email: "me@home.test" });
  assert.equal((await o.call("POST", "/claim/email/start", { email: "me@home.test" })).status, 429, "3 codes per address per hour");
  o.advance(2 * H);
  await o.call("POST", "/claim/email/start", { email: "me@home.test" });
  const v = await o.call("POST", "/claim/email/verify", { link: linkOf(o.mail.last(), "claim") });
  assert.equal(v.status, 200, "the link verifies without the code");
  assert.equal((await o.call("POST", "/claim/email/verify", { link: linkOf(o.mail.last(), "claim") })).status, 410, "links are single use");
  const fin = await o.call("POST", "/claim/email/finish", { ticket: v.j.ticket, challenge_id: v.j.challenge_id, response: await o.pk.register(v.j.options) });
  assert.equal(fin.status, 200);
  assert.equal((await o.call("POST", "/claim/email/finish", { ticket: v.j.ticket, challenge_id: v.j.challenge_id, response: {} })).status, 409);
});

test("two half-finished claims (two browsers, two codes) can't both win: exactly one passkey", async () => {
  const o = await setup();
  const key2 = await virtualPasskey({ rpId: "sb.example.test", origin: ORIGIN });
  const a = await o.call("POST", "/claim/email/start", { email: "me@home.test" }, { jar: "a" });
  const va = await o.call("POST", "/claim/email/verify", { id: a.j.id, code: codeOf(o.mail.last()) }, { jar: "a" });
  const b = await o.call("POST", "/claim/email/start", { email: "me@home.test" }, { jar: "b" });
  const vb = await o.call("POST", "/claim/email/verify", { id: b.j.id, code: codeOf(o.mail.last()) }, { jar: "b" });
  const [ra, rb] = await Promise.all([
    o.call("POST", "/claim/email/finish", { ticket: va.j.ticket, challenge_id: va.j.challenge_id, response: await o.pk.register(va.j.options) }, { jar: "a" }),
    o.call("POST", "/claim/email/finish", { ticket: vb.j.ticket, challenge_id: vb.j.challenge_id, response: await key2.register(vb.j.options) }, { jar: "b" }),
  ]);
  assert.deepEqual([ra.status, rb.status].sort(), [200, 409]);
  assert.equal((await o.db.first("SELECT COUNT(*) AS n FROM owner_passkeys")).n, 1);
});

test("the claimant is pinned at deploy: on Workers Paid (mail reaches any address) a stranger's own address is still refused", async () => {
  const o = await setup({ paid: true, verified: [] });
  const r = await o.call("POST", "/claim/email/start", { email: "stranger@evil.test" });
  assert.equal(r.status, 403); assert.match(r.j.error_description, /isn't the owner email this switchboard was deployed with/);
  assert.equal(o.mail.sent.length, 0, "nothing is sent, although the binding would have delivered it");
  assert.equal((await o.db.first("SELECT COUNT(*) AS n FROM owner_codes")).n, 0);
  assert.equal((await o.db.first("SELECT decision FROM audit WHERE action = 'owner_claim_code'")).decision, "deny");
  // the pinned address works, case and spaces ignored, and is the only one that ever receives a code
  const ok = await o.claimByEmail(" Me@Home.TEST ");
  assert.equal(ok.status, 200);
  assert.deepEqual([...new Set(o.mail.sent.map((m) => m.to))], ["me@home.test"]);
  assert.equal((await o.db.first("SELECT value FROM switches WHERE key = 'setting:owner_email'")).value, "me@home.test");
  // a mixed-case OWNER_EMAIL is matched case-insensitively too
  const m = await setup({ paid: true, owner: "Me@Home.Test" });
  assert.equal((await m.call("POST", "/claim/email/start", { email: "me@home.test" })).status, 200);
});

test("no OWNER_EMAIL: email claim is off and says how to set it; the setup code still works where it is set", async () => {
  const o = await setup({ owner: null, secret: SECRET });
  const st = (await o.call("GET", "/state")).j;
  assert.deepEqual(st.email_claim, { available: false, why: "no_owner_email" }); assert.equal(st.setup_code, true);
  const r = await o.call("POST", "/claim/email/start", { email: "me@home.test" });
  assert.equal(r.status, 503); assert.match(r.j.error_description, /OWNER_EMAIL/);
  const s = await o.call("POST", "/claim/start", { secret: SECRET });
  assert.equal((await o.call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await o.pk.register(s.j.options) })).status, 200);
});

test("a code mailed to an earlier OWNER_EMAIL can't finish a claim after the secret changes", async () => {
  const o = await setup();
  const s = await o.call("POST", "/claim/email/start", { email: "me@home.test" });
  o.deps.env.OWNER_EMAIL = "new@home.test";
  const v = await o.call("POST", "/claim/email/verify", { id: s.j.id, code: codeOf(o.mail.last()) });
  assert.equal(v.status, 403);
  assert.equal((await o.db.first("SELECT COUNT(*) AS n FROM owner_passkeys")).n, 0);
});

test("workers.dev: no email claim (it needs your own domain); the setup code still claims", async () => {
  const o = await setup({ url: "https://sb.someone.workers.dev", secret: SECRET });
  const st = (await o.call("GET", "/state")).j;
  assert.deepEqual(st.email_claim, { available: false, why: "workers_dev" }); assert.equal(st.setup_code, true);
  assert.equal((await o.call("POST", "/claim/email/start", { email: "me@home.test" })).status, 503);
  const s = await o.call("POST", "/claim/start", { secret: SECRET });
  const f = await o.call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await o.pk.register(s.j.options) });
  assert.equal(f.status, 200); assert.equal(f.j.recovery_codes.length, 10, "no email recovery here, so the codes stay");
  // Neither a secret nor a domain: the claim page has nothing to offer but instructions.
  const n = await setup({ url: "https://sb2.someone.workers.dev" });
  const s2 = (await n.call("GET", "/state")).j;
  assert.equal(s2.email_claim.available, false); assert.equal(s2.setup_code, false);
  assert.equal((await n.call("POST", "/claim/start", { secret: "x".repeat(30) })).status, 503);
});

test("recovery by email: proving the inbox starts a 24-hour wait, notified by email, banner and activity; then a passkey can be added", async () => {
  const o = await setup(); await o.claimByEmail(); o.clearJar();
  const before = o.mail.sent.length;
  const s = await o.call("POST", "/recover/email/start");
  assert.equal(s.status, 200); assert.equal(s.j.sent_to, "m…@home.test");
  const v = await o.call("POST", "/recover/email/verify", { id: s.j.id, code: codeOf(o.mail.last()) });
  assert.equal(v.status, 200); assert.equal(v.j.completes_at, o.now() + 24 * H);
  // every channel: an email with a Cancel link, the activity log, the dashboard banner (overview), the waiting browser
  const notice = o.mail.last(); assert.match(notice.subject, /recovery requested/); assert.match(notice.text, /cancel_recovery=/);
  assert.equal(o.mail.sent.length, before + 2);
  assert.equal((await audit(o.db, "owner_recover_requested")).length, 1);
  assert.equal((await o.call("GET", "/state")).j.recovery_waiting.ready, false);
  assert.equal((await o.call("POST", "/recover/email/complete")).status, 403, "not before the wait");
  assert.equal((await o.call("POST", "/recover/email/start")).status, 409, "one open request at a time");
  // the owner's other sessions see the banner
  o.useJar("b"); await o.login(); const ov = (await o.call("GET", "/overview")).j;
  // (signing in cancelled it: that is the next test; here we check the banner field exists before that)
  assert.equal(ov.recovery_completes_at, null, "a passkey sign-in cancels the waiting recovery");
});

test("recovery completes after 24 hours with a reminder an hour before; the session can only add a passkey", async () => {
  const o = await setup(); await o.claimByEmail();
  const ov0 = (await o.call("GET", "/overview")).j; assert.equal(ov0.recovery_completes_at, null); assert.equal(ov0.owner_email_set, true);
  o.useJar("b");
  const s = await o.call("POST", "/recover/email/start");
  await o.call("POST", "/recover/email/verify", { id: s.j.id, code: codeOf(o.mail.last()) });
  o.useJar("a");
  assert.equal((await o.call("GET", "/overview")).j.recovery_completes_at, o.now() + 24 * H, "the signed-in dashboard shows the banner");
  o.useJar("b");
  const remind = (rows) => sb.remindRecoveries({ db: o.db, mail: o.mail.deps, publicUrl: URL_, clock: o.now }, rows);
  o.advance(22 * H); await sb.runHousekeeping(o.db, o.now, { remind });
  assert.doesNotMatch(o.mail.last().subject, /within the hour/);
  o.advance(90 * 60_000); await sb.runHousekeeping(o.db, o.now, { remind });
  assert.match(o.mail.last().subject, /within the hour/);
  const n = o.mail.sent.length; await sb.runHousekeeping(o.db, o.now, { remind }); assert.equal(o.mail.sent.length, n, "one reminder only");
  o.advance(31 * 60_000);
  assert.equal((await o.call("GET", "/state")).j.recovery_waiting.ready, true);
  assert.equal((await o.call("POST", "/recover/email/complete", {}, { jar: "a" })).status, 404, "only the browser that opened it");
  const c = await o.call("POST", "/recover/email/complete");
  assert.equal(c.status, 200);
  assert.equal((await o.call("GET", "/overview")).status, 401, "a recovery session can't use the dashboard");
  const key2 = await virtualPasskey({ rpId: "sb.example.test", origin: ORIGIN });
  const ps = await o.call("POST", "/passkeys/start");
  assert.equal((await o.call("POST", "/passkeys/finish", { challenge_id: ps.j.challenge_id, response: await key2.register(ps.j.options) })).status, 200);
  assert.equal((await o.call("GET", "/overview")).status, 200, "full session after adding the passkey");
  assert.equal((await o.call("POST", "/recover/email/complete")).status, 404, "single use");
  assert.equal((await audit(o.db, "owner_recover_completed")).length, 1);
  assert.match(o.mail.last().subject, /recovery completed/);
});

test("recovery cancels: by passkey sign-in, by the email's Cancel link (no sign-in), by the owner; limits", async () => {
  const o = await setup(); await o.claimByEmail(); o.clearJar();
  const open = async () => { const s = await o.call("POST", "/recover/email/start"); return o.call("POST", "/recover/email/verify", { id: s.j.id, code: codeOf(o.mail.last()) }); };
  await open();
  await o.login();
  assert.equal((await o.db.first("SELECT status, ended_by FROM recovery_requests")).ended_by, "passkey sign-in");
  assert.match(o.mail.last().subject, /cancelled/);
  o.clearJar(); await open();
  const token = linkOf([...o.mail.sent].reverse().find((m) => /requested/.test(m.subject)), "cancel_recovery");
  assert.equal((await o.call("POST", "/recover/cancel", { token })).status, 200);
  assert.equal((await o.call("POST", "/recover/cancel", { token })).status, 404);
  assert.equal((await o.call("POST", "/recover/email/complete")).status, 404);
  o.clearJar(); await open();
  await o.login(); // cancels the third
  assert.equal((await audit(o.db, "owner_recover_cancelled")).length, 3);
  o.clearJar();
  const s4 = await o.call("POST", "/recover/email/start");
  assert.equal((await o.call("POST", "/recover/email/verify", { id: s4.j.id, code: codeOf(o.mail.last()) })).status, 429, "3 recoveries per 24 hours");
  o.advance(25 * H);
  const s5 = await o.call("POST", "/recover/email/start");
  assert.equal((await o.call("POST", "/recover/email/verify", { id: s5.j.id, code: codeOf(o.mail.last()) })).status, 200);
  await o.login(); assert.equal((await o.call("POST", "/recovery/cancel")).j.cancelled, 0, "already cancelled by the sign-in");
  // never completed within 7 days of its wait: expires
  o.clearJar();
  o.advance(25 * H);
  const s6 = await o.call("POST", "/recover/email/start");
  await o.call("POST", "/recover/email/verify", { id: s6.j.id, code: codeOf(o.mail.last()) });
  o.advance(9 * 24 * H); await sb.runHousekeeping(o.db, o.now, {});
  assert.equal((await o.db.first("SELECT status FROM recovery_requests ORDER BY created_at DESC")).status, "expired");
});

test("upgrade path (production): an install claimed with the setup secret keeps working and adds a recovery email", async () => {
  const o = await setup({ secret: SECRET });
  const s = await o.call("POST", "/claim/start", { secret: SECRET });
  const f = await o.call("POST", "/claim/finish", { challenge_id: s.j.challenge_id, response: await o.pk.register(s.j.options) });
  assert.equal(f.status, 200);
  assert.equal((await o.call("GET", "/overview")).j.owner_email_set, false, "Home shows 'Add a recovery email'");
  assert.equal((await o.call("POST", "/claim/email/start", { email: "me@home.test" })).status, 409);
  o.advance(6 * 60_000);
  assert.equal((await o.call("POST", "/owner-email/start", { email: "me@home.test" })).status, 401, "needs a passkey step-up");
  await o.stepup();
  assert.equal((await o.call("POST", "/owner-email/start", { email: "nope@evil.test" })).status, 403, "must be a verified destination too");
  const st = await o.call("POST", "/owner-email/start", { email: "me@home.test" });
  assert.equal((await o.call("POST", "/owner-email/verify", { id: st.j.id, code: codeOf(o.mail.last()) })).j.email, "me@home.test");
  assert.equal((await o.call("GET", "/security")).j.owner_email, "me@home.test");
  // the old recovery codes still work
  o.clearJar();
  assert.equal((await o.call("POST", "/recover", { code: f.j.recovery_codes[0] })).status, 200);
  // changing it again tells the old address
  o.clearJar(); await o.login(); o.mail.verify("new@home.test");
  const ch = await o.call("POST", "/owner-email/start", { email: "new@home.test" });
  await o.call("POST", "/owner-email/verify", { id: ch.j.id, code: codeOf(o.mail.last()) });
  assert.match(o.mail.last("me@home.test").subject, /recovery email changed/);
});

test("backup codes are optional, shown once, and replace the unused ones", async () => {
  const o = await setup(); await o.claimByEmail();
  assert.equal((await o.call("GET", "/security")).j.backup_codes_left, 0);
  const a = (await o.call("POST", "/backup-codes")).j.codes;
  assert.equal(a.length, 10);
  const b = (await o.call("POST", "/backup-codes")).j.codes;
  assert.equal((await o.call("GET", "/security")).j.backup_codes_left, 10);
  o.clearJar();
  assert.equal((await o.call("POST", "/recover", { code: a[0] })).status, 403, "the old set no longer works");
  assert.equal((await o.call("POST", "/recover", { code: b[0] })).status, 200, "a backup code recovers at once, no wait");
});

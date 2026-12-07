// The owner (DESIGN D-07, amended by SETUP-REDESIGN.md B1): passkeys only, no passwords. A fresh install is claimed with
// an emailed code (owner/email.ts) or, on a workers.dev install, with the setup code (SETUP_SECRET); either stops working
// once a passkey exists. Recovery is by email after a 24-hour wait (owner/email.ts), or instantly with optional backup codes.
import { generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse } from "@simplewebauthn/server";
import type { Sql, Stmt } from "../storage/sql";
import { auditStmt } from "../core/audit";
import { claimVerifier, rootOnClaim, timingSafeEqualHex } from "../core/secrets";
import { now, randomId, UserError } from "../core/ids";

export const SESSION_MS = 12 * 3600_000, STEPUP_MS = 5 * 60_000, CHALLENGE_MS = 5 * 60_000;
export const COOKIE = "sb_owner";
const RECOVERY_CODES = 10;

export interface Rp { id: string; origin: string; name: string }
export const rpFrom = (publicUrl: string): Rp => { const u = new URL(publicUrl); return { id: u.hostname, origin: u.origin, name: "Switchboard" }; };

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
const sha = async (s: string) => hex(await crypto.subtle.digest("SHA-256", enc.encode(s)));
const b64u = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), (c) => c.charCodeAt(0));

export async function isClaimed(db: Sql) { return !!(await db.first("SELECT 1 FROM owner_passkeys LIMIT 1")); }

async function saveChallenge(db: Sql, kind: string, challenge: string, t: number) {
  const id = randomId(18);
  await db.run("INSERT INTO owner_challenges (id, challenge, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)", id, challenge, kind, t, t + CHALLENGE_MS);
  await db.run("DELETE FROM owner_challenges WHERE expires_at <= ?", t);
  return id;
}
async function takeChallenge(db: Sql, id: string, kind: string, t: number) {
  const row = await db.first<{ challenge: string; kind: string; expires_at: number }>("SELECT * FROM owner_challenges WHERE id = ?", String(id || ""));
  await db.run("DELETE FROM owner_challenges WHERE id = ?", String(id || ""));   // single use
  if (!row || row.kind !== kind || row.expires_at <= t) throw new UserError("this sign-in step expired; start again", "expired");
  return row.challenge;
}

/** Counts attempts per key in the oauth_kv store; the claim and recovery screens are rate limited. */
export async function bump(db: Sql, key: string, limit: number, t: number) {
  const row = await db.first<{ v: string }>("SELECT v FROM oauth_kv WHERE k = ? AND (expires_at IS NULL OR expires_at > ?)", key, Math.floor(t / 1000));
  const n = (Number(row?.v) || 0) + 1;
  await db.run("INSERT INTO oauth_kv (k, v, expires_at) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", key, String(n), Math.floor(t / 1000) + 3600);
  if (n > limit) throw new UserError("too many attempts; wait an hour", "rate_limited");
}

// ---------- claim ----------
/** The setup-code claim (workers.dev installs, or any install with SETUP_SECRET set that isn't claimed yet). */
export async function claimStart(db: Sql, rp: Rp, master: string, input: { secret: string; ip: string }, clock: () => number = now) {
  const t = clock();
  if (await isClaimed(db)) throw new UserError("this switchboard is already claimed", "conflict");
  await bump(db, `rl:claim:${input.ip}`, 10, t);
  const ok = timingSafeEqualHex(await claimVerifier(String(input.secret || "").padEnd(20, "\u0000")), await claimVerifier(master));
  if (!ok) {
    await db.batch([auditStmt({ actor: `ip:${input.ip}`, action: "owner_claim", decision: "deny", detail: { why: "wrong setup secret" } }, t)]);
    throw new UserError("that isn't the setup secret", "forbidden");
  }
  return registrationOptions(db, rp, "claim", t);
}

export async function registrationOptions(db: Sql, rp: Rp, kind: string, t: number) {
  const existing = await db.all<{ id: string; transports: string | null }>("SELECT id, transports FROM owner_passkeys");
  const options = await generateRegistrationOptions({
    rpName: rp.name, rpID: rp.id, userName: "owner", userDisplayName: "Owner", userID: new Uint8Array(enc.encode("owner")) as Uint8Array<ArrayBuffer>,
    attestationType: "none", authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
    excludeCredentials: existing.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })),
  });
  return { challenge_id: await saveChallenge(db, kind, options.challenge, t), options };
}

export async function storeCredential(db: Sql, rp: Rp, kind: string, input: { challenge_id: string; response: any; label?: string }, t: number, claimRoot?: Stmt) {
  const challenge = await takeChallenge(db, input.challenge_id, kind, t);
  let v;
  try { v = await verifyRegistrationResponse({ response: input.response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true }); }
  catch (e) { throw new UserError(`passkey not accepted: ${String((e as Error).message).slice(0, 120)}`, "forbidden"); }
  if (!v.verified || !v.registrationInfo) throw new UserError("passkey not accepted", "forbidden");
  const cred = v.registrationInfo.credential;
  // The first passkey claims the install: inserted only if none exists, in one statement, so two half-finished claims
  // (two emails, or an email and a setup code) can't both win.
  const insert = "INSERT INTO owner_passkeys (id, public_key, counter, transports, label, rp_id, created_at) SELECT ?, ?, ?, ?, ?, ?, ?";
  const values = [cred.id, b64u(cred.publicKey), cred.counter, JSON.stringify(cred.transports ?? input.response?.response?.transports ?? []), String(input.label || "passkey").slice(0, 60), rp.id, t];
  if (claimRoot) {
    const [inserted] = await db.batch([
      { sql: insert + " WHERE NOT EXISTS (SELECT 1 FROM owner_passkeys) RETURNING id", params: values },
      claimRoot,
    ]);
    if (!inserted.length) throw new UserError("this switchboard is already claimed", "conflict");
  } else {
    await db.run(insert, ...values);
  }
  return cred.id;
}

/** Finishes the claim: stores the first passkey, makes 10 recovery codes (returned once), starts a session. */
export async function claimFinish(db: Sql, rp: Rp, setupSecret: string, input: { challenge_id: string; response: any; label?: string }, clock: () => number = now) {
  const t = clock();
  if (await isClaimed(db)) throw new UserError("this switchboard is already claimed", "conflict");
  await storeCredential(db, rp, "claim", input, t, await rootOnClaim(setupSecret, t));
  const codes = Array.from({ length: RECOVERY_CODES }, () => randomId(10).replace(/[^A-Za-z0-9]/g, "x").slice(0, 12).toUpperCase().replace(/(.{4})(?=.)/g, "$1-"));
  await db.batch([
    ...(await Promise.all(codes.map(async (c) => ({ sql: "INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)", params: [await sha(c), t] })))),
    { sql: "INSERT INTO switches (key, value, at) VALUES ('public_url', ?, ?) ON CONFLICT(key) DO NOTHING", params: [rp.origin, t] },
    auditStmt({ actor: "owner", action: "owner_claim", decision: "allow", detail: { rp: rp.id } }, t),
  ]);
  const session = await newSession(db, "full", t, true);
  return { recovery_codes: codes, session };
}

// ---------- sessions ----------
export async function newSession(db: Sql, kind: "full" | "recovery", t: number, stepup = false) {
  const token = randomId(32);
  await db.run("INSERT INTO owner_sessions (id_hash, kind, created_at, expires_at, stepup_at) VALUES (?, ?, ?, ?, ?)", await sha(token), kind, t, t + (kind === "full" ? SESSION_MS : 15 * 60_000), stepup ? t : null);
  await db.run("DELETE FROM owner_sessions WHERE expires_at <= ?", t);
  return token;
}

export interface OwnerSession { idHash: string; kind: "full" | "recovery"; stepupFresh: boolean }

export async function sessionFrom(db: Sql, req: Request, clock: () => number = now): Promise<OwnerSession | null> {
  const m = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{20,})`).exec(req.headers.get("cookie") || "");
  if (!m) return null;
  const t = clock(), idHash = await sha(m[1]);
  const s = await db.first<{ kind: "full" | "recovery"; expires_at: number; stepup_at: number | null }>("SELECT * FROM owner_sessions WHERE id_hash = ?", idHash);
  if (!s || s.expires_at <= t) return null;
  return { idHash, kind: s.kind, stepupFresh: !!s.stepup_at && t - s.stepup_at < STEPUP_MS };
}

export const sessionCookie = (token: string, secure = true) =>
  `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_MS / 1000}${secure ? "; Secure" : ""}`;
export const clearCookie = () => `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0; Secure`;

export async function signOut(db: Sql, s: OwnerSession) { await db.run("DELETE FROM owner_sessions WHERE id_hash = ?", s.idHash); }

// ---------- sign-in and step-up (both are a passkey assertion) ----------
/** `kind` names what the assertion is for; finishing it needs the same kind, so an assertion can be bound to one thing (D-29). */
export async function assertionStart(db: Sql, rp: Rp, kind: "login" | "stepup" | `ownerreq:${string}`, clock: () => number = now) {
  const t = clock();
  const creds = await db.all<{ id: string; transports: string | null }>("SELECT id, transports FROM owner_passkeys");
  if (!creds.length) throw new UserError("no passkey yet: claim this switchboard first", "not_found");
  const options = await generateAuthenticationOptions({ rpID: rp.id, userVerification: "required",
    allowCredentials: creds.map((c) => ({ id: c.id, transports: c.transports ? JSON.parse(c.transports) : undefined })) });
  return { challenge_id: await saveChallenge(db, kind, options.challenge, t), options };
}

export async function verifyAssertion(db: Sql, rp: Rp, kind: string, input: { challenge_id: string; response: any }, t: number) {
  const challenge = await takeChallenge(db, input.challenge_id, kind, t);
  const cred = await db.first<{ id: string; public_key: string; counter: number; transports: string | null }>("SELECT * FROM owner_passkeys WHERE id = ?", String(input.response?.id || ""));
  if (!cred) throw new UserError("unknown passkey", "forbidden");
  let v;
  try {
    v = await verifyAuthenticationResponse({ response: input.response, expectedChallenge: challenge, expectedOrigin: rp.origin, expectedRPID: rp.id, requireUserVerification: true,
      credential: { id: cred.id, publicKey: unb64u(cred.public_key), counter: cred.counter, transports: cred.transports ? JSON.parse(cred.transports) : undefined } });
  } catch (e) { throw new UserError(`passkey not accepted: ${String((e as Error).message).slice(0, 120)}`, "forbidden"); }
  if (!v.verified) throw new UserError("passkey not accepted", "forbidden");
  await db.run("UPDATE owner_passkeys SET counter = ?, last_used_at = ? WHERE id = ?", v.authenticationInfo.newCounter, t, cred.id);
}

export async function loginFinish(db: Sql, rp: Rp, input: { challenge_id: string; response: any }, clock: () => number = now) {
  const t = clock();
  await verifyAssertion(db, rp, "login", input, t);
  await db.batch([auditStmt({ actor: "owner", action: "owner_login", decision: "allow" }, t)]);
  return newSession(db, "full", t, true);
}

export async function stepupFinish(db: Sql, rp: Rp, s: OwnerSession, input: { challenge_id: string; response: any }, clock: () => number = now) {
  const t = clock();
  await verifyAssertion(db, rp, "stepup", input, t);
  await db.run("UPDATE owner_sessions SET stepup_at = ? WHERE id_hash = ?", t, s.idHash);
}

// ---------- more passkeys, and recovery ----------
export async function passkeyStart(db: Sql, rp: Rp, clock: () => number = now) { return registrationOptions(db, rp, "add", clock()); }
export async function passkeyFinish(db: Sql, rp: Rp, s: OwnerSession, input: { challenge_id: string; response: any; label?: string }, clock: () => number = now) {
  const t = clock();
  const id = await storeCredential(db, rp, "add", input, t);
  await db.batch([auditStmt({ actor: "owner", action: "owner_passkey_add", decision: "allow", detail: { via: s.kind } }, t)]);
  if (s.kind === "recovery") { await signOut(db, s); return { added: id, session: await newSession(db, "full", t, true) }; }
  return { added: id, session: null };
}

/** A recovery code (single use) gives a 15-minute session that can only add a new passkey. */
export async function recover(db: Sql, input: { code: string; ip: string }, clock: () => number = now) {
  const t = clock();
  await bump(db, `rl:recover:${input.ip}`, 10, t);
  const code = String(input.code || "").trim().toUpperCase();
  const r = await db.run("UPDATE recovery_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", t, await sha(code));
  if (r.changes !== 1) {
    await db.batch([auditStmt({ actor: `ip:${input.ip}`, action: "owner_recover", decision: "deny" }, t)]);
    throw new UserError("that recovery code isn't valid (or was used)", "forbidden");
  }
  await db.batch([auditStmt({ actor: "owner", action: "owner_recover", decision: "allow" }, t)]);
  return newSession(db, "recovery", t);
}

/** Optional backup codes (Settings): replaces every unused code with 10 new ones, shown once. */
export async function newBackupCodes(db: Sql, clock: () => number = now) {
  const t = clock();
  const codes = Array.from({ length: RECOVERY_CODES }, () => randomId(10).replace(/[^A-Za-z0-9]/g, "x").slice(0, 12).toUpperCase().replace(/(.{4})(?=.)/g, "$1-"));
  await db.batch([
    { sql: "DELETE FROM recovery_codes WHERE used_at IS NULL" },
    ...(await Promise.all(codes.map(async (c) => ({ sql: "INSERT INTO recovery_codes (code_hash, created_at) VALUES (?, ?)", params: [await sha(c), t] })))),
    auditStmt({ actor: "owner", action: "owner_backup_codes", decision: "allow", detail: { count: codes.length } }, t),
  ]);
  return codes;
}

export async function listPasskeys(db: Sql) {
  return db.all("SELECT id, label, created_at, last_used_at FROM owner_passkeys ORDER BY created_at");
}
export async function removePasskey(db: Sql, id: string) {
  const n = await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM owner_passkeys");
  if ((n?.n ?? 0) <= 1) throw new UserError("you can't remove your last passkey", "forbidden");
  await db.run("DELETE FROM owner_passkeys WHERE id = ?", id);
}

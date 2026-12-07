// The owner's email (SETUP-REDESIGN.md B1): claiming a fresh install, recovering it after a 24-hour wait, and changing
// the address. Mail goes through the Cloudflare send_email binding, which on any plan delivers free to the account's
// *verified destination addresses* only. That rule is what makes an emailed claim safe: a stranger who finds a fresh
// install can type their own address, but Cloudflare won't deliver to it, because only the Cloudflare account holder
// can verify a destination.
import type { Sql } from "../storage/sql";
import type { MailDeps } from "../mail/outbound";
import { auditStmt } from "../core/audit";
import { now, randomId, UserError } from "../core/ids";
import { rootOnClaim, timingSafeEqualHex } from "../core/secrets";
import { bareAddr } from "../mail/parse";
import { isClaimed, bump, registrationOptions, storeCredential, newSession, Rp } from "./auth";

export const CODE_MS = 10 * 60_000, TICKET_MS = 15 * 60_000, MAX_TRIES = 5;
export const RECOVERY_DELAY_MS = 24 * 3600_000, REMIND_BEFORE_MS = 3600_000, RECOVERY_GRACE_MS = 7 * 86400_000;
export const RECOVER_COOKIE = "sb_recover";
export type Purpose = "claim" | "recover" | "change";

/** pinnedOwner: the OWNER_EMAIL Worker secret typed in the Deploy form. Email claim only ever sends to it. */
export interface EmailDeps { db: Sql; mail: MailDeps | null; publicUrl: string; clock?: () => number; pinnedOwner?: string | null; setupSecret?: string }

/** The claimant pinned at deploy (OWNER_EMAIL), normalised; null when unset or not an address. */
export const pinnedOwnerOf = (v: unknown): string | null => { const a = bareAddr(String(v ?? "")).toLowerCase().trim(); return ADDR_RE.test(a) ? a : null; };

const enc = new TextEncoder();
const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)))].map((x) => x.toString(16).padStart(2, "0")).join("");
const ADDR_RE = /^[^\s@<>()",;:]+@[a-z0-9-]+(\.[a-z0-9-]+)+$/;

export const maskEmail = (a: string) => { const [u, d] = a.split("@"); return `${u.slice(0, 1)}…@${d}`; };
export const isWorkersDev = (publicUrl: string) => /(^|\.)workers\.dev$/i.test(new URL(publicUrl).hostname);

/** A uniform 6-digit code (rejection sampling, so no digit is more likely). */
function sixDigits(): string {
  const b = new Uint32Array(1);
  for (;;) { crypto.getRandomValues(b); if (b[0] < 4_294_000_000) return String(b[0] % 1_000_000).padStart(6, "0"); }
}

// ---------- settings ----------
export async function ownerEmail(db: Sql): Promise<string | null> {
  return (await db.first<{ value: string }>("SELECT value FROM switches WHERE key = 'setting:owner_email'"))?.value ?? null;
}
const setStmt = (key: string, value: string, t: number) =>
  ({ sql: "INSERT INTO switches (key, value, at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, at = excluded.at", params: [key, value, t] });
/** The owner email is also the owner's first mail address (trusted inbound, Core), so Mail needs no second setup. */
const ownerAddrStmt = (a: string, t: number) =>
  ({ sql: "INSERT INTO mail_addresses (addr, kind, account_id, verified_at, created_at) VALUES (?, 'owner', NULL, ?, ?) ON CONFLICT(addr) DO UPDATE SET kind = 'owner', account_id = NULL, verified_at = excluded.verified_at", params: [a, t, t] });

// ---------- sending ----------
/** From-address domains to try: a saved one that worked, the mail domain, then the host and each parent down to two labels. */
export function senderDomains(publicUrl: string, saved: string | null, mailDomain: string | null): string[] {
  const host = new URL(publicUrl).hostname.toLowerCase(), out: string[] = [];
  const add = (d: string | null) => { if (d && !out.includes(d) && !/(^|\.)workers\.dev$/.test(d) && d.includes(".")) out.push(d); };
  add(saved); add(mailDomain);
  const parts = host.split(".");
  for (let i = 0; i <= parts.length - 2; i++) add(parts.slice(i).join("."));
  return out;
}
const RECIPIENT_ERR = /E_RECIPIENT|not a verified|verified destination|destination address|recipient/i;

/**
 * Sends one mail to the owner (or to the address being proven). Tries each candidate sender until Cloudflare accepts
 * one, and remembers it. A refused *recipient* stops at once with a plain explanation.
 */
export async function sendOwnerMail(deps: EmailDeps, to: string, subject: string, text: string) {
  if (!deps.mail) throw new UserError("this install has no email binding (send_email named EMAIL)", "not_configured");
  const rows = await deps.db.all<{ key: string; value: string }>("SELECT key, value FROM switches WHERE key IN ('setting:sender_domain', 'setting:mail_domain')");
  const m = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  const domains = senderDomains(deps.publicUrl, m["setting:sender_domain"] ?? null, m["setting:mail_domain"] ?? null);
  if (!domains.length) throw new UserError("email needs your own domain on Cloudflare (this address has none)", "not_configured");
  let last = "";
  for (const d of domains) {
    try {
      await deps.mail.send("cloudflare", { from: { name: "Switchboard", email: `switchboard@${d}` }, to, subject, text, headers: { "X-Switchboard-Notice": "owner" } });
      if (d !== m["setting:sender_domain"]) { const s = setStmt("setting:sender_domain", d, (deps.clock ?? now)()); await deps.db.run(s.sql, ...s.params); }
      return { from: `switchboard@${d}` };
    } catch (e) {
      last = String((e as any)?.code ?? "") + " " + String((e as Error)?.message ?? e);
      if (RECIPIENT_ERR.test(last)) throw new UserError(`Cloudflare won't deliver to ${to} yet. In Cloudflare, open Email Routing → Destination addresses, add ${to}, click the link Cloudflare mails you, then try again.`, "forbidden");
    }
  }
  throw new UserError(`couldn't send from any of ${domains.join(", ")}: turn on Email Routing for your domain in Cloudflare (${last.trim().slice(0, 120)})`, "not_configured");
}

// ---------- one-time codes ----------
async function startCode(deps: EmailDeps, purpose: Purpose, email: string, mail: (code: string, link: string) => { subject: string; text: string }) {
  const t = (deps.clock ?? now)(), id = randomId(12), code = sixDigits(), link = randomId(32);
  await deps.db.run("INSERT INTO owner_codes (id, purpose, email, code_hash, link_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    id, purpose, email, await sha(`${id}:${code}`), await sha(link), t, t + CODE_MS);
  const param = purpose === "claim" ? "claim" : purpose === "recover" ? "recover" : "verify_email";
  const m = mail(code, `${deps.publicUrl}/?${param}=${link}`);
  try { await sendOwnerMail(deps, email, m.subject, m.text); }
  catch (e) { await deps.db.run("DELETE FROM owner_codes WHERE id = ?", id); throw e; }
  return { id, sent_to: maskEmail(email), expires_in_minutes: CODE_MS / 60_000 };
}

/** Checks a code (with its id) or a link token. A right one returns a 15-minute single-use ticket for the next step. */
async function verifyCode(deps: EmailDeps, purpose: Purpose, input: { id?: string; code?: string; link?: string }) {
  const t = (deps.clock ?? now)(), db = deps.db;
  type Row = { id: string; email: string; code_hash: string; tries: number; expires_at: number; used_at: number | null };
  let row: Row | null;
  if (input.link) {
    row = await db.first<Row>("SELECT * FROM owner_codes WHERE link_hash = ? AND purpose = ?", await sha(String(input.link)), purpose);
  } else {
    row = await db.first<Row>("SELECT * FROM owner_codes WHERE id = ? AND purpose = ?", String(input.id ?? ""), purpose);
  }
  if (!row || row.used_at || row.expires_at <= t || row.tries >= MAX_TRIES) throw new UserError("this code expired or was already used; ask for a new one", "expired");
  if (!input.link) {
    const ok = timingSafeEqualHex(await sha(`${row.id}:${String(input.code ?? "").replace(/\D/g, "")}`), row.code_hash);
    if (!ok) {
      const tries = row.tries + 1;
      await db.batch([{ sql: "UPDATE owner_codes SET tries = ?, expires_at = CASE WHEN ? >= ? THEN ? ELSE expires_at END WHERE id = ?", params: [tries, tries, MAX_TRIES, t, row.id] },
        auditStmt({ actor: "owner?", action: `owner_code_${purpose}`, decision: "deny", detail: { tries } }, t)]);
      throw new UserError(tries >= MAX_TRIES ? "too many wrong codes; ask for a new one" : `that code isn't right (${MAX_TRIES - tries} tries left)`, "forbidden");
    }
  }
  const ticket = randomId(32);
  const r = await db.run("UPDATE owner_codes SET used_at = ?, ticket_hash = ?, ticket_expires_at = ? WHERE id = ? AND used_at IS NULL", t, await sha(ticket), t + TICKET_MS, row.id);
  if (r.changes !== 1) throw new UserError("this code was already used", "expired");
  return { email: row.email, ticket, codeId: row.id };
}

async function ticketRow(db: Sql, purpose: Purpose, ticket: string, t: number) {
  const row = await db.first<{ id: string; email: string; ticket_expires_at: number }>("SELECT id, email, ticket_expires_at FROM owner_codes WHERE ticket_hash = ? AND purpose = ?", await sha(String(ticket || "")), purpose);
  if (!row || row.ticket_expires_at <= t) throw new UserError("this step expired; start again", "expired");
  return row;
}
const burnTicket = (id: string) => ({ sql: "UPDATE owner_codes SET ticket_hash = NULL, ticket_expires_at = NULL WHERE id = ?", params: [id] });

// ---------- claim ----------
// The claimant is pinned before the install is reachable: the Deploy form's OWNER_EMAIL (a Worker secret). A claim code
// is only ever sent to that exact address. Cloudflare's verified-destination rule is NOT relied on: on Workers Paid,
// Email Sending delivers to any address, so a stranger's own address would otherwise receive a working code.
export async function claimEmailStart(deps: EmailDeps, input: { email: string; ip: string }) {
  const db = deps.db, t = (deps.clock ?? now)();
  if (await isClaimed(db)) throw new UserError("this switchboard is already claimed", "conflict");
  if (isWorkersDev(deps.publicUrl)) throw new UserError("email sign-in needs your own domain; on a workers.dev address use the setup code", "not_configured");
  const pinned = deps.pinnedOwner ?? null;
  if (!pinned) throw new UserError("no owner email is set for this switchboard. In Cloudflare: Workers & Pages, this Worker, Settings, Variables and Secrets, add a secret named OWNER_EMAIL with your email address, then reload this page.", "not_configured");
  const email = bareAddr(String(input.email || "")).toLowerCase().trim();
  if (!ADDR_RE.test(email)) throw new UserError("that isn't an email address");
  await bump(db, `rl:claimmail:${input.ip}`, 10, t);
  if (email !== pinned) {
    await db.batch([auditStmt({ actor: `ip:${input.ip}`, action: "owner_claim_code", decision: "deny", detail: { why: "not the owner email set at deploy" } }, t)]);
    throw new UserError("that isn't the owner email this switchboard was deployed with. Enter the address you typed in the Deploy form.", "forbidden");
  }
  await bump(db, `rl:claimmail:${email}`, 3, t);
  const host = new URL(deps.publicUrl).host;
  const r = await startCode(deps, "claim", email, (code, link) => ({
    subject: `Your Switchboard code: ${code}`,
    text: `Someone (hopefully you) asked to claim the Switchboard at ${deps.publicUrl}.\n\nYour code: ${code}\n\nOr open this link on the device where you'll create your passkey:\n${link}\n\nThe code works once, for 10 minutes. If this wasn't you, ignore this mail: nothing happens without the code.\n`,
  }));
  await db.batch([auditStmt({ actor: `ip:${input.ip}`, action: "owner_claim_code", decision: "allow", detail: { to: maskEmail(email), host } }, t)]);
  return r;
}

const claimantOk = (deps: EmailDeps, email: string) => { if (!deps.pinnedOwner || email.toLowerCase() !== deps.pinnedOwner) throw new UserError("this code isn't for the owner email this switchboard was deployed with", "forbidden"); };

export async function claimEmailVerify(deps: EmailDeps, rp: Rp, input: { id?: string; code?: string; link?: string }) {
  if (await isClaimed(deps.db)) throw new UserError("this switchboard is already claimed", "conflict");
  const v = await verifyCode(deps, "claim", input);
  claimantOk(deps, v.email);   // a code mailed before OWNER_EMAIL changed can't be used
  const reg = await registrationOptions(deps.db, rp, "claim", (deps.clock ?? now)());
  return { ticket: v.ticket, email: v.email, ...reg };
}

/** Stores the first passkey (only if none exists), saves the owner email, pins the URL, and starts a session. */
export async function claimEmailFinish(deps: EmailDeps, rp: Rp, input: { ticket: string; challenge_id: string; response: any; label?: string }) {
  const db = deps.db, t = (deps.clock ?? now)();
  if (await isClaimed(db)) throw new UserError("this switchboard is already claimed", "conflict");
  const row = await ticketRow(db, "claim", input.ticket, t);
  claimantOk(deps, row.email);
  await storeCredential(db, rp, "claim", { ...input, label: input.label || "first passkey" }, t, await rootOnClaim(deps.setupSecret, t));
  await db.batch([
    burnTicket(row.id),
    setStmt("setting:owner_email", row.email, t),
    ownerAddrStmt(row.email, t),
    { sql: "INSERT INTO switches (key, value, at) VALUES ('public_url', ?, ?) ON CONFLICT(key) DO NOTHING", params: [rp.origin, t] },
    auditStmt({ actor: "owner", action: "owner_claim", decision: "allow", detail: { rp: rp.id, via: "email", email: maskEmail(row.email) } }, t),
  ]);
  return { session: await newSession(db, "full", t, true), email: row.email };
}

// ---------- recovery ----------
type RecRow = { id: string; status: string; email: string; created_at: number; completes_at: number; reminded_at: number | null };
const openRecovery = (db: Sql) => db.first<RecRow>("SELECT * FROM recovery_requests WHERE status = 'open' ORDER BY created_at DESC LIMIT 1");
export async function recoveryOpen(db: Sql) { const r = await openRecovery(db); return r ? { completes_at: r.completes_at, created_at: r.created_at } : null; }

export async function recoverEmailStart(deps: EmailDeps, input: { ip: string }) {
  const db = deps.db, t = (deps.clock ?? now)();
  const email = await ownerEmail(db);
  if (!email) throw new UserError("no recovery email is set on this switchboard; use a backup code", "not_found");
  const open = await openRecovery(db);
  if (open) throw new UserError(`a recovery is already waiting and completes ${new Date(open.completes_at).toUTCString()}. Finish it in the browser that started it, or cancel it from the link in its email.`, "conflict");
  await bump(db, `rl:recovermail:${input.ip}`, 5, t);
  await bump(db, "rl:recovermail:all", 10, t);   // the owner's inbox can't be flooded by strangers pressing the button
  const r = await startCode(deps, "recover", email, (code, link) => ({
    subject: `Switchboard recovery code: ${code}`,
    text: `Someone asked to recover the Switchboard at ${deps.publicUrl} because they lost their passkeys.\n\nYour code: ${code}\n\nOr open this link on the device you want to recover on:\n${link}\n\nEntering it does NOT sign anyone in yet: it starts a 24-hour wait, and you'll get another email you can cancel from. If this wasn't you, ignore this mail.\n`,
  }));
  await db.batch([auditStmt({ actor: `ip:${input.ip}`, action: "owner_recover_code", decision: "allow", detail: { to: maskEmail(email) } }, t)]);
  return r;
}

/** Proving the inbox opens a request that completes after 24 hours. Every channel is told: email, banner, activity. */
export async function recoverEmailVerify(deps: EmailDeps, input: { id?: string; code?: string; link?: string }) {
  const db = deps.db, t = (deps.clock ?? now)();
  const recent = (await db.first<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_requests WHERE created_at > ?", t - 86400_000))!.n;
  if (recent >= 3) throw new UserError("too many recoveries in the last 24 hours; try again tomorrow", "rate_limited");
  if (await openRecovery(db)) throw new UserError("a recovery is already waiting", "conflict");
  const v = await verifyCode(deps, "recover", input);
  const browser = randomId(32), cancel = randomId(32), id = randomId(12), completes = t + RECOVERY_DELAY_MS;
  await db.batch([
    burnTicket(v.codeId),
    { sql: "INSERT INTO recovery_requests (id, status, email, created_at, completes_at, browser_hash, cancel_hash) VALUES (?, 'open', ?, ?, ?, ?, ?)", params: [id, v.email, t, completes, await sha(browser), await sha(cancel)] },
    auditStmt({ actor: "owner?", action: "owner_recover_requested", decision: "warn", detail: { request: id, completes_at: completes, email: maskEmail(v.email) } }, t),
  ]);
  const when = new Date(completes).toUTCString();
  await sendOwnerMail(deps, v.email, "Switchboard recovery requested",
    `A recovery of your Switchboard at ${deps.publicUrl} was requested. It completes on ${when} unless you cancel it.\n\nIf this wasn't you, cancel it now (no sign-in needed):\n${deps.publicUrl}/?cancel_recovery=${cancel}\n\nSigning in with any of your passkeys also cancels it.\n`).catch(() => {});
  return { request: id, completes_at: completes, cookie: browser };
}

export async function recoveryStatus(db: Sql, browserToken: string | null, clock: () => number = now) {
  if (!browserToken) return null;
  const r = await db.first<RecRow>("SELECT * FROM recovery_requests WHERE browser_hash = ?", await sha(browserToken));
  if (!r) return null;
  return { status: r.status, completes_at: r.completes_at, ready: r.status === "open" && r.completes_at <= clock() };
}

async function endRecoveries(deps: EmailDeps, where: string, params: (string | number)[], by: string, status: "cancelled" | "completed") {
  const db = deps.db, t = (deps.clock ?? now)();
  const rows = await db.all<RecRow>(`UPDATE recovery_requests SET status = ?, ended_at = ?, ended_by = ? WHERE status = 'open' AND ${where} RETURNING *`, status, t, by, ...params);
  if (!rows.length) return rows;
  await db.batch(rows.map((r) => auditStmt({ actor: by === "link" ? "owner?" : "owner", action: `owner_recover_${status}`, decision: status === "completed" ? "warn" : "allow", detail: { request: r.id, by } }, t)));
  return rows;
}

/** A passkey sign-in, or the signed-in owner's Cancel, stops every open recovery and says so by email. */
export async function cancelOpenRecoveries(deps: EmailDeps, by: "passkey sign-in" | "owner") {
  const rows = await endRecoveries(deps, "1 = 1", [], by, "cancelled");
  for (const r of rows) await sendOwnerMail(deps, r.email, "Switchboard recovery cancelled", `The recovery requested for ${deps.publicUrl} was cancelled (${by}). Nothing changed.\n`).catch(() => {});
  return rows.length;
}

/** The Cancel link in the notice: works without signing in (cancelling is harmless even if someone else clicks it). */
export async function cancelRecoveryByLink(deps: EmailDeps, token: string) {
  const rows = await endRecoveries(deps, "cancel_hash = ?", [await sha(String(token || ""))], "link", "cancelled");
  if (!rows.length) throw new UserError("nothing to cancel: this recovery already ended", "not_found");
  return { cancelled: true };
}

/** After the wait, the browser that opened the request gets a 15-minute session that can only add a passkey. */
export async function recoverComplete(deps: EmailDeps, browserToken: string | null) {
  const db = deps.db, t = (deps.clock ?? now)();
  const h = await sha(String(browserToken || ""));
  const r = await db.first<RecRow>("SELECT * FROM recovery_requests WHERE browser_hash = ?", h);
  if (!r || r.status !== "open") throw new UserError("no recovery is waiting in this browser", "not_found");
  if (r.completes_at > t) throw new UserError(`not yet: this recovery completes ${new Date(r.completes_at).toUTCString()}`, "forbidden");
  if (r.completes_at + RECOVERY_GRACE_MS < t) throw new UserError("this recovery expired; start again", "expired");
  const done = await endRecoveries(deps, "browser_hash = ?", [h], "recovery", "completed");
  if (!done.length) throw new UserError("this recovery already ended", "conflict");
  await sendOwnerMail(deps, r.email, "Switchboard recovery completed", `The recovery of ${deps.publicUrl} completed and a new passkey can be added for the next 15 minutes. If this wasn't you, sign in with a passkey you still have and remove any passkey you don't recognise (Settings → Passkeys).\n`).catch(() => {});
  return newSession(db, "recovery", t);
}

// ---------- the cron: one reminder an hour before, and expiry ----------
export const RECOVERY_SWEEP_SQL = `SELECT * FROM recovery_requests WHERE status = 'open' AND reminded_at IS NULL AND completes_at - ${REMIND_BEFORE_MS} <= ? LIMIT 3`;
export async function remindRecoveries(deps: EmailDeps, rows: RecRow[]) {
  const t = (deps.clock ?? now)();
  for (const r of rows) {
    await deps.db.run("UPDATE recovery_requests SET reminded_at = ? WHERE id = ? AND reminded_at IS NULL", t, r.id);
    await sendOwnerMail(deps, r.email, "Switchboard recovery completes within the hour",
      `The recovery of ${deps.publicUrl} completes on ${new Date(r.completes_at).toUTCString()}. If this wasn't you, sign in with a passkey to cancel it, or use the Cancel link in the first email.\n`).catch(() => {});
  }
}

// ---------- adding or changing the owner email (signed in, with a passkey step-up) ----------
export async function ownerEmailStart(deps: EmailDeps, input: { email: string }) {
  const email = bareAddr(String(input.email || "")).toLowerCase();
  if (!ADDR_RE.test(email)) throw new UserError("that isn't an email address");
  await bump(deps.db, "rl:ownermail", 5, (deps.clock ?? now)());
  return startCode(deps, "change", email, (code) => ({
    subject: `Switchboard: confirm this address (${code})`,
    text: `Enter this code on your Switchboard (${deps.publicUrl}) to use this address for sign-in recovery and notices:\n\n${code}\n\nIt works once, for 10 minutes.\n`,
  }));
}

export async function ownerEmailVerify(deps: EmailDeps, input: { id: string; code: string }) {
  const db = deps.db, t = (deps.clock ?? now)();
  const old = await ownerEmail(db);
  const v = await verifyCode(deps, "change", input);
  await db.batch([
    burnTicket(v.codeId), setStmt("setting:owner_email", v.email, t), ownerAddrStmt(v.email, t),
    auditStmt({ actor: "owner", action: "owner_email_set", decision: "allow", detail: { email: maskEmail(v.email), had: old ? maskEmail(old) : null } }, t),
  ]);
  if (old && old !== v.email) await sendOwnerMail(deps, old, "Switchboard: your recovery email changed", `The recovery email of ${deps.publicUrl} is now ${maskEmail(v.email)}. If you didn't do this, sign in with your passkey and change it back.\n`).catch(() => {});
  return { email: v.email };
}

// The owner API behind the dashboard (/api/owner/*). Every call needs a signed-in owner session. Every change also
// needs the x-switchboard: owner header and a same-origin Origin (CSRF), and sensitive changes need a passkey step-up
// within the last 5 minutes.
import type { Sql } from "../storage/sql";
import { Level, LEVEL_NAMES, isLevel } from "../policy/levels";
import { auditStmt } from "../core/audit";
import { addWake, createAccount, createAgent, deleteWake, getAccount, getAgent, getMainAgent, retireAgent, setAccountLimits, setAgentRole, setIdentityAlias, setTrust } from "../core/registry";
import { publicAgentId } from "../core/agent-ids";
import { PRESETS, accountPreset } from "../core/presets";
import { wakePrompt, standingInstruction, connectorName } from "../core/wakeprompt";
import { decideApproval, listApprovals } from "../core/approvals";
import { confirmFinish, confirmStart, denyOwnerRequest, getOwnerRequest, listOwnerRequests } from "../core/ownerreq";
import { Names, loadNames, setAccountDisplayName, setAgentDisplayName, accountDisplayName, defaultAccountName } from "../core/names";
import { CHECKIN_GRACE_MS, runWarnings, ownerAlerts, acknowledgeWarnings } from "../core/runs";
import { archiveThread, unarchiveThread, getThread, listThreads, postMessage, readThread, readThreadMessage } from "../core/threads";
import { searchThreadMessages } from "../core/thread-search";
import { addOwnerAddress, setAccountMailbox } from "../mail/addresses";
import { fillRelay } from "../mail/address";
import { cancelTask, markTaskDone, createTask, getSwitch, setAllowList, setAssignerPaused, setCapabilities, setQuota, setTasksPaused, sweepTasks } from "../core/tasks";
import { approveAuthorization, denyAuthorization, openConnectIntent, pendingApprovals, revokeGrant, OAuthEnv, masterOf } from "../oauth/provider";
import { importOauthKv } from "../storage/oauth-kv";
import { getSettings, setSetting } from "../core/settings";
import * as auth from "./auth";
import * as email from "./email";
import { setupSecretOk } from "../core/secrets";
import { now, UserError } from "../core/ids";
import type { MailDeps } from "../mail/outbound";
import type { FireFn } from "../core/runs";
import { graphAt, graphHistory } from "../core/graph";
import { ownerReadNote } from "../core/notes";
import { listExportFiles, listExports, readState as readExportState, requestExport } from "../core/export";
import { DOC_MAX_BYTES, DocsBucket, deleteDoc, listDocs, setDocLevel, storeDoc } from "../core/docs";
import { registerIdeaRoutes } from "./ideas";

export interface OwnerDeps { db: Sql; env: OAuthEnv & { UPSTREAM_REPO?: string; RESEND_API_KEY?: string; OWNER_EMAIL?: string }; publicUrl: string; mail: MailDeps | null; fire: FireFn; clock?: () => number; version: string; docs?: DocsBucket | null }

const json = (o: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store", ...headers } });
const STATUS: Record<string, number> = { not_configured: 503, not_found: 404, forbidden: 403, conflict: 409, rate_limited: 429, expired: 410, needs_stepup: 401, needs_owner: 403 };

type Ctx = { req: Request; body: any; params: string[]; s: auth.OwnerSession | null; deps: OwnerDeps; ip: string };
type Handler = (c: Ctx) => Promise<unknown>;
interface Route { m: string; re: RegExp; h: Handler; auth: "none" | "session" | "recovery-ok"; stepup?: boolean; raw?: boolean }
const routes: Route[] = [];
const on = (m: string, path: string, h: Handler, opts: { auth?: Route["auth"]; stepup?: boolean; raw?: boolean } = {}) =>
  routes.push({ m, re: new RegExp(`^/api/owner${path.replace(/:[a-z]+/g, "([^/]+)")}$`), h, auth: opts.auth ?? "session", stepup: opts.stepup, raw: opts.raw });
export type OwnerRouteRegistrar = typeof on;

const lvl = (v: unknown): Level => {
  const n = typeof v === "string" ? ({ limited: 1, trusted: 2, core: 3 } as Record<string, number>)[v] : Number(v);
  if (!isLevel(n)) throw new UserError("trust must be limited, trusted or core");
  return n;
};
const rp = (d: OwnerDeps) => auth.rpFrom(d.publicUrl);
const secure = (d: OwnerDeps) => d.publicUrl.startsWith("https://");

// ---------- auth (no session needed) ----------
// Claim: by an emailed code on your own domain (SETUP-REDESIGN.md B1), or by the setup code (SETUP_SECRET) on any install
// that has one, e.g. workers.dev. Recovery: by email after a 24-hour wait, or instantly with a backup code.
const secretOk = (d: OwnerDeps) => setupSecretOk(d.env.SETUP_SECRET);
const ed = (d: OwnerDeps): email.EmailDeps => ({ db: d.db, mail: d.mail?.canSend === false ? null : d.mail, publicUrl: d.publicUrl, clock: d.clock, pinnedOwner: email.pinnedOwnerOf(d.env.OWNER_EMAIL), setupSecret: d.env.SETUP_SECRET });
const cookieVal = (req: Request, name: string) => new RegExp(`(?:^|;\\s*)${name}=([A-Za-z0-9_-]{20,})`).exec(req.headers.get("cookie") || "")?.[1] ?? null;
const recoverCookie = (v: string, d: OwnerDeps) => `${email.RECOVER_COOKIE}=${v}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${8 * 86400}${secure(d) ? "; Secure" : ""}`;
on("GET", "/state", async ({ deps, s, req }) => {
  // One round trip: this is loaded on every page open, before sign-in too.
  const r = (await deps.db.first<{ claimed: number; has_email: number }>(
    "SELECT EXISTS (SELECT 1 FROM owner_passkeys) AS claimed, EXISTS (SELECT 1 FROM switches WHERE key = 'setting:owner_email') AS has_email"))!;
  const claimed = !!r.claimed, workersDev = email.isWorkersDev(deps.publicUrl), rc = cookieVal(req, email.RECOVER_COOKIE);
  return { claimed, signed_in: !!s && s.kind === "full", recovery: s?.kind === "recovery", stepup_fresh: !!s?.stepupFresh,
    email_claim: !claimed ? (() => { const e = ed(deps), why = workersDev ? "workers_dev" : !e.mail ? "no_mail_binding" : !e.pinnedOwner ? "no_owner_email" : null;
      return { available: !why, why }; })() : undefined,
    setup_code: !claimed ? secretOk(deps) : undefined, setup_secret_ok: secretOk(deps),
    email_recovery: claimed ? !!r.has_email : undefined,
    recovery_waiting: claimed && rc ? await email.recoveryStatus(deps.db, rc, deps.clock) : null,
    version: deps.version };
}, { auth: "none" });
on("POST", "/claim/start", async ({ deps, body, ip }) => !secretOk(deps)
  ? (() => { throw new UserError("this switchboard has no setup code. Use email sign-in on your own domain, or add a Worker secret named SETUP_SECRET (20+ characters) in Cloudflare: Workers & Pages, this Worker, Settings, Variables and Secrets.", "not_configured"); })()
  : auth.claimStart(deps.db, rp(deps), deps.env.SETUP_SECRET!, { secret: body.secret, ip }, deps.clock), { auth: "none" });
on("POST", "/claim/finish", async ({ deps, body }) => {
  const secret = deps.env.SETUP_SECRET;
  if (!setupSecretOk(secret)) throw new UserError("Restore the SETUP_SECRET Worker secret to finish claiming.", "not_configured");
  const r = await auth.claimFinish(deps.db, rp(deps), secret, body, deps.clock);
  return json({ recovery_codes: r.recovery_codes }, 200, { "set-cookie": auth.sessionCookie(r.session, secure(deps)) });
}, { auth: "none" });
on("POST", "/claim/email/start", async ({ deps, body, ip }) => email.claimEmailStart(ed(deps), { email: body.email, ip }), { auth: "none" });
on("POST", "/claim/email/verify", async ({ deps, body }) => email.claimEmailVerify(ed(deps), rp(deps), { id: body.id, code: body.code, link: body.link }), { auth: "none" });
on("POST", "/claim/email/finish", async ({ deps, body }) => {
  const r = await email.claimEmailFinish(ed(deps), rp(deps), body);
  return json({ claimed: true, email: r.email }, 200, { "set-cookie": auth.sessionCookie(r.session, secure(deps)) });
}, { auth: "none" });
on("POST", "/login/start", async ({ deps }) => auth.assertionStart(deps.db, rp(deps), "login", deps.clock), { auth: "none" });
on("POST", "/login/finish", async ({ deps, body }) => {
  const token = await auth.loginFinish(deps.db, rp(deps), body, deps.clock);
  const cancelled = await email.cancelOpenRecoveries(ed(deps), "passkey sign-in");   // if you can sign in, a waiting recovery wasn't you
  return json({ signed_in: true, recoveries_cancelled: cancelled }, 200, { "set-cookie": auth.sessionCookie(token, secure(deps)) });
}, { auth: "none" });
on("POST", "/recover", async ({ deps, body, ip }) => json({ recovery: true, next: "add a new passkey now" }, 200, { "set-cookie": auth.sessionCookie(await auth.recover(deps.db, { code: body.code, ip }, deps.clock), secure(deps)) }), { auth: "none" });
on("POST", "/recover/email/start", async ({ deps, ip }) => email.recoverEmailStart(ed(deps), { ip }), { auth: "none" });
on("POST", "/recover/email/verify", async ({ deps, body }) => {
  const r = await email.recoverEmailVerify(ed(deps), { id: body.id, code: body.code, link: body.link });
  return json({ completes_at: r.completes_at }, 200, { "set-cookie": recoverCookie(r.cookie, deps) });
}, { auth: "none" });
on("POST", "/recover/email/complete", async ({ deps, req }) => {
  const token = await email.recoverComplete(ed(deps), cookieVal(req, email.RECOVER_COOKIE));
  return json({ recovery: true, next: "add a new passkey now" }, 200, { "set-cookie": auth.sessionCookie(token, secure(deps)) });
}, { auth: "none" });
on("POST", "/recover/cancel", async ({ deps, body }) => email.cancelRecoveryByLink(ed(deps), String(body.token || "")), { auth: "none" });
on("POST", "/recovery/cancel", async ({ deps }) => ({ cancelled: await email.cancelOpenRecoveries(ed(deps), "owner") }));
on("GET", "/security", async ({ deps }) => {
  const [e, codes, open] = await Promise.all([email.ownerEmail(deps.db), deps.db.first<{ n: number }>("SELECT COUNT(*) AS n FROM recovery_codes WHERE used_at IS NULL"), email.recoveryOpen(deps.db)]);
  return { owner_email: e, backup_codes_left: codes?.n ?? 0, recovery_open: open };
});
on("POST", "/owner-email/start", async ({ deps, body }) => email.ownerEmailStart(ed(deps), { email: body.email }), { stepup: true });
on("POST", "/owner-email/verify", async ({ deps, body }) => email.ownerEmailVerify(ed(deps), { id: String(body.id || ""), code: String(body.code || "") }), { stepup: true });
on("POST", "/backup-codes", async ({ deps }) => ({ codes: await auth.newBackupCodes(deps.db, deps.clock) }), { stepup: true });
on("POST", "/logout", async ({ deps, s }) => { if (s) await auth.signOut(deps.db, s); return json({ signed_out: true }, 200, { "set-cookie": auth.clearCookie() }); }, { auth: "recovery-ok" });
on("POST", "/stepup/start", async ({ deps }) => auth.assertionStart(deps.db, rp(deps), "stepup", deps.clock));
on("POST", "/stepup/finish", async ({ deps, s, body }) => { await auth.stepupFinish(deps.db, rp(deps), s!, body, deps.clock); return { stepup: true }; });
on("GET", "/passkeys", async ({ deps }) => ({ passkeys: await auth.listPasskeys(deps.db) }));
on("POST", "/passkeys/start", async ({ deps }) => auth.passkeyStart(deps.db, rp(deps), deps.clock), { auth: "recovery-ok" });
on("POST", "/passkeys/finish", async ({ deps, s, body }) => {
  const r = await auth.passkeyFinish(deps.db, rp(deps), s!, body, deps.clock);
  return json({ added: r.added }, 200, r.session ? { "set-cookie": auth.sessionCookie(r.session, secure(deps)) } : {});
}, { auth: "recovery-ok" });
on("POST", "/passkeys/:id/remove", async ({ deps, params }) => { await auth.removePasskey(deps.db, decodeURIComponent(params[0])); return { removed: true }; }, { stepup: true });

// Accounts woken by email (the doorbell, D-24): a preset whose wake is email (Muse), or an "Other" account the owner said wakes by email.
const EMAIL_ACCOUNT = `a.status = 'active' AND (a.provider IN (${["''", ...Object.values(PRESETS).filter((p) => p.wake?.kind === "email").map((p) => `'${p.id.replace(/[^a-z0-9-]/g, "")}'`)].join(", ")}) OR (a.provider = 'other' AND a.wake_kind = 'email'))`;
// ---------- overview ----------
on("GET", "/overview", async ({ deps }) => {
  // One query for every count (the dashboard loads this on each page, so its cost is paid constantly).
  const t = deps.clock?.() ?? now();
  const r = (await deps.db.first<Record<string, number | string | null>>(
    `SELECT (SELECT COUNT(*) FROM oauth_pending WHERE expires_at > ?1) AS oauth_pending,
            (SELECT COUNT(*) FROM approvals WHERE status = 'pending' AND expires_at > ?1)
              + (SELECT COUNT(*) FROM owner_requests WHERE status = 'pending' AND expires_at > ?1) AS approvals,
            (SELECT COUNT(*) FROM quarantine WHERE resolved IS NULL) AS quarantine,
            (SELECT COUNT(*) FROM runs r WHERE r.begun_at IS NULL AND r.fired_at < ?2 AND r.fire_status LIKE '2%' AND NOT EXISTS (SELECT 1 FROM warning_acks k WHERE k.ref = 'run:' || r.id))
              + (SELECT COUNT(*) FROM audit a WHERE a.action IN ('run_begin', 'capped_call_outside_run') AND a.decision = 'warn'
                   AND NOT EXISTS (SELECT 1 FROM warning_acks k WHERE k.ref = 'audit:' || a.id)) AS warnings,
            (SELECT COUNT(*) FROM audit a WHERE a.action = 'owner_alert' AND a.at > ?3 AND NOT EXISTS (SELECT 1 FROM warning_acks k WHERE k.ref = 'audit:' || a.id)) AS alerts,
            (SELECT COUNT(*) FROM tasks WHERE status IN ('open', 'claimed')) AS tasks_open,
            (SELECT value FROM switches WHERE key = 'tasks.paused') AS paused,
            (SELECT COUNT(*) FROM accounts WHERE status = 'active') AS accounts,
            (SELECT MIN(completes_at) FROM recovery_requests WHERE status = 'open') AS recovery_completes_at,
            (SELECT COUNT(*) FROM switches WHERE key = 'setting:owner_email') AS has_owner_email,
            EXISTS (SELECT 1 FROM recovery_codes WHERE used_at IS NULL) AS has_backup_codes,
            (SELECT COUNT(*) FROM grants WHERE revoked_at IS NULL) AS connected,
            (SELECT COUNT(*) FROM wakes) AS wakes,
            EXISTS (SELECT 1 FROM messages WHERE author NOT IN ('owner', 'system') AND author NOT LIKE 'mail:%') AS agent_posted,
            (SELECT COUNT(*) FROM switches WHERE key = 'setting:mail_domain') AS has_mail,
            (SELECT COUNT(*) FROM switches WHERE key = 'legacy_id_note') AS legacy_note,
            (SELECT COUNT(*) FROM accounts a WHERE ${EMAIL_ACCOUNT}) AS email_accounts,
            (SELECT COUNT(*) FROM accounts a WHERE ${EMAIL_ACCOUNT} AND EXISTS (SELECT 1 FROM switches s WHERE s.key = 'standing_sent:' || a.id)) AS email_told`,
    t, t - CHECKIN_GRACE_MS, t - 7 * 86400_000))!;
  return { oauth_pending: r.oauth_pending, approvals: r.approvals, quarantine: r.quarantine, warnings: r.warnings, alerts: r.alerts, tasks_open: r.tasks_open, tasks_paused: !!r.paused, accounts: r.accounts,
    recovery_completes_at: r.recovery_completes_at ?? null, owner_email_set: !!r.has_owner_email,
    // D-25: set by migration 14 where agents already existed; the dashboard says outside copies use the old ids and still work, until dismissed
    legacy_id_note: !!r.legacy_note,
    // the Home setup checklist (SETUP-REDESIGN.md B6), from the same query
    setup: { recovery_email: !!r.has_owner_email, backup_codes: !!r.has_backup_codes, account: Number(r.accounts) > 0, connected: Number(r.connected) > 0, first_thread: !!r.agent_posted, wakes: Number(r.wakes) > 0, mail: !!r.has_mail,
      // tell <app> how to handle Switchboard notifications: null when no account is woken by email (the step does not apply)
      notify: Number(r.email_accounts) > 0 ? Number(r.email_told) >= Number(r.email_accounts) : null } };
});

// ---------- accounts, connectors, wakes ----------
on("GET", "/accounts", async ({ deps }) => {
  const mailDomain = (await getSettings(deps.db)).mail_domain, fill = (xs: string[]) => xs.map((x) => fillRelay(x, mailDomain));
  const [accounts, agents, grants, wakes] = (await deps.db.batch([
    { sql: "SELECT * FROM accounts ORDER BY created_at" },
    { sql: "SELECT id, canonical_id, name, account_id, status, capabilities, display_name, role FROM agents ORDER BY canonical_id" },
    { sql: "SELECT gid, account_id, cap, client_name, legacy, created_at, last_used_at FROM grants WHERE revoked_at IS NULL ORDER BY created_at" },
    { sql: "SELECT id, agent_id, kind, cap, target FROM wakes ORDER BY agent_id" },
  ])) as any[][];
  const names = new Names(accounts, agents);
  const sentIds = new Set((await deps.db.all<{ key: string }>("SELECT key FROM switches WHERE key LIKE 'standing_sent:%'")).map((r) => r.key.slice(14)));
  return {
    base_url: `${deps.publicUrl}/api/mcp`,
    accounts: accounts.map((a) => { const p = accountPreset(a), dn = accountDisplayName(a), def = defaultAccountName(a); return { ...a, display_name: dn, default_display_name: def, display_name_custom: dn !== def, trust_name: LEVEL_NAMES[a.trust as Level], connector_url: `${deps.publicUrl}/api/mcp/${a.id}`,
      app: p?.name ?? a.provider, standing_instruction: p?.wake?.kind === "email" ? { applies: true, where: p.instructions_where ?? null, sent: sentIds.has(a.id) } : { applies: false }, connector_steps: p?.connector.add_steps ?? [], wake_steps: fill(p?.wake?.add_steps ?? []), wake_kind_effective: p?.wake?.kind ?? null, can_add_agent: !!p?.wake && a.status === "active", cappable_effective: p?.cappable === "per_task_connector" }; }),
    agents: agents.map(({ canonical_id, ...a }) => ({ ...a, id: canonical_id, display_name: names.agentName(a.id), default_display_name: names.defaultAgent(a.id), display_name_custom: !!a.display_name?.trim() && a.display_name.trim() !== names.defaultAgent(a.id),
      account_name: names.account(a.account_id), capabilities: JSON.parse(a.capabilities || "[]") })),
    grants: grants.map((g) => ({ ...g, account_name: names.account(g.account_id) })),
    wakes: wakes.map((w) => ({ ...w, agent_id: names.pub(w.agent_id), agent_name: names.agentName(w.agent_id), target: w.kind === "http_fire" ? w.target.replace(/routines\/[^/]+/, "routines/…") : w.target })),
    presets: Object.values(PRESETS).map((p) => ({ id: p.id, name: p.name, status: p.status, instructions_where: p.instructions_where ?? null, connector_steps: p.connector.add_steps, wake: p.wake ? { kind: p.wake.kind, steps: fill(p.wake.add_steps) } : null,
      cappable: p.cappable, max_trust: p.max_trust ?? 3, stamp_max: p.stamp_max ?? 3, cost: p.cost ?? "metered", quirks: p.quirks, writes: p.connector.writes })),
  };
});
// No default trust (SETUP-REDESIGN.md B2): the owner always picks a level.
on("POST", "/accounts", async ({ deps, body }) => {
  if (body.trust === undefined || body.trust === null || body.trust === "") throw new UserError("choose a trust level: limited, trusted or core");
  return createAccount(deps.db, { provider: body.provider, label: body.label, trust: lvl(body.trust),
    other: body.provider === "other" ? { name: body.name, connect: body.connect, wake: body.wake, cappable: !!body.cappable } : undefined });
}, { stepup: true });
on("POST", "/accounts/:id/trust", async ({ deps, params, body }) => { await setTrust(deps.db, params[0], lvl(body.trust)); return { trust: LEVEL_NAMES[lvl(body.trust)] }; }, { stepup: true });
on("POST", "/accounts/:id/status", async ({ deps, params, body }) => {
  if (!["active", "paused", "revoked"].includes(body.status)) throw new UserError("status: active, paused or revoked");
  if (!(await getAccount(deps.db, params[0]))) throw new UserError("no such account", "not_found");
  await deps.db.batch([{ sql: "UPDATE accounts SET status = ? WHERE id = ?", params: [body.status, params[0]] },
    auditStmt({ actor: "owner", account_id: params[0], action: "registry.config", decision: "allow", detail: { status: body.status } })]);
  return { status: body.status };
}, { stepup: true });
on("POST", "/accounts/:id/limits", async ({ deps, params, body }) => setAccountLimits(deps.db, params[0], {
  maxTrust: body.max_trust !== undefined ? lvl(body.max_trust) : undefined, stampMax: body.stamp_max !== undefined ? lvl(body.stamp_max) : undefined, cost: body.cost }), { stepup: true });
on("POST", "/accounts/:id/mailbox", async ({ deps, params, body }) => { await setAccountMailbox(deps.db, params[0], body.address); return { mailbox: body.address }; }, { stepup: true });
// Display names: for people only, owner-editable, no step-up (a name changes no permission). An empty name resets to the default. Ids never change.
on("POST", "/accounts/:id/display-name", async ({ deps, params, body }) => setAccountDisplayName(deps.db, decodeURIComponent(params[0]), body.name, deps.clock));
on("POST", "/agents/:id/display-name", async ({ deps, params, body }) => setAgentDisplayName(deps.db, decodeURIComponent(params[0]), body.name, deps.clock));
// The owner says they sent an email-woken app its standing instruction (the Home checklist's "tell <app> how to handle Switchboard notifications").
// D-25: the owner has read the note that outside copies (standing instructions already sent, Claude's routine prompt, saved addresses) use the old ids.
on("POST", "/notices/legacy-ids/dismiss", async ({ deps }) => { await deps.db.run("DELETE FROM switches WHERE key = 'legacy_id_note'"); return { dismissed: true }; });
on("POST", "/accounts/:id/standing-sent", async ({ deps, params, body }) => {
  const id = decodeURIComponent(params[0]);
  if (!(await getAccount(deps.db, id))) throw new UserError("no such account", "not_found");
  const sent = body.sent !== false, t = deps.clock?.() ?? now();
  await deps.db.run(sent ? "INSERT INTO switches (key, value, at) VALUES (?, '1', ?) ON CONFLICT(key) DO UPDATE SET value = '1', at = excluded.at" : "DELETE FROM switches WHERE key = ?", ...(sent ? [`standing_sent:${id}`, t] : [`standing_sent:${id}`]));
  return { id, sent };
});
// D-26: extra agents are the owner's call (an id is permanent). Creating or retiring one needs a fresh passkey check; a role changes no
// permission (the owner pastes it into the app), so the signed-in session is enough, as for display names.
on("POST", "/accounts/:id/agents", async ({ deps, params, body }) => {
  const a = await createAgent(deps.db, { accountId: decodeURIComponent(params[0]), name: body.name, displayName: body.display_name, role: body.role });
  return { id: publicAgentId(a), role: a.role ?? null };
}, { stepup: true });
on("POST", "/agents/:id/role", async ({ deps, params, body }) => setAgentRole(deps.db, decodeURIComponent(params[0]), body.role));
on("POST", "/agents/:id/retire", async ({ deps, params }) => retireAgent(deps.db, decodeURIComponent(params[0]), deps.clock), { stepup: true });
on("GET", "/accounts/:id/wake-prompt", async ({ deps, params, req }) => {
  const acct = await getAccount(deps.db, decodeURIComponent(params[0]));
  if (!acct) throw new UserError("no such account", "not_found");
  const q = new URL(req.url).searchParams;
  // The prompt is for one agent of the account (?agent=, any form of its id); the account's main agent when none is named.
  const agent = q.get("agent") ? await getAgent(deps.db, q.get("agent")!) : await getMainAgent(deps.db, acct.id);
  if (!agent || agent.account_id !== acct.id || agent.status !== "active") throw new UserError("no such active agent in this account", "not_found");
  const p = accountPreset(acct);
  if (!p?.wake) return { prompt: null, why: `${p?.name ?? acct.provider} can't be woken: it checks in or pulls tasks itself.` };
  const capQ = q.get("cap"), cap = capQ ? lvl(/^\d$/.test(capQ) ? Number(capQ) : capQ) : null;
  if (cap && (cap >= acct.trust || p.cappable !== "per_task_connector")) throw new UserError("no capped wake at that level for this account");
  const domain = (await getSettings(deps.db)).mail_domain, relay = domain ? `relay@${domain}` : null, names = await loadNames(deps.db);
  // An app woken by email gets a standing instruction to send it once (the mail is only a doorbell, D-24); a webhook-woken one gets the task prompt.
  if (p.wake.kind === "email") {
    const app = names.account(acct.id) ?? p.name;
    const mine = await deps.db.all<{ id: string; canonical_id: string; name: string; role: string | null }>("SELECT id, canonical_id, name, role FROM agents WHERE account_id = ? AND status = 'active' ORDER BY canonical_id", acct.id);
    return { kind: "standing_instruction", prompt: standingInstruction({ appName: app, connector: connectorName(acct.label, null), relay, role: mine.find((g) => g.name === "main")?.role ?? null,
      agents: mine.filter((g) => g.name !== "main").map((g) => ({ name: names.agentName(g.id) ?? g.canonical_id, id: g.canonical_id, role: g.role })) }), where: p.instructions_where ?? null,
      connector_name: connectorName(acct.label, null), title: `Standing instruction for ${app}: send this to ${app} once`, sent: !!(await getSwitch(deps.db, `standing_sent:${acct.id}`)) };
  }
  return { kind: "wake_prompt", prompt: wakePrompt({ agentId: publicAgentId(agent), agentName: names.agentName(agent.id), label: acct.label, preset: p, cap, relay, role: agent.role, extra: agent.name !== "main" }), where: p.instructions_where ?? null,
    connector_name: connectorName(acct.label, cap), title: `Wake prompt for ${agent.name === "main" ? acct.label : publicAgentId(agent)} (${p.name})${cap ? `, capped at ${LEVEL_NAMES[cap]}` : ""}` };
});
on("POST", "/connect", async ({ deps, body }) => {
  const r = await openConnectIntent(deps.db, String(body.account), body.cap ? lvl(body.cap) : null);
  return { ...r, connector_url: `${deps.publicUrl}${r.connector_url_path}` };
});
on("POST", "/wakes", async ({ deps, body }) => ({ wake: await addWake(deps.db, masterOf(deps.env), { agentId: body.agent, cap: body.cap ? lvl(body.cap) : null, target: body.target, token: body.token }) }), { stepup: true });
on("POST", "/wakes/:id/delete", async ({ deps, params }) => deleteWake(deps.db, params[0]), { stepup: true });
on("POST", "/grants/:gid/revoke", async ({ deps, params }) => revokeGrant(deps.db, deps.env, params[0]), { stepup: true });
on("POST", "/aliases", async ({ deps, body }) => { await setIdentityAlias(deps.db, String(body.identity), String(body.account)); return { alias: body.identity, account: body.account }; }, { stepup: true });
on("POST", "/import/oauth-kv", async ({ deps, body }) => {
  // An imported OAUTH_KV was made under the old owner's user id (agent-infra used a fixed one): remember it as a setting.
  if (body.owner_id) await setSetting(deps.db, "owner_id", String(body.owner_id));
  return importOauthKv(deps.db, Array.isArray(body.entries) ? body.entries : []);
}, { stepup: true });

// ---------- OAuth consent (the ?authorize= screen) ----------
on("GET", "/oauth/pending", async ({ deps }) => { const names = await loadNames(deps.db); const r = await pendingApprovals(deps.db); return { ...r, pending: r.pending.map((p: any) => ({ ...p, account_name: names.account(p.account_id) })) }; });
on("POST", "/oauth/approve", async ({ deps, body }) => approveAuthorization(deps.db, deps.env, { fire: deps.fire }, String(body.pending)), { stepup: true });
on("POST", "/oauth/deny", async ({ deps, body }) => denyAuthorization(deps.db, String(body.pending)));

// ---------- owner requests relayed by agents (D-29) ----------
on("GET", "/workflow", async ({ deps, req }) => {
  const q = new URL(req.url).searchParams;
  const timestamp = q.get("before_at"), id = q.get("before_id");
  const before = timestamp === null ? null : Number(timestamp);
  if ((timestamp !== null || id !== null) && (!timestamp || !id || id.length > 128 || !Number.isSafeInteger(before))) {
    throw new UserError("provide a valid workflow cursor");
  }
  const limit = 8, t = deps.clock?.() ?? now();
  const [requests, decisions, names] = await Promise.all([
    deps.db.all<{ id: string; created_at: number; recipient_id: string; slug: string; title: string; seq: number }>(
      `SELECT c.id, c.created_at, c.recipient_id, t.slug, t.title, m.seq
       FROM communication_requests c JOIN threads t ON t.id = c.thread_id
       JOIN messages m ON m.mid = c.id AND m.thread_id = t.id
       WHERE c.outcome IS NULL AND t.archived_at IS NULL${before === null ? "" : " AND (c.created_at, c.id) < (?, ?)"}
       ORDER BY c.created_at DESC, c.id DESC LIMIT ?`,
      ...(before === null ? [limit + 1] : [before, id, limit + 1])),
    deps.db.all<{ id: string; requested_by: string; expires_at: number }>(
      `SELECT id, requested_by, expires_at FROM owner_requests WHERE status = 'pending' AND expires_at > ?
       ORDER BY expires_at, id LIMIT ?`, t, limit + 1),
    loadNames(deps.db),
  ]);
  const page = requests.slice(0, limit), last = page.at(-1);
  return {
    requests: page.map(({ slug, title, seq, recipient_id }) => ({
      thread: slug, title, seq, recipient: names.pub(recipient_id), recipient_name: names.of(recipient_id),
    })),
    next_before: requests.length > limit && last ? { at: last.created_at, id: last.id } : null,
    decisions: decisions.slice(0, limit).map(({ id, requested_by, expires_at }) => ({
      id, requester: names.pub(requested_by), requester_name: names.of(requested_by), expires_at,
    })),
    more_decisions: decisions.length > limit,
  };
});
on("GET", "/owner-requests", async ({ deps }) => ({ requests: await listOwnerRequests(deps.db, deps.clock) }));
on("GET", "/owner-requests/:id", async ({ deps, params }) => getOwnerRequest(deps.db, params[0], deps.clock));
// No step-up window here: confirming takes its own passkey assertion, made for exactly this card.
on("POST", "/owner-requests/:id/confirm/start", async ({ deps, params }) => confirmStart(deps.db, rp(deps), params[0], deps.clock));
on("POST", "/owner-requests/:id/confirm/finish", async ({ deps, params, body }) => (deps.mail?.configure?.(await getSettings(deps.db)),
  confirmFinish({ db: deps.db, master: masterOf(deps.env), fire: deps.fire, clock: deps.clock, mail: deps.mail }, rp(deps), params[0], body)));
on("POST", "/owner-requests/:id/deny", async ({ deps, params }) => denyOwnerRequest(deps.db, params[0], deps.clock));

// ---------- approvals, quarantine, warnings, activity ----------
on("GET", "/approvals", async ({ deps }) => { const names = await loadNames(deps.db);
  return { approvals: (await listApprovals(deps.db, deps.clock)).map((a: any) => ({ ...a, action: JSON.parse(a.action), requested_by_name: names.of(a.requested_by), account_name: names.account(a.account_id) })) }; });
on("POST", "/approvals/:id", async ({ deps, params, body }) => decideApproval(deps.db, params[0], body.approve === true, deps.clock), { stepup: true });
on("GET", "/quarantine", async ({ deps }) => ({ items: await deps.db.all("SELECT * FROM quarantine WHERE resolved IS NULL ORDER BY created_at DESC LIMIT 100") }));
on("POST", "/quarantine/:id", async ({ deps, params, body }) => {
  // Releasing never replays the mail into the system: the owner reads it here and acts. Registering the sender is a separate step.
  if (!["dismissed", "read"].includes(body.resolve)) throw new UserError("resolve: dismissed or read");
  const r = await deps.db.run("UPDATE quarantine SET resolved = ?, resolved_at = ? WHERE id = ? AND resolved IS NULL", body.resolve, deps.clock?.() ?? now(), params[0]);
  if (!r.changes) throw new UserError("no such open item", "not_found");
  return { resolved: body.resolve };
});
on("GET", "/warnings", async ({ deps, req }) => {
  // Acknowledged items are left out unless ?all=1 (their `acknowledged` flag is then true). Every item has an `id` to acknowledge.
  const all = new URL(req.url).searchParams.get("all") === "1";
  const names = await loadNames(deps.db);
  const runs = (await runWarnings(deps.db, deps.clock, { all })).map((x: any) => ({ ...x, agent_name: names.of(x.agent), account_name: names.account(x.account) })), alerts = await ownerAlerts(deps.db, { all });
  return { runs, alerts, unacknowledged: runs.filter((x) => !x.acknowledged).length + alerts.filter((x: any) => !x.acknowledged).length };
});
// Marks one warning ({ id: "audit:12" | "run:<run id>" }) or every current one ({ all: true }) as seen. No step-up: it hides nothing from the
// audit log, it only drops the item from the Home count and the nav badge.
on("POST", "/warnings/ack", async ({ deps, body }) => acknowledgeWarnings(deps.db, { id: body.id, all: body.all === true }, deps.clock));

on("GET", "/audit", async ({ deps, req }) => {
  const u = new URL(req.url), before = Number(u.searchParams.get("before")) || Number.MAX_SAFE_INTEGER, limit = Math.min(Number(u.searchParams.get("limit")) || 50, 200);
  const rows = await deps.db.all<any>("SELECT * FROM audit WHERE id < ? ORDER BY id DESC LIMIT ?", before, limit);
  const names = await loadNames(deps.db);
  return { rows: rows.map((r) => ({ ...r, actor: names.pub(r.actor), actor_name: names.of(r.actor), account_name: names.account(r.account_id), detail: r.detail ? names.pubDeep(JSON.parse(r.detail)) : null })), next: rows.length === limit ? rows[rows.length - 1].id : null };
});

// ---------- threads (the owner reads everything and posts at Core) ----------
on("GET", "/threads", async ({ deps, req }) => {
  const q = new URL(req.url).searchParams;
  const rows = await listThreads(deps.db, 3, { query: q.get("q") ?? undefined, limit: 100, includeArchived: q.get("archived") === "1" });
  const names = await loadNames(deps.db);
  return { threads: rows.map((t) => ({ ...t, created_by: names.pub(t.created_by), created_by_name: names.of(t.created_by), archived: !!t.archived_at })) };
});
on("GET", "/threads/:slug", async ({ deps, params, req }) => {
  const th = await getThread(deps.db, 3, decodeURIComponent(params[0]));
  if (!th) throw new UserError("no such thread", "not_found");
  const q = new URL(req.url).searchParams;
  const after = q.get("after"), before = q.get("before"), exact = q.get("seq");
  const newestFirst = q.get("order") === "newest";
  if ((before !== null && (!newestFirst || !Number.isSafeInteger(Number(before)) || Number(before) < 1))
    || (newestFirst && after !== null)
    || (exact !== null && (after !== null || newestFirst || !Number.isSafeInteger(Number(exact)) || Number(exact) < 1))) {
    throw new UserError("choose a message number or a single pagination direction");
  }
  const r = exact === null
    ? await readThread(deps.db, th, newestFirst ? { newestFirst, beforeSeq: before === null ? undefined : Number(before) } : { afterSeq: after ? Number(after) : 0 })
    : { thread: { slug: th.slug, title: th.title, short_id: th.short_id, last_seq: th.last_seq, min_trust: th.min_trust, archived: !!th.archived_at },
        summary: null, messages: [(await readThreadMessage(deps.db, th, Number(exact))).message], more: null };
  const names = await loadNames(deps.db);
  return { ...r, thread: { ...r.thread, created_by: names.pub(th.created_by), created_by_name: names.of(th.created_by) }, summary: r.summary && { ...r.summary, author_name: names.of(r.summary.author) },
    messages: r.messages.map((m) => ({ ...m, author_name: names.of(m.author) })) };
});
on("GET", "/threads/:slug/requests", async ({ deps, params, req }) => {
  const thread = await getThread(deps.db, 3, decodeURIComponent(params[0]));
  if (!thread) throw new UserError("no such thread", "not_found");
  const cursor = new URL(req.url).searchParams.get("before");
  const before = cursor === null ? null : Number(cursor);
  if (before !== null && (!Number.isSafeInteger(before) || before < 1)) throw new UserError("before needs a positive message number");
  const limit = 15;
  const rows = await deps.db.all<{
    sender_id: string; recipient_id: string; outcome: "replied" | "refused" | null; request_seq: number; reply_seq: number | null;
  }>(`SELECT c.sender_id, c.recipient_id, c.outcome, q.seq AS request_seq, r.seq AS reply_seq
    FROM messages q JOIN communication_requests c ON c.id = q.mid AND c.thread_id = q.thread_id
    LEFT JOIN messages r ON r.mid = c.reply_mid AND r.thread_id = c.thread_id
    WHERE q.thread_id = ?${before === null ? "" : " AND q.seq < ?"} ORDER BY q.seq DESC LIMIT ?`,
    ...before === null ? [thread.id, limit + 1] : [thread.id, before, limit + 1]);
  const names = await loadNames(deps.db);
  const page = rows.slice(0, limit);
  return {
    requests: page.map((r) => ({
      sender: names.pub(r.sender_id), sender_name: names.of(r.sender_id),
      recipient: names.pub(r.recipient_id), recipient_name: names.of(r.recipient_id),
      state: r.outcome ?? "pending", request_seq: r.request_seq, reply_seq: r.reply_seq,
    })),
    next_before: rows.length > limit ? page.at(-1)!.request_seq : null,
  };
});
on("GET", "/threads/:slug/search", async ({ deps, params, req }) => {
  const q = new URL(req.url).searchParams;
  const at = q.get("before_at"), mid = q.get("before_mid");
  if ((at !== null || mid !== null) && (!at || !mid)) throw new UserError("provide both search cursor fields");
  const thread = await getThread(deps.db, 3, decodeURIComponent(params[0]));
  if (!thread || thread.archived_at) throw new UserError("no such active thread", "not_found");
  const { matches, coverage } = await searchThreadMessages(deps.db, 3, {
    thread: thread.slug,
    query: q.get("q") ?? "",
    before: at === null ? undefined : { created_at: Number(at), mid },
  });
  return { matches, coverage: { next_before: coverage.next_before, body_characters: coverage.body_characters } };
});
on("POST", "/threads/:slug/unarchive", async ({ deps, params }) => unarchiveThread(deps.db, decodeURIComponent(params[0]), deps.clock), { stepup: true });
on("POST", "/threads/:slug/archive", async ({ deps, params }) => archiveThread(deps.db, decodeURIComponent(params[0]), deps.clock), { stepup: true });
on("POST", "/threads/:slug/post", async ({ deps, params, body }) => {
  const th = await getThread(deps.db, 3, decodeURIComponent(params[0]));
  if (!th) throw new UserError("no such thread", "not_found");
  const m = await postMessage(deps.db, th, { author: "owner", provenance: 3, body: String(body.text ?? "") }, deps.clock);
  return { seq: m.seq };
});

// ---------- graph (the UI draws it; it needs no core code) ----------
on("GET", "/graph", async ({ deps, req }) => {
  const at = Number(new URL(req.url).searchParams.get("at")), t = deps.clock?.() ?? now();
  return graphAt(deps.db, Number.isFinite(at) && at > 0 ? Math.min(at, t) : t);
});
on("GET", "/graph/history", async ({ deps, req }) => {
  const q = new URL(req.url).searchParams;
  const h: any = await graphHistory(deps.db, { before: q.get("before"), limit: Number(q.get("limit")) || 100 }), names = await loadNames(deps.db);
  return { ...h, events: h.events.map((e: any) => ({ ...e, author_name: names.of(e.author) })) };
});

// The owner reads any note in full (the Graph panel): state and every entry, paginated, optionally as of a time.
on("GET", "/notes/:path", async ({ deps, req, params }) => {   // the path is one URL-encoded segment ("areas%2Fcactus")
  const u = new URL(req.url), path = decodeURIComponent(params[0]);
  const at = Number(u.searchParams.get("at"));
  const n: any = await ownerReadNote(deps.db, path, { at: Number.isFinite(at) && at > 0 ? at : undefined, before: u.searchParams.get("before"),
    limit: Number(u.searchParams.get("limit")) || undefined, clock: deps.clock }), names = await loadNames(deps.db);
  return { ...n, state_by_name: names.of(n.state_by), created_by_name: names.of(n.created_by), entries: (n.entries ?? []).map((e: any) => ({ ...e, author_name: names.of(e.author) })) };
});

// ---------- nightly export (D-14): "always leave with your data" ----------
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/, EXPORT_FILE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
on("GET", "/export", async ({ deps }) => {
  if (!deps.docs) return { enabled: false, reason: "no R2 bucket is bound as DOCS, so there is nowhere to write the export" };
  return { enabled: true, state: await readExportState(deps.db), days: await listExports(deps.docs) };
});
on("GET", "/export/:day", async ({ deps, params }) => {
  if (!deps.docs || !DAY_RE.test(params[0])) throw new UserError("no such export", "not_found");
  const files = await listExportFiles(deps.docs, params[0]);
  if (!files.length) throw new UserError("no such export", "not_found");
  return { day: params[0], files };
});
on("GET", "/export/:day/:file", async ({ deps, params }) => {
  if (!deps.docs || !DAY_RE.test(params[0]) || !EXPORT_FILE_RE.test(params[1])) throw new UserError("no such export file", "not_found");
  const o = await deps.docs.get(`export/${params[0]}/${params[1]}`);
  if (!o) throw new UserError("no such export file", "not_found");
  await deps.db.batch([auditStmt({ actor: "owner", action: "export_download", decision: "allow", detail: { day: params[0], file: params[1] } }, deps.clock?.() ?? now())]);
  return new Response((o as any).body, { headers: { "content-type": params[1].endsWith(".json") ? "application/json" : "application/x-ndjson", "content-disposition": `attachment; filename="${params[0]}-${params[1]}"`, "cache-control": "no-store" } });
}, { stepup: true });
on("POST", "/export/run", async ({ deps }) => {
  if (!deps.docs) throw new UserError("no R2 bucket is bound as DOCS, so there is nowhere to write the export");
  return requestExport(deps.db, deps.clock?.() ?? now());
}, { stepup: true });

// ---------- mail ----------
on("GET", "/mail", async ({ deps }) => { const st = await getSettings(deps.db); deps.mail?.configure?.(st); return {
  domain: st.mail_domain, sender_domain: (await deps.db.first<{ value: string }>("SELECT value FROM switches WHERE key = 'setting:sender_domain'"))?.value ?? null,
  outside_mail: st.outside_mail, outside_adapter: deps.mail?.outside ?? null, resend_key_set: !!deps.env.RESEND_API_KEY,
  owner_addresses: await deps.db.all("SELECT addr, verified_at FROM mail_addresses WHERE kind = 'owner' ORDER BY created_at"),
  outbox: await deps.db.all("SELECT to_addr, subject, adapter, status, created_at FROM outbox ORDER BY created_at DESC LIMIT 30"),
}; });
on("POST", "/settings/mail", async ({ deps, body }) => {
  if ("domain" in body) await setSetting(deps.db, "mail_domain", body.domain ? String(body.domain) : null);
  if ("outside_mail" in body) await setSetting(deps.db, "outside_mail", String(body.outside_mail || "auto"));
  return getSettings(deps.db);
}, { stepup: true });
on("POST", "/mail/owner-address", async ({ deps, body }) => { await addOwnerAddress(deps.db, String(body.address), body.verified !== false); return { added: body.address }; }, { stepup: true });

// ---------- tasks and their controls ----------
on("GET", "/tasks", async ({ deps, req }) => {
  await sweepTasks(deps.db, deps.clock);
  const st = new URL(req.url).searchParams.get("status");
  const rows = await deps.db.all<any>(`SELECT t.*, th.slug FROM tasks t JOIN threads th ON th.id = t.thread_id ${st ? "WHERE t.status = ?" : ""} ORDER BY t.created_at DESC LIMIT 100`, ...(st ? [st] : []));
  const names = await loadNames(deps.db);
  return { tasks: rows.map((k) => ({ id: k.id, title: k.title, status: k.status, thread: k.slug, from: names.pub(k.assigner), from_name: names.of(k.assigner), to: k.assignee_agent ? names.pub(k.assignee_agent) : `capability:${k.capability}`,
    to_name: k.assignee_agent ? names.of(k.assignee_agent) : `any agent with ${k.capability}`, claimed_by_name: names.of(k.claimed_by), cap: LEVEL_NAMES[k.cap as Level],
    relayed_by: k.relayed_by ? names.pub(k.relayed_by) : null, relayed_by_name: k.relayed_by ? names.of(k.relayed_by) : null,
    chain: names.pubDeep(JSON.parse(k.chain)), priority: k.priority, deadline: k.deadline, claimed_by: k.claimed_by ? names.pub(k.claimed_by) : null, worked_minutes: Math.round(k.worked_ms / 6000) / 10, tokens_used: k.tokens_used,
    fail_reason: k.fail_reason, result_seq: k.result_seq, finished_at: k.finished_at, created_at: k.created_at })) };
});
on("POST", "/tasks", async ({ deps, body }) => (deps.mail?.configure?.(await getSettings(deps.db)), createTask({ db: deps.db, clock: deps.clock, mail: deps.mail, master: masterOf(deps.env), fire: deps.fire }, { kind: "owner" },
  { assignee: body.assignee || null, capability: body.capability || null, title: body.title, text: body.text, deadline: body.deadline ? Date.parse(body.deadline) : null,
    priority: body.priority, preferFree: !!body.prefer_free, budgetMinutes: body.budget_minutes, budgetTokens: body.budget_tokens })));
// "Mark done": the owner closes a task whose answer is already in its thread (the assignee never claimed or completed it). Not a cancel; no step-up, like Cancel.
on("POST", "/tasks/:id/done", async ({ deps, params }) => markTaskDone({ db: deps.db, clock: deps.clock }, params[0]));
on("POST", "/tasks/:id/cancel", async ({ deps, params }) => cancelTask({ db: deps.db, clock: deps.clock }, "owner", params[0]));
on("GET", "/tasks/controls", async ({ deps }) => {
  const { db } = deps;
  const pauses = await db.all<any>("SELECT key, value, at FROM switches WHERE key LIKE 'pause:%' ORDER BY at DESC");
  const allow = await db.all<any>("SELECT subject, pattern FROM task_allow ORDER BY subject, pattern");
  const byS: Record<string, string[]> = {};
  const names = await loadNames(deps.db);
  // Allow-lists are per account (D-26): a row with an agent as subject grants nothing and is not shown.
  for (const a of allow) if (names.account(a.subject) !== null) (byS[a.subject] ??= []).push(names.pub(a.pattern));   // targets are stored by key, shown by public id
  const quotas = await db.all<any>("SELECT * FROM agent_quotas ORDER BY agent_id"), agentIds = (await db.all<any>("SELECT id, capabilities FROM agents ORDER BY id"));
  return {
    names: Object.fromEntries([...new Set([...Object.keys(byS), ...pauses.map((p) => p.key.slice(6)), ...agentIds.map((a) => a.id), ...quotas.map((q) => q.agent_id)])].map((id) => [names.pub(id), names.of(id)])),
    paused: !!(await getSwitch(db, "tasks.paused")),
    assigner_pauses: pauses.map((p) => ({ assigner: names.pub(p.key.slice(6)), assigner_name: names.of(p.key.slice(6)), reason: p.value, at: p.at })),
    allow_lists: byS,
    capabilities: Object.fromEntries(agentIds.map((a) => [names.pub(a.id), JSON.parse(a.capabilities || "[]")])),
    quotas: quotas.map((q) => ({ ...q, agent_id: names.pub(q.agent_id), agent_name: names.of(q.agent_id) })),
  };
});
// Pausing is always one click; resuming needs a step-up, because it lets work start again.
on("POST", "/tasks/pause", async ({ deps, body, s }) => {
  if (body.paused === false && !s?.stepupFresh) throw new UserError("confirm with your passkey to resume tasks", "needs_stepup");
  await setTasksPaused(deps.db, body.paused !== false, deps.clock); return { paused: body.paused !== false };
});
on("POST", "/tasks/assigner-pause", async ({ deps, body, s }) => {
  const paused = body.paused !== false;
  if (!paused && !s?.stepupFresh) throw new UserError("confirm with your passkey to lift a pause", "needs_stepup");
  await setAssignerPaused(deps.db, String(body.assigner), paused ? String(body.reason || "paused by the owner") : null, deps.clock);
  await deps.db.batch([auditStmt({ actor: "owner", action: "registry.config", decision: "allow", detail: { assigner_pause: body.assigner, paused } })]);
  return { assigner: body.assigner, paused };
});
on("POST", "/tasks/allow", async ({ deps, body }) => { await setAllowList(deps.db, String(body.subject), Array.isArray(body.patterns) ? body.patterns.map(String) : [], deps.clock); return { subject: body.subject, patterns: body.patterns }; }, { stepup: true });
on("POST", "/tasks/capabilities", async ({ deps, body }) => { await setCapabilities(deps.db, String(body.agent), Array.isArray(body.capabilities) ? body.capabilities.map(String) : []); return { agent: body.agent, capabilities: body.capabilities }; }, { stepup: true });
on("POST", "/tasks/quota", async ({ deps, body }) => {
  const num = (v: unknown) => (v === null || v === undefined || v === "" ? null : Math.max(0, Number(v)));
  await setQuota(deps.db, String(body.agent), { tasksPerHour: num(body.tasks_per_hour), hoursPerDay: num(body.hours_per_day) });
  return { agent: body.agent };
}, { stepup: true });

// ---------- docs store: the owner sees and manages everything; agents only through the MCP tools ----------
const OWNER_DOC = { id: "owner", effective: 3 as Level, provenance: 3 as Level, canPrivate: true };
on("GET", "/docs", async ({ deps }) => ({ enabled: !!deps.docs, ...(await listDocs({ db: deps.db, bucket: deps.docs, clock: deps.clock }, OWNER_DOC, { limit: 200 })), max_bytes: DOC_MAX_BYTES }));
on("POST", "/docs", async ({ deps, req }) => {
  const q = new URL(req.url).searchParams, len = Number(req.headers.get("content-length") || 0);
  if (len > DOC_MAX_BYTES) throw new UserError("that file is too large (limit 5 MB)");
  const bytes = new Uint8Array(await req.arrayBuffer());
  const level = q.get("level") === "private" ? 3 : q.get("level") === "trusted" ? 2 : 1;
  const r = await storeDoc({ db: deps.db, bucket: deps.docs, clock: deps.clock }, OWNER_DOC, { name: q.get("name") || "", bytes, minRead: level as Level, title: q.get("title") || undefined, slug: q.get("slug") || undefined });
  await deps.db.batch([auditStmt({ actor: "owner", action: "docs.upload", decision: "allow", detail: { slug: (r as any).slug, level, bytes: bytes.length } }, (deps.clock ?? now)())]);
  return r;
}, { raw: true });
on("POST", "/docs/:slug/level", async ({ deps, params, body }) => setDocLevel({ db: deps.db, bucket: deps.docs, clock: deps.clock }, params[0], lvl(body.level)), { stepup: true });
on("POST", "/docs/:slug/delete", async ({ deps, params }) => deleteDoc({ db: deps.db, bucket: deps.docs, clock: deps.clock }, params[0]), { stepup: true });

registerIdeaRoutes(on);

// ---------- updates (D-01): the public releases API, no token ----------
on("GET", "/update", async ({ deps }) => {
  const repo = deps.env.UPSTREAM_REPO;
  if (!repo) return { current: deps.version, latest: null, note: "UPSTREAM_REPO is not set" };
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, { headers: { "user-agent": "switchboard", accept: "application/vnd.github+json" } });
    const j: any = await r.json();
    return { current: deps.version, latest: j.tag_name ?? null, url: j.html_url ?? null, update_available: !!j.tag_name && j.tag_name.replace(/^v/, "") !== deps.version };
  } catch { return { current: deps.version, latest: null, note: "couldn't reach GitHub" }; }
});

/** For tests: every route (method, path pattern), so a test can call each GET route and scan what it returns. */
export const ownerRouteList = () => routes.map((r) => ({ m: r.m, re: r.re }));

export async function handleOwner(deps: OwnerDeps, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const route = routes.find((r) => r.m === req.method && r.re.test(url.pathname));
  if (!route) return json({ error: "not_found" }, 404);
  const params = route.re.exec(url.pathname)!.slice(1);
  const ip = req.headers.get("cf-connecting-ip") || "unknown";
  try {
    // CSRF: changes must come from our own page (custom header + same origin). SameSite=Strict covers the cookie too.
    if (req.method !== "GET") {
      const origin = req.headers.get("origin");
      if (req.headers.get("x-switchboard") !== "owner" || origin !== new URL(deps.publicUrl).origin) return json({ error: "forbidden", error_description: "bad origin" }, 403);
    }
    const s = await auth.sessionFrom(deps.db, req, deps.clock);
    if (route.auth === "session" && (!s || s.kind !== "full")) return json({ error: "unauthorized", error_description: "sign in with your passkey" }, 401);
    if (route.auth === "recovery-ok" && !s) return json({ error: "unauthorized" }, 401);
    if (route.stepup && !s?.stepupFresh) return json({ error: "needs_stepup", error_description: "confirm with your passkey" }, 401);
    let body: any = {};
    if (req.method !== "GET" && !route.raw) { try { body = await req.json(); } catch { body = {}; } }
    const out = await route.h({ req, body: body ?? {}, params, s, deps, ip });
    return out instanceof Response ? out : json(out);
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.code, error_description: e.message }, STATUS[e.code] ?? 400);
    throw e;
  }
}

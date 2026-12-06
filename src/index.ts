// switchboard Worker entry. Phase 1c: note provenance, taint, single-use approvals on top of 1a/1b.
// Owner sign-in (passkeys) and the dashboard arrive in phase 2, so owner routes are closed.
import { d1Sql, Sql } from "./storage/sql";
import { migrate } from "./storage/migrate";
import { isOAuthPath, oauthFetch } from "./oauth/provider";
import { AdapterName, MailDeps, OutMail, cloudflareAdapter, resendAdapter } from "./mail/outbound";
import { handleInbound, readRaw } from "./mail/inbound";
import { serveDownload } from "./core/docs";
import { runHousekeeping } from "./core/housekeeping";
import { handleOwner } from "./owner/api";
import { getSettings } from "./core/settings";
import { fillRelay } from "./mail/address";
import { dashboardResponse } from "./dashboard/page";
import { masterFrom } from "./core/secrets";
import { remindRecoveries } from "./owner/email";
import SETUP_GUIDE from "../docs/setup-guide.md";

export interface Env {
  DB: D1Database;
  PUBLIC_URL: string;          // e.g. https://switchboard.example.com, or "auto": pinned to the URL the owner claims the install on
  SETUP_SECRET?: string;       // optional secret. Installs from before the setup redesign have it: their encryption root, and the
                               // "setup code" that claims a workers.dev install without email. New installs use a generated root in D1.
  DOCS?: R2Bucket;             // R2 bucket for the docs store (files); without it the docs tools say so
  EMAIL?: SendEmail;           // Cloudflare send_email binding (owner mail; outside mail with Email Sending)
  RESEND_API_KEY?: string;     // optional SECRET: outside mail (Muse) through Resend
  OWNER_EMAIL?: string;        // SECRET typed in the Deploy form: the only address an email claim is ever sent to
  // Everything the owner decides (mail domain, outside-mail choice, OAuth owner id) is a D1 setting, edited on the
  // dashboard's Mail screen: Workers Builds replaces Worker variables with the repo's config on every push.
  AUTHSERV_ID?: string;        // optional: require this authserv-id in the topmost Authentication-Results header
  UPSTREAM_REPO?: string;      // owner/name of the upstream repo, for the "update available" check
}

export const VERSION = "0.5.0";

/**
 * The install's public URL: PUBLIC_URL when set; otherwise the URL the owner claimed the install on (pinned at claim,
 * so the OAuth resource never moves); before the claim, this request's origin. Cloudflare routes by hostname, so a
 * request only reaches this Worker through its own workers.dev or custom-domain host.
 */
const pinnedUrls = new WeakMap<object, string>();
export async function publicUrl(env: Env, db: Sql, req: Request): Promise<string> {
  if (env.PUBLIC_URL && env.PUBLIC_URL !== "auto") return env.PUBLIC_URL.replace(/\/$/, "");
  // Once claimed the URL never changes, so it is remembered per isolate (keyed by the D1 binding) instead of costing a
  // D1 round trip on every request. Before the claim nothing is cached.
  const key = env.DB as object | undefined, hit = key && pinnedUrls.get(key);
  if (hit) return hit;
  const pinned = await db.first<{ value: string }>("SELECT value FROM switches WHERE key = 'public_url'");
  if (pinned?.value && key) pinnedUrls.set(key, pinned.value);
  return pinned?.value ?? new URL(req.url).origin;
}

const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

export function mailDeps(env: Env): MailDeps {
  const cf = env.EMAIL ? cloudflareAdapter(env.EMAIL as any) : null;
  const resend = env.RESEND_API_KEY ? resendAdapter(env.RESEND_API_KEY) : null;   // a Worker secret: it survives deploys
  const deps: MailDeps = {
    domain: null, outside: null, canSend: !!cf,
    configure(s) { deps.domain = s.mail_domain; deps.outside = s.outside_mail === "cloudflare" && cf ? "cloudflare" : resend ? "resend" : null; },
    async send(adapter: AdapterName, m: OutMail) {
      const a = adapter === "resend" ? resend : cf;
      if (!a) throw new Error(`mail adapter '${adapter}' is not configured`);
      return a(m);
    },
  };
  return deps;
}

const fire = (u: string, i: RequestInit) => fetch(u, i);

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const db = d1Sql(env.DB);
    await migrate(db);
    const url = new URL(req.url);
    const base = await publicUrl(env, db, req);
    const master = masterFrom(env, db, env.DB);
    const e2 = { ...env, PUBLIC_URL: base, MASTER: master };
    if (isOAuthPath(url.pathname)) return oauthFetch(req, e2, ctx, { db, fire, mail: mailDeps(env), docs: env.DOCS ?? null });
    if (req.method === "GET" && url.pathname.startsWith("/dl/")) return serveDownload(env.DOCS, master, url.pathname.slice(4));
    if (url.pathname === "/api/health") return json({ ok: true, version: VERSION });
    // The setup guide (SETUP-REDESIGN.md B6): public, the same for every install of this release, no instance data.
    if (url.pathname === "/setup/v1.md") return new Response(fillRelay(SETUP_GUIDE, null), { headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "public, max-age=3600", "access-control-allow-origin": "*" } });
    if (url.pathname === "/setup/latest" || url.pathname === "/setup") return new Response(null, { status: 302, headers: { location: "/setup/v1.md" } });
    if (url.pathname.startsWith("/api/owner/")) return handleOwner({ db, env: e2, publicUrl: base, mail: mailDeps(env), fire, version: VERSION, docs: env.DOCS ?? null }, req);
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) return dashboardResponse();
    return json({ error: "not_found" }, 404);
  },
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext) {
    const db: Sql = d1Sql(env.DB);
    await migrate(db);
    const raw = await readRaw(message.raw);
    const mail = mailDeps(env); mail.configure!(await getSettings(db));
    await handleInbound({ db, mail, master: masterFrom(env, db, env.DB), fire, authservId: env.AUTHSERV_ID ?? null, docs: env.DOCS ?? null },
      { raw, to: message.to, envelopeFrom: message.from });
    // Quarantined and dropped mail is recorded, never bounced: a bounce would confirm the address to a spammer.
  },
  async scheduled(_c: ScheduledController, env: Env, ctx: ExecutionContext) {
    const db = d1Sql(env.DB);
    // One D1 round trip per run (core/housekeeping.ts), so a run stays far under Workers Free's 10 ms of CPU. The schema
    // check is skipped on the happy path: only a missing table (a first run before any request) falls back to migrating.
    // The recovery reminder needs the public URL for its text; it is pinned at claim, so no request is needed to know it.
    const remind = async (rows: any[]) => {
      const pinned = (await db.first<{ value: string }>("SELECT value FROM switches WHERE key = 'public_url'"))?.value;
      if (pinned) await remindRecoveries({ db, mail: mailDeps(env), publicUrl: env.PUBLIC_URL && env.PUBLIC_URL !== "auto" ? env.PUBLIC_URL : pinned }, rows);
    };
    ctx.waitUntil((async () => {
      try { await runHousekeeping(db, Date.now, { docs: env.DOCS ?? null, remind }); }
      catch (e) { if (!/no such (table|column)/i.test(String((e as Error)?.message ?? e))) throw e; await migrate(db); await runHousekeeping(db, Date.now, { docs: env.DOCS ?? null, remind }); }
    })());
  },
} satisfies ExportedHandler<Env>;

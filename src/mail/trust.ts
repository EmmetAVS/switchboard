// Inbound mail trust, carried over from agent-infra (757d0d7) and tightened: a pass counts only when it is tied to the
// visible From domain (DKIM d=, SPF smtp.mailfrom=, or DMARC header.from=), and ARC headers are ignored.
//
// Tightened in v2: only the TOPMOST Authentication-Results header is read. agent-infra read headers.get(), which joins
// every Authentication-Results header, including any the sender wrote into the message themselves; a forged
// "dkim=pass header.d=<owner's domain>" clause could then count. Receiving MTAs prepend their own header, so the
// topmost one is the receiver's. If AUTHSERV_ID is configured, that header must also name it.
// Unverified: Cloudflare Email Routing's exact header order and authserv-id; check against a real message before
// relying on AUTHSERV_ID (logged with every known-sender mail as 'mail_auth_seen').
import type { Parsed } from "./parse";

const lc = (s: string) => s.toLowerCase();
export const domainOf = (v: string) => lc(String(v || "")).replace(/^.*@/, "").replace(/[>;,\s].*$/, "").replace(/\.$/, "");
const aligned = (a: string, b: string) => !!a && !!b && (a === b || a.endsWith("." + b) || b.endsWith("." + a));   // relaxed

export function authPassed(mail: Parsed, fromAddr: string, authservId?: string | null): boolean {
  const from = domainOf(fromAddr);
  if (!from) return false;
  const top = mail.get("authentication-results");
  if (!top) return false;
  const [serv, ...clauses] = lc(top).split(";");
  if (authservId && serv.trim().split(/\s+/)[0] !== lc(authservId)) return false;
  for (const clause of clauses) {
    const c = clause.trim();
    if (/^dkim=pass\b/.test(c) && [...c.matchAll(/\bheader\.(?:d|i)=(\S+)/g)].some((m) => aligned(domainOf(m[1]), from))) return true;
    if (/^spf=pass\b/.test(c) && [...c.matchAll(/\bsmtp\.mailfrom=(\S+)/g)].some((m) => aligned(domainOf(m[1]), from))) return true;
    if (/^dmarc=pass\b/.test(c) && [...c.matchAll(/\bheader\.from=(\S+)/g)].some((m) => aligned(domainOf(m[1]), from))) return true;
  }
  return false;
}

/** Results and domains only (no addresses, no content), for checking real header formats. */
export function authSummary(mail: Parsed) {
  return mail.getAll("authentication-results").slice(0, 3).map((v) => {
    const l = lc(v);
    return { serv: l.split(";")[0].trim().split(/\s+/)[0], res: [...new Set([...l.matchAll(/\b(dkim|spf|dmarc)=(\w+)/g)].map((m) => `${m[1]}=${m[2]}`))].slice(0, 6) };
  });
}

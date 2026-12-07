// Keys use labeled HKDF derivations from the root chosen at verified owner claim.
import type { Sql, Stmt } from "../storage/sql";
import { now, UserError } from "./ids";

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const LABELS = { secrets: "agent-switchboard/secrets-v1", claim: "agent-switchboard/install-claim-v1", docLink: "agent-switchboard/doc-link-v1", rootCheck: "agent-switchboard/root-check-v1" } as const;

/** The encryption root, or a function that resolves it on first use (so requests that never encrypt never read it). */
type RootUse = "read" | "write" | "sign";
export type Master = string | ((use?: RootUse) => Promise<string>);

async function hkdfBase(m: Master, use: RootUse = "read"): Promise<CryptoKey> {
  const master = typeof m === "function" ? await m(use) : m;
  if (!master || master.length < 20) throw new Error("the encryption root is missing (SETUP_SECRET or secrets_root)");
  return crypto.subtle.importKey("raw", enc.encode(master), "HKDF", false, ["deriveKey", "deriveBits"]);
}
const params = (label: string) => ({ name: "HKDF", hash: "SHA-256", salt: enc.encode("agent-switchboard"), info: enc.encode(label) });

/** AES-GCM key for stored secrets (wake tokens, adapter keys). */
async function secretsKey(master: Master, use: "read" | "write" = "read"): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(params(LABELS.secrets), await hkdfBase(master, use), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/**
 * The value the install claim (phase 2) compares against: HKDF(SETUP_SECRET, claim label), as hex. The claim screen
 * derives the same from what the person types and compares in constant time, so the raw secret is never compared or stored.
 */
export const claimVerifier = (master: string) => deriveVerifier(master, LABELS.claim);

async function deriveVerifier(master: string, label: string): Promise<string> {
  const bits = new Uint8Array(await crypto.subtle.deriveBits(params(label), await hkdfBase(master), 256));
  return [...bits].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function putSecret(db: Sql, master: Master, name: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(name) }, await secretsKey(master, "write"), enc.encode(value)));
  await db.run("INSERT INTO secrets (name, ciphertext, created_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext, created_at = excluded.created_at",
    name, `${b64(iv)}.${b64(ct)}`, now());
}

export async function getSecret(db: Sql, master: Master, name: string): Promise<string | null> {
  const row = await db.first<{ ciphertext: string }>("SELECT ciphertext FROM secrets WHERE name = ?", name);
  if (!row) return null;
  return decryptSecret(master, name, row.ciphertext);
}

async function decryptSecret(master: Master, name: string, ciphertext: string) {
  const [iv, ct] = ciphertext.split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(name) }, await secretsKey(master), unb64(ct));
  return dec.decode(pt);
}

/** HMAC key that signs document download links: its own derivation, so a link can't be confused with anything else. */
export async function docLinkKey(master: Master, use: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(params(LABELS.docLink), await hkdfBase(master, use === "sign" ? "sign" : "read"), { name: "HMAC", hash: "SHA-256", length: 256 }, false, [use]);
}

export const setupSecretOk = (s: unknown): s is string => typeof s === "string" && s.length >= 20;

/** Follows the first-passkey insert in the same transaction. Leave existing encrypted data to legacy key validation. */
export async function rootOnClaim(setupSecret: string | undefined, t: number): Promise<Stmt> {
  if (setupSecretOk(setupSecret)) {
    return {
      sql: "INSERT OR IGNORE INTO setup_root_check (id, verifier) SELECT 1, ? WHERE changes() = 1 AND NOT EXISTS (SELECT 1 FROM secrets_root) AND NOT EXISTS (SELECT 1 FROM secrets)",
      params: [await deriveVerifier(setupSecret, LABELS.rootCheck)],
    };
  }
  return {
    sql: "INSERT OR IGNORE INTO secrets_root (id, key, created_at) SELECT 1, ?, ? WHERE changes() = 1 AND NOT EXISTS (SELECT 1 FROM setup_root_check) AND NOT EXISTS (SELECT 1 FROM secrets)",
    params: [b64(crypto.getRandomValues(new Uint8Array(32))), t],
  };
}

const rootUnavailable = () => new UserError("Encryption is unavailable. Restore the original SETUP_SECRET Worker secret or recover the original D1 root from backup for an email-only install.", "not_configured");
const roots = new WeakMap<object, { setupSecret?: string; key: string }>();

export function masterFrom({ SETUP_SECRET }: { SETUP_SECRET?: string }, db: Sql, cacheKey?: object): Exclude<Master, string> {
  return async (use = "read") => {
    const cached = cacheKey && roots.get(cacheKey);
    if (cached && cached.setupSecret === SETUP_SECRET) return cached.key;

    const state = await db.first<{ root: string | null; verifier: string | null }>(
      "SELECT (SELECT key FROM secrets_root WHERE id = 1) AS root, (SELECT verifier FROM setup_root_check WHERE id = 1) AS verifier");
    let key = state?.root;
    if (!key) {
      if (!setupSecretOk(SETUP_SECRET)) {
        if (use !== "read" && !state?.verifier) {
          const eligibility = await db.first<{ canBegin: number }>(
            "SELECT EXISTS (SELECT 1 FROM owner_passkeys) AND NOT EXISTS (SELECT 1 FROM secrets) AS canBegin");
          if (eligibility?.canBegin) {
            throw new UserError("No encryption root is configured. If this installation has never had a SETUP_SECRET or used encryption, add a new SETUP_SECRET Worker secret. Otherwise restore the original secret or D1 root from backup.", "not_configured");
          }
        }
        throw rootUnavailable();
      }
      if (!state?.verifier && use !== "write") return SETUP_SECRET;

      const verifier = await deriveVerifier(SETUP_SECRET, LABELS.rootCheck);
      let expected = state?.verifier;
      if (!expected) {
        // Legacy setup-secret installs have no verifier. Prove the key against existing ciphertext before pinning it.
        const sample = await db.first<{ name: string; ciphertext: string }>("SELECT name, ciphertext FROM secrets ORDER BY name LIMIT 1");
        if (sample) {
          try { await decryptSecret(SETUP_SECRET, sample.name, sample.ciphertext); }
          catch { throw rootUnavailable(); }
        }
        await db.run("INSERT OR IGNORE INTO setup_root_check (id, verifier) VALUES (1, ?)", verifier);
        expected = (await db.first<{ verifier: string }>("SELECT verifier FROM setup_root_check WHERE id = 1"))?.verifier;
      }
      if (!expected || !timingSafeEqualHex(verifier, expected)) throw rootUnavailable();
      key = SETUP_SECRET;
    }
    if (cacheKey) roots.set(cacheKey, { setupSecret: SETUP_SECRET, key });
    return key;
  };
}

// Keys derived from the install's encryption root: the Worker secret SETUP_SECRET when it is set (production and every
// install from before the setup redesign), otherwise 32 random bytes generated on first use and kept in D1
// (`secrets_root`, SETUP-REDESIGN.md B1.4). The root itself is never a key: each use gets its own HKDF-SHA-256
// derivation with a distinct label, so the install-claim check, wake-token encryption and doc links can't be confused.
import type { Sql } from "../storage/sql";
import { now } from "./ids";

const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));

export const LABELS = { secrets: "agent-switchboard/secrets-v1", claim: "agent-switchboard/install-claim-v1", docLink: "agent-switchboard/doc-link-v1" } as const;

/** The encryption root, or a function that resolves it on first use (so requests that never encrypt never read it). */
export type Master = string | (() => Promise<string>);
const resolve = async (m: Master) => (typeof m === "function" ? m() : m);

async function hkdfBase(m: Master): Promise<CryptoKey> {
  const master = await resolve(m);
  if (!master || master.length < 20) throw new Error("the encryption root is missing (SETUP_SECRET or secrets_root)");
  return crypto.subtle.importKey("raw", enc.encode(master), "HKDF", false, ["deriveKey", "deriveBits"]);
}
const params = (label: string) => ({ name: "HKDF", hash: "SHA-256", salt: enc.encode("agent-switchboard"), info: enc.encode(label) });

/** AES-GCM key for stored secrets (wake tokens, adapter keys). */
async function secretsKey(master: Master): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(params(LABELS.secrets), await hkdfBase(master), { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}

/**
 * The value the install claim (phase 2) compares against: HKDF(SETUP_SECRET, claim label), as hex. The claim screen
 * derives the same from what the person types and compares in constant time, so the raw secret is never compared or stored.
 */
export async function claimVerifier(master: string): Promise<string> {
  const bits = new Uint8Array(await crypto.subtle.deriveBits(params(LABELS.claim), await hkdfBase(master), 256));
  return [...bits].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

export async function putSecret(db: Sql, master: Master, name: string, value: string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(name) }, await secretsKey(master), enc.encode(value)));
  await db.run("INSERT INTO secrets (name, ciphertext, created_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET ciphertext = excluded.ciphertext, created_at = excluded.created_at",
    name, `${b64(iv)}.${b64(ct)}`, now());
}

export async function getSecret(db: Sql, master: Master, name: string): Promise<string | null> {
  const row = await db.first<{ ciphertext: string }>("SELECT ciphertext FROM secrets WHERE name = ?", name);
  if (!row) return null;
  const [iv, ct] = row.ciphertext.split(".");
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: enc.encode(name) }, await secretsKey(master), unb64(ct));
  return dec.decode(pt);
}

/** HMAC key that signs document download links: its own derivation, so a link can't be confused with anything else. */
export async function docLinkKey(master: Master, use: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.deriveKey(params(LABELS.docLink), await hkdfBase(master), { name: "HMAC", hash: "SHA-256", length: 256 }, false, [use]);
}

export const setupSecretOk = (s: unknown): s is string => typeof s === "string" && s.length >= 20;

/**
 * The install's encryption root, resolved lazily and remembered per isolate (keyed by the D1 binding).
 * Order: an existing `secrets_root` row wins (so an owner who later adds SETUP_SECRET for some other reason never
 * loses what was encrypted); else SETUP_SECRET; else a new random root is created in D1 (INSERT OR IGNORE, so two
 * isolates racing on a fresh install agree on one). An install with SETUP_SECRET never creates a row.
 */
const roots = new WeakMap<object, Promise<string>>();
export function masterFrom(env: { SETUP_SECRET?: string }, db: Sql, cacheKey?: object): () => Promise<string> {
  return () => {
    const hit = cacheKey && roots.get(cacheKey);
    if (hit) return hit;
    const p = (async () => {
      const row = await db.first<{ key: string }>("SELECT key FROM secrets_root WHERE id = 1");
      if (row) return row.key;
      if (setupSecretOk(env.SETUP_SECRET)) return env.SETUP_SECRET;
      const fresh = b64(crypto.getRandomValues(new Uint8Array(32)));
      await db.run("INSERT OR IGNORE INTO secrets_root (id, key, created_at) VALUES (1, ?, ?)", fresh, now());
      return (await db.first<{ key: string }>("SELECT key FROM secrets_root WHERE id = 1"))!.key;
    })();
    if (cacheKey) { roots.set(cacheKey, p); p.catch(() => roots.delete(cacheKey)); }
    return p;
  };
}

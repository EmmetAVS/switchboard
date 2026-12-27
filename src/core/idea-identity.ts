const encoder = new TextEncoder();
export async function digestIdeaParts(parts: string[]) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(JSON.stringify(parts))));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

const normalizeIdentity = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
export const ideaFingerprint = (title: string, summary: string) => digestIdeaParts([normalizeIdentity(title), normalizeIdentity(summary)]);
export const identityForCapture = `(SELECT MIN(idea_id) FROM idea_identities WHERE fingerprint = ? HAVING COUNT(*) = 1)`;
export const newIdeaEvent = `NOT EXISTS (SELECT 1 FROM idea_evidence WHERE event_hash = ?)
  AND NOT EXISTS (SELECT 1 FROM idea_tombstones WHERE event_hash = ?)`;

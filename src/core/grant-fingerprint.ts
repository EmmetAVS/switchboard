/** Displays a stable diagnostic reference without disclosing the grant ID. */
export async function grantFingerprint(gid: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`switchboard grant:${gid}`));
  return Array.from(new Uint8Array(digest, 0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

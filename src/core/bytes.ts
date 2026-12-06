// Base64 to bytes, written for Workers Free's 10 ms CPU limit: measured on the real platform, the obvious
// Uint8Array.from(atob(s), fn) costs about 110 ns per byte (143 ms for 900 KB). A plain loop is a few ns per byte.
// atob itself ignores ASCII whitespace, so wrapped base64 (mail attachments) needs no cleaning first.
export function b64ToBytes(b64: string): Uint8Array {
  let bin: string;
  try { bin = atob(b64); } catch { bin = atob(b64.replace(/[^A-Za-z0-9+/]/g, "")); }   // stray characters: clean and retry once
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// A virtual passkey for tests: a real P-256 key, real CBOR, real signatures, so the real WebAuthn library verifies them.
const b64u = (u) => Buffer.from(u).toString("base64url");
const sha256 = async (u) => new Uint8Array(await crypto.subtle.digest("SHA-256", u));
const te = new TextEncoder();

function cbor(v) {
  const head = (major, n) => n < 24 ? [major << 5 | n] : n < 256 ? [major << 5 | 24, n] : n < 65536 ? [major << 5 | 25, n >> 8, n & 255] : [major << 5 | 26, (n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  if (typeof v === "number") return Uint8Array.from(v >= 0 ? head(0, v) : head(1, -1 - v));
  if (typeof v === "string") { const b = te.encode(v); return Uint8Array.from([...head(3, b.length), ...b]); }
  if (v instanceof Uint8Array) return Uint8Array.from([...head(2, v.length), ...v]);
  if (v instanceof Map) { const parts = [...v].flatMap(([k, x]) => [...cbor(k), ...cbor(x)]); return Uint8Array.from([...head(5, v.size), ...parts]); }
  if (typeof v === "object") return cbor(new Map(Object.entries(v)));
  throw new Error("cbor: unsupported");
}
function der(sig) {   // raw r||s (64 bytes) -> ASN.1 DER
  const int = (b) => { let i = 0; while (i < b.length - 1 && b[i] === 0) i++; let x = b.slice(i); if (x[0] & 0x80) x = Uint8Array.from([0, ...x]); return [0x02, x.length, ...x]; };
  const r = int(sig.slice(0, 32)), s = int(sig.slice(32));
  return Uint8Array.from([0x30, r.length + s.length, ...r, ...s]);
}

export async function virtualPasskey({ rpId, origin, state = null }) {
  // `state` ({ priv, pub, credId, counter }) restores a passkey saved by exportState(), so a later run can sign in again.
  const keys = state
    ? { privateKey: await crypto.subtle.importKey("jwk", state.priv, { name: "ECDSA", namedCurve: "P-256" }, true, ["sign"]), publicKey: await crypto.subtle.importKey("jwk", state.pub, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]) }
    : await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
  const jwk = await crypto.subtle.exportKey("jwk", keys.publicKey);
  const credId = state ? new Uint8Array(Buffer.from(state.credId, "base64url")) : crypto.getRandomValues(new Uint8Array(16));
  let counter = state?.counter ?? 0;
  const rpHash = await sha256(te.encode(rpId));
  const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1], [-2, new Uint8Array(Buffer.from(jwk.x, "base64url"))], [-3, new Uint8Array(Buffer.from(jwk.y, "base64url"))]]));
  const u32 = (n) => [(n >>> 24) & 255, (n >> 16) & 255, (n >> 8) & 255, n & 255];
  return {
    id: b64u(credId),
    async exportState() { return { priv: await crypto.subtle.exportKey("jwk", keys.privateKey), pub: jwk, credId: b64u(credId), counter }; },
    async register(options, o = {}) {
      const clientData = te.encode(JSON.stringify({ type: "webauthn.create", challenge: options.challenge, origin: o.origin ?? origin, crossOrigin: false }));
      const authData = Uint8Array.from([...(o.rpHash ?? rpHash), 0x45, ...u32(counter), ...new Uint8Array(16), credId.length >> 8, credId.length & 255, ...credId, ...cose]);
      const att = cbor({ fmt: "none", attStmt: new Map(), authData });
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), attestationObject: b64u(att), transports: ["internal"] } };
    },
    async assert(options, o = {}) {
      counter += 1;
      const clientData = te.encode(JSON.stringify({ type: "webauthn.get", challenge: options.challenge, origin: o.origin ?? origin, crossOrigin: false }));
      const authData = Uint8Array.from([...(o.rpHash ?? rpHash), o.noUV ? 0x01 : 0x05, ...u32(counter)]);
      const signed = Uint8Array.from([...authData, ...(await sha256(clientData))]);
      const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.privateKey, signed));
      return { id: b64u(credId), rawId: b64u(credId), type: "public-key", clientExtensionResults: {}, response: { clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(der(sig)) } };
    },
  };
}

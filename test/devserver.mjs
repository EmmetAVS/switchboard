// Local preview only: runs the real Worker (bundled for Node) on http://localhost:8787 with an in-memory D1 stand-in.
// Not used in production or by the tests.
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { sb, memBucket } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";
const raw = new DatabaseSync(":memory:");
const stmt = (sql, params = []) => ({
  bind: (...p) => stmt(sql, p),
  async all() { return { results: raw.prepare(sql).all(...params).map((r) => ({ ...r })) }; },
  async first() { const r = raw.prepare(sql).get(...params); return r ? { ...r } : null; },
  async run() { const r = raw.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
  _sql: sql, _p: params,
});
const DB = { prepare: (sql) => stmt(sql), async batch(list) { raw.exec("BEGIN"); try { const out = list.map((s) => ({ results: raw.prepare(s._sql).all(...s._p).map((r) => ({ ...r })) })); raw.exec("COMMIT"); return out; } catch (e) { raw.exec("ROLLBACK"); throw e; } } };
const env = { DB, DOCS: memBucket(), PUBLIC_URL: "auto", SETUP_SECRET: process.env.SETUP_SECRET || "local-preview-secret-0123456789" };
// Preview only: GET /__dev/signin claims the preview install with a software passkey (once) and signs the browser in.
let devCookie = null;
async function devSignin() {
  if (devCookie) return devCookie;
  const O = "http://localhost:8787", pk = await virtualPasskey({ rpId: "localhost", origin: O });
  const call = async (m, p, b) => { const r = await sb.worker.fetch(new Request(`${O}/api/owner${p}`, { method: m, headers: { "content-type": "application/json", "x-switchboard": "owner", origin: O, cookie: devCookie || "" }, body: m === "GET" ? undefined : JSON.stringify(b || {}) }), env, { waitUntil() {} });
    const sc = r.headers.get("set-cookie"); if (sc) devCookie = sc.split(";")[0]; return { r, j: await r.json() }; };
  const st = (await call("POST", "/claim/start", { secret: env.SETUP_SECRET })).j;
  await call("POST", "/claim/finish", { challenge_id: st.challenge_id, response: await pk.register(st.options) });
  await call("POST", "/accounts", { provider: "claude", label: "personal", trust: 3 });
  // DEV_LOAD=notes.sql,docs.sql (output of scripts/migrate) fills the preview with imported data, for working on the Graph page.
  for (const f of (process.env.DEV_LOAD || "").split(",").filter(Boolean)) { raw.exec("BEGIN"); raw.exec(readFileSync(f, "utf8")); raw.exec("COMMIT"); }
  return devCookie;
}
http.createServer(async (req, res) => {
  // Preview only: there is no authenticator in a preview browser, so passkey step-ups are treated as always fresh here.
  if (devCookie) raw.prepare("UPDATE owner_sessions SET stepup_at = ?").run(Date.now());
  if (req.url.startsWith("/__dev/signin")) { const c = await devSignin(); res.writeHead(302, { "set-cookie": `${c}; Path=/; HttpOnly; SameSite=Strict`, location: `/#${new URL(req.url, "http://x").searchParams.get("to") || "docs"}` }); return res.end(); }
  const body = await new Promise((r) => { const c = []; req.on("data", (d) => c.push(d)); req.on("end", () => r(Buffer.concat(c))); });
  const r = await sb.worker.fetch(new Request(`http://localhost:8787${req.url}`, { method: req.method, headers: req.headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : body }), env, { waitUntil() {} });
  res.writeHead(r.status, Object.fromEntries(r.headers)); res.end(Buffer.from(await r.arrayBuffer()));
}).listen(8787, () => console.log("preview on http://localhost:8787"));

// Workers Builds redeploys the repo's wrangler config on every push and replaces Worker variables with it (DESIGN D-01,
// D-04). So nothing the owner decides may live in a variable or in that file: only D1 settings and Worker secrets.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsonc = (f) => JSON.parse(readFileSync(path.join(root, f), "utf8").replace(/^\s*\/\/.*$/gm, ""));

// Constants of the software or its platform: nothing here is a choice an owner makes.
const CONSTANT_VARS = ["PUBLIC_URL", "UPSTREAM_REPO", "AUTHSERV_ID"];
// Every name the Worker may read from env: bindings, constants, and secrets. Anything new must be argued for here.
// MASTER is not configured anywhere: the Worker puts the resolved encryption root (core/secrets.ts masterFrom) on the
// request's own env object for the OAuth and owner handlers. It never comes from Cloudflare.
const ALLOWED_ENV = new Set(["DB", "DOCS", "EMAIL", "OAUTH_KV", "OAUTH_PROVIDER", ...CONSTANT_VARS, "SETUP_SECRET", "RESEND_API_KEY", "OWNER_EMAIL", "MASTER"]);
const SECRETS = new Set(["SETUP_SECRET", "RESEND_API_KEY", "OWNER_EMAIL"]);

test("the template config holds only constants: no user setting in wrangler.jsonc", () => {
  const cfg = jsonc("wrangler.jsonc");
  assert.deepEqual(Object.keys(cfg.vars).sort(), [...CONSTANT_VARS].sort());
  assert.equal(cfg.vars.PUBLIC_URL, "auto", "the public URL is pinned in D1 at claim, not set here");
  const { UPSTREAM_REPO, ...rest } = cfg.vars;   // the maintainer's repo: where updates come from, the same for every install
  assert.match(UPSTREAM_REPO, /^[\w.-]+\/[\w.-]+$/);
  assert.ok(!JSON.stringify({ ...cfg, vars: rest }).match(/example\.(com|net|org)|@/i), "no domain, address or person in the template config");
  for (const b of cfg.d1_databases) assert.ok(!b.database_id, "no database id: each install provisions its own");
  assert.deepEqual(cfg.d1_databases.map((binding) => binding.binding), ["DB"]);
  assert.ok(!("r2_buckets" in cfg) && !("send_email" in cfg), "the base template provisions D1 only");
  assert.ok(!("routes" in cfg) && !("route" in cfg), "no routes: a user's custom domain is theirs");
});

test("the code reads only approved environment names, and the owner's settings are not among them", () => {
  const names = new Set();
  const walk = (d) => { for (const f of readdirSync(d)) { const p = path.join(d, f); if (statSync(p).isDirectory()) walk(p); else if (/\.ts$/.test(f)) for (const m of readFileSync(p, "utf8").matchAll(/\benv\.([A-Z][A-Z0-9_]{1,})/g)) names.add(m[1]); } };
  walk(path.join(root, "src"));
  const unknown = [...names].filter((n) => !ALLOWED_ENV.has(n));
  assert.deepEqual(unknown, [], `new env variables need a reason (settings belong in D1): ${unknown.join(", ")}`);
  for (const gone of ["MAIL_DOMAIN", "OUTSIDE_MAIL", "OWNER_ID"]) assert.ok(!names.has(gone), `${gone} must stay a D1 setting`);
  for (const s of SECRETS) assert.ok(!(s in jsonc("wrangler.jsonc").vars), `${s} is a secret, never a variable`);
});

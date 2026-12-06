// Bundles the Worker's modules for Node and runs node --test. "cloudflare:workers" is stubbed, as in agent-infra.
import { build } from "esbuild";
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const dir = path.dirname(fileURLToPath(import.meta.url));
await build({
  entryPoints: [path.join(dir, "entry.ts")], bundle: true, format: "esm", platform: "neutral", outfile: path.join(dir, ".build/sb.mjs"),
  logLevel: "error", mainFields: ["module", "main"], loader: { ".sql": "text", ".json": "json", ".txt": "text", ".md": "text" },
  plugins: [{ name: "cf-stub", setup(b) {
    b.onResolve({ filter: /^cloudflare:workers$/ }, () => ({ path: "cf", namespace: "stub" }));
    b.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export class WorkerEntrypoint { constructor(ctx, env) { this.ctx = ctx; this.env = env; } } export class DurableObject {}", loader: "js" }));
  } }],
});
const files = readdirSync(dir).filter((f) => f.endsWith(".test.mjs")).map((f) => path.join(dir, f));
const r = spawnSync(process.execPath, ["--test", "--test-reporter=spec", ...files.filter((f) => !process.argv[2] || f.includes(process.argv[2]))], { stdio: "inherit" });
process.exit(r.status ?? 1);

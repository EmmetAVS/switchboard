// Synthetic stand-ins for the two sources a rehearsal can't read for real: the docs backup directory and an OAUTH_KV dump.
//   node test/rehearse-fixtures.mjs <out-dir>   -> <out-dir>/docs-backup/ and <out-dir>/kv-dump.json
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { agentInfraGrant } from "./oldkv.mjs";
const out = process.argv[2]; if (!out) { console.error("usage: node test/rehearse-fixtures.mjs <out-dir>"); process.exit(2); }
const bk = path.join(out, "docs-backup"), put = (f, t) => { mkdirSync(path.dirname(path.join(bk, f)), { recursive: true }); writeFileSync(path.join(bk, f), t); };
const v = (n, key, name, size, at, textKey, summary) => ({ n, key, textKey, name, size, type: name.endsWith(".pdf") ? "application/pdf" : "text/plain", sha256: "ab".repeat(32), at, by: "claude-main", summary });
put("docs/rehearsal-shared/1-aaaaaaaa.txt", "A shared rehearsal document."); put("docs/rehearsal-shared/1-aaaaaaaa.txt.txt", "A shared rehearsal document.");
put("docs/rehearsal-shared/2-bbbbbbbb.pdf", "%PDF-1.4 rehearsal");
put("docs/rehearsal-private/1-cccccccc.txt", "A private rehearsal document."); put("docs/rehearsal-private/1-cccccccc.txt.txt", "A private rehearsal document.");
put("meta/rehearsal-shared.json", JSON.stringify({ slug: "rehearsal-shared", title: "Rehearsal shared doc", level: "shared", links: ["home-pc", "cactus"],
  versions: [v(1, "docs/rehearsal-shared/1-aaaaaaaa.txt", "shared.txt", 28, "2026-11-24T10:00:00.000Z", "docs/rehearsal-shared/1-aaaaaaaa.txt.txt", "A shared one."), v(2, "docs/rehearsal-shared/2-bbbbbbbb.pdf", "shared.pdf", 18, "2026-11-25T10:00:00.000Z", null, "")] }));
put("meta/rehearsal-private.json", JSON.stringify({ slug: "rehearsal-private", title: "Rehearsal private doc", level: "private", links: [],
  versions: [v(1, "docs/rehearsal-private/1-cccccccc.txt", "private.txt", 29, "2026-11-24T11:00:00.000Z", "docs/rehearsal-private/1-cccccccc.txt.txt", "")] }));
const old = await agentInfraGrant();
writeFileSync(path.join(out, "kv-dump.json"), JSON.stringify(old.dump));
console.log("wrote docs-backup/ (2 docs, 3 versions) and kv-dump.json (" + old.dump.length + " keys, synthetic)");

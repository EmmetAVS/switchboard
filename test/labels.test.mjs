// DESIGN D-25 (supersedes D-12's "unique across all providers" and "never contains a provider name"): an account is
// (provider, label), unique together, and its main agent is {name}.{label}.{provider}. A label may contain any word
// (a provider's name included); the character rules, the reserved words and the id length cap stay.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb } from "./helpers.mjs";

test("a label is unique per provider; the account id and the agent id carry the provider", async () => {
  const db = await freshDb();
  const a = await sb.createAccount(db, { provider: "selfhosted", label: "local" });
  assert.equal(a.id, "selfhosted-local"); assert.equal(a.label, "local"); assert.equal(a.provider_key, "selfhosted");
  assert.ok(await db.first("SELECT 1 FROM agents WHERE id = 'main.local.selfhosted'"), "the agent id is name.label.provider");
  const c = await sb.createAccount(db, { provider: "claude", label: "local" });   // the same label at another provider
  assert.equal(c.id, "claude-local");
  assert.ok(await db.first("SELECT 1 FROM agents WHERE id = 'main.local.claude'"));
  await assert.rejects(sb.createAccount(db, { provider: "claude", label: "local" }), /already used/, "unique together with the provider");
});

test("provider words are allowed in labels; characters, reserved words and length still are not", async () => {
  const db = await freshDb();
  for (const ok of ["selfhosted", "claude-work", "muse", "my-gemini", "gpt-box"]) await sb.createAccount(db, { provider: "chatgpt", label: ok });
  for (const bad of ["relay", "sb", "admin", "x", "Bad Label", "a.b", "-lead", "1abc", "a".repeat(32)]) await assert.rejects(sb.createAccount(db, { provider: "claude", label: bad }), undefined, bad);
  // the whole id is the local part of a mail address (sb+ + id): 64 characters at most, so 60 for the id
  await assert.rejects(sb.createAccount(db, { provider: "other", label: "a".repeat(31), other: { name: "abcdefghijklmnopqrstuvwx" } }), /longer than 60/);
});

test("every shipped provider id is a dot-free word, so an agent id always has exactly three parts", () => {
  for (const p of Object.values(sb.PRESETS)) assert.match(p.id, /^[a-z][a-z0-9-]*$/, p.id);
});

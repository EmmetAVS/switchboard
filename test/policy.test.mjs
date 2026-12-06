// Exhaustive lattice test of decide() against a permission table written here, separately from src (DESIGN D-17).
import test from "node:test";
import assert from "node:assert/strict";
import { sb } from "./helpers.mjs";

// The v2 plan's trust table, restated independently.
const EXPECTED = {
  1: ["registry.read", "threads.read", "notes.read", "docs.shared", "wake", "mail.owner", "tasks.work"],
  2: ["registry.read", "threads.read", "threads.post", "notes.read", "notes.append", "notes.create", "docs.shared", "wake", "mail.owner", "mail.agents", "tasks.assign", "tasks.work"],
  3: ["registry.read", "threads.read", "threads.post", "notes.read", "notes.append", "notes.create", "notes.state", "docs.shared", "docs.private",
      "docs.write", "wake", "wake.urgent", "mail.owner", "mail.agents", "mail.external", "tasks.assign", "tasks.work"],
};

const TOLERANT = ["notes.append", "threads.post"];

test("level tables match the plan's trust table", () => {
  assert.deepEqual([...sb.TAINT_TOLERANT].sort(), TOLERANT);
  for (const l of [1, 2, 3]) assert.deepEqual([...sb.LEVEL_PERMISSIONS[l]].sort(), [...EXPECTED[l]].sort(), `level ${l}`);
  assert.ok(EXPECTED[1].every((p) => EXPECTED[2].includes(p)) && EXPECTED[2].every((p) => EXPECTED[3].includes(p)), "levels are nested");
});

test("decide() over the whole lattice: never above the weakest link", () => {
  const caps = [null, 1, 2, 3], levels = [1, 2, 3], chains = [[], [1], [2], [3], [3, 1], [2, 3]];
  const perms = [...EXPECTED[3], ...sb.OWNER_ONLY, "nonsense.perm"];
  let n = 0;
  for (const acct of levels) for (const gc of caps) for (const rc of caps) for (const chain of chains) for (const taint of levels) for (const perm of perms) {
    const ctx = { accountTrust: acct, grantCap: gc, runCap: rc, chain, taint };
    const d = sb.decide(ctx, perm);
    const eff = Math.min(acct, gc ?? 3, rc ?? 3, ...chain, taint);
    assert.equal(d.effective, eff);
    // Taint-tolerant writes (stamped with the tainted level) are judged before taint.
    const untainted = Math.min(acct, gc ?? 3, rc ?? 3, ...chain);
    const tolerant = TOLERANT.includes(perm) && EXPECTED[untainted].includes(perm);
    const inEff = EXPECTED[eff].includes(perm) || tolerant, inAcct = EXPECTED[acct].includes(perm);
    const want = sb.OWNER_ONLY.has(perm) || !EXPECTED[3].includes(perm) ? "deny" : inEff ? "allow" : inAcct ? "needs_approval" : "deny";
    assert.equal(d.decision, want, JSON.stringify({ ctx, perm }));
    n++;
  }
  assert.ok(n > 15000, `checked ${n} cases`);
});

test("there is no per-agent permission set (D-26); malformed contexts fail closed", () => {
  const base = { accountTrust: 3, grantCap: null, runCap: null, chain: [], taint: 3 };
  assert.equal(sb.decide({ ...base, agentPermissions: new Set() }, "notes.append").decision, "allow", "an agent can't narrow, or widen, what its account may do");
  assert.equal(sb.decide({ ...base, accountTrust: 1, agentPermissions: sb.LEVEL_PERMISSIONS[3] }, "notes.append").decision, "deny");
  assert.equal(sb.decide(base, "agents.create").decision, "deny", "the permission is gone");
  for (const bad of [{ accountTrust: 4 }, { accountTrust: 0 }, { grantCap: 7 }, { chain: [9] }, { taint: "3" }, { runCap: -1 }])
    assert.equal(sb.decide({ ...base, ...bad }, "notes.read").decision, "deny", JSON.stringify(bad));
});

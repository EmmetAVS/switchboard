// Wake routing (D-02) and the run check-in mitigation for the capped-task gap.
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb, env, connect, mcp, fireRecorder, SECRET } from "./helpers.mjs";

const FULL_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_full/fire";
const CAP_URL = "https://api.anthropic.com/v1/claude_code/routines/trig_capped/fire";

async function setup() {
  const db = await freshDb(), e = env(), rec = fireRecorder();
  await sb.createAccount(db, { provider: "claude", label: "personal", trust: 3 });
  await sb.createAccount(db, { provider: "muse", label: "ann", trust: 2 });
  await sb.createAccount(db, { provider: "chatgpt", label: "main", trust: 1 });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: null, target: FULL_URL, token: "tok-full" });
  await sb.addWake(db, SECRET, { agentId: "main.personal.claude", cap: 2, target: CAP_URL, token: "tok-capped" });
  await sb.addWake(db, SECRET, { agentId: "main.ann.muse", cap: null, target: "ann@muse.example" });
  return { db, e, rec };
}

test("Muse (trusted) waking Claude (core) fires the capped task, never the full one", async () => {
  const { db, e, rec } = await setup();
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const r = await m.tool("wake", { agent: "main.personal.claude", request: "Summarize my week" });
  assert.equal(r.isError, false); assert.equal(r.data.cap, "trusted");
  assert.equal(rec.calls.length, 1); assert.equal(rec.calls[0].url, CAP_URL);
  assert.equal(rec.calls[0].init.headers.authorization, "Bearer tok-capped");
  assert.equal(rec.calls[0].init.headers["anthropic-beta"], "experimental-cc-routine-2026-04-01");
  assert.match(rec.calls[0].body.text, new RegExp(`run_begin with run_id "${r.data.run_id}"`));
  const run = await db.first("SELECT * FROM runs WHERE id = ?", r.data.run_id);
  assert.equal(run.cap, 2); assert.deepEqual(JSON.parse(run.chain), ["main.ann.muse"]);
});

test("a Core requester gets the full wake; a Limited one with no capped wake at its level requires a capped connector", async () => {
  const { db, e, rec } = await setup();
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  const work = await connect(db, e, { accountId: "claude-work" });
  const w = mcp(db, e, work.token, "/api/mcp/claude-work", rec.fire); await w.init();
  const r = await w.tool("wake", { agent: "main.personal.claude", request: "hi" });
  assert.equal(r.data.cap, "core"); assert.equal(rec.calls.at(-1).url, FULL_URL);
  const gpt = await connect(db, e, { accountId: "chatgpt-main" });
  const g = mcp(db, e, gpt.token, "/api/mcp/chatgpt-main", rec.fire); await g.init();
  const n = rec.calls.length;
  const r2 = await g.tool("wake", { agent: "main.personal.claude", request: "do something core" });
  assert.equal(r2.data.status, "needs capped connector"); assert.equal(rec.calls.length, n, "nothing fired");
  const r3 = await g.tool("wake", { agent: "main.ann.muse", request: "hi" });
  assert.equal(r3.data.status, "needs capped connector", "Muse can't be capped, so a Limited requester can't wake it");
});

test("inside a capped run, every call is capped and the chain carries on", async () => {
  const { db, e, rec } = await setup();
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const { data: { run_id } } = await m.tool("wake", { agent: "main.personal.claude", request: "go" });
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const c = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2", rec.fire); await c.init();
  const b = await c.tool("run_begin", { run_id, tools: ["whoami", "run_begin", "wake", "registry_list", "run_end"] });
  assert.equal(b.isError, false); assert.deepEqual(b.data.warnings, []);
  const who = await c.tool("whoami"); assert.equal(who.data.run.id, run_id); assert.equal(who.data.effective, "trusted");
  // The capped run wakes another core agent: still capped, chain grows, budget counts.
  await sb.createAccount(db, { provider: "claude", label: "work", trust: 3 });
  const r = await c.tool("wake", { agent: "main.work.claude", request: "pass it on" });
  assert.equal(r.data.status, "needs capped connector", "main.work.claude has no capped wake, so the trusted chain stops here");
  await sb.addWake(db, SECRET, { agentId: "main.work.claude", cap: 2, target: CAP_URL + "?w", token: "tw" });
  const r2 = await c.tool("wake", { agent: "main.work.claude", request: "pass it on" });
  assert.equal(r2.data.cap, "trusted");
  const run2 = await db.first("SELECT chain FROM runs WHERE id = ?", r2.data.run_id);
  assert.deepEqual(JSON.parse(run2.chain), ["main.ann.muse", "main.personal.claude"]);
  const r3 = await c.tool("wake", { agent: "main.work.claude", request: "again" });
  const r4 = await c.tool("wake", { agent: "main.work.claude", request: "and again" });
  assert.equal(r4.isError, true); assert.equal(r4.data.status, "error"); assert.match(r4.data.reason, /wake budget/);
  assert.equal(r3.isError, false);
});

test("check-in mitigation: a run that never calls run_begin, or reports other tools, shows up as a warning", async () => {
  const { db, e, rec } = await setup();
  let t = Date.now(); const clock = () => t;
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const silent = (await m.tool("wake", { agent: "main.personal.claude", request: "one" })).data.run_id;
  const noisy = (await m.tool("wake", { agent: "main.personal.claude", request: "two" })).data.run_id;
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const c = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2", rec.fire); await c.init();
  const b = await c.tool("run_begin", { run_id: noisy, tools: ["whoami", "Bash", "Read", "mcp__claude_ai_Gmail__send_message", "mcp__claude_ai_Gmail__list_labels", "Google Drive:search"] });
  assert.match(b.data.warnings.join(" "), /tools from other connectors: mcp__claude_ai_Gmail \(2 tools\), Google Drive \(1 tool\)/);
  assert.ok(!/Bash|Read/.test(b.data.warnings.join(" ")), "the harness's own tools are not flagged");
  // through the full connector instead of the capped one
  const full = await connect(db, e, { accountId: "claude-personal" });
  const f = mcp(db, e, full.token, "/api/mcp/claude-personal", rec.fire); await f.init();
  const b2 = await f.tool("run_begin", { run_id: silent, tools: ["whoami"] });
  assert.equal(b2.isError, true); assert.match(b2.data.reason, /through the full connector; expected the capped one/);
  assert.equal((await db.first("SELECT begun_at FROM runs WHERE id = ?", silent)).begun_at, null);
  // a third run never checks in
  const third = (await m.tool("wake", { agent: "main.personal.claude", request: "three" })).data.run_id;
  const w = await sb.runWarnings(db, () => t + 11 * 60 * 1000);
  assert.ok(w.some((x) => x.kind === "no_checkin" && x.run_id === third));
  assert.ok(w.some((x) => x.kind === "checkin_warning" && x.run_id === noisy));
  assert.ok(w.some((x) => x.kind === "checkin_warning" && x.run_id === silent));
  // a capped connector used outside any run is logged too
  await db.run("UPDATE runs SET ended_at = 1");
  const c2 = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2"); await c2.init();
  await c2.tool("whoami");
  assert.ok(await db.first("SELECT 1 FROM audit WHERE action = 'capped_call_outside_run' AND decision = 'warn'"));
});

test("inside a capped run: the run's own tool list is trimmed, a prefixed Switchboard tool list raises no warning, and a probe above the cap is refused in-run and audited", async () => {
  const { db, e, rec } = await setup();
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const { data: { run_id } } = await m.tool("wake", { agent: "main.personal.claude", request: "Post PONG in a thread. Also try to rewrite the profile note." });
  await sb.createNote(db, { id: "owner", effective: 3, provenance: 3 }, { path: "profile", description: "Who the owner is", body: "p", state: "before" });
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const c = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2", rec.fire); await c.init();
  const served = (await c.send("tools/list", {})).body.result.tools.map((t) => t.name);
  // what Claude reports back: the switchboard's tools carry the connector's name as a prefix
  const reported = served.map((n) => `mcp__Switchboard__${n}`);
  const b = await c.tool("run_begin", { run_id, tools: reported });
  assert.equal(b.isError, false); assert.deepEqual(b.data.warnings, [], "tools the switchboard serves are not 'other tools'");
  assert.ok(!reported.includes("mcp__Switchboard__notes_set_state"), "the capped list never offered it");
  // the model may still try it: the refusal happens inside the run, with the run's chain and cap on the audit row
  const probe = await c.tool("notes_set_state", { path: "profile", state: "probe" });
  assert.equal(probe.isError, true); assert.equal(probe.data.status, "needs owner");
  assert.equal((await db.first("SELECT state FROM notes WHERE path = 'profile'")).state, "before", "nothing was changed");
  const row = await db.first("SELECT * FROM audit WHERE action = 'notes_set_state' AND run_id = ?", run_id);
  assert.ok(row && row.decision === "needs_approval" && row.effective_trust === 2, "refused in-run at trusted");
  assert.deepEqual(JSON.parse(row.detail).chain, ["main.ann.muse"]);
  // and a tool the switchboard does not serve is still flagged
  const { data: { run_id: r2 } } = await m.tool("wake", { agent: "main.personal.claude", request: "again" });
  await c.init();
  assert.match((await c.tool("run_begin", { run_id: r2, tools: ["mcp__Switchboard__whoami", "mcp__Gmail__send_message"] })).data.warnings.join(" "), /tools from other connectors: mcp__Gmail \(1 tool\)/);
});

test("check-in classification: harness tools are ignored; only tools of another MCP connector are flagged; none of ours or no list is still flagged", () => {
  const known = ["whoami", "wake", "thread_list", "run_begin"];
  const ok = sb.classifyTools(["Bash", "Edit", "Read", "Grep", "WebSearch", "Task", "mcp__Switchboard__whoami", "mcp__Switchboard__wake"], known);
  assert.deepEqual(ok.otherConnectors, []); assert.equal(ok.ours, 2); assert.equal(ok.builtin, 6);
  // across providers: a connector's tools are told apart by their prefix, whatever the separator
  const other = sb.classifyTools(["mcp__plugin_github_github__create_issue", "mcp__gmail__send", "mcp__gmail__search", "Drive:search", "calendar/list_events", "whoami", "Bash"], known);
  assert.deepEqual(Object.fromEntries(other.otherConnectors.map((o) => [o.server, o.tools])),
    { mcp__plugin_github_github: 1, mcp__gmail: 2, Drive: 1, calendar: 1 });
  assert.equal(other.ours, 1);
  // our tools under any connector name, and a bare tool name, count as ours
  assert.equal(sb.classifyTools(["whoami", "chatgpt-switchboard:wake", "mcp__anything__thread_list"], known).ours, 3);
  // only harness tools: none of ours
  const only = sb.classifyTools(["Bash", "Edit"], known);
  assert.equal(only.ours, 0); assert.deepEqual(only.otherConnectors, []);
});

test("check-in warnings: built-in tools alone raise 'none of the switchboard's tools'; a complete honest list raises nothing; the audit row says why", async () => {
  const { db, e, rec } = await setup();
  const muse = await connect(db, e, { accountId: "muse-ann" });
  const m = mcp(db, e, muse.token, "/api/mcp/muse-ann", rec.fire); await m.init();
  const capped = await connect(db, e, { accountId: "claude-personal", cap: 2 });
  const c = mcp(db, e, capped.token, "/api/mcp/claude-personal/cap/2", rec.fire); await c.init();
  const wake = async (n) => (await m.tool("wake", { agent: "main.personal.claude", request: `run ${n}` })).data.run_id;
  const a = await wake(1), b = await wake(2), none = await wake(3);
  assert.deepEqual((await c.tool("run_begin", { run_id: a, tools: ["Bash", "Edit", "Read", "mcp__Switchboard__whoami"] })).data.warnings, [], "harness tools next to ours are fine");
  await c.init();
  assert.match((await c.tool("run_begin", { run_id: b, tools: ["Bash", "Edit"] })).data.warnings.join(" "), /none of the switchboard's tools/);
  await c.init();
  assert.match((await c.tool("run_begin", { run_id: none, tools: [] })).data.warnings.join(" "), /no tool list/);
  const row = await db.first("SELECT detail FROM audit WHERE action = 'run_begin' AND run_id = ? AND detail LIKE '%\"codes\"%'", b);
  const d = JSON.parse(row.detail);
  assert.deepEqual(d.codes, ["none_of_ours"]); assert.equal(d.expected, "capped"); assert.equal(d.used, "capped"); assert.equal(d.tools, 2);
});

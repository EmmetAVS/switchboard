import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { connect, env, freshDb, mcp, PUBLIC_URL, sb, SECRET } from "./helpers.mjs";
import { virtualPasskey } from "./webauthn.mjs";

async function owner() {
  const db = await freshDb();
  let at = Date.now(), cookie = "";
  const deps = { db, env: env(), publicUrl: PUBLIC_URL, mail: null, fire: async () => new Response("{}"), version: "test", clock: () => at };
  const call = async (method, path, value, options = {}) => {
    const headers = {
      ...(options.cookie !== false && cookie ? { cookie } : {}),
      ...(options.header !== false ? { "x-switchboard": "owner" } : {}),
      "content-type": options.type ?? "application/json", origin: options.origin ?? PUBLIC_URL,
    };
    const response = await sb.handleOwner(deps, new Request(`${PUBLIC_URL}/api/owner${path}`, {
      method, headers,
      ...(method === "GET" ? {} : { body: options.raw ?? JSON.stringify(value ?? {}), duplex: "half" }),
    }));
    assert.equal(response.headers.get("cache-control"), "no-store");
    const setCookie = response.headers.get("set-cookie");
    if (setCookie) cookie = setCookie.split(";")[0];
    return { status: response.status, body: await response.json() };
  };
  const key = await virtualPasskey({ rpId: new URL(PUBLIC_URL).hostname, origin: PUBLIC_URL });
  const start = await call("POST", "/claim/start", { secret: SECRET });
  const claim = await call("POST", "/claim/finish", { challenge_id: start.body.challenge_id, response: await key.register(start.body.options) });
  assert.equal(claim.status, 200);
  return {
    db, call, deps, clock: () => at, advance: (ms) => { at += ms; }, code: claim.body.recovery_codes[0],
    post: (path, payload, options) => call("POST", `/ideas/${path}`, payload, options),
    stepup: async () => {
      const s = await call("POST", "/stepup/start");
      assert.equal((await call("POST", "/stepup/finish", { challenge_id: s.body.challenge_id, response: await key.assert(s.body.options) })).status, 200);
    },
  };
}

async function ok(result) {
  const r = await result;
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body;
}

test("Ideas starts off and every action uses full owner auth, CSRF and bounded JSON", async () => {
  const w = await owner();
  assert.deepEqual(await ok(w.call("GET", "/ideas/access")), { enabled: false, grants: [] });
  assert.equal((await w.call("GET", "/ideas/access", null, { cookie: false })).status, 401);
  assert.equal((await w.post("search", { intent: "history" }, { header: false })).status, 403);
  assert.equal((await w.post("access/enabled", { enabled: true }, { origin: "https://outside.example" })).status, 403);
  assert.equal((await w.post("search", { intent: "history" }, { type: "text/plain" })).status, 400);
  assert.equal((await w.post("search", null, { raw: '{"intent":' })).status, 400);
  assert.equal((await w.post("search", { intent: "history", query: "x".repeat(501) })).status, 400);
  assert.equal((await w.post("search", { intent: "history", offset: -1 })).status, 400);
  assert.equal((await w.post("search", { intent: "history", limit: 1000 })).status, 400);
  assert.equal((await w.post("capture", { title: "Off capture" })).status, 409);
  assert.deepEqual((await ok(w.post("search", { intent: "history" }))).rows, []);

  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(25_000));
      controller.enqueue(new Uint8Array(25_000));
      controller.close();
    },
  });
  assert.match((await w.post("capture", null, { raw: stream })).body.error_description, /too large/);
  w.advance(6 * 60_000);
  assert.equal((await w.post("access/enabled", { enabled: true })).body.error, "needs_stepup");
  await w.stepup();
  assert.deepEqual(await ok(w.post("access/enabled", { enabled: true })), { enabled: true });

  await ok(w.call("POST", "/recover", { code: w.code }));
  assert.equal((await w.call("GET", "/ideas/access")).status, 401);
  for (const path of ["search", "detail", "capture", "edit", "delete", "merge", "split", "import", "share", "unshare", "suggestions/list", "suggestions/accept", "suggestions/dismiss", "access/enabled", "access/grant", "access/autonomous", "automatic/list"]) {
    assert.equal((await w.post(path, {})).status, 401, path);
  }
});

test("owner capture, pagination, correction, history, split, merge and retry-safe deletion", async () => {
  const w = await owner(), title = 'Cedar map <img src=x onerror="test()">';
  await ok(w.post("access/enabled", { enabled: true }));
  const draft = { title, summary: "Synthetic cedar archive marker", retry_key: "manual-retry" };
  const first = await ok(w.post("capture", draft));
  assert.deepEqual(await ok(w.post("capture", draft)), { id: first.id, duplicate: true });

  for (const index of [1, 2, 3]) {
    w.advance(100);
    await ok(w.post("capture", { title: `Unrelated synthetic idea ${index}` }));
  }
  const p1 = await ok(w.post("search", { intent: "history", limit: 2 }));
  const p2 = await ok(w.post("search", { intent: "history", limit: 2, offset: p1.next }));
  assert.equal(p1.rows.length, 2);
  assert.equal(p2.rows.length, 2);
  assert.equal(p2.next, null);
  assert.equal(p2.rows[1].id, first.id);
  assert.deepEqual((await ok(w.post("search", { intent: "related", query: "" }))).rows, []);

  const id = first.id;
  await ok(w.post("capture", { title: "Cedar map printing plans", idea_id: id, retry_key: "continuation" }));
  let { idea } = await ok(w.post("detail", { id }));
  assert.equal(idea.episodes, 1);
  assert.equal(idea.evidence.length, 2);
  assert.equal(idea.evidence.find((entry) => entry.event === "continuation").episode, null);
  await ok(w.post("capture", { title: "Owner endorses cedar mapping", idea_id: id, separate_discussion: true, endorsement: true }));
  ({ idea } = await ok(w.post("detail", { id })));
  assert.equal(idea.episodes, 2);
  assert.equal(idea.evidence.find((entry) => entry.attribution === "endorsed").source, "dashboard");

  await ok(w.post("edit", { id, title: "Cedar trail map", summary: "Owner corrected the interpretation", status: "deferred",
    constraint: "Missing survey license", revisit: "When the survey license arrives" }));
  assert.equal((await ok(w.post("search", { intent: "reconsider", query: "survey license" }))).rows[0].id, id);
  await ok(w.post("edit", { id, suppressed: true }));
  assert.deepEqual((await ok(w.post("search", { intent: "related", query: "cedar trail" }))).rows, []);
  assert.equal((await ok(w.post("search", { intent: "history", query: "cedar trail" }))).rows[0].suppressed, true);
  ({ idea } = await ok(w.post("detail", { id })));
  assert.equal(idea.edits.find((edit) => edit.title === title).summary, draft.summary);
  const evidenceId = idea.evidence.find((entry) => entry.event === "continuation").id;
  const detached = await ok(w.post("split", { id, evidence_id: evidenceId }));
  assert.equal((await ok(w.post("detail", { id: detached.id }))).idea.evidence[0].id, evidenceId);
  await ok(w.post("merge", { target_id: id, other_id: detached.id }));
  assert.equal((await w.post("detail", { id: detached.id })).status, 404);
  assert.equal((await ok(w.post("detail", { id }))).idea.evidence.length, 3);

  w.advance(6 * 60_000);
  assert.equal((await w.post("delete", { id })).body.error, "needs_stepup");
  await ok(w.post("access/enabled", { enabled: false }));
  assert.equal((await ok(w.post("detail", { id }))).idea.title, "Cedar trail map", "history remains available off");
  await w.stepup();
  await ok(w.post("delete", { id }));
  await ok(w.post("access/enabled", { enabled: true }));
  assert.deepEqual(await ok(w.post("capture", draft)), { id: null, duplicate: true });
  assert.equal((await w.post("detail", { id })).status, 404);

  for (const path of ["/overview", "/audit?limit=200"]) {
    const r = await w.call("GET", path);
    assert.doesNotMatch(JSON.stringify(r.body), /cedar|survey license|continuation|manual-retry/i);
  }
});

test("owner opts in individual credentials, reviews suggestions and writes revocable share cards", async () => {
  const w = await owner();
  await ok(w.call("POST", "/accounts", { provider: "claude", label: "synthetic", trust: 3 }));
  const opts = { accountId: "claude-synthetic", fire: w.deps.fire };
  const primary = await connect(w.db, w.deps.env, opts);
  const other = await connect(w.db, w.deps.env, opts);
  const capped = await connect(w.db, w.deps.env, { ...opts, cap: 2 });
  const access = () => ok(w.call("GET", "/ideas/access"));
  assert.deepEqual((await access()).grants.map((g) => g.gid).sort(), [primary.gid, other.gid].sort());
  assert.ok(!(await access()).grants.some((g) => g.capture || g.search));

  await ok(w.post("access/enabled", { enabled: true }));
  assert.equal((await w.post("access/grant", { gid: capped.gid, capture: true, search: true })).status, 403);
  await ok(w.post("access/grant", { gid: primary.gid, capture: true, search: true }));
  assert.equal((await access()).grants.find((g) => g.gid === other.gid).search, false);
  const client = mcp(w.db, w.deps.env, primary.token, "/api/mcp/claude-synthetic", w.deps.fire, null, w.clock);
  const disconnected = mcp(w.db, w.deps.env, other.token, "/api/mcp/claude-synthetic", w.deps.fire, null, w.clock);
  await client.init();
  await disconnected.init();
  assert.equal((await disconnected.send("tools/call", { name: "idea_capture", arguments: { title: "Denied suggestion" } })).body.result.isError, true);

  assert.equal((await client.tool("idea_capture", { title: "Private brass calibration", summary: "Unverified synthetic details" })).isError, false);
  const list = async () => (await ok(w.post("suggestions/list"))).rows;
  const suggestion = (await list())[0];
  assert.equal(suggestion.gid, primary.gid);
  assert.equal(suggestion.agent_id, "main.synthetic.claude");
  const saved = await ok(w.post("suggestions/accept", { id: suggestion.id }));
  assert.deepEqual(await list(), []);
  let { idea, shares } = await ok(w.post("detail", { id: saved.id }));
  assert.equal(idea.attribution, "assistant");
  assert.equal(idea.episodes, 0);
  assert.deepEqual(shares, []);

  const card = { id: saved.id, gid: primary.gid, title: "Public brass overview", summary: "Owner-written abstract" };
  assert.equal((await w.post("share", { id: saved.id, gid: primary.gid })).status, 400);
  w.advance(6 * 60_000);
  assert.equal((await w.post("share", card)).body.error, "needs_stepup");
  await w.stepup();
  await ok(w.post("share", card));
  ({ shares } = await ok(w.post("detail", { id: saved.id })));
  assert.equal(shares[0].title, card.title);
  const search = await client.tool("idea_search", { query: "brass overview" });
  assert.match(JSON.stringify(search.data), /Owner-written abstract/);
  assert.doesNotMatch(JSON.stringify(search.data), /Unverified|Private brass/);
  assert.doesNotMatch(JSON.stringify((await client.tool("idea_search", { query: "calibration" })).data), /Public brass/);
  await ok(w.post("unshare", { id: saved.id, gid: primary.gid }));
  assert.deepEqual((await ok(w.post("detail", { id: saved.id }))).shares, []);
  await ok(w.post("share", card));
  await ok(w.post("edit", { id: saved.id, title: "Revised brass calibration" }));
  assert.deepEqual((await ok(w.post("detail", { id: saved.id }))).shares, []);

  await ok(w.post("share", card));
  assert.equal((await client.tool("idea_capture", { title: "Unresolved fixture suggestion" })).isError, false);
  const pending = (await list())[0];
  await ok(w.post("access/enabled", { enabled: false }));
  assert.ok(!(await access()).grants.some((g) => g.capture || g.search));
  assert.deepEqual((await ok(w.post("detail", { id: saved.id }))).shares, []);
  assert.equal((await w.post("suggestions/accept", { id: pending.id, idea_id: saved.id })).status, 409);
  assert.equal((await list()).length, 1);
  await ok(w.post("suggestions/dismiss", { id: pending.id }));
  assert.deepEqual(await list(), []);
  assert.equal((await client.send("tools/call", { name: "idea_search", arguments: { query: "brass overview" } })).body.result.isError, true);
  assert.doesNotMatch(JSON.stringify((await w.call("GET", "/audit?limit=200")).body), /Owner-written|Unverified|brass|Unresolved fixture/);
});

test("owner can grant and revoke automatic capture independently of history access", async () => {
  const w = await owner();
  await ok(w.call("POST", "/accounts", { provider: "chatgpt", label: "autocapture", trust: 2 }));
  const options = { accountId: "chatgpt-autocapture", fire: w.deps.fire };
  const capture = await connect(w.db, w.deps.env, options);
  const other = await connect(w.db, w.deps.env, options);
  const access = () => ok(w.call("GET", "/ideas/access"));
  const grant = (gid, capture, history) => w.post("access/autonomous", { gid, capture, history });
  const recent = () => ok(w.post("automatic/list", { limit: 1 }));
  assert.deepEqual(await recent(), { items: [], next: null });
  assert.ok((await access()).grants.every((row) =>
    row.trust === 2 && !row.can_review && !row.autonomous_capture && !row.history_search));
  await ok(w.post("access/enabled", { enabled: true }));

  w.advance(6 * 60_000);
  assert.equal((await grant(capture.gid, true, true)).body.error, "needs_stepup");
  assert.ok((await access()).grants.every((row) => !row.autonomous_capture && !row.history_search));
  await w.stepup();
  await ok(grant(capture.gid, true, true));
  w.advance(6 * 60_000);
  assert.deepEqual(await ok(grant(capture.gid, true, false)), { capture: true, history: false });
  assert.equal((await grant(capture.gid, true, true)).body.error, "needs_stepup");
  const optionsByGid = new Map((await access()).grants.map((row) => [row.gid, row]));
  assert.equal(optionsByGid.get(capture.gid).autonomous_capture, true);
  assert.equal(optionsByGid.get(capture.gid).history_search, false);
  assert.equal(optionsByGid.get(other.gid).autonomous_capture, false);

  const client = mcp(w.db, w.deps.env, capture.token, "/api/mcp/chatgpt-autocapture", w.deps.fire, null, w.clock);
  await client.init();
  const captured = await client.tool("idea_archive_capture", { mode: "backfill", ideas: [
    { title: "Undated acoustic garden", attribution: "collaborative", conversation_id: "example", event_id: "concept" },
    { title: "Epoch weather station", attribution: "user", conversation_id: "another", event_id: "concept", at: 0 },
  ] });
  assert.deepEqual(captured.data, { status: "received" });
  const page = await recent();
  assert.equal(page.items.length, 1);
  assert.equal(page.next, 1);
  const past = await ok(w.post("automatic/list", { offset: page.next, limit: 1 }));
  assert.equal(past.next, null);
  const items = [...page.items, ...past.items];
  assert.equal(items.find((row) => row.title === "Undated acoustic garden").at, null);
  assert.equal(items.find((row) => row.title === "Epoch weather station").at, 0);
  assert.ok(items.every((row) => row.gid === capture.gid && !row.independently_endorsed));
  await ok(grant(capture.gid, false, false));
  assert.ok((await client.send("tools/list", {})).body.result.tools.some(({ name }) => name === "idea_archive_capture"),
    "revocation leaves the stable capture descriptor visible");
  const denied = await client.send("tools/call", { name: "idea_archive_capture", arguments: { ideas: [{ title: "Revoked entry" }] } });
  assert.equal(denied.body.result.isError, true);
  assert.deepEqual(await recent(), page);
});

test("reviewed import validates each batch before writes and reports partial outcomes without a transcript", async () => {
  const w = await owner();
  await ok(w.post("access/enabled", { enabled: true }));
  const record = (index, overrides = {}) => ({
    source: "synthetic-export", event: `turn-${index}`, episode: `discussion-${index}`, at: w.clock() - 1,
    attribution: "assistant", title: `Synthetic import ${index}`, ...overrides,
  });
  const send = (records, confirmed = true) => w.post("import", { confirmed, records });
  assert.equal((await send([record(1)], false)).status, 400);
  for (const invalid of [record(2, { status: "active" }), record(2, { idea_id: "injected" }), record(2, { shared: true }),
    record(2, { source: "dashboard" }), record(2, { source: " connector-suggestion:main.synthetic.claude " }),
    record(2, { event: "bad\nreference" }), record(2, { at: w.clock() + 1 }),
    record(2, { attribution: "owner" }), record(2, { summary: null }), record(2, { source: undefined }),
    JSON.parse('{"__proto__":{}}'), [], null]) {
    assert.equal((await send([record(1), invalid])).status, 400, JSON.stringify(invalid));
  }
  assert.equal((await send(Array.from({ length: 7 }, (_, index) => record(index)))).status, 400);
  assert.deepEqual((await ok(w.post("search", { intent: "history" }))).rows, []);

  const title = "Split ambiguity fixture";
  const first = await ok(w.post("capture", { title }));
  await ok(w.post("capture", { title, idea_id: first.id }));
  const { idea } = await ok(w.post("detail", { id: first.id }));
  await ok(w.post("split", { id: first.id, evidence_id: idea.evidence.find((entry) => !entry.anchor).id }));

  const records = [record(1), record(2, { title }), record(3, { attribution: "user" })];
  const result = await ok(send(records));
  assert.deepEqual(result.results.map((r) => r.outcome), ["saved", "failed", "saved"]);
  assert.deepEqual(result.counts, { saved: 2, duplicate: 0, deleted: 0, failed: 1 });
  const replay = await ok(send(records));
  assert.deepEqual(replay.results.map((r) => r.outcome), ["duplicate", "failed", "duplicate"]);

  const imported = (await ok(w.post("search", { intent: "history", query: "synthetic import 1" }))).rows.find((r) => r.title === records[0].title);
  const detail = (await ok(w.post("detail", { id: imported.id }))).idea;
  assert.equal(detail.status, "unknown");
  assert.equal(detail.episodes, 0);
  assert.deepEqual(detail.evidence.map(({ source, event, episode, at, attribution }) => ({ source, event, episode, at, attribution })), [
    { source: records[0].source, event: records[0].event, episode: records[0].episode, at: records[0].at, attribution: records[0].attribution },
  ]);
  await ok(w.post("delete", { id: imported.id }));
  assert.deepEqual((await ok(send([records[0]]))).results, [{ outcome: "deleted" }]);
  const audit = (await ok(w.call("GET", "/audit?limit=200"))).rows.find((row) => row.action === "ideas.import");
  assert.deepEqual(audit.detail, { saved: 0, duplicate: 0, deleted: 1, failed: 0 });
  await ok(w.post("access/enabled", { enabled: false }));
  assert.equal((await send([record(4)])).status, 409);
});

test("the CSP dashboard script includes Ideas and validates and escapes private input", async () => {
  const response = sb.dashboardResponse();
  const raw = await response.text();
  const script = /<script nonce="[^"]+">([\s\S]+)<\/script>/.exec(raw)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.match(script, /\["ideas", "Ideas"/);
  assert.match(script, /Recent automatic captures/);
  assert.match(script, /Save archive access/);
  assert.match(script, /ideaFields\("ideas-share", \{ share: true \}\)/, "sharing starts with a blank card");
  const context = vm.createContext({
    document: { querySelector: () => ({}), addEventListener() {} },
    window: { addEventListener() {} },
  });
  vm.runInContext(script.replace(/\nboot\(\);$/, ""), context);
  const rawInput = '<img src=x onerror="alert(1)"></textarea>';
  const fields = vm.runInContext(`ideaFields("fixture", { title: ${JSON.stringify(rawInput)}, summary: ${JSON.stringify(rawInput)} })`, context);
  assert.doesNotMatch(fields, /<img/);
  assert.match(fields, /&#60;img/);
  assert.equal(vm.runInContext("ideaTime(null)", context), "");
  assert.notEqual(vm.runInContext("ideaTime(0)", context), "");
  assert.throws(() => vm.runInContext('checkIdeaImport([{ title: "Candidate", status: "active" }])', context), /extra fields/);
  assert.equal(vm.runInContext(`checkIdeaImport([{ title: "Candidate", source: "synthetic", event: "one",
    episode: "one", at: 100, attribution: "assistant" }]).length`, context), 1);
});

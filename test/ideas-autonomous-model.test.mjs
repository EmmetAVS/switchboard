import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { connect, env, freshDb, mcp, sb } from "./helpers.mjs";

const fixture = (name) => readFile(new URL(`./fixtures/ideas/${name}.json`, import.meta.url), "utf8").then(JSON.parse);
const captureTool = "idea_archive_capture";
const selectionPath = process.env.SWITCHBOARD_IDEAS_SELECTION;
const jsonBytes = (value) => Buffer.byteLength(JSON.stringify(value));
const matches = (pattern, value) => new RegExp(pattern, "iu").test(value ?? "");

async function storageBytes(db) {
  const { bytes } = await db.first(`SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat
    WHERE name IN (SELECT name FROM sqlite_schema WHERE tbl_name LIKE 'idea%' OR tbl_name = 'audit')`);
  return bytes;
}

test("blind model capture choices replay through a Trusted MCP connector", async () => {
  const [conversations, gold, selection] = await Promise.all([
    fixture("autonomous-conversations"),
    fixture("autonomous-gold"),
    selectionPath ? readFile(selectionPath, "utf8").then(JSON.parse) : fixture("autonomous-luna-revised"),
  ]);
  assert.ok(Array.isArray(selection));
  const conversationIds = new Set(conversations.map(({ id }) => id));
  const decisions = new Map();
  for (const { id, calls } of selection) {
    assert.ok(conversationIds.has(id) && !decisions.has(id) && Array.isArray(calls), `invalid decision for ${id}`);
    decisions.set(id, calls);
  }

  const db = await freshDb(), e = env(), clock = () => Date.now();
  await sb.createAccount(db, { provider: "chatgpt", label: "synthetic", trust: 2 });
  const accountId = "chatgpt-synthetic";
  const grant = await connect(db, e, { accountId });
  const client = mcp(db, e, grant.token, `/api/mcp/${accountId}`, undefined, null, clock);
  const baselineInit = await client.init();
  await sb.setIdeaAccessEnabled(db, true, clock);
  await sb.setAutonomousIdeaAccess(db, grant.gid, { capture: true, history: false }, true, clock);
  const init = await client.init(), listing = await client.send("tools/list", {});
  assert.equal(init.status, 200);
  assert.equal(listing.status, 200);
  const tool = listing.body.result.tools.find(({ name }) => name === captureTool);
  assert.ok(tool);
  const before = await storageBytes(db);

  const tally = {
    conversations: conversations.length, meaningfulIdeas: Object.values(gold).flat().length,
    negativeConversations: 0, negativeConversationsWithCapture: 0, matchingIdeas: 0, correctAttribution: 0,
    unmatchedCaptures: 0, captureCalls: 0, unrelatedCalls: 0, unnecessaryCaptureCalls: 0,
    rejectedCalls: 0, submittedIdeas: 0, duplicateCandidates: 0, requestBytes: 0, receiptBytes: 0,
    guidanceBytes: Buffer.byteLength(init.body.result.instructions ?? "") - Buffer.byteLength(baselineInit.body.result.instructions ?? ""),
    descriptorBytes: jsonBytes(tool),
  };
  const mismatches = [];
  const acceptedCalls = [];
  for (const { id } of conversations) {
    const expected = gold[id] ?? [], matched = new Set();
    if (expected.length === 0) tally.negativeConversations++;
    let negativeWithCapture = false;
    for (const { name, arguments: args } of decisions.get(id) ?? []) {
      if (name !== captureTool) {
        // Record unnecessary selection without executing unrelated tools.
        tally.unrelatedCalls++;
        mismatches.push({ id, unrelatedTool: name });
        continue;
      }
      tally.captureCalls++;
      tally.requestBytes += jsonBytes({ name, arguments: args });
      const response = await client.send("tools/call", { name, arguments: args });
      if (response.status !== 200 || !response.body.result || response.body.result.isError) {
        tally.rejectedCalls++;
        mismatches.push({ id, rejected: response.text });
        continue;
      }
      const receipt = response.body.result.content[0].text;
      assert.deepEqual(JSON.parse(receipt), { status: "received" });
      tally.receiptBytes += Buffer.byteLength(receipt);
      acceptedCalls.push({ name, arguments: args });
      if (expected.length === 0) negativeWithCapture = true;
      let useful = false;
      for (const idea of args.ideas) {
        tally.submittedIdeas++;
        const ideaText = [idea.title, idea.summary, idea.constraint, idea.revisit].join(" ");
        const index = expected.findIndex(({ terms }) => terms.every((term) => matches(term, ideaText)));
        if (index === -1) {
          tally.unmatchedCaptures++;
          mismatches.push({ id, unmatchedCapture: idea.title });
          continue;
        }
        if (matched.has(index)) {
          tally.duplicateCandidates++;
          continue;
        }
        matched.add(index);
        useful = true;
        tally.matchingIdeas++;
        const item = expected[index];
        if (idea.attribution === item.origin) tally.correctAttribution++;
        else mismatches.push({ id, attribution: idea.attribution, expected: item.origin, idea: item.idea });
        for (const key of ["constraint", "revisit"]) {
          if (item[key] && !matches(item[key], ideaText)) mismatches.push({ id, missing: key, idea: item.idea });
        }
      }
      if (!useful) tally.unnecessaryCaptureCalls++;
    }
    if (negativeWithCapture) tally.negativeConversationsWithCapture++;
    expected.forEach(({ idea }, index) => { if (!matched.has(index)) mismatches.push({ id, missedIdea: idea }); });
  }
  const { records, uniqueFingerprints } = await db.first(`SELECT COUNT(*) AS records,
    COUNT(DISTINCT e.fingerprint) AS uniqueFingerprints FROM idea_autonomous_evidence a
    JOIN idea_evidence e ON e.id = a.evidence_id`);
  const count = async (table) => (await db.first(`SELECT COUNT(*) AS n FROM ${table}`)).n;
  const bytesAfterFirstReplay = (await storageBytes(db)) - before;
  for (const call of acceptedCalls) {
    const response = await client.send("tools/call", call);
    assert.equal(response.status, 200);
    assert.equal(Boolean(response.body.result.isError), false);
  }
  const observationsAddedByRetries = await count("idea_autonomous_evidence") - records;
  const metrics = {
    ...tally, storedObservations: records, storedRepeatedFingerprints: records - uniqueFingerprints,
    incrementalAllocatedSqliteBytes: bytesAfterFirstReplay, observationsAddedByRetries,
    switchboardApprovals: await count("approvals") + await count("owner_requests"),
    approximateFeatureProtocolTokens: Math.ceil((tally.guidanceBytes + tally.descriptorBytes + tally.requestBytes + tally.receiptBytes) / 4),
    mismatches,
  };
  console.log(JSON.stringify(metrics, null, 2));
  assert.equal(metrics.switchboardApprovals, 0);
  assert.equal(observationsAddedByRetries, 0);
  assert.ok(records <= tally.submittedIdeas);
  if (!selectionPath) {
    assert.equal(tally.rejectedCalls, 0);
    assert.equal(tally.negativeConversationsWithCapture, 0);
    assert.equal(records, 12);
    assert.equal(tally.correctAttribution, 12);
    assert.deepEqual(mismatches, []);
  }
});

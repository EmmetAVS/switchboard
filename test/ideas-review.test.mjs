import assert from "node:assert/strict";
import test from "node:test";
import { env, freshDb, sb } from "./helpers.mjs";

const now = Date.UTC(2026, 7, 1);
const clock = () => now;
const day = 86_400_000;

function evidence(title, event, attribution = "user") {
  return { title, source: "synthetic-review", event, episode: event, at: now - day, attribution };
}

async function ownerPost(db) {
  const localEnv = env();
  const session = await sb.newSession(db, "full", now);
  await sb.setIdeaAccessEnabled(db, true, clock);
  return async (path, body) => {
    const response = await sb.handleOwner({ db, env: localEnv, publicUrl: localEnv.PUBLIC_URL, clock, version: "test", mail: null },
      new Request(`${localEnv.PUBLIC_URL}/api/owner/ideas/${path}`, {
        method: "POST",
        headers: {
          "content-type": "application/json", "x-switchboard": "owner", origin: localEnv.PUBLIC_URL,
          cookie: sb.sessionCookie(session).split(";")[0],
        },
        body: JSON.stringify(body),
      }));
    return { status: response.status, result: await response.json() };
  };
}

test("merging keeps owner closure and suppression when the destination has weaker controls", async () => {
  const db = await freshDb();
  const cases = [
    { title: "Terra cotta gutters", patch: { status: "abandoned" } },
    { title: "Ceramic orchard tags", patch: { status: "rejected" } },
    { title: "Moss specimen labels", patch: { suppressed: true } },
  ];
  for (const { title, patch } of cases) {
    const target = await sb.captureIdea(db, evidence(title, `${title}-target`), clock);
    const source = await sb.captureIdea(db, evidence(`${title} alternative`, `${title}-source`), clock);
    await sb.editIdea(db, source.id, patch, clock);

    const recommend = () => sb.searchIdeas(db, { intent: "recommend", query: title }, clock);
    assert.deepEqual(await recommend(), []);
    await sb.mergeIdeas(db, target.id, source.id, clock);

    const merged = await sb.getIdea(db, target.id);
    assert.equal(merged.evidence.length, 2);
    if (patch.status) assert.equal(merged.status, patch.status);
    if (patch.suppressed) assert.equal(merged.suppressed, true);
    assert.deepEqual(await recommend(), []);
  }
});

test("splitting original evidence cannot leave its current content and attribution on the parent", async () => {
  const db = await freshDb();
  const origin = evidence("Velvet drawer mnemonic", "origin", "assistant");
  const target = await sb.captureIdea(db, origin, clock);
  await sb.captureIdea(db, { ...evidence("Seed envelope organizer", "separate"), idea_id: target.id }, clock);
  const before = await sb.getIdea(db, target.id);
  const anchor = before.evidence.find((entry) => entry.event === origin.event);

  let split;
  try {
    split = await sb.splitIdea(db, target.id, anchor.id, clock);
  } catch (error) {
    assert.equal(error.code, "conflict");
    assert.match(error.message, /other|different|another/i);
    assert.deepEqual(await sb.getIdea(db, target.id), before);
    return;
  }

  const parent = await sb.getIdea(db, target.id);
  assert.notEqual(parent.title, origin.title);
  assert.notEqual(parent.attribution, origin.attribution);
  await sb.deleteIdea(db, split.id, clock);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "history", query: origin.title }, clock), []);
  const after = await sb.getIdea(db, target.id);
  assert.doesNotMatch(JSON.stringify(after), /Velvet drawer mnemonic/);
  assert.deepEqual(await sb.captureIdea(db, origin, clock), { id: null, duplicate: true });
});

test("owner import rejects a record that claims the connector suggestion namespace", async () => {
  const db = await freshDb();
  const post = await ownerPost(db);
  const { status, result } = await post("import", { confirmed: true, records: [
    evidence("Legitimate synthetic entry", "valid"),
    { ...evidence("Forged synthetic entry", "forged", "endorsed"), source: "connector-suggestion:main.synthetic.claude" },
  ] });
  assert.equal(status, 400, JSON.stringify(result));
  assert.match(result.error_description, /source|provenance/i);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "history" }, clock), []);
});

test("an identical quick capture cannot manufacture independent discussion", async () => {
  const db = await freshDb();
  const post = await ownerPost(db);
  const title = "Peg board for seed sorting";
  const first = await post("capture", { title, retry_key: "first-save" });
  const second = await post("capture", { title, retry_key: "later-save" });

  assert.equal(first.status, 200);
  assert.equal(second.status, 200);
  assert.equal(second.result.id, first.result.id);
  assert.ok((await sb.getIdea(db, first.result.id)).episodes <= 1);
  assert.deepEqual(await sb.searchIdeas(db, { intent: "recommend", query: title }, clock), []);
});

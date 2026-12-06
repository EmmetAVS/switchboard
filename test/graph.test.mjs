// The Graph page's data: nodes and edges as of a time, and a paginated history for the slider (migration 0008).
import test from "node:test";
import assert from "node:assert/strict";
import { sb, freshDb } from "./helpers.mjs";

const owner = { id: "owner", effective: 3, provenance: 3 };
const at = (n) => () => n;

test("links are recorded at write time and never removed; the graph is as of a time", async () => {
  const db = await freshDb();
  await sb.createNote(db, owner, { path: "concepts/alpha", description: "Alpha idea", body: "Starts alone." }, at(1000));
  await sb.createNote(db, owner, { path: "areas/beta", description: "Beta area", body: "See [[alpha]] and [[concepts/missing]]." }, at(2000));
  await sb.appendEntry(db, owner, { path: "concepts/alpha", body: "Now relates to [[beta]], and again [[Beta]]." }, at(3000));
  await sb.createNote(db, owner, { path: "people/gamma", description: "Gamma", body: "x", state: "Works with [[alpha]]." }, at(4000));
  await sb.setState(db, owner, { path: "areas/beta", state: "No links here." }, at(5000));

  const g0 = await sb.graphAt(db, 500);
  assert.deepEqual(g0.nodes, []); assert.deepEqual(g0.edges, []);
  const g1 = await sb.graphAt(db, 1500);
  assert.deepEqual(g1.nodes.map((n) => n.id), ["alpha"]); assert.deepEqual(g1.edges, []);
  const g2 = await sb.graphAt(db, 2500);
  assert.deepEqual(g2.nodes.map((n) => n.id), ["alpha", "beta"]);
  assert.deepEqual(g2.edges, [["alpha", "beta"]], "beta -> alpha; the link to a note that does not exist is not an edge");
  const g4 = await sb.graphAt(db, 4500);
  assert.deepEqual(g4.edges, [["alpha", "beta"], ["alpha", "gamma"]], "links in the state count");
  const g5 = await sb.graphAt(db, 9999);
  assert.deepEqual(g5.edges, [["alpha", "beta"], ["alpha", "gamma"]], "rewriting a state never removes an edge");
  const a = g5.nodes.find((n) => n.id === "alpha");
  assert.equal(a.folder, "concepts"); assert.equal(a.title, "Alpha idea"); assert.equal(a.min_read, 1);
  assert.ok(a.size > g1.nodes[0].size, "size grows with what was written");
  assert.equal(g1.nodes[0].size, "Starts alone.".length, "size as of the time asked");
  assert.equal(g5.nodes.find((n) => n.id === "gamma").folder, "people");
});

test("private notes are in the owner's graph, marked with their level", async () => {
  const db = await freshDb();
  await sb.createNote(db, owner, { path: "concepts/secret", description: "d", body: "b", minRead: 3 }, at(10));
  assert.equal((await sb.graphAt(db, 20)).nodes[0].min_read, 3);
});

test("history pages through entries newest first with a cursor", async () => {
  const db = await freshDb();
  await sb.createNote(db, owner, { path: "concepts/h", description: "h", body: "e0" }, at(100));
  for (let i = 1; i <= 7; i++) await sb.appendEntry(db, owner, { path: "concepts/h", body: `e${i}` }, at(100 + i * 10));
  const p1 = await sb.graphHistory(db, { limit: 3 });
  assert.deepEqual(p1.events.map((e) => e.at), [170, 160, 150]); assert.ok(p1.next);
  assert.equal(p1.first_at, 100); assert.equal(p1.last_at, 170);
  const p2 = await sb.graphHistory(db, { limit: 3, before: p1.next });
  assert.deepEqual(p2.events.map((e) => e.at), [140, 130, 120]);
  const p3 = await sb.graphHistory(db, { limit: 3, before: p2.next });
  assert.deepEqual(p3.events.map((e) => e.at), [110, 100]); assert.equal(p3.next, null);
  assert.equal(p3.events[0].note, "concepts/h"); assert.equal(p3.events[0].author, "owner");
  assert.equal((await sb.graphHistory(db, { limit: 9999 })).events.length, 8, "the limit is capped, not an error");
});

test("a document's card links its notes in the graph", async () => {
  const db = await freshDb();
  await sb.createNote(db, owner, { path: "areas/school", description: "School", body: "x" }, at(1));
  const docs = { db, bucket: (await import("./helpers.mjs")).memBucket(), clock: () => 50 };
  await sb.storeDoc(docs, { id: "owner", effective: 3, provenance: 3, canPrivate: true }, { name: "syllabus.txt", bytes: new TextEncoder().encode("hello syllabus"), links: ["areas/school"] });
  const g = await sb.graphAt(db, 100);
  assert.ok(g.nodes.some((n) => n.id === "syllabus" && n.folder === "docs"));
  assert.deepEqual(g.edges, [["school", "syllabus"]]);
});

test("each graph request is one D1 round trip (Workers Free: about 0.7 ms each)", async () => {
  const raw = await freshDb(); let n = 0;
  const db = { ...raw, all: (...a) => (n++, raw.all(...a)), first: (...a) => (n++, raw.first(...a)), run: (...a) => (n++, raw.run(...a)), batch: (...a) => (n++, raw.batch(...a)) };
  await sb.createNote(raw, owner, { path: "concepts/a", description: "a", body: "x [[b]]" }, at(1));
  n = 0; await sb.graphAt(db, 10); assert.equal(n, 1, "graphAt");
  n = 0; await sb.graphHistory(db, { limit: 50 }); assert.equal(n, 1, "graphHistory");
});

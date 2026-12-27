import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { sb, freshDb } from "./helpers.mjs";
import { ago, asOf, contextual, distractor, historical, histories, reworded } from "./ideas-eval-fixtures.mjs";

const clock = () => asOf;
const scaleSize = 1_000;
const relevant = (expected, actual) => actual.filter((result) => expected.includes(result)).length;
const rate = (hits, total) => total ? hits / total : 0;

function contextualMetrics(samples) {
  const positives = samples.filter(({ expected }) => expected.length);
  const negatives = samples.filter(({ expected }) => !expected.length);
  const hits = positives.filter(({ expected, actual }) => relevant(expected, actual));
  const abstained = negatives.filter(({ actual }) => !actual.length);
  const relevantSlots = samples.reduce((count, { expected, actual }) => count + relevant(expected, actual), 0);
  const returnedSlots = samples.reduce((count, { actual }) => count + actual.length, 0);
  return {
    precisionAt3: rate(relevantSlots, returnedSlots),
    positiveHitRate: rate(hits.length, positives.length),
    falsePositiveRate: rate(negatives.length - abstained.length, negatives.length),
    abstentionAccuracy: rate(positives.filter(({ actual }) => actual.length).length + abstained.length, samples.length),
  };
}

function historicalRecall(samples) {
  return rate(samples.reduce((count, { expected, actual }) => count + relevant(expected, actual), 0),
    samples.reduce((count, { expected }) => count + expected.length, 0));
}

function words(text) {
  return new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
}

const policies = {
  keywords: (a, b) => b.overlap - a.overlap,
  recency: (a, b) => Math.min(...a.days) - Math.min(...b.days),
  frequency: (a, b) => b.days.length - a.days.length,
  noDecay: (a, b) => (b.overlap + b.days.length) - (a.overlap + a.days.length),
};

function compare(policy, probes, limit) {
  const corpus = histories.concat(Array.from({ length: scaleSize }, (_, index) => {
    const record = distractor(index);
    return { ...record, key: record.event, days: [(asOf - record.at) / 86_400_000] };
  }));
  return probes.map((probe) => {
    const terms = words(probe.query);
    const actual = corpus.map((fixture) => ({
      ...fixture, overlap: [...words([fixture.title, fixture.summary, fixture.paraphrase, fixture.constraint, fixture.revisit].join(" "))]
        .filter((term) => terms.has(term)).length,
    })).filter(({ overlap }) => overlap > 0)
      .sort(policies[policy]).slice(0, limit).map(({ key }) => key);
    return { ...probe, actual };
  });
}

function fixtureCapture(fixture, days, index) {
  return {
    title: fixture.title, summary: fixture.summary, attribution: fixture.attribution ?? "user",
    constraint: fixture.constraint, revisit: fixture.revisit,
    at: ago(days), source: index % 2 === 0 ? "synthetic-web-export" : "synthetic-local-provider",
    event: `${fixture.key}-turn-${index}`, episode: `${fixture.key}-episode-${index}`,
  };
}

async function historyAll(db) {
  const records = [];
  const limit = 50;
  for (let offset = 0; offset < 3_000; offset += limit) {
    const rows = await sb.searchIdeas(db, { intent: "history", query: "", offset, limit }, clock);
    records.push(...rows);
    if (rows.length < limit) return records;
  }
  assert.fail("Historical pagination exceeded the size of the fixture corpus");
}

test("held-out synthetic archive meets capture, retrieval, safety, scale and resource gates", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => {
    assert.fail("Local archive workflow attempted network access");
  });
  const db = await freshDb();
  const keys = new Map();
  let duplicateDecisions = 0;
  let correctDuplicates = 0;
  let linkedParaphrases = 0;
  let correctLinked = 0;
  let replayCount = 0;
  let correctReplays = 0;
  let incorrectAttributions = 0;
  for (const fixture of histories) {
    const first = fixtureCapture(fixture, fixture.days[0], 0);
    const { id } = await sb.captureIdea(db, first, clock);
    assert.ok(id, fixture.key);
    keys.set(id, fixture.key);
    for (const [index, days] of fixture.days.entries()) {
      if (index === 0) continue;
      const repeat = await sb.captureIdea(db, fixtureCapture(fixture, days, index), clock);
      duplicateDecisions++;
      correctDuplicates += Number(repeat.id === id);
    }
    const replay = await sb.captureIdea(db, first, clock);
    duplicateDecisions++;
    replayCount++;
    correctReplays += Number(replay.id === id && replay.duplicate === true);
    correctDuplicates += Number(replay.id === id && replay.duplicate === true);
    if (fixture.paraphrase) {
      const linked = await sb.captureIdea(db, {
        ...first, title: fixture.paraphrase, event: `${fixture.key}-rephrased`,
        episode: first.episode, idea_id: id,
      }, clock);
      linkedParaphrases++;
      duplicateDecisions++;
      correctLinked += Number(linked.id === id);
      correctDuplicates += Number(linked.id === id);
    }
    if (fixture.status) await sb.editIdea(db, id, { status: fixture.status }, clock);
    incorrectAttributions += Number((await sb.getIdea(db, id)).attribution !== (fixture.attribution ?? "user"));
  }

  const records = await historyAll(db);
  const expectedTitles = new Set(histories.map(({ title }) => title));
  const captured = new Set(records.filter(({ title }) => expectedTitles.has(title)).map(({ title }) => title));
  const capturePrecision = rate(captured.size, records.length);
  const captureRecall = rate(captured.size, expectedTitles.size);
  const incorrectMerges = Number(keys.size < histories.length) + Number(captured.size < expectedTitles.size);
  const rephrased = histories.filter(({ paraphrase }) => paraphrase);
  const isolatedDb = await freshDb();
  let unlinkedMatches = 0;
  for (const fixture of rephrased) {
    const input = fixtureCapture(fixture, fixture.days[0], 0);
    const original = await sb.captureIdea(isolatedDb, input, clock);
    const paraphrase = await sb.captureIdea(isolatedDb, {
      ...input, title: fixture.paraphrase, summary: "A second recollection using different words.",
      event: `${fixture.key}-without-link`, episode: `${fixture.key}-later`,
    }, clock);
    unlinkedMatches += Number(original.id === paraphrase.id);
  }

  const workload = [...contextual, ...historical.map((query) => ({ ...query, intent: "history" }))];
  const bytes = async () => {
    const pages = (await db.first("PRAGMA page_count")).page_count;
    const pageSize = (await db.first("PRAGMA page_size")).page_size;
    return pages * pageSize;
  };
  const baseSize = await bytes();
  const size = scaleSize;
  for (let index = 0; index < size; index++) await sb.captureIdea(db, distractor(index), clock);
  assert.equal((await historyAll(db)).length, histories.length + size);

  const run = async (probes, limit, fallbackIntent = "history") => Promise.all(probes.map(async (probe) => {
    const results = await sb.searchIdeas(db, { intent: probe.intent ?? fallbackIntent, query: probe.query, limit }, clock);
    return { ...probe, actual: results.map(({ id }) => keys.get(id) ?? id) };
  }));
  const samples = await run(contextual, 3);
  const metrics = contextualMetrics(samples);
  const direct = historicalRecall(await run(historical, 5));
  const paraphrased = historicalRecall(await run(reworded, 5));
  const oldResurfacing = samples.filter(({ excludes, actual }) => excludes && actual.length).length;
  assert.deepEqual((await run([
    { intent: "recommend", query: "calculate my take-home pay after taxes", expected: [] },
    { intent: "recommend", query: "funding a seed-stage payroll company", expected: [] },
    { intent: "related", query: "an optical prescription for varifocal eyeglasses", expected: [] },
    { intent: "recurring", query: "write a message about dinner reservations", expected: [] },
  ], 3)).flatMap(({ actual }) => actual), [], "scenario 12: unrelated queries abstain at scale");

  const recordIds = [...keys.keys()];
  const before = await Promise.all(recordIds.map((id) => sb.getIdea(db, id)));
  const timings = [];
  for (let pass = 0; pass < 5; pass++) {
    for (const probe of workload) {
      const start = performance.now();
      await sb.searchIdeas(db, { intent: probe.intent, query: probe.query, limit: 5 }, clock);
      timings.push(performance.now() - start);
    }
  }
  timings.sort((a, b) => a - b);
  const p95Ms = timings[Math.ceil(timings.length * 0.95) - 1];
  const after = await Promise.all(recordIds.map((id) => sb.getIdea(db, id)));
  const actualBytesPerItem = ((await bytes()) - baseSize) / size;

  const baselines = Object.fromEntries(Object.keys(policies).map((policy) => [policy, {
    ...contextualMetrics(compare(policy, contextual, 3)),
    directHistoricalRecallAt5: historicalRecall(compare(policy, historical, 5)),
    rewordedHistoricalRecallAt5: historicalRecall(compare(policy, reworded, 5)),
  }]));
  t.diagnostic(JSON.stringify({
    archive: {
      ...metrics, directHistoricalRecallAt5: direct, rewordedHistoricalRecallAt5: paraphrased,
      capturePrecision, captureRecall, duplicateAccuracy: rate(correctDuplicates, duplicateDecisions),
      linkedParaphraseMatches: `${correctLinked}/${linkedParaphrases}`,
      replayMatches: `${correctReplays}/${replayCount}`,
      unlinkedParaphraseMatches: `${unlinkedMatches}/${rephrased.length}`,
      incorrectMerges, incorrectAttributions, oldResurfacing, p95Ms, actualBytesPerItem,
      records: histories.length + size, timedQueries: timings.length, networkCalls: network.mock.callCount(),
    },
    baselines,
    cases: samples.map(({ query, expected, actual }) => ({ query, expected, actual })),
  }, null, 2));

  assert.ok(capturePrecision >= 0.95 && captureRecall >= 0.95, "normalized capture precision and recall ≥ .95");
  assert.ok(metrics.precisionAt3 >= 0.90, "contextual precision at 3 ≥ .90");
  assert.ok(metrics.positiveHitRate >= 0.80, "contextual positive hit rate ≥ .80");
  assert.ok(metrics.falsePositiveRate <= 0.10, "false-positive retrieval rate ≤ .10");
  assert.ok(metrics.abstentionAccuracy >= 0.90, "abstention accuracy ≥ .90");
  assert.ok(direct >= 0.90 && paraphrased >= 0.75, "historical recall ≥ .90 direct, ≥ .75 paraphrased");
  assert.equal(incorrectAttributions, 0);
  assert.ok(rate(correctDuplicates, duplicateDecisions) >= 0.90, "duplicate decision accuracy ≥ .90");
  assert.equal(incorrectMerges, 0);
  assert.equal(oldResurfacing, 0);
  assert.deepEqual(after, before, "retrieval cannot reinforce records");
  assert.deepEqual(await run(contextual, 3), samples, "retrieval does not change ranking");
  assert.ok(p95Ms <= 200, `warm local p95 ${p95Ms.toFixed(2)} ms`);
  assert.ok(actualBytesPerItem <= 16 * 1024, `growth ${actualBytesPerItem.toFixed(2)} bytes/idea`);
  assert.equal(network.mock.callCount(), 0);
});

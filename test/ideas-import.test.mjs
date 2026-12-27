import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractCandidates, MAX_BYTES } from "../scripts/ideas-candidates.mjs";
import { freshDb, sb } from "./helpers.mjs";

const now = Date.UTC(2026, 5, 1);
const fixture = (name) => new URL(`./fixtures/ideas/${name}`, import.meta.url);
const read = (name) => readFileSync(fixture(name), "utf-8");
const extract = (input, format = "neutral", account = "synthetic") => extractCandidates(input, { format, account, now });
const neutral = (messages) => JSON.stringify({ conversations: [{ id: "test", messages }] });
const msg = (id, text, extra) => ({ id, text, at: 1704067200000, role: "user", ...extra });
const cli = (file, options = {}) => spawnSync(process.execPath, [
  fileURLToPath(new URL("../scripts/ideas-import.mjs", import.meta.url)),
  "--format", options.format ?? "chatgpt", "--account", "synthetic",
  ...(options.page === undefined ? [] : ["--page", String(options.page)]), file,
], { encoding: "utf-8", input: options.input, timeout: 5000 });

test("ChatGPT follows the current parent chain and uses the message occurrence time", () => {
  const original = read("chatgpt.json");
  const { candidates, omissions } = extract(original, "chatgpt");
  assert.deepEqual(candidates.map(({ title }) => title), ["Made a public seed exchange map"]);
  assert.equal(candidates[0].at, 1704067220125);
  assert.equal(omissions.invalid, 1, "cycles are excluded");
  const reexport = JSON.parse(original);
  const conversation = reexport[0];
  conversation.title = "New title";
  conversation.current_node = "latest";
  conversation.mapping.latest = {
    parent: "active-answer",
    message: {
      author: { role: "user" }, id: "added-message", create_time: 1704067230,
      content: { content_type: "text", parts: ["What if we made a public seed exchange map?"] },
    },
  };
  const extended = extract(JSON.stringify(reexport.reverse()), "chatgpt").candidates;
  assert.deepEqual(extended[0], candidates[0]);
  assert.equal(extended[1].episode, extended[0].episode);
  assert.notEqual(extended[1].event, extended[0].event);
  conversation.current_node = "inactive-edit";
  const switched = extract(JSON.stringify([conversation]), "chatgpt").candidates[0];
  assert.equal(switched.episode, extended[0].episode);
  assert.notEqual(switched.event, extended[0].event);
  assert.equal(switched.title, "Printed a winter moon calendar");
  delete conversation.current_node;
  assert.deepEqual(extract(JSON.stringify([conversation]), "chatgpt").candidates, []);
});

test("provider and account namespaces separate matching conversation and message IDs", () => {
  const chatgpt = extract(read("chatgpt.json"), "chatgpt").candidates[0];
  const claude = extract(read("claude.json"), "claude").candidates[0];
  const secondAccount = extract(read("chatgpt.json"), "chatgpt", "synthetic-work").candidates[0];
  for (const key of ["source", "event", "episode"]) {
    assert.equal(new Set([chatgpt[key], claude[key], secondAccount[key]]).size, 3);
    assert.doesNotMatch(chatgpt[key], /synthetic|shared-conversation|shared-message/);
  }
  assert.equal(claude.title, chatgpt.title);
  assert.equal(claude.at, Date.parse("2024-02-01T08:30:20.125Z"));
  assert.deepEqual(Object.keys(claude).sort(), ["at", "attribution", "episode", "event", "source", "title"]);
  assert.equal(extract(read("claude.json"), "claude").candidates.length, 1);
});

test("JSONL snapshots ignore mirrors, tools and injected roles and preserve distinct occurrence times", () => {
  const codex = read("codex.jsonl");
  const { candidates } = extract(codex, "codex-jsonl");
  assert.deepEqual(candidates.map(({ title }) => title), ["Made a shared bicycle repair kit", "Made a shared bicycle repair kit"]);
  assert.notEqual(candidates[0].event, candidates[1].event);
  assert.equal(candidates[0].episode, candidates[1].episode);
  const reexport = codex.replace("T09:30:01.125Z", "T10:30:01.125000+01:00");
  assert.deepEqual(extract(reexport, "codex-jsonl").candidates, candidates);
  const claudeCode = extract(read("claude-code.jsonl"), "claude-code-jsonl").candidates;
  assert.deepEqual(claudeCode.map(({ title }) => title), ["Make a color-coded box for spare fasteners"]);
  assert.notEqual(claudeCode[0].episode, candidates[0].episode);
  assert.throws(() => extract(codex + '{"type":"session_meta","payload":{"id":"collision"}}', "codex-jsonl"), /conflicting codex session/i);
  assert.throws(() => extract('{"type":"Stop","transcript_path":"/tmp/missing"}', "claude-code-jsonl"), /unrecognized transcript/i);
});

test("neutral imports reject invalid dates, roles and status claims without resolving embedded paths", () => {
  const { candidates, omissions } = extract(read("neutral.json"));
  assert.deepEqual(candidates.map(({ title }) => title), ["Make a shadow clock in the courtyard", "Make a portable field guide"]);
  assert.ok(candidates.every((candidate) => candidate.attribution === "user" && !Object.hasOwn(candidate, "status")));
  assert.doesNotMatch(JSON.stringify(candidates), /transcript_path|shared-episode|endorsed/);
  assert.equal(omissions.invalid, 2);
  assert.equal(omissions.other, 2);
  assert.equal(extract(read("claude.json").replace("2024-02-01T09:30:20.125", "2024-02-31T09:30:20.125"), "claude").candidates.length, 0);
  const row = msg("dedup", "What if we built a sundial from scrap iron?");
  const repeated = extract(neutral([row, row]));
  assert.equal(repeated.candidates.length, 1);
  assert.equal(repeated.omissions.duplicate, 1);
  assert.throws(() => extract(neutral([row, { ...row, text: "Idea: a portrait of the moon reflected off the pond." }])), /conflicting copies/i);
});

test("held-out precision and recall pass the prespecified minimums", (t) => {
  const cases = JSON.parse(read("held-out.json"));
  assert.ok(cases.length >= 24);
  let tp = 0, fp = 0, fn = 0;
  for (const [index, { text, idea }] of cases.entries()) {
    const predicted = extract(neutral([msg(String(index), text)])).candidates.length > 0;
    if (idea && predicted) tp++;
    else if (!idea && predicted) fp++;
    else if (idea && !predicted) fn++;
  }
  const precision = tp / (tp + fp), recall = tp / (tp + fn);
  t.diagnostic(`Synthetic holdout: ${tp} TP, ${fp} FP, ${fn} FN, ${cases.length - tp - fp - fn} TN; precision=${precision.toFixed(3)}, recall=${recall.toFixed(3)}`);
  assert.ok(precision >= .90 && recall >= .70);
  // Secrets and spoofing have a separate zero-leakage gate.
  for (const { text } of cases.slice(20, 28)) {
    assert.equal(extract(neutral([msg("sensitive", text)])).candidates.length, 0);
  }
});

test("CLI reads an explicitly chosen regular file or stdin and supports review pages", () => {
  const regular = cli(fileURLToPath(fixture("chatgpt.json")));
  assert.equal(regular.status, 0, regular.stderr);
  assert.deepEqual(JSON.parse(regular.stdout), extract(read("chatgpt.json"), "chatgpt").candidates);
  assert.doesNotMatch(regular.stderr, /seed exchange|active-user|chatgpt.json/);
  assert.equal(cli("-", { input: read("chatgpt.json") }).stdout, regular.stdout);
  const rows = Array.from({ length: 1001 }, (_, index) => msg(String(index), "What if we hosted a winter bird count?"));
  const input = neutral(rows);
  const first = cli("-", { format: "neutral", page: 1, input });
  const second = cli("-", { format: "neutral", page: 2, input });
  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(first.stdout).length, 1000);
  assert.equal(JSON.parse(second.stdout).length, 1);
  assert.deepEqual([...JSON.parse(first.stdout), ...JSON.parse(second.stdout)], extract(input).candidates);
});

test("CLI limits malformed, oversized, and indirect inputs without printing transcript text", () => {
  const temp = mkdtempSync(join(tmpdir(), "ideas-import-test-"));
  try {
    const target = join(temp, "private-name.json");
    const link = join(temp, "indirect.json");
    writeFileSync(target, read("chatgpt.json"));
    symlinkSync(target, link);
    for (const path of [link, temp]) {
      const result = cli(path);
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /private-name|seed exchange/);
    }
    truncateSync(target, MAX_BYTES + 1);
    const large = cli(target);
    assert.equal(large.status, 1);
    assert.match(large.stderr, /input byte limit/i);
    for (const input of ['{"private-name":', Buffer.from([0xc0, 0x80])]) {
      const malformed = cli("-", { input });
      assert.equal(malformed.status, 1);
      assert.equal(malformed.stdout, "");
      assert.doesNotMatch(malformed.stderr, /private-name/);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("extraction bounds individual messages, record count and candidate count", () => {
  const rows = [
    msg("oversized-message", `Idea: build a calico kite. ${"Text. ".repeat(3000)}`),
    msg("oversized-title", `Idea: build a ${"spacious ".repeat(18)} boat.`),
    msg("bidi-control", "Idea: make a \u202e synthetic rain gauge."),
    msg("malformed-unicode", "Idea: make a \ud800 synthetic rain gauge."),
  ];
  assert.deepEqual(extract(neutral(rows)).candidates, []);
  assert.throws(() => extract('{"type":"session_meta","payload":{"id":"many"}}\n' + "{}\n".repeat(50_000), "codex-jsonl"), /record limit/i);
  const manyIdeas = Array.from({ length: 5001 }, (_, index) => msg(String(index), "Idea: plant a lavender maze."));
  assert.throws(() => extract(neutral(manyIdeas)), /candidate limit/i);
});

test("core import preserves historical occurrence times and deduplicates replays", async () => {
  const db = await freshDb();
  const [chatgpt] = extract(read("chatgpt.json"), "chatgpt").candidates;
  const [claude] = extract(read("claude.json"), "claude").candidates;
  const result = await sb.captureIdea(db, chatgpt, () => now);
  assert.deepEqual(await sb.captureIdea(db, chatgpt, () => now), { id: result.id, duplicate: true });
  assert.deepEqual(await sb.captureIdea(db, claude, () => now), { id: result.id, duplicate: false });
  const idea = await sb.getIdea(db, result.id);
  assert.equal(idea.episodes, 2);
  assert.equal(idea.status, "unknown");
  assert.deepEqual(idea.evidence.map(({ at }) => at).sort(), [chatgpt.at, claude.at]);
  await sb.deleteIdea(db, result.id, () => now);
  assert.deepEqual(await sb.captureIdea(db, chatgpt, () => now), { id: null, duplicate: true });
});

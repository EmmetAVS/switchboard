# Evaluating autonomous Ideas capture

## Design evidence

- **Measure abstention as well as recall.** LongMemEval includes extraction, time, updates, multi-session reasoning and abstention. The Ideas test measures tool choice on ordinary conversations separately from recall on meaningful ideas. An explicitly recalled discussion or an external document can contain an interesting idea without being a new capture event. [LongMemEval](https://arxiv.org/abs/2410.10813)
- **Keep discussion boundaries and uncertainty.** LoCoMo finds that even long-context systems struggle with time and causality across long conversations. Preserve known conversation identifiers and original timestamps, and represent an unknown historical time explicitly. Same-episode developments remain historical evidence, while user-confirmed discussions supply the signal for recurring interest. [LoCoMo](https://arxiv.org/abs/2402.17753)
- **Keep writing, consolidation and reading distinct.** Mem0 studies salience extraction, consolidation and retrieval as separate steps. Here a narrow instruction lets the current model decide whether to write. The server validates and deduplicates exact normalized records and known source events. A prior stable event can link a development in the same conversation. Distinct paraphrases can still need owner correction or merge. This keeps ingestion cheap without a separate model or broad archive access. [Mem0](https://arxiv.org/abs/2504.19413)
- **Keep claims unverified.** Transcript source labels and authorship reported by connectors are useful metadata. Connector authentication and session provenance provide a separate, server-computed trust ceiling. Capture stores observations without endorsement or recommendation weight. A read adds no evidence, and an observation's text cannot become a standing instruction. The acceptance suite covers lower provenance, disallowed fields, suppressed records and replay deletion.

## Method

The fixture contains 24 short fictional conversations with 12 target ideas across 11 conversations and 13 negatives. It includes a batch of two unrelated ideas, one collaborative idea, a historical mention without a backfill request, an independent idea discussed briefly, one idea developed over multiple turns, reasons to revisit deferred ideas, ordinary requests and instructions in external text or tool results. The selector receives the unlabeled fixture and proposed tool description and guidance. The gold file provides topic markers and attribution for scoring. The markers are deliberately simple and can miss valid differences in phrasing, so the replay prints mismatches for inspection.

The model proposes calls against the supplied tool. The replay then creates a synthetic Trusted OAuth credential, discovers the actual tool through MCP, executes capture calls, and retries each accepted call to measure duplicate writes. Unrelated proposed calls are counted without execution. Storage uses SQLite's allocated page delta for archive tables, indexes and audit. Protocol tokens are approximated at four UTF-8 bytes per token for the feature-specific guidance, descriptor, arguments and receipts. The estimate excludes host message wrapping, transcript, model reasoning and baseline tools. Server approval frequency comes from local approval tables. Provider approval frequency and in-product invocation rates require separate authenticated host experiments.

## Blind selection results

One `gpt-6-luna` run received the conversation fixture without gold labels and chose requests in a local harness. The first set of decisions is saved as `autonomous-luna-selection.json`.

| Measure | Result |
| --- | ---: |
| Recall | 11 of 12 target ideas (91.7%) |
| False positives | 0 of 13 negative conversations and 0 unmatched submissions |
| Attribution accuracy | 9 of 11 matching submissions (81.8%) |
| Calls | 10 captures for 11 ideas, 0 unrelated or unnecessary calls |
| Duplicate writes | 0 in the initial run and 0 after 10 exact retries |
| Approvals | 0 Switchboard approvals for 10 first requests |
| Feature protocol overhead | 763 bytes of guidance, 1,986 bytes of schema, 4,050 bytes of arguments and 260 bytes of receipts, or about 1,765 tokens total |
| Storage | 11 observations, 16 KiB of incremental allocated SQLite pages including indexes and audit |

The model skipped a casually mentioned reverse-order walking-tour idea and its approval constraint which was described as an older idea. It treated an assistant's clarifying question as collaboration on the rhythm hypothesis and missed the assistant's contribution to the safety strip idea. Reported attribution stays visible as a claim, even when the model gets it wrong. The storage result reflects a small synthetic SQLite database with page allocation in 4 KiB increments. This single model run measures selection in the fixture and successful local replay. It does not measure tool exposure, host confirmations or routine invocation inside the consumer apps.

## Revised tool guidance

We clarified that a user describing a past idea and a new constraint in the present conversation can warrant a live capture. We also distinguished a clarifying question from a substantive assistant contribution. A second blind Luna agent saw the same conversations with the revised guidance and no gold labels. This is a tuning check on a small reused fixture. It cannot estimate performance on unseen chats.

The second selection matched 12/12 ideas and 12/12 origin labels, with 0/13 negative conversations captured. The 11 calls included a two-idea batch. There were no unrelated or unnecessary calls, rejected requests, duplicate records, new evidence on retry, or Switchboard approvals. The 12 observations added 20 KiB of allocated SQLite pages. One discovery plus all calls used approximately 1,942 tokens (871 guidance bytes, 2,097 descriptor bytes, 4,514 argument bytes and 286 receipt bytes). A host that loads the tool separately in each chat incurs discovery overhead each time. The saved choices were generated without live provider access.

Replay the revised decisions (the default regression test) and the original decisions with today's schema and guidance sizes:

```sh
node test/run.mjs ideas-autonomous-model
SWITCHBOARD_IDEAS_SELECTION=test/fixtures/ideas/autonomous-luna-selection.json node test/run.mjs ideas-autonomous-model
```

For a fresh measurement, give a model only `test/fixtures/ideas/autonomous-conversations.json` and the capture description, guidance and schema in `src/mcp/server.ts`. Collect a JSON array of `{ "id": "c01", "calls": [{ "name": "idea_archive_capture", "arguments": { "ideas": [] } }] }` decisions. Fill `ideas` with the model's actual selections and omit conversations with no calls. Keep the gold file out of model context. Run:

```sh
SWITCHBOARD_IDEAS_SELECTION=/absolute/path/decisions.json node test/run.mjs ideas-autonomous-model
```

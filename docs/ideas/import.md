# Import ideas from local conversation files

The optional importer reads a file you select and writes a JSON array of suggested ideas for owner review. It runs locally with Node.js and deterministic text rules. It requires no provider credentials, network calls, model calls, hooks, or background service.

## Extract and review

1. Get a conversation export you are authorized to use and manually unpack the relevant JSON member of the archive. For local JSONL formats, select the transcript file directly.
2. Run the importer with the applicable format and a stable alias for the source account. The alias may contain lowercase letters, digits, hyphens, and underscores. Choose a private alias such as `personal` or `work`, and reuse it for new exports from the same account.
3. Open Ideas in the Switchboard owner dashboard and turn it on. Under **Import reviewed ideas**, choose the generated candidate file. Review the titles and source details, deselect rows to omit, confirm review, and select **Import**. The dashboard reports saved, duplicate, previously deleted, and failed records.

Run this example against the included synthetic fixture from the repository root. It produces one candidate, “Made a public seed exchange map,” timestamped January 1, 2024 at 00:00:20.125 UTC. The inactive draft and assistant proposal are omitted.

```sh
umask 077
node scripts/ideas-import.mjs --format chatgpt --account demo-personal \
  test/fixtures/ideas/chatgpt.json > candidates.json
```

Use the same command with your own input file and account alias to prepare an import. Pass `-` as the file argument to supply UTF-8 input on standard input. Diagnostics and omission counts go to standard error. Candidate files contain conversation excerpts; keep them private and remove them when you no longer need them.

The dashboard accepts up to 1,000 records and 5 MiB per file. If the CLI reports multiple pages, repeat the command with `--page 1`, `--page 2`, and so on, redirecting each run to a different file. Use the same unchanged input snapshot and alias for each page. Review and upload the pages individually.

The parser bounds each invocation to 32 MiB of input, 50,000 entries, and 5,000 candidates. For larger inputs, make smaller authorized snapshots while preserving conversation and message IDs and the parent chain for each ChatGPT conversation. Input must be UTF-8 JSON or JSONL. JSONL requires one event per line. Only the selected file is read; files named in transcript text, attachments, and metadata are outside the import scope.

## Supported inputs

| Format | Input and coverage |
| --- | --- |
| `chatgpt` | Unpacked `conversations.json` array with conversation IDs and `mapping`. Follows the parent chain from each conversation's `current_node` and uses visible user messages with text parts. A missing or invalid active chain skips that conversation. |
| `claude` | Unpacked JSON array of conversations with `uuid` and `chat_messages`. Uses messages with `sender: "human"` and text blocks, or the plain `text` field when blocks are absent or empty. |
| `neutral` | An object with a `conversations` array. Each conversation has `id` and a `messages` array. Each message supplies `id`, `role: "user"`, `at` (epoch milliseconds), and `text`. Keep IDs stable if you generate this representation repeatedly. |
| `codex-jsonl` | Best effort local snapshot with a `session_meta` record followed by `event_msg` records of payload type `user_message`. Uses the message ID when present, otherwise timestamp and exact text, so identical text at the same instant can collapse. |
| `claude-code-jsonl` | Best effort local snapshot with top level `type: "user"`, `sessionId`, `uuid`, `timestamp`, and a user message envelope. Includes ordinary text and skips marked synthetic, tool-result, compacted, and sidechain entries. |

Provider-specific layouts may change. The JSONL adapters work on manually selected snapshots. Live hosted chat access, managed account exports, stale or missing provider data, archive decompression, multimodal content, and event-hook installation are outside this version's coverage.

## Evidence and extraction

Each candidate contains one short proposal from a recognized user message, with occurrence time and namespaced source, event, and episode references. The source depends on format and account alias. The episode adds the conversation ID and the event adds the message identity. Continuations within a conversation share an episode even after a branch switch. Re-export with the same identifiers and alias to preserve replay behavior, including deletions. Changing format, account alias, or original IDs produces a separate identity. Hashed references omit the input path, alias, and provider IDs from the candidate file.

`attribution: "user"` reflects the input's user role and is subject to owner review. It makes no claim of present commitment or endorsement. A forged file can label its own message as coming from the user, so use authentic exports and review generated text. The extractor recognizes a narrow set of English cues such as “what if we” and “one idea”. It keeps the first qualifying proposal per message, up to 160 characters, and omits whole transcripts, attachments, and summaries. Common credentials, links, email addresses, some paths, and quoted or role-marked blocks are filtered. Review remains necessary because ordinary prose can contain private or misleading material.

Extraction can miss indirect proposals and can produce candidates that need correction or removal. Treat the preview as a draft for owner review, not as a complete or verified record of an export.

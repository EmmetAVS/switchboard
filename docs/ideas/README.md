# Ideas archive

Ideas is an optional, owner controlled archive for proposals and how they develop. It is separate from Notes and Docs. Ideas starts off and remains private to the owner unless the owner explicitly shares a short card with a selected connector. Connected assistants do not receive the archive as background context.

## Set up or upgrade

Deploy the current Switchboard release and open **Ideas** in the owner dashboard. On an existing v20 database, the normal startup migration runner applies migrations 21 and 22. Migration 21 creates the private archive. Migration 22 adds connector suggestions and owner written share cards. These migrations do not enable Ideas. New installs apply them during normal setup. No manual SQL or data conversion is needed.

Select **Turn on Ideas** and confirm with your passkey. This enables dashboard capture and is required before importing records or using connector suggestions and share cards. You can browse and manage existing records while Ideas is off. Ideas does not require an R2 bucket or binding.

## Use the owner dashboard

1. In **Quick capture**, save a short title and optional details. Later captures can add development to an existing record. Mark a separate discussion only when it happened in another episode. You can set a lifecycle status, constraint, revisit condition, or suppression in the record editor.
2. Use **Browse archive** and **History** to page through records. A blank query includes the full archive. **Related**, **Recommendations**, **Recurring**, and **Reconsider** find records for a specific topic or changed condition. Open a result to inspect its evidence and corrections.
3. To import a ChatGPT or Claude export, use the local importer described in [Import ideas from local conversation files](import.md). Choose the generated JSON under **Import reviewed ideas**, inspect the preview, deselect anything to omit, confirm review, and import. Imported records are owner reviewed; the export is not authenticated by the provider.
4. To let a connector use Ideas, open **Connector access** and enable only the needed **Submit suggestions** or **Search share cards** permission for that connector. New connections start with both permissions off. To make an idea searchable, write a short share card for the selected connector. The private record and its evidence are not included in the card.
5. Review **Connector suggestions**. Accepting a suggestion adds assistant evidence to an idea. It does not mark the idea as endorsed; record endorsement separately when appropriate.

## Use from an assistant

Connect a supported MCP client to your Switchboard MCP endpoint using the client's connector setup, then enable the Ideas permission for that connector in the owner dashboard. Ask the assistant to save or look up an idea explicitly. Switchboard does not automatically read previous chats or capture every turn.

- `idea_capture` submits a title and optional summary for owner review. A retry key can make repeated submissions of the same suggestion idempotent.
- `idea_search` searches only owner written cards published to that connector. It cannot search the private archive.

Capture permission does not allow an assistant to endorse an idea or set its status. Search and capture permissions can be disabled independently.

For ChatGPT and Claude, import starts from an export you request and select. Codex and Claude Code inputs are best effort local JSONL snapshots. The importer does not follow live transcripts or install hooks. MCP provides explicit save and card lookup when configured; it does not read provider history.

## Local demo

The included fixture is fictional. From the repository root, generate a candidate file with:

```sh
umask 077
node scripts/ideas-import.mjs --format chatgpt --account demo-personal \
  test/fixtures/ideas/chatgpt.json > candidates.json
```

The command reports omissions to standard error and writes candidates to standard output. In the owner dashboard, open **Ideas → Import reviewed ideas**, select `candidates.json`, review the proposed record, and import it. The fixture yields “Made a public seed exchange map.”

For importer options and supported formats, run `node scripts/ideas-import.mjs --help` or see the [import guide](import.md). Candidate files contain conversation excerpts; keep them private and delete them when you no longer need them.

## Disable and data boundaries

Select **Turn off** in Ideas to pause new dashboard and import capture, suggestion acceptance, and connector tools. Saved records and pending suggestions remain available for owner review or deletion. Turning Ideas back on requires fresh connector permissions and newly written share cards. Removing search permission deletes that connector's cards. Deleting an idea removes its current record, evidence, edits, and cards. A small hashed replay record may remain to prevent the same source event from being reimported.

Migrations 21 and 22 are forward only. If you roll back application code, do not remove the migration ledger or manually drop tables. Ideas is unavailable in v20 code; the database can be upgraded again by deploying a later release. Turning Ideas off is the supported pause while running a release that includes it.

Ideas archive text, share cards, and suggestions are excluded from Switchboard's nightly R2 export, so that export cannot restore the Ideas archive. Operational metadata and counts may still be included. Deleting records in Switchboard cannot delete provider exports, downloaded candidate files, copies already returned to an assistant, or storage backups. Keep any exported or generated files private.

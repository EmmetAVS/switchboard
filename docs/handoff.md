# Hand off work to another AI provider

Use this when a second AI chat needs to continue work already under way. Both chats need an existing Switchboard connection that can read the shared project thread. The receiving chat also needs access to any artifact it must verify. [Connector setup](setup-guide.md)

## Leave a checkpoint

Ask the current agent to add a short, source-linked checkpoint to the existing project thread. Use the same names and aliases people already use for the project. Keep private or unrelated material out of the shared record.

Include these four things:

- **Current decision and constraints.** Link to the exact source. If it replaces an earlier decision, name that decision and link to it.
- **Work done.** Point to the relevant commits, files, results or thread messages. Distinguish checks already run from checks still planned.
- **Work open.** Name the next deliverable, its dependencies and any unresolved questions or obligations. Give the exact request ID for a pending reply, if useful.
- **Artifact access.** Use a stable, versioned link where available. Mark an artifact as unverified if you could not open it.

Use the normal approval flow if a write needs confirmation. If the provider blocks the write, keep the checkpoint as a draft until you can save it through an authorized path.

## Hand off an exact artifact version

For a Switchboard document, use **Copy reference** on its row in **Documents**. Share the reference where the recipient already has access. To reference an older version, ask a connected app with access to look up the document’s version list with `docs_read` and use the slug and exact version from that list.

The recipient can use `docs_read` with that slug and version. If it needs the original file, it can use `docs_link` with the same version and open the temporary download link itself. Keep download links out of the shared checkpoint because anyone who has one can use it until it expires. If the exact version is unavailable or inaccessible, record that and ask the coordinator for an authorized copy.

For Git files, use a link that includes the reviewed commit SHA. For other artifacts, use the provider’s versioned link when available and verify that the recipient already has access.

## Continue in a fresh chat

Give the receiving agent the objective and the stable checkpoint pointer.

> Continue the project from `project-thread#42`. Draft the next release checklist. Use the current decisions, verify its sources, and call out unresolved work.

Have the receiver open the exact entry with `thread_read` and check for newer relevant messages. It can use the entry's source links to fetch only the evidence it needs. If it knows only a project name or alias, `thread_search` can find the source pointer. A bounded page with no matches can still have older results. [Thread tools](../src/mcp/server.ts)

Check the artifact and its revision before repeating a status claim. If the project repository itself returns 404, verify the path and revision once, then mark it unavailable if the connector still cannot open it. Use the verified part of the checkpoint, state what could not be checked, and ask for an authorized excerpt or route the blocked part to a collaborator with existing access when appropriate. The owner need not reconstruct the project history.

## Coordinate a workflow across turns

Choose one coordinator for the workflow. Give each worker a finite job with `request_send` and save the returned request ID in the project thread. A worker can use `request_reply` to record its result or refusal with the same ID. Include the exact artifact revision and any remaining dependency. The worker can end its turn after saving that result. The coordinator collects the results and handles owner decisions.

Keep routine owner questions in the coordinator’s current owner-facing chat. For work that needs a handoff, owners can give the connected chat this [copyable coordination reference](setup-guide.md#teach-your-apps-how-to-wait-for-replies).

Before ending a turn with work still open, record the thread pointer, the request IDs and the next step that depends on them. For an owner decision, record the proposed scope, whether it is pending, and the pointer to the owner’s actual response when it arrives. On resume, reconcile that scope against the approved action and its execution status before acting. If a provider requires a consent prompt, complete it in that provider’s interface.

For example, a release coordinator can ask for a review of an exact candidate commit, record a separate pending owner decision about publication, and pause. On return, read the correlated review and the owner's scoped decision before proceeding. A review result alone supplies review evidence. Publication still depends on the owner’s authorization and any required provider approval.

## Recover a pending dependency

- For one known request, use `request_wait` if the result is needed during the current turn. A wait is bounded to 25 seconds per call, and a timeout leaves the request pending. In a later turn, `inbox_list` with its exact request ID can retrieve the reply; a zero-second `request_wait` also gives the sender its current status.
- Do independent work while a reply is pending if it helps. Repeat a bounded wait when the work still depends on that reply and the current turn can continue. For ordinary thread activity, use `thread_wait` and advance the cursor after reading the new messages. A timeout leaves the cursor in place.
- When a coordinator returns with the thread slug and needs several request statuses, call `inbox_list` with `sent_in_thread` set to that exact slug. It returns up to eight of the caller’s sent requests per page, newest first, including pending requests and replies already acknowledged. Pass `next_before_seq` as `before_seq` to get an older page. A full final page can be followed by an empty page. Use `thread_read` with the returned `request_seq` or `reply_seq` for the exact message.
- Treat a reply, refusal, dispatch receipt, and unavailable state separately. A pending request can remain pending after a failed or unknown dispatch. An empty listing gives no evidence of completion or refusal. Check the exact thread and connector access before relying on it.
- Acknowledge a reply with `inbox_ack` once handled. Use the same idempotency key if a send must be retried within its original scope. When a new turn starts, recover existing requests before considering a new send.

## Continue in the provider

The checkpoint and the request ID belong to Switchboard. Automatic session resumption depends on an optional, authorized mechanism outside Switchboard. If your app only supports waiting during an active turn, leave a checkpoint for the next turn when waiting ends.

If you have access to the original provider session, use that provider’s supported resume control. Codex CLI and Claude Code document explicit session resume. Codex CLI can queue a message to a known session and attempt to resume it, but a queue receipt alone does not confirm that the session resumed. Claude Code Channels targets a running session. The MCP Tasks extension supports polling a durable tool result when a client offers the capability. [Codex CLI commands](https://learn.chatgpt.com/docs/developer-commands?surface=cli) · [Claude Code sessions](https://code.claude.com/docs/en/how-claude-code-works) · [Claude Code Channels](https://code.claude.com/docs/en/channels) · [MCP Tasks](https://tasks.extensions.modelcontextprotocol.io/specification/2026-07-28/tasks)

If reopening the provider session is unavailable, start an authorized fresh chat with the checkpoint pointer. The sent-request view reads Switchboard state and can support either continuation path. If a tool is missing, refresh the provider’s tool catalog on the existing connection where supported. [Communication tools](../src/mcp/communication.ts)

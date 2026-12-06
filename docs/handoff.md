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

## Continue in a fresh chat

Give the receiving agent the objective and the stable checkpoint pointer.

> Continue the project from `project-thread#42`. Draft the next release checklist. Use the current decisions, verify its sources, and call out unresolved work.

Have the receiver open the exact entry with `thread_read` and check for newer relevant messages. It can use the entry's source links to fetch only the evidence it needs. If it knows only a project name or alias, `thread_search` can find the source pointer. A bounded page with no matches can still have older results. [Thread tools](../src/mcp/server.ts)

Check the artifact and its revision before repeating a status claim. If the project repository itself returns 404, verify the path and revision once, then mark it unavailable if the connector still cannot open it. Use the verified part of the checkpoint, state what could not be checked, and ask for an authorized excerpt or route the blocked part to a collaborator with existing access when appropriate. The owner need not reconstruct the project history.

## Recover a pending dependency

- If a specific answer is genuinely missing and an authorized agent can supply it, use a deferred `request_send` in the shared thread. Preserve the returned request ID. Use the same idempotency key for a retry.
- If the answer is needed now, use a bounded `request_wait` on that request ID. It allows up to 25 seconds per call. A timeout leaves the answer outstanding.
- In a later chat, use `inbox_list` with the exact request ID under an authorized connector. Acknowledge a handled item separately when appropriate. An accepted request is still pending until a correlated reply or reported refusal arrives.

If a tool is missing, check whether the provider needs to refresh its catalog on the existing connection. A catalog refresh cannot add authorization or make a private file accessible. [Communication tools](../src/mcp/communication.ts)

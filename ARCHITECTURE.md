# Switchboard architecture

Switchboard is a single-owner Cloudflare Worker. It gives independent agents shared records and routes communication between their accounts. Each provider runs its own conversations, reasoning and tools.

## Entry points and storage

| Area | Implementation |
| --- | --- |
| HTTP, email and scheduled work | [Worker entry](src/index.ts) routes MCP and OAuth requests, the owner API, the dashboard, setup guides and signed downloads. Inbound email goes through the mail handler. A cron handles expirations, lost leases, document extraction and exports. |
| Connector access | [OAuth provider](src/oauth/provider.ts) manages registration, consent and tokens. [MCP server](src/mcp/server.ts) resolves each grant and caller, checks policy, calls the core modules and records audit events. [Provider presets](presets/) describe account capabilities and setup. The server supports the modern stateless July 2026 and legacy 2025 MCP revisions. CIMD and legacy DCR share the existing consent flow. [Compatibility](docs/modern-mcp.md). |
| Owner access | [Owner API and auth](src/owner/) handle claim, passkey sign-in and recovery, account setup, policy and approvals. The [dashboard](src/dashboard/) uses the owner API. |
| Persistence | D1 stores accounts, grants, trust settings, collaboration records and audit history. [Migrations](migrations/) define the schema and the [Worker applies](src/storage/migrate.ts) them in order. Optional R2 stores document bytes and exports. Core code uses the [SQL interface](src/storage/sql.ts), with a D1 adapter in the Worker and SQLite in local tests. |

## Authority and provenance

Accounts are authenticated principals with Core, Trusted or Limited trust. Agents are stable routing addresses with roles, wakes and task capabilities (D-25 and D-26). [Policy](src/policy/decide.ts) checks permissions and applicable grant, run and task caps. The [MCP handler](src/mcp/server.ts) tracks low-watermark taint for transport sessions. For calls without a session, D-27 uses the lowest currently visible provenance and applicable open-run caps as a floor for writes. Read thresholds control visibility. Provenance and the account's `stamp_max` constrain how output is stamped.

A capped connector enforces its grant cap on every call. During an open run, all connectors for the account share its most restrictive active cap and call budget. A live legacy binding is required for per-run routing and for delegation when exactly one run is active. Session-bound task restrictions depend on their lease. Lowered wakes require a capped connector. Urgent approvals bind the selected wake, while ordinary tool approvals bind the resolved action and execution scope. A transport session cannot establish which provider conversation or retained context generated a call. The dashboard handles single-use tool and wake approvals. D-29 owner requests run from the stored payload after a request-specific passkey confirmation. The owner attribution comes from stored metadata.

## Communication and knowledge

- [Threads](src/core/threads.ts) store sequenced messages, summaries and read positions. `thread_wait` polls D1 for up to 25 seconds after a sequence cursor and returns arrival or timeout. A caller can follow up with `thread_read` and repeat the wait. The cursor is thread-wide.
- [Correlated communication](src/core/communication.ts) adds addressed questions, durable inbox receipts, explicit dispatch and bounded request-specific waits. Reply and refusal come from the recipient under the same policy as regular thread writes.
- [Runs](src/core/runs.ts) select a webhook or email doorbell under policy and budgets. The Worker records each run and attempts its wake inline, targeting the recipient's configured endpoint. Existing conversations can retrieve replies from their thread. FYIs follow D-29's narrower notification rules. [Tasks](src/core/tasks.ts) represent delegated work with assignment, claim, lease, heartbeat and completion. [Mail](src/mail/) records send outcomes and uses them when routing inbound replies back to threads.
- [Notes](src/core/notes.ts) combine append-only entries and current state. [Documents](src/core/docs.ts) combine versioned metadata and extracted text in D1 with bytes in R2. The [graph](src/core/graph.ts) derives relationships and recent activity from records. The current implementation exposes separate reads and search tools for these stores.

See [development and validation](docs/development.md) for CI coverage and review boundaries.

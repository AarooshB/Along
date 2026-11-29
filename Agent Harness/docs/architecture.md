# Harness architecture

## Photon manager experiment

The Photon application in this repository is the Interaction Interface listener. Spectrum supplies the existing direct conversation and verified sender. The listener queues a turn, stores its delivery receipt in SQLite, and sends the resulting text to the originating space. The original `ai` mode only calls Ollama. The later `harness` mode relays to the staff-oriented text gateway. The repository's React UI is for Harness Playground. Along Platform uses a separate Postgres schema and fake text channel.

`agenttest1` starts at `0e8d60e`, which includes the interaction-interface work already in `main` and the committed Harness runtime. This keeps the Harness source and its history intact.

Manager's direct conversation → Photon listener → authenticated manager endpoint → existing Agent Harness → role-checked tools → company services and SQLite (and CP-SAT for staff drafts) → verified reply → Photon.

| Decision | Reason |
| --- | --- |
| Keep the HTTP boundary between the listener and the Harness | The relay already crosses that boundary. The listener uses Node 24's built-in SQLite and the two projects have independent package lifecycles. An in-process import would couple the native Harness SQLite dependency and the transport. |
| Run a dedicated manager API using the same Harness composition | The Playground routes accept caller-selected testing identities. The legacy relay also reaches staff and group handling. A narrow API can bind one phone and thread to one server-selected manager and company. |
| Apply tasks and staffing drafts directly; confirm profile edits | Tasks are the manager's own list and drafts are never published, so a code is friction without protection. Grounding still checks that values came from the manager's own recent texts. Profile facts feed every later answer, so an edit waits for `CONFIRM <code>`. The registry still validates role and business constraints at execution. See [manager conversation](manager-conversation.md). |
| Answer exact reads and team schedules in code | Task lists, stored schedules and a team described in a text have one right answer. Code routes (`manager/routes.ts`) answer them before the model. |
| Use the existing SQL stores and consolidation | Company profile, model history, transcript, sourced memory, tickets and staffing drafts already have distinct storage. A manager turn receipt covers interruptions across those stores. |

The scheduling contract covers stored staffing inputs and verified drafts, including incomplete coverage. No appointment calendar, appointment mutation or staffing publication service appears in the current Harness. The selected seed, if any, must be explicit. The manager API needs a persisted company profile and manager identity to start.

The dedicated loopback process accepts a bearer-authenticated `POST /api/manager/messages` from the Photon listener. It accepts one E.164 manager number and fixes the first authorized provider conversation in SQLite. The provider message ID and immutable payload identify the turn. A repeated payload returns the original execution ID and reply. A changed payload or second provider conversation receives a conflict. `GET /api/manager/conversation` returns the latest 200 manager and assistant messages to the authenticated caller.

The manager API records inbound text and the processing receipt before model execution. The harness reads its usual SQLite session, company profile and recalled memory. The registry validates role and schema. Code routes answer exact reads and team schedules first. Task and draft writes from the model run once the guard verifies them. A profile edit becomes a proposal that keeps the parsed arguments, the source turn and the original text for existing grounding checks, and a confirmation reserves that proposal before invoking the same registered tool. The API renders the outcome from its result and stores the reply along with its execution and invocation IDs. Successful model turns persist their cached result, session messages and display transcript in the same database transaction. The send receipt stays separate in Photon because provider delivery and business execution have independent outcomes.

A process restart can recover the stored result or flag the original turn as interrupted. An interrupted confirmed operation may have applied. Its token remains consumed, and the manager can inspect actual state before making another request. The experiment uses one local manager API process and one listener per Spectrum project.

```mermaid
flowchart LR
    UI["Playground / Schedule Planner"] --> HTTP["Express playground API"]
    C["Interaction Engine"] --> T["Runtime chat entry point"]
    HTTP --> T
    HTTP --> R["Zod tool registry"]
    T --> Q["Qwen 3.5 4B via Ollama"]
    Q --> R
    R --> A["SchedulingService Action adapter"]
    A --> D["Tenant-scoped canonical roster and profile"]
    A --> S["FastAPI scheduling API"]
    S --> CP["OR-Tools CP-SAT + validator"]
    A --> DB["SQLite schedule drafts"]
    R --> K["Ticket and profile services"]
```

## Turn and scope

`Runtime.chat` resolves the caller to an actor with a company, role, and optional employee ID. The system prompt includes the current company profile and its date context. Ollama receives the tool schemas for the role. `ToolRegistry` authorizes the selected tool and validates the arguments, then executes it with the trusted actor. Session history and inbound message replay are keyed by company, user and session.

The Express playground accepts a testing identity through `x-user-id` for direct tool calls and `userId` for chat. A production interaction channel resolves the authenticated sender before invoking the runtime. It can reuse the same tool and service interfaces. The local testing endpoints and troubleshooting traces belong on a private interface.

## Scheduling path

In local Action mode, `LocalSchedulingService` reads the roster and shift templates for the actor's company. It takes the timezone and operating hours from the current profile service, expands dates, resolves names, and applies temporary restrictions or coverage changes. The adapter validates solver responses with Zod and stores verified results in the existing SQLite table. The Python process receives a self-contained problem and has no harness dependencies or storage.

The same standalone API can be called by a separate Action Engine with its own canonical roster and policies. `ACTION_ENGINE_MODE=http` delegates company-scoped scheduling and tickets to that application. The existing company-scoped `POST /v1/companies/{companyId}/schedules:generate` and `GET /v1/companies/{companyId}/schedules/drafts` routes remain. The reference server also implements `GET /schedules/inputs`, `GET /schedules/drafts/{id}`, and `POST /schedules/drafts/{id}/validate` under the same company scope. With this mode, the remote Action Engine owns the drafts.

The reference endpoints use `X-Actor-User-Id`, `X-Actor-Role`, optional `X-Actor-Employee-Id`, and optional bearer authentication via `ENGINE_API_KEY`. Run the reference server with `npm run engines:mock`, then point `ACTION_ENGINE_URL` or `MEMORY_ENGINE_URL` at its base. See the [separate CP-SAT API contract](scheduling-api.md) for the Action-to-solver boundary.

Texts sent by iMessage reach `ImessageGateway` through `POST /api/channels/imessage/inbound`. The gateway resolves the sender's phone number to an actor, stores availability texts per company, and runs the same agent loop for everything else. See the [iMessage channel](imessage-channel.md).

Every text and reply, from iMessage and from the playground chat, is saved to a per-company transcript. A background consolidation job turns it into dated facts and daily digests. The context builder puts the facts the actor may see into each prompt, along with the conversation's recent messages. The agent reads memory but never writes it, and can search it with `search_memory`. See [long-term memory](memory.md).

Optional outside knowledge and utilities (`research`, `web_search`, `web_fetch`, `calculate`, `date_time`) are registered by `tools/externalTools.ts` and offered per turn only when the message needs them (`tools/externalRouting.ts`). Unambiguous requests are pre-routed in code before the first model call. Web results are untrusted: after one, the turn cannot change state, fetches are limited to URLs the user sent or a search returned, and the citation guard removes links no tool returned. See [external tools](external-tools.md).

Business integrations (documents, files, spreadsheets, email, a restricted browser) are registered by `server/src/business/index.ts` when `BUSINESS_ENABLED=true`. Every tool call, old or new, goes through one pipeline in `ToolRegistry.execute()`: schema validation, a permission policy (`harness/permissions.ts`), approval tokens for external or destructive actions, an idempotency ledger for writes, per-tool timeouts and read-only retries, output schemas, deterministic verification and an explicit outcome (`succeeded`, `failed`, `partial`, `uncertain`, `awaiting_approval`). `harness/toolSelection.ts` ranks which tools are offered each turn, using word classes plus read-only data probes against the company's own files, sheets and mailbox. Code pre-routes reads of a named file or mailbox sender. `harness/contextBudget.ts` keeps the request within a byte budget. Writes that ended `uncertain` are reconciled through the tool's `recover` hook before any identical (or same-`reconcileKey`) retry in a later turn. See [business integrations](business-integrations.md).

Text input (a manager message or a multi-person staff thread) goes through the [schedule intake pipeline](schedule-intake.md) first. Parsing, rules, an optional temperature-0 model step and validation produce checked constraints, and only those reach `LocalSchedulingService`.

## Files

| Responsibility | Location |
| --- | --- |
| Adapter selection and runtime | `server/src/bootstrap.ts` |
| Identity, context and tool dispatch | `server/src/harness`, `server/src/context`, `server/src/tools` |
| Action interface and wire validation | `server/src/contracts`, `server/src/adapters` |
| Company data and local drafts | `server/data/companies`, `server/src/local/scheduler` |
| Solver, data prep, validator and HTTP API | `scheduling/scheduler` |
| iMessage channel (phone identity, staff texts, routing) | `server/src/channels`, `server/src/tools/scheduleFromStaffTextsTool.ts` |
| Long-term memory (transcript, consolidation, recall, privacy) | `server/src/memory`, `server/src/tools/searchMemoryTool.ts` |
| Outside knowledge and utilities (web, calculator, dates) | `server/src/external`, `server/src/utility`, `server/src/tools/externalTools.ts`, `externalRouting.ts`, `server/src/harness/citationGuard.ts` |
| Execution pipeline (selection, permissions, approvals, ledger, outcomes, budget, trace redaction) | `server/src/harness/toolSelection.ts`, `permissions.ts`, `approvalCommands.ts`, `executionLedger.ts`, `outcomes.ts`, `contextBudget.ts`, `traceRedaction.ts` |
| Business providers and tools (documents, files, spreadsheets, email, browser, artifact workspace) | `server/src/business`, `server/src/adapters/http/businessArtifacts.ts`, `web/src/components/BusinessArtifacts.tsx` |
| Text → constraints (intake) | `server/src/scheduling/intake`, `server/src/tools/scheduleFromMessagesTool.ts` |
| Calendar and planner controls | `web/src/components/SchedulePlanner.tsx`, `TextScheduleIntake.tsx`, `ScheduleOutput.tsx` |

# Harness architecture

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
| Text → constraints (intake) | `server/src/scheduling/intake`, `server/src/tools/scheduleFromMessagesTool.ts` |
| Calendar and planner controls | `web/src/components/SchedulePlanner.tsx`, `TextScheduleIntake.tsx`, `ScheduleOutput.tsx` |

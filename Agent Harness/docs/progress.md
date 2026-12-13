# Scheduling implementation progress

The initial TypeScript search supported same-day shifts and used one hours cap per request. The local Action adapter now uses the standalone CP-SAT service. It resolves canonical data for three seeded companies, applies draft-scoped restrictions, and uses the existing SQLite engine for verified drafts. The Schedule Planner shows weekly coverage, solver status, employee hours, validation and API traces. Scheduling remains available over JSON while Ollama is offline.

- [Local startup](../README.md#start-on-macos)
- [Solver constraints and objectives](scheduling-engine.md)
- [Standalone scheduling API](scheduling-api.md)
- [Verification commands](testing-strategy.md)
- [Live model results and limitations](scheduling-evaluation.md)

Texts now arrive over iMessage. The [channel](imessage-channel.md) files and closes tasks from DMs and the group chat, and builds schedules from staff texts. [Long-term memory](memory.md) keeps every conversation, consolidates it into dated facts with corrections and expiry, and gives the model recent context and search. It applies per-message privacy.

The solver evaluates the supplied planning period and machine-readable policies. Additional integration is needed for carried-in shifts, labor rules that are still prose, formal production authentication, and any publishing workflow.

## Photon manager experiment

`agenttest1` connects the existing Photon direct conversation to one authenticated manager and company. It reuses the profile and tool registry, SQLite history and memory, and the CP-SAT staffing drafts. Tasks and staffing drafts apply right away, profile edits after a one-time confirmation, and exact reads are answered in code. [Manager conversation](manager-conversation.md) [Architecture and decisions](architecture.md#photon-manager-experiment)

| Finding | Change and verification |
| --- | --- |
| The legacy relay missed the explicit weekend preference and answered from a second thread. | Sourced consolidation records explicit preferences, and SQLite binds the configured manager to one provider thread. The live-model run moved from 9 to 12 passing scenarios out of 12. |
| A preference recall was classified as an appointment request, and a ticket description could trigger a proposal in a read-only question. | Narrowed the appointment and write-intent checks. Both became manager HTTP regressions. |
| Replaying a confirmation after an interrupted response can repeat the request. | Claims persist before execution. A fault after the ticket commit leaves a single ticket and an interrupted receipt after restart. |
| The legacy pasted-message tool could recalculate dates after a local week change. | Confirmation uses the displayed period. A real solver holdout verifies the saved draft across Chicago midnight. |
| A draft preview displayed placeholder values for absent restrictions. | The preview omits unsupplied restrictions. A separate day lookup checks the stored draft in company-local time. |

The existing Photon project authenticated, and Spectrum acknowledged a reply in the registered manager's original thread. The stress runs use fictional data and isolated messages. The next product boundary is publishing an approved staffing draft into the authoritative shift store. [Launch instructions](../README.md#run-the-photon-manager-api) · [Evaluation](testing-strategy.md#photon-manager-evaluation)

## From the manager pilot to the staffing product

The product goal is a business assistant staff and managers can text to collect availability, build schedules, resolve time-off and coverage requests, and handle follow-ups. Use one tutoring business to verify the full workflow before enabling additional companies or industries. The manager pilot, the Harness staff simulator, and Along Platform cover different parts of the workflow.

| Workflow | Current implementation | Employee pilot acceptance |
| --- | --- | --- |
| Availability by text | The Harness staff gateway records attributable availability texts, and the solver can use selected texts or constraints pasted by the manager. The Photon manager pilot accepts the manager's direct conversation. | A verified employee's recurring or dated change updates the correct person's availability. The reply distinguishes a request from an accepted change and the draft cites which constraints were applied. |
| Scheduling | The Harness resolves qualifications, approved leave, coverage requirements and local dates, then saves and validates a CP-SAT draft. [Scheduling engine](scheduling-engine.md) | A manager can review staffing gaps, approve a specific draft version and publish into the shift store. The same approval or delivery retry produces one version and one notification per recipient. |
| Time off and coverage | Along Platform has Postgres request state, role-checked approval and a simulated coverage-offer reply. It uses a fake provider. [Platform workflows](../../Along%20Platform/README.md) | Resolve the exact shifts, check policy and eligibility against published shifts, record consent and the decision, and renotify safely after interruption. A declined, expired or superseded request leaves shifts intact. |
| Late notices and reminders | Along Platform simulates late notices and implements durable ticket reminders. The Photon pilot's tickets can store a due date. [Platform workflows](../../Along%20Platform/README.md) | An opted-in manager sees a late notice once. Employees receive configured reminders for current shifts or pending requests. Changes, opt-out and quiet hours are rechecked at dispatch. |
| Knowledge and issues | The Harness answers from the scoped profile and remembered context. Both prototypes have company-scoped tickets. [Memory design](memory.md) | An employee sees authorized policy and task records, unknown facts are identified as missing, and tasks and escalations retain their source message and audit history. |

Publish is the next workflow boundary. Choose one authoritative shift and request store for the employee pilot. Feed effective availability, approved leave and existing assignments into the solver from that store, then apply a confirmed draft using the same version and idempotency key. Keep delivery status separate from workflow completion. Check the entire scenario against persisted rows using a fake provider before registering employee numbers.

The existing CP-SAT engine follows the established pattern of expressing shift assignments and constraints as a deterministic optimization problem. Instinct's publicly observed memory design informed the separation between conversation, recall and background consolidation. 7shifts documents a useful coverage acceptance pattern with eligible coworkers, an offer or bid and manager approval before the schedule changes. For a future SMS adapter, validate provider webhooks and deduplicate on the provider message ID before queuing work. [OR-Tools employee scheduling](https://developers.google.com/optimization/scheduling/employee_scheduling) · [Instinct memory teardown](https://supermemory.ai/blog/reverse-engineering-instinct-memory/) · [7shifts coverage workflow](https://kb.7shifts.com/hc/en-us/articles/4417505275795-What-happens-when-an-employee-offers-up-a-shift) · [Twilio inbound webhooks](https://www.twilio.com/docs/messaging/guides/webhook-request?display=embedded)

## Phase 1: external knowledge and utility tools

The harness gained optional web research (`research`, `web_search`, `web_fetch`) behind a provider-neutral interface (Tavily, Brave, SearXNG), plus deterministic `calculate` and `date_time` tools. Code does the work a 4B model is bad at: it decides when a tool is offered, pre-routes unambiguous requests, ranks and extracts sources, limits context, blocks state changes after untrusted web content, restricts which URLs can be opened, and checks citations. [External tools](external-tools.md) · [Evaluation](../bench/external/README.md)

| Finding (live Qwen, fixture web) | Change and verification |
| --- | --- |
| Offering the new tools on every turn doubled prompt tokens (7.2k → 13.9k) and model calls (1.25 → 1.95), and the model preferred raw `web_search` snippets over `research`. | Per-turn `offer` predicates and pre-routing: 8.0k tokens, 1.32 calls, 44/44 vs 39/44 tasks. |
| Review: company questions ("look up our refund policy", "search for Maya's tasks") reached the search provider; a staff thread with a link was routed to `web_fetch`, blocking its schedule; reads after a write were refused as duplicates. | Internal-noun guard, focused turns get no optional tools, duplicate memo cleared after writes. Regression tests in `m-` and `n-external`. |
| Security: hostile HTML froze extraction for 44 s; the model could open an attacker URL carrying company data; bare-domain links bypassed the citation guard; zero-width/homoglyph injections passed. | Linear-time extraction (< 50 ms), URL grounding for web tools, scheme-less link checks, normalized injection matching. `o-external-security`. |

## Phase 2 and 4: harness reliability and business integrations

The harness gained documents, files, spreadsheets, a mock mailbox and a restricted browser behind provider interfaces, all off unless `BUSINESS_ENABLED=true`. Every tool call goes through the same pipeline: per-turn tool ranking, schema validation, execution-time permissions, `APPROVE <token>` for external sends and destructive actions, an idempotency ledger, retries for reads only, deterministic verification and loop guards. [Business integrations](business-integrations.md) · [Evaluation](../bench/business/README.md)

| Finding (live Qwen, fixtures) | Change and verification |
| --- | --- |
| Offering every allowed tool: 18/44 tasks, 0/12 workflows, 12.5k input tokens per task. | Dynamic selection (`toolSelection.ts`): 6.2 tools per call, 8.5k tokens, 44/44 tasks, 12/12 workflows. |
| W02/W04: after reading, the model answered in text instead of making the requested draft or document; it passed file names as IDs; reads used every round. | One reminder for a requested, unattempted write (plus one extra round), file name resolution and email thread linking. `business-workflows.test.ts`. |
| Phase 1 regression: W08 lost its source list when the model wrote `[id:1]` and "could not find any other …". | The citation guard reads `[id:n]` and ignores "nothing more" phrasing. `m-external-harness.test.ts`; external 44/44. |


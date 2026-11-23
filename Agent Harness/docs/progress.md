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

`agenttest1` connects the existing Photon direct conversation to one authenticated manager and company. It reuses the profile and tool registry, SQLite history and memory, and the CP-SAT staffing drafts. The experiment previews business changes and applies them after a one-time confirmation. [Architecture and decisions](architecture.md#photon-manager-experiment)

| Finding | Change and verification |
| --- | --- |
| The legacy relay missed the explicit weekend preference and answered from a second thread. | Sourced consolidation records explicit preferences, and SQLite binds the configured manager to one provider thread. The live-model run moved from 9 to 12 passing scenarios out of 12. |
| A preference recall was classified as an appointment request, and a ticket description could trigger a proposal in a read-only question. | Narrowed the appointment and write-intent checks. Both became manager HTTP regressions. |
| Replaying a confirmation after an interrupted response can repeat the request. | Claims persist before execution. A fault after the ticket commit leaves a single ticket and an interrupted receipt after restart. |
| The legacy pasted-message tool could recalculate dates after a local week change. | Confirmation uses the displayed period. A real solver holdout verifies the saved draft across Chicago midnight. |
| A draft preview displayed placeholder values for absent restrictions. | The preview omits unsupplied restrictions. A separate day lookup checks the stored draft in company-local time. |

Next priorities are to verify a registered Photon phone end to end, expand real-model holdouts, and define a calendar or publishing adapter if those actions enter scope. [Launch instructions](../README.md#run-the-photon-manager-api) · [Evaluation](testing-strategy.md#photon-manager-evaluation)

# Scheduling implementation progress

The initial TypeScript search supported same-day shifts and used one hours cap per request. The local Action adapter now uses the standalone CP-SAT service. It resolves canonical data for three seeded companies, applies draft-scoped restrictions, and uses the existing SQLite engine for verified drafts. The Schedule Planner shows weekly coverage, solver status, employee hours, validation and API traces. Scheduling remains available over JSON while Ollama is offline.

- [Local startup](../README.md#start-on-macos)
- [Solver constraints and objectives](scheduling-engine.md)
- [Standalone scheduling API](scheduling-api.md)
- [Verification commands](testing-strategy.md)
- [Live model results and limitations](scheduling-evaluation.md)

Texts now arrive over iMessage. The [channel](imessage-channel.md) files and closes tasks from DMs and the group chat, and builds schedules from staff texts. [Long-term memory](memory.md) keeps every conversation, consolidates it into dated facts with corrections and expiry, and gives the model recent context and search. It applies per-message privacy.

The solver evaluates the supplied planning period and machine-readable policies. Additional integration is needed for carried-in shifts, labor rules that are still prose, formal production authentication, and any publishing workflow.

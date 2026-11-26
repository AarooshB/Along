# Agent Harness development

Read [architecture](docs/architecture.md) and [tool contracts](docs/tool-contracts.md) before changing provider boundaries. Use the [scheduling contract](docs/scheduling-api.md) when changing the TypeScript adapter or the Python service.

- Keep the Qwen/Ollama loop provider-neutral. The model supplies scheduling intent and the solver creates assignments.
- Derive company context from `Actor` / `ServiceContext`. Keep all draft, roster, profile and ticket access tenant-scoped.
- Extend shared TypeScript contracts and Zod together. Update the Pydantic request and response models when the scheduling API changes.
- Keep hard constraints in the CP-SAT model and the independent validator. Treat full, incomplete, timeout and error outcomes explicitly.
- Use SQLite `schedule_drafts` through the Action adapter for draft persistence. Keep the Python service stateless.
- Preserve testing identities, ticket behavior, and the existing dashboard entry points when extending the planner.
- Long-term memory ([memory](docs/memory.md)): the consolidation job is its only writer and the agent only reads it. Keep extraction deterministic and grounded, and filter every read by audience with `canSee()`. After changing extraction rules, rebuild with `POST /api/memory/consolidate?rebuild=1`.
- Manager conversation ([manager conversation](docs/manager-conversation.md)): add exact answers as routes in `server/src/manager/routes.ts` and write guards in `actions.ts`. Replay each live failure in `server/tests/manager-crunch-tutor.test.ts`.
- External tools ([external tools](docs/external-tools.md)): web, calculator and date tools are optional and offered per turn by `offer` predicates in `server/src/tools/externalRouting.ts`. Keep company questions (tasks, policies, schedules, "our ...") away from the web, keep pre-routing to unambiguous requests, and never let the model open URLs that neither the user nor a search supplied. Web output is untrusted: no state changes after it in a turn. Tests run with the offline fixture web (`server/src/external/fixtures/crunchTutorWeb.ts`); never call real providers in tests. Re-run `npx tsx scripts/benchmark-external.ts --variant after` after changing routing, tool descriptions or the research pipeline.
- Route iMessage texts in code (`ImessageGateway`, `focusTicketTools`, `focusScheduleTools`), not with prompt wording. Add a test in `server/tests/i-imessage-channel.test.ts` or `j-memory.test.ts` for every live failure.

Set up the native Python virtual environment and Node dependencies using the [README](README.md). Run `npm run test:solver`, `npm test`, `npm run typecheck`, and `npm run build:web`. Run `npm run benchmark:scheduling -- <label>` with Ollama and the standalone service up after changing scheduling prompts or tool schemas.

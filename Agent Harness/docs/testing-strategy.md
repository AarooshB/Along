# Testing strategy

Install both runtimes using the [native startup instructions](../README.md). The automated suites do not require Ollama.

| Command | Coverage |
| --- | --- |
| `npm run test:solver` | Python solver and API tests, including an audit independent of CP-SAT. |
| `npm test` | Starts a temporary loopback FastAPI service and runs the harness, adapter, tenant isolation, persistence, ticket, profile and tool tests. |
| `npm run typecheck` | TypeScript server and web type checks. |
| `npm run build:web` | Production build of the React dashboard. |
| `npm run benchmark:scheduling -- local` | Live Qwen tool calls on 24 scheduling scenarios with a fresh database per case. Requires Ollama and the standalone service. |

The Python tests exercise staffing, role and skill reservations, overlap, availability, approved time off, weekly caps, rest, consecutive days, preference scoring, fairness, partial coverage, DST and overnight work. The API tests cover valid and malformed JSON, missing data, scoped requests and solver failures.

The harness tests include real solver calls with a scripted model. They inspect normalized tenant and scheduling input, check the returned draft and trace, repeat requests against SQLite, validate stored drafts, and exercise the direct JSON route without Ollama. The older TypeScript search tests retain coverage of the pre-existing scheduler as a reference.

`server/tests/i-imessage-channel.test.ts` covers phone identity, routing, idempotency, isolation and schedules from staff texts. `server/tests/j-memory.test.ts` covers long-term memory:

- the transcript survives a restart
- group context reaches the model
- facts, corrections, expiry and digests
- privacy between DMs and the group
- tasks filed and closed from the group chat
- the schema upgrade, and rebuilding memory from the transcript

Browser verification exercised chat-based generation, the weekly calendar, availability and coverage control changes, an infeasible draft, revalidation, and JSON mode after changing companies. The 390-pixel layout keeps horizontal scrolling inside the weekly calendar.

Use the [Qwen evaluation report](scheduling-evaluation.md) for the recorded case checks, latency and failures.

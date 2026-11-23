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

## Photon manager evaluation

Run these commands from `Agent Harness` with the CP-SAT service and Ollama running. Set `PHOTON_NODE` to a Node 24 executable. The Harness can use Node 20.12 or newer.

```bash
npm test -- server/tests/manager.test.ts server/tests/j-memory.test.ts
PHOTON_NODE=/path/to/node24 npm run benchmark:photon
```

To reproduce the baseline, set `PHOTON_BASELINE_DIR` to the absolute `Agent Harness` directory in a clean `0e8d60e` checkout with its dependencies installed. The benchmark switches to that commit's existing Photon relay route. `SCHEDULING_API_URL` and `OLLAMA_HOST` select local endpoints. Run `npm test` and `npm run typecheck` separately from `Interaction Interface` under Node 24.

The live-model run sends 12 BrightPath scenarios through the production Photon normalization, listener engine, HTTP relay, Harness runtime, SQLite and CP-SAT. The driver injects Spectrum events and observes the outbound text. The two arms use fresh databases, a fixed Chicago-local business clock and local `qwen3.5:4b` at temperature 0. The runner verifies SQLite tickets, sourced memory and solver state as well as replies. It prints per-case evidence and exits nonzero if an `agenttest1` case fails.

| Measure | Legacy relay at `0e8d60e` | `agenttest1` |
| --- | ---: | ---: |
| Completed scenario checks | 9 / 12 | 12 / 12 |
| Expected tool selected at least once in labelled cases | 7 / 7 | 7 / 7 |
| Tool calls rejected for invalid arguments | 5 / 12 | 1 / 8 |
| Known company fact and unknown policy checks | 2 / 2 | 2 / 2 |
| Sourced preference, correction and recall checks | 2 / 3 | 3 / 3 |
| Wrong-company contexts observed | 0 | 0 |
| Loopback request median | 1,530 ms | 638 ms |
| Loopback request 95th percentile | 4,361 ms | 1,853 ms |
| Model calls | 24 | 16 |
| Prompt / output tokens | 157,977 / 935 | 100,057 / 469 |

Latency measures 12 legacy requests and 15 manager requests, including three fast confirmation requests. It excludes time waiting for a human confirmation and carrier delivery. The remaining manager argument rejection is the deliberately ambiguous “Sam” request. The local model reports token counts without a per-token API fee.

The 13 scripted manager HTTP cases exercise profile changes, tenant isolation, ambiguity, real scheduling writes and independent validation, same-ID replay, and outages. A test interrupts receipt finalization after a ticket commit and verifies exactly one ticket and one user message after reopening. Other holdouts verify the previewed staffing dates across Chicago midnight and correct daily draft lookup. The full Harness suite passed 366 tests, the Python suite passed 44, and the Interaction Interface passed 26. Both TypeScript checks and the Playground build passed.

The evaluation substitutes Spectrum delivery and uses fictional company data. A registered-phone run with the real Photon service is still pending. Open-ended model replies can still misinterpret free-form questions. Quotes and tool data cannot authorize writes. Confirmed action outcomes come from the tool execution.

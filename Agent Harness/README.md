# Agent Harness Playground

A local small-business assistant with company-scoped data, Qwen3.5 4B tool calling, and a React testing dashboard. The Express harness validates tool arguments with Zod and saves tickets, profiles, messages, and schedule drafts in SQLite. The scheduling service is a standalone Python API backed by Google OR-Tools CP-SAT.

## Start on macOS

Install Node 20.12 or newer, Python 3.12, and [Ollama](https://ollama.com/download/mac). Open a terminal in this directory and install the dependencies once.

```bash
npm ci
python3.12 -m venv .venv
.venv/bin/python -m pip install -r scheduling/requirements-dev.txt
```

Start these processes in separate terminals in this directory.

```bash
# Terminal 1, if Ollama is not already running
ollama serve
```

```bash
# Terminal 2
.venv/bin/python -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port 8001
```

```bash
# Terminal 3
ollama pull qwen3.5:4b
SCHEDULING_API_URL=http://127.0.0.1:8001 npm run dev
```

Open [the playground](http://localhost:5173). The standalone solver's [health endpoint](http://127.0.0.1:8001/health) and [OpenAPI UI](http://127.0.0.1:8001/docs) are available when it is running. The direct tool runner and Schedule Planner also work when Ollama is offline.

To start the solver, API and web together on ports 8001, 3002 and 5174, run `npm run dev:imessage`.

Set shell variables or copy [.env.example](.env.example) to `.env` for the harness. The solver reads `SCHEDULING_API_KEY` from its process environment if configured. The harness uses `SCHEDULING_API_URL` and `SCHEDULING_API_TIMEOUT_MS` for the solver connection. The playground uses testing identities and binds to loopback by default.

## Use the playground

1. Select a company and a manager identity. The three demo companies have separate rosters and staffing policies.
2. In **Playground**, ask Qwen to generate next week's schedule. You can add constraints such as “Theo can't work Tuesday, and Sam can only work mornings” for Harbor Lane Café.
3. To build a schedule from staff texts, paste a group thread into chat, for example `Maya: I can't do Saturday` lines, or use **Schedule Planner → From text messages**.
4. Open the **iMessage** tab to text the assistant as a staff member or manager, by DM or in the staff group chat. Availability texts are collected per company. A manager can then text “make next week's schedule from the staff texts”. Problem reports in a DM or the group become tasks, and “fixed it” closes them. Conversations are saved, and the assistant remembers what people said across days, with corrections and privacy between DMs. See [iMessage channel](docs/imessage-channel.md) to connect a real iPhone through Photon, and [long-term memory](docs/memory.md).
5. Open **Schedule Planner** to see the draft calendar, assigned staff, gaps, employee hours, and solver timing. Expand the execution trace to see the validated tool arguments and solver exchange.
6. Set dates or expand **Availability and coverage** to change a staff member's availability or a shift's headcount for the next draft. Use **Validate draft** to check a saved draft against its original inputs.
7. Use **Run with JSON** to run the scheduling tool directly or [call FastAPI](docs/scheduling-api.md) with the complete problem. For a shortage, set a known shift's headcount above the available roster, then generate an incomplete draft.

The **Playground** still contains Chat, Execution Inspector, the JSON Tool Runner, Test Scenarios, Company Profile, and Task Tickets. Tool permissions and reads follow the selected identity. Scheduling changes create drafts for review. Custom rosters or shifts submitted in the direct runner are previews.

## Run the Photon manager API

From this folder, install the dependencies above. Start Ollama with `qwen3.5:4b` installed and run the Python scheduler in its own terminal.

```bash
.venv/bin/python -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port 8001
```

Copy `.env.example` to `.env` if needed and set `PHOTON_AGENT_API_KEY` to a random secret, `PHOTON_MANAGER_PHONE` to your registered E.164 number, and `PHOTON_COMPANY_ID` and `PHOTON_MANAGER_USER_ID` to the intended company and manager. Use the same secret and phone in [Interaction Interface](../Interaction%20Interface/README.md#one-manager-mode-manager). To explicitly use the fictional BrightPath fixture, add these four values.

```dotenv
PHOTON_DATA_MODE=fixture
PHOTON_COMPANY_ID=brightpath-tutoring
PHOTON_MANAGER_USER_ID=tutoring-manager
PHOTON_COMPANY_SEED=server/data/companies/brightpath-tutoring.json
```

```bash
npm run start:manager
```

For customer data, use `PHOTON_DATA_MODE=customer` with a provisioned profile and manager in `PHOTON_DB_PATH` or an explicit seed of the same schema whose profile has `dataClassification: "customer_supplied"`. Keep supplying the seed on restart if its roster and shift templates back the local scheduling adapter. The seeded SQLite profile is updated in place and is never replaced by the seed. The process fails setup if the company, manager role or profile classification cannot be verified.

The API listens on loopback and defaults to `.data/agenttest1.db`, independently of the Playground's `DB_PATH`. Keep the dedicated database and the Interaction Interface receipt database for continuity. The existing `PORT`, Ollama and scheduling variables still apply. `PHOTON_TRACE_LOG` controls diagnostic logging and defaults to off since traces can contain business data. Keep memory enabled.

### Crunch Tutor (default demo company)

`npm run start:crunch` runs the manager API for Crunch Tutor ([server/data/companies/crunch-tutor.json](server/data/companies/crunch-tutor.json)) with its own database at `.data/crunch-tutor.db`. You still set `PHOTON_AGENT_API_KEY` and `PHOTON_MANAGER_PHONE` (in `.env` or the shell). The profile comes from the Crunch Tutor company sheet. The staff names, availability, timezone, address and two policies are assumed placeholders, so edit the JSON before using real data. A database stays linked to the first company and phone that used it, so keep a separate `PHOTON_DB_PATH` per company.

What the manager can text:

| Text | What happens |
| --- | --- |
| “Add a task to follow up on unpaid invoices by Friday” | Saved right away. With nobody named, it goes on the manager's own list. “for Jamie …” assigns it to that staff member. |
| “What tasks do I have?” · “What tasks are open?” · “What tasks does Jamie have?” | Read straight from the database in code (`server/src/manager/reads.ts`); no model call. |
| “Mark task 2 done” · “Reopen task 2” | Applied right away. |
| “What’s the schedule?” · “Who’s working Saturday?” · “When am I working?” | Reads the latest staffing draft in code. With no draft saved, it says how to make one. |
| “Make next week’s schedule” | The CP-SAT solver drafts and saves it right away. |
| “I got 3 employees A, B and C. A is off Tuesday … I can cover” | Schedules that team in code and remembers it for next time. |
| “Update our cancellation policy …” | Profile edits need the `CONFIRM` code. |

Managers can ask about stored company facts, remember and correct explicit preferences, read and manage tasks, and generate, read or validate staffing drafts. Drafts from pasted messages use the deterministic intake rules, and only verified constraints feed the draft. The Harness has no appointment calendar or schedule publication service. See the [manager architecture](docs/architecture.md#photon-manager-experiment) and [evaluation](docs/testing-strategy.md#photon-manager-evaluation).

## Verify

```bash
npm run test:solver
npm test
npm run typecheck
npm run build:web
```

The Python tests cover the solver and FastAPI. Vitest starts a temporary solver, uses SQLite test databases, and scripts the LLM. With the standalone solver and Ollama running, use `npm run benchmark:scheduling -- local` for the live scheduling evaluation. The broader live harness benchmarks remain available through `npm run smoke` and `npm run benchmark`.

## Optional web search and utilities

`calculate` and `date_time` work offline. For web research set one provider in `.env`: `TAVILY_API_KEY`, `BRAVE_API_KEY`, or `SEARXNG_URL` (self-hosted). `web_fetch` needs no key; `WEB=off` disables all web tools and `TOOLS_DISABLED=name,...` removes individual tools. Limits and the security model are in [external tools](docs/external-tools.md). Evaluate with `npx tsx scripts/benchmark-external.ts --variant after` (Ollama, fixture web).

## Business integrations

Set `BUSINESS_ENABLED=true` and `BUSINESS_API_TOKEN` in `.env` to add document generation (Markdown, TXT, DOCX, PDF, CSV, XLSX), file understanding, spreadsheets, and the Business panel in the playground. `BUSINESS_EMAIL=mock` adds a local mailbox. Sends wait for `APPROVE <token>`. `BUSINESS_BROWSER=fixture|playwright` adds the restricted browser. Everything stays off by default. See [business integrations](docs/business-integrations.md) and the [benchmark](bench/business/README.md) (`npx tsx scripts/benchmark-business.ts --mode selected --repeat 2`).

## Documentation

- [Architecture and adapters](docs/architecture.md)
- [Harness tool contracts](docs/tool-contracts.md)
- [Scheduling rules, optimization, and storage](docs/scheduling-engine.md)
- [Standalone API and examples](docs/scheduling-api.md)
- [Testing strategy](docs/testing-strategy.md)
- [Schedules from text messages](docs/schedule-intake.md)
- [Manager conversation (routes, write policy, team schedules)](docs/manager-conversation.md)
- [iMessage channel](docs/imessage-channel.md)
- [Long-term memory](docs/memory.md)
- [Business integrations (pipeline, permissions, providers)](docs/business-integrations.md)
- [Live Qwen evaluation](docs/scheduling-evaluation.md)
- [Progress and remaining limits](docs/progress.md)

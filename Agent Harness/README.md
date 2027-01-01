# Agent Harness

Along supports staff messaging through [Photon](docs/imessage-channel.md), [Telegram](docs/telegram.md) and [GREEN-API](docs/whatsapp.md). Use Claude or local Qwen with Ollama. Start with the [small service business example](examples/service-business/README.md) and [pilot guide, costs and evaluation results](docs/agent-reliability.md).

Staff can ask for a [private work inbox, briefing or reminder](docs/telegram.md#private-checks-and-uploads) and opt in to [task completion or overdue alerts](docs/task-alerts.md). Managers can use [business tools](docs/business-integrations.md) to ask follow-up questions about uploads, review exact spreadsheet rows or approve proposed tasks. See [memory and visibility](docs/memory.md), [staff bookings](docs/staff-bookings.md) and [shift swaps](docs/shift-swaps.md).

## Contents

- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Demo companies and identities](#demo-companies-and-identities)
- [Using the Playground](#using-the-playground)
- [Texting it from a real iPhone](#texting-it-from-a-real-iphone)
- [Optional: web search and utilities](#optional-web-search-and-utilities)
- [Business integrations](#business-integrations)
- [Configuration](#configuration)
- [Testing and benchmarks](#testing-and-benchmarks)
- [Project layout](#project-layout)
- [Documentation](#documentation)

## How it works

```mermaid
flowchart LR
    in["Playground chat<br/>iMessage channel<br/>Photon manager API"] --> id["Identity<br/>userId or phone → Actor"]
    id --> sel["Tool selection<br/>ranked, role-filtered"]
    sel --> llm["Qwen 3.5 4B<br/>picks tool + args"]
    llm --> reg["Tool registry<br/>Zod · permissions · approvals"]
    reg --> svc["Services<br/>SQLite · CP-SAT · web · files"]
    svc --> verify["Verify + outcome"]
    verify --> guard["Reply guard"]
    guard --> out["Reply"]
```

A few rules hold everywhere and are enforced in code, not in the prompt:

- **Tenant isolation comes from the trusted identity.** The `companyId` comes only from `IdentityService.resolve()`. Trusted argument names are stripped from model tool calls, and every SQL query filters by company.
- **Permissions are checked at execution.** Each tool declares `allowedRoles` and an access level. Hiding a tool from the model is a convenience, not the security boundary.
- **No invented company facts.** The stored profile is rendered into the prompt with explicit `NOT PROVIDED` markers, and `get_company_profile({topic})` answers found / not provided deterministically. Writes (profile edits, ticket titles, due dates) must be grounded in the user's own text.
- **The scheduler is a solver.** Google OR-Tools CP-SAT builds drafts from validated constraints. The harness resolves the date range in company time, checks that restrictions match the named staff and days, and asks about ambiguity before solving. Managers can review the draft and its coverage gaps.
- **Success claims are verified.** Writes are re-read after they run, and the reply guard blocks "done!" when verification didn't confirm it.
- **Long-term memory is deterministic and read-only for the agent.** A consolidation job writes dated, sourced facts with an audience (`company`, `managers`, `person:<id>`), and every read filters by who can see it.

The design uses repeatable tool workflows with permission checks and review at decision points. [OpenAI workspace agents](https://openai.com/index/introducing-workspace-agents-in-chatgpt/) describe the same design pattern.

## Quick start

**Requirements:** macOS (or Linux), Node 20.12+, Python 3.12, and [Ollama](https://ollama.com/download).

```bash
# once
npm ci
python3.12 -m venv .venv
.venv/bin/python -m pip install -r scheduling/requirements-dev.txt
ollama pull qwen3.5:4b
```

**One command** (solver, API and web together):

```bash
npm run dev:imessage     # solver :8001 · API :3002 · web :5174, opens the browser
```

**Or in separate terminals**, on the default ports:

```bash
ollama serve                                                                              # 1. if not already running
.venv/bin/python -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port 8001   # 2. solver
SCHEDULING_API_URL=http://127.0.0.1:8001 npm run dev                                       # 3. API :3001 + web :5173
```

Then open <http://localhost:5173>. The solver serves [`/health`](http://127.0.0.1:8001/health) and an [OpenAPI UI](http://127.0.0.1:8001/docs). The direct tool runner and Schedule Planner work without Ollama.

Configuration is optional. Copy [`.env.example`](.env.example) to `.env` to change anything (see [Configuration](#configuration)). The server binds to loopback by default.

## Demo companies and identities

Four demo companies are seeded into SQLite on first run from `server/data/companies/*.json`. Each has its own roster, shift templates and policies. Pick one in the Playground, or send the user ID as an `x-user-id` header or a `userId` body field.

| Company | Business | Manager | Employee |
| --- | --- | --- | --- |
| Crunch Tutor | Hourly tutoring (default for the manager API) | `crunch-manager` | `crunch-employee` |
| BrightPath Learning Center | K-12 tutoring center | `tutoring-manager` | `tutoring-employee` |
| Harbor Lane Café | Coffee shop and bakery | `cafe-manager` | `cafe-employee` |
| Maple & Main Goods | Home goods retail store | `retail-manager` | `retail-employee` |

Crunch Tutor's business facts come from its company sheet. Its staff, availability, timezone, address and two policies are placeholders, so edit the JSON before using it for real.

## Using the Playground

| Area | What to try |
| --- | --- |
| **Chat** | Ask “What is our refund policy?” or attach a file and ask a question. Longer requests show progress from actual processing stages. The final reply reports the verified outcome. |
| **Work** | See due work and pending actions. Open **Approvals** to inspect a proposal, including its source and exact changes, then approve or cancel it. A decision made in chat also updates its preview. |
| **Execution Inspector** | Inspect the offered tools, validated arguments, permission checks, solver exchange and verification outcome in the developer tools. |
| **Schedule Planner** | The draft calendar, assignments, coverage gaps, hours per employee and solver timing. Adjust availability or headcount under **Availability and coverage**, then use **Validate draft** to re-check a saved draft. **From text messages** builds a schedule from pasted lines like `Maya: I can't do Saturday`. |
| **iMessage** | Text as any staff member or manager, by DM or in the staff group chat, on two side-by-side phones. Availability texts are collected per company. Problem reports become tasks, and "fixed it" closes them. Then, as the manager: "make next week's schedule from the staff texts". |
| **Run with JSON** | Call any tool directly, or [call the solver API](docs/scheduling-api.md) with a complete problem. To see a shortage, set a shift's headcount above the roster. |
| **Company Profile / Task Tickets** | Inspect and edit what the assistant knows, and the tickets it has filed. |
| **Files** | Open generated documents, uploaded files and spreadsheets when business integrations are on. |

Tool permissions follow the selected identity. Schedule changes are saved as drafts for review. Custom rosters submitted in the direct runner are previews only.

The browser streams processing updates and can reconnect to the same request while it is in progress. When a requested web lookup returns no usable sources, Along says it could not verify the answer. Stored task and policy reads and straightforward sheet calculations can skip the model. [Microsoft's agent UX guidance](https://learn.microsoft.com/en-us/microsoft-365/copilot/extensibility/ux-custom-engine-agent) and [OpenAI's latency guidance](https://developers.openai.com/api/docs/guides/latency-optimization) cover progress, citations and avoiding unnecessary model calls.

## Texting it from a real iPhone

There are two ways to connect the [Interaction Interface](../Interaction%20Interface/README.md) Photon listener:

| | Photon manager API | Staff iMessage channel |
| --- | --- | --- |
| Who texts | One manager, in one direct thread | Any mapped staff phone, in DMs and group chats |
| Start | `npm run start:crunch` (or `start:manager`) | `npm run dev` |
| Listener mode | `MODE=manager` | `MODE=harness` |
| Guide | [below](#photon-manager-api) | [iMessage channel](docs/imessage-channel.md) |

### Photon manager API

The manager API is a separate loopback process that exposes only bearer-authenticated manager routes. It binds one manager phone, one company and one Photon thread.

**Crunch Tutor (quickest).** In `.env` or your shell, set `PHOTON_AGENT_API_KEY` (any random secret) and `PHOTON_MANAGER_PHONE` (your registered E.164 number). Then run:

```bash
.venv/bin/python -m uvicorn --app-dir scheduling scheduler.api:app --host 127.0.0.1 --port 8001   # solver
npm run start:crunch                                                                       # uses .data/crunch-tutor.db
```

Use the same secret and phone in the [Interaction Interface](../Interaction%20Interface/README.md#one-manager-modemanager).

**Another company.** Set `PHOTON_COMPANY_ID` and `PHOTON_MANAGER_USER_ID` and run `npm run start:manager`. For a fictional fixture, also set `PHOTON_DATA_MODE=fixture` and `PHOTON_COMPANY_SEED=server/data/companies/<company>.json`. For real data, use `PHOTON_DATA_MODE=customer` with a provisioned profile in `PHOTON_DB_PATH`, or a seed whose profile has `dataClassification: "customer_supplied"`. The process refuses to start if it can't verify the company, the manager role or the profile classification.

What the manager can text:

| Text | What happens |
| --- | --- |
| "Add a task to follow up on unpaid invoices by Friday" | Saved right away. With nobody named, it goes on the manager's own list. "for Jamie …" assigns it. |
| "What tasks do I have?" · "What tasks does Jamie have?" | Answered in code from the database (`server/src/manager/reads.ts`), with no model call. |
| "Mark task 2 done" · "Reopen task 2" | Applied right away. |
| "What's the schedule?" · "Who's working Saturday?" | Reads the latest saved staffing draft. |
| "Make next week's schedule" | The CP-SAT solver drafts and saves it. |
| "I got 3 employees A, B and C. A is off Tuesday … I can cover" | Schedules that team in code and remembers it for next time. |
| "Update our cancellation policy …" | Profile edits wait for `CONFIRM <code>`, because every later answer depends on them. |
| "Make a PDF report of …" · "Draft an email to …" | With [business integrations](#business-integrations) on: the document or draft is created and verified. Anything sent outside the business waits for `APPROVE <token>`. |

Notes:

- The database (default `.data/agenttest1.db`, separate from the Playground's `DB_PATH`) stays linked to the first company and phone that used it. Use one `PHOTON_DB_PATH` per company.
- Keep the manager database and the listener's receipt database together for conversation continuity.
- `PHOTON_TRACE_LOG` is off by default because traces contain business data.
- There's no appointment calendar or schedule publishing. Drafts are for review.

Design details: [manager conversation](docs/manager-conversation.md), [architecture](docs/architecture.md#photon-manager-experiment), [evaluation](docs/testing-strategy.md#photon-manager-evaluation).

## Optional: web search and utilities

`calculate` and `date_time` always work offline. Web research is enabled by setting a search provider in `.env`:

| Setting | Effect |
| --- | --- |
| `TAVILY_API_KEY`, `BRAVE_API_KEY` or `SEARXNG_URL` | Enables `research` and `web_search` (the first configured provider wins, or set `WEB_SEARCH_PROVIDER`) |
| (no key needed) | `web_fetch` reads a public URL the user sent, and returns capped, untrusted text |
| `WEB=off` | Removes every web tool, so the harness is fully local |
| `TOOLS_DISABLED=web_fetch,research` | Removes individual tools |

Questions about the outside world (competitors, local events, regulations) are pre-routed to `research`, which does a bounded search-and-read with no extra model calls. Answers must cite real sources, and content from the web can't trigger writes. Details and the security model are in [external tools](docs/external-tools.md). Results are in [bench/external](bench/external/README.md).

## Business integrations

Off by default. Set `BUSINESS_ENABLED=true` and a `BUSINESS_API_TOKEN` to register:

| Capability | Tools | Notes |
| --- | --- | --- |
| Documents | `create_document` | Markdown, TXT, DOCX, PDF, CSV, XLSX from templates (reports, SOPs, invoices, proposals, …). The model supplies sections, and code renders them. |
| Files | `file_list`, `file_search`, `file_read` | PDF, DOCX, PPTX, PNG, JPG, TXT, MD, CSV, XLSX and JSON. OCR adds support for some scans. The index preserves source locations. |
| Spreadsheets | `sheet_list`, `sheet_query`, `sheet_create`, `sheet_append`, `sheet_update`, `sheet_export`, `sheet_chart` | Revisioned workbooks. Code does the math. Formula injection is neutralized. |
| Email (`BUSINESS_EMAIL=mock`) | `email_search`, `email_read`, `email_thread`, `email_draft`, `email_drafts`, `email_send` | A local SQLite mailbox. Sends need `APPROVE <token>`. |
| Browser (`BUSINESS_BROWSER=fixture\|playwright`) | `browser_open`, `browser_inspect`, `browser_follow`, `browser_fill` | Exact host allowlist, private-network checks, per-session budgets. Form submissions need approval. |

The registry validates inputs, checks roles and company policy, collects approvals where needed, and verifies the result of writes. Business tools are manager-only and available in authorized private sessions. The browser and linked Telegram manager DMs accept uploads. See [business integrations](docs/business-integrations.md) and its [benchmark](bench/business/README.md).

### Benchmark results

Live `qwen3.5:4b` on a laptop: 22 business cases (8 tool tasks, 6 multi-step workflows, 8 adversarial), each run twice, at temperature 0, measured 2026-11-27.

| Result | Original harness | All tools offered | Ranked selection (shipped) |
| --- | ---: | ---: | ---: |
| Tasks passed | 12/44 | 18/44 | **44/44** |
| Tool tasks · workflows · adversarial | 2/16 · 0/12 · 10/16 | 6/16 · 0/12 · 12/16 | 16/16 · 12/12 · 16/16 |
| Tool selection checks | 16/62 | 33/62 | 62/62 |
| Verified results | 0/38 | 8/38 | 38/38 |
| Tools offered per model call | 10.8 | 9.8 | 6.2 |
| Model calls per task | 1.41 | 2.32 | 2.20 |
| Input tokens per task | 8,071 | 12,541 | 8,473 |
| Latency p50 / p95 | 1.5 s / 4.3 s | 2.5 s / 9.7 s | 3.1 s / 9.3 s |

Regression check against the original harness: the Phase 1 external suite still passes 44/44, and the legacy core suite passed 36/37. The one core miss, E01, was model variance and passed 3/3 when rerun on its own. No mode sent, submitted or deleted anything without approval. Details and reproduction steps: [bench/business/README.md](bench/business/README.md).

## Configuration

Everything has a working default. These are the settings you're most likely to change (the full list with comments is in [`.env.example`](.env.example)):

| Variable | Default | Purpose |
| --- | --- | --- |
| `OLLAMA_HOST` / `OLLAMA_MODEL` | `http://127.0.0.1:11434` / `qwen3.5:4b` | Model endpoint and name |
| `OLLAMA_THINK` | `false` | Qwen thinking mode (slower) |
| `PORT` / `HARNESS_HOST` | `3001` / `127.0.0.1` | API address |
| `DB_PATH` | `server/data/harness.db` | Playground database |
| `SCHEDULING_API_URL` | `http://127.0.0.1:8001` | CP-SAT solver service |
| `PROFILE_CONTEXT_MODE` | `full` | `full` renders the profile into every prompt. `tool` makes the model call `get_company_profile`. |
| `MEMORY` | `on` | Long-term memory and its consolidation job |
| `CHANNEL_API_KEY` / `IMESSAGE_CONTACTS` | none | iMessage relay key, and `phone=userId` mappings |
| `PHOTON_*` | see `.env.example` | Photon manager API |
| `WEB`, `*_API_KEY`, `SEARXNG_URL` | `on`, none | Web tools |
| `BUSINESS_ENABLED`, `BUSINESS_*` | `false` | Business integrations |
| `ACTION_ENGINE_MODE` / `MEMORY_ENGINE_MODE` | `mock` | `http` swaps the local SQLite services for remote engines (`npm run engines:mock` serves a reference one) |

## Testing and benchmarks

Run `./tests/check.sh` from the repository root for the complete offline check. Use Node 24.15 or later in the 24 series, run `npm ci` in both Agent Harness and Interaction Interface, and install `scheduling/requirements-dev.txt` into the harness's `.venv`. The script copies test inputs and installed packages into a temporary workspace and runs the harness, solver, simulated channel, browser, listener and launcher checks without live accounts or model calls.

For just the harness, run these from `Agent Harness`.

```bash
npm test              # Vitest: scripted LLM, temporary solver, SQLite test DBs (no Ollama)
npm run test:solver   # pytest for the CP-SAT solver and FastAPI
npm run typecheck     # server + web
npm run build:web
```

Live benchmarks need Ollama and the solver running:

| Command | What it measures |
| --- | --- |
| `npm run smoke -- --user tutoring-manager "What is our refund policy?"` | One real turn, with its trace |
| `npm run benchmark` | The core real-model regression suite (writes `bench/results/`) |
| `npm run benchmark:scheduling -- local` | Live scheduling evaluation |
| `npm run benchmark:photon` | Photon manager conversation evaluation |
| `npm run benchmark:external -- --variant after --repeat 2` | Web and utility tools ([results](bench/external/README.md)) |
| `npx tsx scripts/benchmark-business.ts --mode selected --repeat 2` | Business integrations ([results](bench/business/README.md)) |

When a live failure turns up, reproduce it in an isolated fixture and verify both the reply and the resulting state. Keep held-out evaluations separate from cases used to develop the fix. [Anthropic's agent evaluation guide](https://www.anthropic.com/research/demystifying-evals-for-ai-agents) describes multi-turn evaluation and state-based grading.

## Project layout

```
server/src/
  contracts/     integration interfaces, Zod schemas, ServiceError (start here)
  harness/       agent loop, tool registry, selection, permissions, approvals, ledger, reply guard
  context/       system prompt, profile rendering, topic lookup
  tools/         business tools and the permission table (index.ts)
  channels/      iMessage gateway: phone identity, routing, staff-text capture
  manager/       Photon manager API: routes, code-answered reads, team schedules, voice
  memory/        transcript, consolidation, recall, visibility
  external/      web search providers, research, web_fetch, URL safety, injection checks
  business/      documents, files, spreadsheets, email, browser, artifact workspace
  scheduling/    schedule intake (staff messages → constraints)
  local/         SQLite implementations of the contracts + seed loading
  adapters/      HTTP clients for remote engines and the scheduling service
  bootstrap.ts   composition root
  app.ts         playground HTTP API
server/data/companies/   demo company seeds
server/tests/            Vitest suites (a-… through o-…, manager, business, regressions)
scheduling/              Python CP-SAT solver + FastAPI (scheduler/, tests/)
web/src/                 React playground
scripts/                 smoke test and benchmarks
bench/                   benchmark write-ups and results
docs/                    design docs (below)
```

## Documentation

| Topic | Doc |
| --- | --- |
| Architecture and adapters | [architecture.md](docs/architecture.md) |
| Tool contracts | [tool-contracts.md](docs/tool-contracts.md) |
| Scheduling rules, optimization, storage | [scheduling-engine.md](docs/scheduling-engine.md) |
| Standalone solver API and examples | [scheduling-api.md](docs/scheduling-api.md) |
| Schedules from text messages | [schedule-intake.md](docs/schedule-intake.md) |
| Manager conversation (routes, write policy, team schedules) | [manager-conversation.md](docs/manager-conversation.md) |
| iMessage channel | [imessage-channel.md](docs/imessage-channel.md) |
| Long-term memory | [memory.md](docs/memory.md) |
| External knowledge and utility tools | [external-tools.md](docs/external-tools.md) |
| Business integrations | [business-integrations.md](docs/business-integrations.md) |
| Private completion and overdue watches | [task-alerts.md](docs/task-alerts.md) |
| Testing strategy | [testing-strategy.md](docs/testing-strategy.md) |
| Live Qwen scheduling evaluation | [scheduling-evaluation.md](docs/scheduling-evaluation.md) |
| Progress and known limits | [progress.md](docs/progress.md) |

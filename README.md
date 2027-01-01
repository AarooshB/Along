# Along

**An agent harness for small businesses.** Staff can text Along to coordinate shifts, pass on questions, look up company policies and manage their tasks. Managers can work with files, review proposed changes and build shift drafts in private chat or the browser workspace. Messaging supports iMessage through Photon, Telegram and WhatsApp through GREEN-API. Staff handle customer conversations.

Along answers routine questions from saved records and uses local Qwen through Ollama or hosted Claude for open-ended requests. Code checks identity, audience, permissions and tool results. Workbook calculations run on the data, and a CP-SAT solver builds shift drafts from validated constraints.

Start with `main` and the [local playground](#quick-start). For a configured pilot, the [paired launcher](LAUNCH.md#photon-and-telegram-together) runs Photon staff and Telegram together with separate accounts and databases. Use the worktree that holds the pilot data. Switching branches can select a different worktree and database.

## What to try

| In a private chat | What Along does |
| --- | --- |
| `My work inbox` or `My inbox every weekday at 9am` | Shows assignments and items waiting on you. A scheduled check is opt-in and rereads current records and permissions. [Briefings and reminders](Agent%20Harness/docs/telegram.md#private-checks-and-uploads) |
| `Let me know when task #7 is done` | Watches one permitted task for completion. You can also watch for it to go overdue and check your watches with `my alerts`. [Task alerts and delivery limits](Agent%20Harness/docs/task-alerts.md) |
| `What's the total revenue in this spreadsheet?` then `And for North?` | Reads your recent upload, calculates over the matching rows and cites the workbook, tab and filters. Document answers cite pages, slides or other available locations. [Reading files and spreadsheets](Agent%20Harness/docs/business-integrations.md#reading-a-file) |
| `Append rows from Orders.csv to Payments.xlsx` | Previews exact rows and their source before a manager approves the change. An enabled mock mailbox can supply a named source email. [Append and approve](Agent%20Harness/docs/business-integrations.md#appending-from-an-email-or-file) |
| `Mark #7 done and move #9 to tomorrow` | Checks each numbered task and the requested change separately. Use your own task numbers. [Task updates and permissions](Agent%20Harness/docs/understanding.md) |
| `Draft next week's schedule. Sam can only work 8am to noon on Tuesday.` | Checks dates and staff restrictions before building a draft for review. [Scheduling from messages](Agent%20Harness/docs/schedule-intake.md) |

## How the pieces fit

```mermaid
flowchart LR
    phone["iPhone<br/>(Messages)"] <--> photon["Photon<br/>Spectrum Cloud"]
    photon <--> ii["Interaction Interface<br/>listener · Node 24"]
    tg["Telegram Bot API"] <--> ii
    wa["WhatsApp via GREEN-API"] <--> ii
    ii <--> harness["Agent Harness<br/>Express API"]
    harness --> llm["Ollama or Claude"]
    harness --> solver["CP-SAT scheduler<br/>FastAPI · Python"]
    harness --> db[("SQLite<br/>company data, memory")]
    ui["Browser workspace<br/>React · Vite"] --> harness
```

**Along Platform** and **Router Evals** don't connect to the pipeline above. One is a separate Postgres-based prototype of the product, and the other is a model-comparison tool.

## Projects

| Folder | What it is | Stack | Start with |
| --- | --- | --- | --- |
| [**Agent Harness**](Agent%20Harness/README.md) | The assistant itself. It handles company-scoped tool calling, tickets, company profiles, schedules from staff texts, long-term memory, web research, business documents and spreadsheets. It ships with a React testing playground and an in-browser iMessage studio. | TypeScript, Express 5, Ollama, SQLite, Python OR-Tools | `npm run dev:imessage` |
| [**Interaction Interface**](Interaction%20Interface/README.md) | Provider adapters for incoming texts, replies, private messages, timed group posts and delivery receipts. | Node 24, `spectrum-ts`, built-in SQLite | [Launcher](LAUNCH.md) |
| [**Along Platform**](Along%20Platform/README.md) | A production-shaped prototype: a pnpm monorepo with Postgres row-level security, shift and ticket flows, Inngest reminders and a terminal text simulator. Its first vertical is a tutoring business. | Node 26, pnpm, Postgres (Docker), Hono, Drizzle | `pnpm sim` |
| [**Router Evals**](Router%20Evals/README.md) | A benchmark that compares hosted models on classifying staff texts (call-out, time off, late, availability, question) and extracting their details. | TypeScript, AI SDK, OpenRouter | `pnpm eval --mock` |

The four projects share no code or dependencies. Install and run each one from inside its own folder.

## Quick start

The fastest way to see Along working is the Agent Harness playground. It runs entirely on your Mac.

```bash
cd "Agent Harness"
npm ci
python3.12 -m venv .venv && .venv/bin/python -m pip install -r scheduling/requirements-dev.txt
ollama pull qwen3.5:4b          # needs Ollama running: `ollama serve`
npm run dev:imessage            # solver :8001, API :3002, web :5174 (opens the browser)
```

Pick a demo company and identity, then use **Chat**, check **Work**, or try the iMessage simulator in the developer tools. Business file tools require `BUSINESS_ENABLED=true` and a business API token. Use a dedicated test bot and fictional uploads for the [Telegram walkthrough](Agent%20Harness/docs/telegram.md), or follow the [launcher guide](LAUNCH.md) for a configured pilot.

## Offline verification

From the repository root, run `./tests/check.sh` after installing both projects' dependencies and the Python solver environment. It needs Node 24.15 or later in the 24 series. The script checks the harness, solver, browser, listeners and paired launcher from a temporary workspace with simulated services and fixture data. See [test setup](Agent%20Harness/README.md#testing-and-benchmarks).

## Requirements at a glance

| Project | Runtime | Also needs |
| --- | --- | --- |
| Agent Harness | Node 20.12+ | Python 3.12, [Ollama](https://ollama.com/download) with `qwen3.5:4b` |
| Interaction Interface | Node 24 LTS (`>=24.15 <25`) | One configured provider. Telegram needs a dedicated bot and staff IDs. See [setup](Agent%20Harness/docs/telegram.md). |
| Along Platform | Node 26, pnpm 10 | Docker (for Postgres) |
| Router Evals | Node with pnpm | An OpenRouter API key (not needed for `--mock`) |

## Branches

Use `main` for current features. These earlier integration branches document how the project grew.

| Branch | What it adds |
| --- | --- |
| `imessage-channel` | The Agent Harness with a CP-SAT scheduler and playground, and the iMessage channel (phone identity, staff availability texts, schedules from texts, a two-phone iMessage studio) |
| `agenttest1` | Long-term memory, the one-manager Photon API (`MODE=agenttest1`), and the Along Platform and Router Evals projects |
| `rawharness` | Crunch Tutor as the default demo company, code-answered manager reads, tasks and drafts that apply immediately, and `MODE=manager` |
| `harness-draft2` | More natural manager texting, plus optional web search, research, `web_fetch`, `calculate` and `date_time` tools with a benchmark |
| `business_integrations` | Documents (MD, TXT, DOCX, PDF, CSV, XLSX), file understanding, spreadsheets, a mock mailbox, a restricted browser, approvals and an execution ledger. All of it is off by default. |
| `haiku` | Optional Claude support, permission levels, staff requests and tracked decisions. |
| `multi-channel` | Staff DMs and groups on Telegram and GREEN-API, proactive delivery, repeating reminders, scoped memory, validated shift swaps and private staff bookings. |
| **`main`** | Current integration, including the paired launcher, private work checks and alerts, sourced file conversations, reviewed spreadsheet appends and a browser workspace with streamed progress. |

## Repository layout

```
.
├── Agent Harness/          # the assistant (server/, web/, scheduling/, docs/, bench/)
├── Interaction Interface/  # Telegram, Photon and GREEN-API listeners
├── Along Platform/         # pnpm monorepo prototype (apps/, packages/, infra/)
└── Router Evals/           # model comparison for routing staff texts
```

The demo company data is fictional or uses placeholder values. Each seed file in `Agent Harness/server/data/companies/` opens with a `_notice` that says which.

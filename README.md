# Along

**A messaging assistant for small businesses.** Owners, managers and employees text Along to coordinate shifts, pass on questions, set reminders, look up business policies and handle appointment requests. The staff channel supports Telegram, iMessage through Photon and WhatsApp through GREEN-API. Customer conversations stay with staff.

Along answers many requests directly from stored data. For free-form requests it can use a local model through Ollama or a hosted Claude model. Code checks the sender, audience, permissions, tools and results. A CP-SAT solver builds shift drafts for review.

> **Start here on `multi-channel`** — [Set up Telegram and try a two-minute reminder](Agent%20Harness/docs/telegram.md), [explore a fictional service shop](Agent%20Harness/examples/service-business/README.md) or [review research, test results and pilot limits](Agent%20Harness/docs/agent-reliability.md). [Launch instructions](LAUNCH.md) cover switching providers.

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
    ui["Playground<br/>React · Vite"] --> harness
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

Pick a demo company and identity, then chat in **Playground** or text it as a staff member in the **iMessage** tab. To text it from a real iPhone, follow the [Interaction Interface guide](Interaction%20Interface/README.md#5-connect-to-the-agent-harness).

## Requirements at a glance

| Project | Runtime | Also needs |
| --- | --- | --- |
| Agent Harness | Node 20.12+ | Python 3.12, [Ollama](https://ollama.com/download) with `qwen3.5:4b` |
| Interaction Interface | Node 24 LTS (`>=24.15 <25`) | One configured provider. Telegram needs a dedicated bot and staff IDs. See [setup](Agent%20Harness/docs/telegram.md). |
| Along Platform | Node 26, pnpm 10 | Docker (for Postgres) |
| Router Evals | Node with pnpm | An OpenRouter API key (not needed for `--mock`) |

## Branches

Each branch builds on the one before it. Every feature on an earlier branch is also on the later ones.

| Branch | What it adds |
| --- | --- |
| `imessage-channel` | The Agent Harness with a CP-SAT scheduler and playground, and the iMessage channel (phone identity, staff availability texts, schedules from texts, a two-phone iMessage studio) |
| `agenttest1` | Long-term memory, the one-manager Photon API (`MODE=agenttest1`), and the Along Platform and Router Evals projects |
| `rawharness` | Crunch Tutor as the default demo company, code-answered manager reads, tasks and drafts that apply immediately, and `MODE=manager` |
| `harness-draft2` | More natural manager texting, plus optional web search, research, `web_fetch`, `calculate` and `date_time` tools with a benchmark |
| `business_integrations` | Documents (MD, TXT, DOCX, PDF, CSV, XLSX), file understanding, spreadsheets, a mock mailbox, a restricted browser, approvals and an execution ledger. All of it is off by default. |
| `haiku` | Optional Claude support, permission levels, staff requests and tracked decisions. |
| **`multi-channel`** | Staff DMs and groups on Telegram and GREEN-API, proactive delivery, repeating reminders, scoped memory, validated shift swaps and private staff bookings. |

## Repository layout

```
.
├── Agent Harness/          # the assistant (server/, web/, scheduling/, docs/, bench/)
├── Interaction Interface/  # Telegram, Photon and GREEN-API listeners
├── Along Platform/         # pnpm monorepo prototype (apps/, packages/, infra/)
└── Router Evals/           # model comparison for routing staff texts
```

The demo company data is fictional or uses placeholder values. Each seed file in `Agent Harness/server/data/companies/` opens with a `_notice` that says which.

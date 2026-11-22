# Agent Harness Playground (MVP)

A small, working agent harness for a small-business assistant. You chat in natural language. The LLM (Qwen3.5 4B via Ollama) picks a tool, the harness validates its arguments with Zod, runs the tool, feeds the result back, and the model writes the reply. Every step shows up in a trace.

The harness has three capabilities:

| Tool | What it does | Backed by (today) | Replaced later by |
|---|---|---|---|
| `generate_schedule` | Deterministic shift scheduler (backtracking) | `LocalSchedulingService` + SQLite drafts | Action Engine scheduling API |
| `create_ticket` / `list_tickets` | Task tickets | `SqliteTicketService` | Action Engine |
| `get_company_profile` | Company info and policies | `JsonCompanyProfileService` (`server/data/company-profile.json`) | Memory Engine |

The LLM never generates a schedule. It only decides when to call `generate_schedule` and with which validated inputs.

---

## Quick start

Prerequisites: Node 20+ and [Ollama](https://ollama.com).

```bash
# 1. Model (once). Start Ollama if it isn't already running: `ollama serve` or the Ollama app.
ollama pull qwen3.5:4b

# 2. App
npm install
npm run dev          # API on :3001, web UI on :5173
```

Open **http://localhost:5173**. The header badge shows whether Ollama and the model are reachable.

Other commands:

```bash
npm test             # 64 automated tests, no Ollama needed (mock LLM)
npm run typecheck    # server + web
npm run smoke        # live end-to-end run of the example prompts against Ollama (in-memory DB)
npm run smoke -- "What's the time-off policy?" "List open tasks"
npm start            # API server only
```

Configuration is through environment variables or a `.env` file. See [`.env.example`](.env.example). The ones you're most likely to change are `OLLAMA_MODEL`, `OLLAMA_HOST`, `OLLAMA_THINK` (off by default: Qwen's thinking mode is much slower and isn't needed for tool selection), and `DB_PATH`.

To reset local data, stop the server and delete `server/data/harness.db*`.

---

## Using the playground

The page has three columns:

- **Chat**: talk to the agent. Each reply lists the tools it used. Use "new conversation" to clear short-term context.
- **Execution trace**: one collapsible entry per turn. It shows each LLM call (which tool it selected, latency, tokens), the exact JSON arguments, the tool output, and any validation or execution errors with field-level issues.
- **Call tool directly**: pick a tool, edit JSON (presets included, such as an infeasible schedule or invalid ticket arguments), and run it with no LLM involved. It goes through the same Zod validation as agent calls. You also get the JSON schema the model sees.
- **Results**: the latest schedule as a table (with hours per employee and unfilled shifts), the saved tickets, and the company profile once it's been retrieved.

### Example prompts

| Prompt | Expected behavior |
|---|---|
| `Generate next week's schedule.` | calls `generate_schedule {"weekStart": "<next Monday>"}` → feasible, 14 shifts, 132 h, saved as draft |
| `Create a task for the manager to order inventory.` | calls `create_ticket {"title":"Order inventory","assignee":"manager"}` and confirms the ticket id |
| `Create a task for the manager to order supplies on Friday.` | same, with `dueDate` resolved to the coming Friday |
| `What are your opening hours on Saturday, and what's the refund policy?` | calls `get_company_profile` and answers from it |
| `Create a task.` | **no tool call**: asks what the task is and who it's for |
| `Add a task for Priya.` → `Deep-clean the espresso machine by Friday` | asks a clarification question, then creates the ticket |
| `Show me all open tasks.` | calls `list_tickets {"status":"open"}` |
| `Generate the schedule for the week of December 7.` | calls `generate_schedule` with `weekStart: "2026-12-07"` |

For an infeasible schedule, use the direct tool runner preset "Infeasible (needs 3, only 2 available)". Or edit `server/data/sample-business.json`, for example by lowering a `maxHours`.

---

## Architecture

```
server/src/
  harness/                 ← generic; knows nothing about specific tools or Ollama
    agent.ts               the loop (max 5 tool rounds, then a forced final answer)
    toolRegistry.ts        register/dispatch, Zod validation, Zod → JSON Schema
    sessionStore.ts        short-term context (last 40 messages per session, in memory)
    types.ts               ChatMessage, LLMClient, ToolContext, TraceEvent, ...
  llm/
    ollamaClient.ts        LLMClient for Ollama /api/chat with native tool calling
    mockLlmClient.ts       scripted LLMClient used by the tests
  contracts/
    index.ts               ★ integration interfaces: SchedulingService, TicketService, CompanyProfileService
    schemas.ts             Zod schemas for those types (compile-time checked against the interfaces)
  tools/                   tool definitions: thin adapters from contracts to the registry
  local/                   TEMPORARY implementations of the contracts
    scheduler/solver.ts    backtracking constraint solver
    scheduler/localSchedulingService.ts, sampleBusiness.ts
    sqliteTicketService.ts, jsonCompanyProfileService.ts, db.ts
  bootstrap.ts             composition root: picks which implementation backs each contract
  systemPrompt.ts          per-turn prompt with today's date and upcoming dates (small models can't do date math)
  app.ts                   Express HTTP adapter (the piece Photon replaces)
web/                       React + Vite playground
server/data/               company-profile.json, sample-business.json, harness.db (created at runtime)
```

### The agent loop

1. Receive a user message, load the session's recent history, and build the system prompt (it includes today's date in the company timezone).
2. Send the messages plus all tool JSON schemas to the LLM.
3. If the model returns tool calls, run each one in order through `registry.execute()`, which:
   - returns `unknown_tool` if the name isn't registered;
   - validates arguments with Zod and returns `validation_error` with field paths if they don't pass;
   - runs the tool, catching exceptions as `execution_error`.

   Each result (or structured error) goes back to the model as a `tool` message, so it can fix its arguments or ask the user.
4. Repeat until the model answers in plain text. This is capped at **5 tool rounds**. If the model is still calling tools after that, one last call is made with tools disabled to force an answer.
5. Persist the turn to session history and return `{ reply, trace, toolResults }`. A turn that fails (for example, Ollama is down) isn't persisted, so the error doesn't end up in later context.

### Adding a tool

```ts
registry.register(defineTool({
  name: "check_inventory",
  description: "…what the model needs to know to use it…",
  inputSchema: z.object({ sku: z.string() }),
  execute: async ({ sku }, ctx) => inventory.lookup(sku),
  // optional: formatForModel, resultKind (UI rendering hint), examples (playground presets)
}));
```

You don't need to change the harness, the HTTP API, or the direct tool runner. The UI shows any tool's output in the trace automatically.

### Swapping in the real engines

Every tool depends only on an interface in `server/src/contracts/index.ts`. To integrate an engine:

1. Write a client, for example `class ActionEngineSchedulingService implements SchedulingService`, that calls the engine's API.
2. In `server/src/bootstrap.ts` → `createLocalServices()`, construct it instead of the local class. The `TODO(Action Engine)` and `TODO(Memory Engine)` comments mark the spots.

| Integration | Interface to implement | Remove afterwards |
|---|---|---|
| Action Engine scheduling | `SchedulingService` (`generateSchedule`, `listDrafts`) | `local/scheduler/*`, `sample-business.json` |
| Action Engine tasks | `TicketService` (`createTicket`, `listTickets`) | `local/sqliteTicketService.ts` |
| Memory Engine | `CompanyProfileService` (`getCompanyProfile`) | `local/jsonCompanyProfileService.ts`, `company-profile.json` |
| Photon Interaction Engine | call `runtime.harness.handleMessage(sessionId, text)` and render `reply`. `trace` is optional. | `app.ts` / `web/` (keep them for dev) |

You can also replace the LLM by implementing `LLMClient.chat()`, which is a single method.

---

## Scheduler details

`server/src/local/scheduler/solver.ts`

- **Input**: employees (id, name, `maxHours` for the period, weekly availability windows) and shifts (id, date, start/end `HH:MM`, `requiredEmployees`). If `generate_schedule` is called without employees or shifts, the stored roster and weekly shift templates from `server/data/sample-business.json` are used for `weekStart`, which defaults to next Monday.
- **Hard constraints**: availability must fully cover the shift, an employee never works overlapping shifts (back-to-back is allowed), an employee never exceeds `maxHours`, and a shift never gets more people than it requires.
- **Algorithm**: exhaustive depth-first backtracking with branch-and-bound. Shifts are ordered most-constrained first. For each shift, the solver tries every combination of free eligible employees, largest staffing first, preferring whoever has the fewest hours so far (this keeps hours balanced). The result is deterministic: the same input always gives the same schedule.
- **Objective**: fill every position. If that's impossible, return the schedule that fills the most positions (verified against a brute-force reference in the tests).
- **Statuses**: `feasible` · `infeasible` (proven, with the best partial schedule and a per-shift reason) · `search_limit_reached` (node budget hit, best partial returned, not a proof) · `too_large`.
- **Problem-size limit**: ≤ 20 employees, ≤ 60 shifts, ≤ 120 required positions, and a 200,000-node search budget (`SCHEDULER_LIMITS`). The sample week (5 employees, 14 shifts, 28 positions) solves in about 150 nodes and under 10 ms.
- Same-day shifts only (no overnight shifts). Only feasible schedules are saved, as drafts, in the `schedule_drafts` table.

## Sample data

- **Company** (`server/data/company-profile.json`): Harbor Lane Café, a fictional café and bakery in `America/Los_Angeles`, with weekday hours 07:00–17:00, weekend hours 08:00–16:00, and six policies.
- **Roster** (`server/data/sample-business.json`): 5 employees (manager, 2 baristas, cook, cashier) with 20–40 max hours and varied availability. Shifts are an opening and closing shift each day, with 2 staff required per shift, across 7 days.

## Reliability notes for small models

- **Today's date and the next 7 dates are in the system prompt.** Without them, a 4B model gets relative dates like "Friday" wrong.
- **The model gets a compact schedule summary.** `formatForModel` sends a summary, while the full JSON goes to the UI and trace.
- **Inline tool calls are recovered.** If the model writes `<tool_call>{…}</tool_call>` as plain text and Ollama doesn't parse it, the client parses it itself.
- **Invented tasks are rejected.** A grounding guard on `create_ticket` rejects a title that shares no meaningful word with the user's message, or with the clarification question the agent just asked. Without it, the 4B model sometimes re-created the previous ticket when the user just said "Create a task." With it, the model asks instead. Direct JSON calls skip this check.

## Tests

The tests in `server/tests/` use a mock LLM and in-memory SQLite, and don't need Ollama:

- `toolRegistry.test.ts`: registration, duplicate and invalid names, dispatch, JSON-string arguments, validation errors, unknown tool, throwing tool, `formatForModel`.
- `agent.test.ts`: direct answers, single and multiple sequential tool calls, parallel calls, self-correction after a validation error, unknown and failing tools, the 5-round cap, context across turns and isolation between sessions, LLM outage.
- `scheduler.test.ts`: sample data is feasible and passes an independent constraint checker, overlap/availability/max-hours constraints, a real backtracking case, an optimality check against brute force on 40 random problems, infeasible results with reasons, the size limit, the node budget, malformed input, draft saving.
- `tickets.test.ts`: fields and defaults, persistence across a database reopen (on-disk file), filters, validation of tool arguments, the grounding guard.
- `companyProfile.test.ts`: loading the profile, retrieval through the tool, invalid and missing files, date context in the system prompt.
- `ollamaClient.test.ts`: request and response mapping with a fake `fetch`, inline `<tool_call>` fallback, retry without `think`, helpful errors.
- `integration.test.ts`: a full multi-turn conversation using all three tools, the clarification flow, and the HTTP API (direct tool calls with 200/400/404, chat, 502 when the LLM is down).

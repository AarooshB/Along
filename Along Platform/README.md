# Along Platform

**A production-shaped prototype of Along: a text-message ops assistant for small businesses.** Owners and staff text it like a coworker, and it handles shift changes, time off, coverage and to-do tickets. Nobody installs an app or logs in. Its first business is a tutoring company.

This is a pnpm monorepo with Postgres row-level security, a Hono webhook server, durable Inngest reminders and a terminal simulator. It runs on keyword rules and a pretend text channel today. The design leaves room for an LLM router and real messaging providers.

> For the design (pipeline, state machines, open questions), see [`CLAUDE.md`](CLAUDE.md). This README covers what it does and how to run it.

## Quick start

**Requirements:** Node 26 (`nvm use` reads `.nvmrc`), pnpm 10, and Docker.

```bash
cp .env.example .env      # defaults work with docker compose
pnpm install
pnpm db:up                # Postgres 16 + pgvector; creates roles and the test DB
pnpm db:migrate           # tables, RLS policies, grants
pnpm db:seed              # demo tutoring center (wipes the dev DB)

pnpm sim:tickets          # watch a ticket go from reported to done
pnpm sim                  # chat yourself: "maria: we're out of markers" (:help for commands)
```

## What it does

### Shifts and schedules

| A staff member texts | Along |
| --- | --- |
| "running 15 late" | Tells the manager right away and replies "thanks for the heads-up" |
| "can't work friday" | Opens a coverage request and texts the manager to answer YES or NO, then tells the tutor |
| "can I take Thursday off?" | Same approval flow, at normal urgency |
| "yes" (when asked to cover) | The manager approves, and everyone involved is told |
| anything unclear | Passed to the manager instead of guessed at |

### Tickets (tasks and problems)

A tutor texts "we're out of printed algebra 2 worksheets for the 4pm group". Along logs it as ticket **#14**, replies "Got it, logged #14…", and routes it: supplies go to the manager, and equipment and building problems go to the owner. Two reports of the same problem merge into one ticket. "remind me to order SAT prep books friday" creates a reminder ticket for yourself.

Along keeps reminding until the ticket is done:

| Priority | Example | Reminders |
| --- | --- | --- |
| **Urgent** | someone hurt, a student alone | after 15 and 45 minutes, then the owner is told |
| **High** | ran out of something | every 2 working hours |
| **Normal** | everyday tasks | in the morning list, plus once on the due day |
| **Low** | "no rush" | morning list only |

The manager replies in a few words: `done` · `on it` · `snooze 2h` · `give it to Sam` · `make it urgent` · `not needed` · `#14 done` (works any time). The reporter is told when it's done. The manager and owner each get one morning list of their open tickets.

### Polite and safe by default

- **Consent first.** Everyone opts in with YES, and STOP always works.
- **Quiet hours.** Nothing non-urgent goes out from 9 PM to 8 AM. It waits for the morning.
- **Rate limit.** At most 6 non-urgent ticket pings per person per day. The rest go into the morning list.
- **Permissions.** Staff change only their own tickets and requests. Managers and owners can change anything.
- **Tenant isolation.** Postgres row-level security is forced on every tenant table, and a test fails if one is missing.
- **Audit log.** Every change writes an audit row.
- **Idempotent.** A duplicate webhook from the provider is dropped, so nothing happens twice.

## How it works

```mermaid
flowchart LR
    sms["Text message<br/>(FakeAdapter today)"] --> gw["Gateway<br/>verify · normalize · dedupe"]
    gw --> proc["Processor<br/>one tenant transaction"]
    proc --> steps["identity → consent → opt-in →<br/>#ticket ref → fast path → router → intent"]
    steps --> db[("Postgres + RLS<br/>requests, tickets, audit")]
    steps --> out["Outbound dispatcher<br/>quiet hours · rate limits"]
    db --> inngest["Inngest<br/>ticket reminders"]
```

The router (`RuleBasedRouter`) uses keywords and chrono-node dates in the business's timezone. Its output is validated against the same schema a future LLM router will produce. Anything below `ROUTER_CONFIDENCE_THRESHOLD` (0.6) escalates to the owner.

## Commands

| Command | What it does |
| --- | --- |
| `pnpm sim` | Interactive text simulator against the real local Postgres |
| `pnpm sim < apps/sim/scripts/demo.txt` | Scripted tour of every flow |
| `pnpm sim:tickets` | Scripted ticket scenario |
| `pnpm dev` | Hono server on `:3000` (`GET /health`, `POST /webhooks/:provider`, `/api/inngest`) |
| `pnpm inngest:dev` | Inngest dev server (UI on `:8288`) for durable reminders. Or set `TICKET_SCHEDULER=poll` to run them in-process. |
| `pnpm test` | Unit and integration tests (needs the database container) |
| `pnpm typecheck` · `pnpm lint` · `pnpm format` | Code quality |
| `pnpm db:generate` | Regenerate SQL from `packages/db/src/schema.ts` |

## Layout

| Path | What |
| --- | --- |
| `packages/core` | Domain, pipeline, router, actions, state machine, permissions, guard, outbound. `src/tickets/` holds the ticket system. No DB or HTTP dependencies. |
| `packages/db` | Drizzle schema, migrations (RLS in `0001_rls.sql`), tenant-scoped store, seed |
| `packages/channels` | `ChannelAdapter` interface, normalized message schemas, `FakeAdapter` |
| `packages/config` | Zod-validated environment loader |
| `apps/server` | Hono server, in-process queue, dispatch ticker, Inngest functions |
| `apps/sim` | Terminal simulator and scripts |
| `test/` | Integration tests (real Postgres, app role, `ManualClock`) |
| `docs/` | Reuse map and the tickets milestone plan |

## Not built yet

- **No AI.** Routing uses keyword rules. The `MODEL_*` settings in `.env.example` are placeholders.
- **No real phone numbers.** Texts go through a pretend channel in the terminal.
- **No website or dashboard.**

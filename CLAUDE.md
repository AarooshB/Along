# Along

# Project Context: AI Ops Assistant for Small Businesses (iMessage / SMS / WhatsApp)

Status: **Milestone 1 (harness core) and Milestone T (persistent tickets) are built.** The message pipeline runs locally against a fake channel. It has no LLM and no real messaging provider. Section 0 describes what exists and section 0T covers tickets. Sections 1–17 are the agreed design. Items marked OPEN are not decided; ask before building anything that depends on them.

**First vertical: a tutoring company.** One of our team tutors math there and is our design partner.

### Tutoring domain notes

- Subjects are qualifications (`users.qualifications`, e.g. `['math', 'algebra 2']`).
- A shift may be a tutoring session or a block of sessions.
- Some tutors may be minors (`is_minor`), so minor work-hour limits matter.
- Student cancellations and reschedules are common.
- Availability changes each semester.
- Day-to-day operations run through a manager (Dana in the seed); the owner (Morgan) handles equipment, facilities and escalations.

---

## 0. Current state (Milestone 1)

### How to run

Prerequisites: Node 26 (`.nvmrc`; `nvm use`), pnpm 10, and Docker (OrbStack on the dev Mac).

```bash
cp .env.example .env        # defaults work with docker compose
pnpm install
pnpm db:up                  # Postgres 16 + pgvector; creates roles and the along_test DB on first start
pnpm db:migrate             # owner role: tables, RLS, grants
pnpm db:seed                # demo tutoring center (wipes the dev DB)
pnpm sim                    # REPL: "as maria: can't work friday", :help for commands
pnpm sim < apps/sim/scripts/demo.txt   # scripted tour of every flow
pnpm sim:tickets            # scripted ticket scenario (tickets-tutoring.txt)
pnpm dev                    # Hono server on :3000, POST /webhooks/fake (HMAC-signed), /api/inngest
pnpm inngest:dev            # Inngest dev server (UI on :8288) for durable ticket reminders
                            # or set TICKET_SCHEDULER=poll to run reminders in-process instead
pnpm test                   # unit + integration tests (needs the DB container running)
pnpm lint && pnpm typecheck
```

`pnpm db:generate` regenerates SQL from `packages/db/src/schema.ts`. RLS, grants and functions are hand-written custom migrations (see `0001_rls.sql`). Every new tenant table needs its policy added there. A test fails if a table with a `tenant_id` column lacks forced RLS.

### Layout

| Path                | What                                                                                                                                                                                                                                   |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/config`   | zod-validated env loader (incl. `MODEL_*` keys, unused yet)                                                                                                                                                                            |
| `packages/channels` | `ChannelAdapter` interface, normalized `InboundMessage`/`OutboundMessage` schemas, `AdapterRegistry`, `FakeAdapter`, `normalizePhone`                                                                                                  |
| `packages/core`     | Domain types, ports (`Database`, `TenantStore`, `Clock`, `Logger`, `IntentRouter`), pipeline, actions, state machine, permissions, guard, outbound dispatcher, copy. No DB or HTTP deps. `src/tickets/` holds Milestone T (section 0T) |
| `packages/db`       | Drizzle schema, migrations, `createDatabase()` (app role, `withTenant`), `DrizzleTenantStore`, admin helpers, seed                                                                                                                     |
| `apps/server`       | Hono: `GET /health`, `POST /webhooks/:provider`, `/api/inngest`; in-process queue; 5s dispatch ticker; Inngest ticket functions (`src/inngest.ts`)                                                                                     |
| `apps/sim`          | Terminal simulator against FakeAdapter and the real local Postgres                                                                                                                                                                     |
| `test/`             | Integration tests (real Postgres, app role, FakeAdapter, `ManualClock`). Harness in `test/harness.ts` (`h.advance(ms)` steps through every due timer)                                                                                  |
| `docs/`             | `m1-reuse-map.md` (where each M1 building block lives), `plan-tickets.md` (Milestone T plan and self-check)                                                                                                                            |

### Pipeline as built (`packages/core/src/pipeline`)

1. **Gateway** (`receiveWebhook`): adapter lookup → zod-validate the raw webhook → `verifySignature` → `parseInbound` → zod-validate each message → `resolveChannelLine(provider, to)` → insert with `ON CONFLICT (provider, provider_message_id) DO NOTHING`. Duplicates are dropped silently. It returns jobs and does no processing.
2. **Processor** (`processInbound`): one `withTenant` transaction. It claims the message (`processed_at IS NULL`), and every effect (state changes, audit rows, queued outbound) commits with the claim or not at all. Order of steps:
   - identity (unknown sender → staff-only reply, at most once a day per number, plus an audit row)
   - consent keywords
   - opt-in gate
   - explicit ticket reference (`#14 done`, works with no prompt open)
   - fast path (yes/no/number, and ticket replies like "done" or "snooze 2h")
   - router
   - intent handler
3. **Consent:** STOP/START/HELP are matched only as the whole message, on every message. Pending users get only the opt-in prompt (at most once an hour). Replying YES or START opts them in.
4. **Fast path:** yes/no variants, numbers, and text tapbacks, matched against open, unexpired prompts.
   - The reply-to ID is used if it matches.
   - Otherwise, if exactly one prompt fits, it is resolved.
   - Otherwise a `disambiguation` prompt with a numbered list is created.
   - Lapsed prompts are marked `expired` (with an audit row) before matching.
5. **Router:** `IntentRouter` interface. `RuleBasedRouter` uses keywords plus chrono-node (tenant timezone). Its output is always validated with `routerResultSchema` because the M2 LLM router will produce it. Below `ROUTER_CONFIDENCE_THRESHOLD` (default 0.6), the message is escalated.
6. **Intents:**
   - `late`: a request created straight into `applied`, plus an urgent owner alert naming the shift.
   - `call_out`: a `coverage` request in `pending_manager`, plus an owner approval prompt (urgent).
   - `time_off`: a request in `pending_manager`, plus an owner approval prompt (normal urgency).
   - `availability`, `question` and `unknown`: an `escalation` request, plus an owner alert.
   - A shift is linked only when exactly one is on that date.
7. **Prompt handlers:**
   - `coverage_offer` yes: the system moves the request `pending_peer → pending_manager` (with `coverUserId`) and the owner gets an approval prompt.
   - `manager_approval`: approved or rejected, plus an `approvals` row, and the requester (and coverer) are notified.
8. **Outbound:** `enqueueOutbound` applies the guard and stores the message with an idempotency key (`<inbound msg id>:<purpose>:<recipient>:<n>`). `dispatchDue` runs after commit:
   - It claims each due row (`queued|scheduled → sending`, committed) before calling `adapter.send`, then marks it `sent`, or retries with backoff up to 5 attempts, or marks it `failed`.
   - It re-checks consent at send time.
   - A row stuck in `sending` is never re-sent automatically (at-most-once).

### Decisions made in Milestone 1

- **Toolchain:**
  - TypeScript **6.0**, not 7. typescript-eslint supports up to 6.0.
  - postgres-js **3.4.9**, not 4.x, which Drizzle doesn't support yet.
  - Packages export TS source directly (`tsx`/Vitest); there is no build step yet.
- **Database roles:**
  - `along_owner` owns the schema and runs migrations. Locally it is a superuser.
  - `along_app` is the runtime role (no superuser, no BYPASSRLS, not an owner).
  - RLS is `ENABLE` + `FORCE` on every tenant table, with the policy `tenant_id = app_current_tenant()`.
  - With no tenant set, no rows are visible.
  - `audit_log` is append-only for `along_app`, and `along_app` cannot insert or delete tenants.
- **Three cross-tenant lookups only,** as `SECURITY DEFINER` functions that return ids only: `resolve_channel_line`, `tenants_with_due_outbound`, and (Milestone T) `tenants_with_open_tickets`. Caveat for Supabase: they must be owned by a role that bypasses RLS (`FORCE` applies to non-superuser owners).
- **Seed and test setup** use the owner connection (`createAdminDb`). App code only gets `createDatabase()`, whose only path to tenant data is `withTenant`.
- **Composite `(tenant_id, id)` foreign keys,** so a row can't reference another tenant's row even if the code has a bug.
- **Request types** are `time_off | coverage | swap | late | escalation`. A call-out is a `coverage` request. Escalations are requests (agreed).
- **State machine** (`state-machine.ts`):
  - `draft → pending_peer | pending_manager | cancelled`
  - `draft → applied` only for `late`
  - `pending_peer → pending_manager | cancelled | expired`
  - `pending_manager → approved | rejected | cancelled | expired`
  - `approved → applied | cancelled`
  - Requests are created in `draft` and moved through `transitionRequest`, so both steps are audited.
  - Nothing reaches `applied` except `late` yet. Applying schedule changes comes with the workflows.
- **Permissions:**
  - Employees may only create, submit or cancel their own requests and answer their own prompts. Approve and reject are owner/manager only.
  - A `system` actor is used for deterministic follow-ups, e.g. a coworker accepting an offer advances someone else's request. It is recorded in the audit log with a reason.
- **What gets audited:** every domain state change (requests, approvals, prompts including expiry and cancellation, consent, unknown sender). Outbound delivery status is not audited; `outbound_messages` is its own log.
- **Guard:**
  - Consent beats everything. Opted-out users can receive only the STOP confirmation and HELP. Pending users can receive only opt-in, confirmations and HELP. Unknown numbers can receive only the staff-only reply.
  - Quiet hours (default 21:00–08:00 tenant-local) defer only normal-urgency messages that aren't direct replies to the recipient's own text.
  - Urgent: late alerts, call-out approvals, coverage approvals.
  - Rate limits are not built yet.
- **A bare "yes"/number with nothing pending** gets "nothing is waiting on you" rather than going to the router. This avoids escalating noise.
- **Owner/manager free text** gets "can't handle that yet" (the M2 agent will handle it). Owners are never escalated to themselves. Tickets are the exception: anyone can log one.
- **Approvals, alerts and escalations go to `turn.approvers()`**: the tenant's managers if it has any, otherwise its owners (Milestone T; with no manager this is the original owner-only behaviour). Ticket escalation and reassign approval go to the owner.
- **Processing is serial and in-process** (`InboundQueue`), which prevents races on one user's prompts. Inngest with a per-user concurrency key replaces it later.
- **Seed data:**
  - Brightside Tutoring (placeholder), America/Los_Angeles, line `+13105550100`, open 09:00–20:00 Mon–Sat, locations Room 1–3 and Front desk.
  - Dana (**manager**) `…0101`, Maria `…0102`, Sam `…0103`, Jordan `…0104`, Alex `…0105` (minor, consent pending), Morgan (**owner**) `…0106`. Tutors carry subjects as qualifications.
  - Two 3–7 PM tutor shifts each weekday and 10–2 on Saturday, for 7 days from the seed time.
  - An open coverage offer to Maria for Jordan's first shift that is at least a day out, on a day Maria isn't working.
  - Ticket routing: supplies and student_family → Dana; equipment and facilities → Morgan. Default reminder policies. The ticket counter starts so the first new ticket is #14.
  - A second tenant, Lakeside Learning (America/New_York, line `+16175550100`, Olu owner, Kim tutor), for cross-tenant checks.

### Known gaps and next steps (Milestone 2+)

- Ticket gaps: the LLM extractor/router; embeddings for duplicates; photos; a ticket reopen command; editing reminder policies and routing by text; per-person ping caps; outbound rate limits.
- Inngest runs only ticket timers and the digest cron. `InboundQueue` and the 5 s dispatch ticker are unchanged.

- LLM router and agent behind `IntentRouter`. Route before opening the DB transaction so a connection isn't held during model latency.
- Coverage search and offers to coworkers, and applying approved changes to `shift_assignments`.
- Inngest for durable waits and timeouts, replacing `InboundQueue` and the dispatch ticker.
- Real adapters (Photon, then Twilio) implementing `ChannelAdapter`.
- Outbound rate limits per line (Photon new-conversation caps).
- Recovery for rows stuck in `sending`.
- Asking "which shift?" when a date has several shifts.

---

## 0T. Milestone T: persistent tickets (built)

Staff or the owner text a task or problem. Along turns it into a ticket, routes it, confirms to the reporter, and keeps reminding at a pace set by priority until it's done. Then it tells the reporter. The manager only sends short replies. The plan and Step-0 self-check are in `docs/plan-tickets.md`.

### Data model (`packages/db/src/schema.ts`, RLS in `0003_tickets_rls.sql`)

- `tickets`:
  - `number` is sequential per tenant (`tenants.next_ticket_number`, under a row lock) and shown as `#14`.
  - Content and routing: `title`, `details`, `location`, `category` (supplies / equipment / facilities / student_family / admin / other), `priority` (urgent / high / normal / low), `status`, `created_by`, `assignee_id`, `source_message_id`, `due_at`.
  - Lifecycle: `snoozed_until`, `reminder_count`, `last_reminded_at`, `resolved_by`, `resolution_note`, `merged_into_ticket_id`.
  - Scheduling state: `version` (compare-and-set, bumped on every write), `timer_at` (next wakeup), `reminder_anchor_at` / `reminder_step`, `escalated_at`, `due_reminded_at`, `held_for_digest_at`, `last_digest_mention_at`, `snooze_resume_status`.
- `ticket_events`: per-ticket timeline. Append-only for `along_app`. It is in addition to `audit_log`, not a replacement.
- `ticket_reminder_policies`: one row per tenant per priority.
- `ticket_routing_rules`: category → assignee.
- `pending_prompts.ticket_id`, and new prompt kinds `ticket_followup` (one open per ticket per participant), `ticket_note`, `ticket_reassign_approval`.
- `tenants` gains `opens_at`, `closes_at`, `business_days`, `locations`, `ticket_ping_cap` (default 6).
- `autonomy_rules.action_type` is now `autonomy_action` (request types + `ticket_reassign`).

Status machine (`core/src/tickets/state-machine.ts`):

- `open → acknowledged → in_progress → done`, plus `snoozed`, `blocked`, `cancelled`, `merged`.
- Working states can move between each other. Reassigning resets the ticket to `open`.
- A snooze resumes the previous working status.
- `done`, `cancelled` and `merged` are terminal.
- Every write goes through `saveTicket` (`tickets/actions.ts`), which re-plans the timer and writes `audit_log` plus a `ticket_events` row in the same transaction.

### Workflows

- **Capture:**
  - Router intent `ticket` (out of, low on, broken, not working, need, can someone, remind me to, safety words). It runs after the shift patterns, and shift talk never becomes a ticket.
  - `TicketExtractor` (rule-based stub, model-agnostic, output zod-validated) produces the fields.
  - Priority stub: safety, an unsupervised student, or a blocker within 30 min of a session → urgent; out of / almost out / session in N min → high; "no rush" → low; otherwise normal. Confidence below 0.5 → normal.
  - "remind me to …" makes a self-ticket for the sender.
  - Assignee: routing rule, else an on-shift manager, else the owner.
  - The reporter gets "Got it, logged #14: … I'll make sure Dana sees it."
- **Duplicates:** `DuplicateDetector` (keyword overlap stub) checks open tickets in the same category from the last 48 h. A match adds a `linked_report` event and replies "Already on the list as #14, I added your note." Linked reporters are told when the ticket closes.
- **Replies** (M1 fast path; ticket commands are an `Answer` kind):
  - done / finished / got it (optional note; equipment and facilities ask for a one-line note)
  - on it / ok → acknowledged (only when no yes/no prompt is open)
  - working on it, blocked
  - snooze 2h / tomorrow / monday (chrono-node, tenant tz; a bare day means opening time)
  - give it to `<name>`: the owner approves unless the owner sent it or an autonomy rule allows it
  - not needed / never mind → cancelled
  - make it `<priority>`
  - merge #15 into #14
  - `#14 <command>` works anytime.
  - An ambiguous reply gives numbered disambiguation keyed by ticket number.
  - **A bare "cancel" stays a carrier STOP keyword.**
  - Permissions (`tickets/permissions.ts`): owner/manager anything. An employee may work tickets assigned to them and close (done/cancel) tickets they reported. Reassign, priority and merge are owner/manager only.
- **Reminders:**
  - Each ticket has one durable timer (`timer_at` + `version`). Writes return `TicketWakeup`s, which `processInbound` hands to `TicketScheduler` after commit.
  - `fireTicketTimer` locks the row, ignores stale versions, runs the due steps, and plans the next.
  - Timer messages use the M1 outbound path with keys `ticket:<id>:<slot>:<version>:<recipient>`.
- **Digests:** `runDigests` sends each owner/manager with open tickets one list on business days within 3 h of opening. Key `ticket-digest:<user>:<date>`. Sorted by priority then age, max 8 lines plus "+N more". Snoozed tickets are left out. Tickets held back by the ping cap are listed first.
- **Ping cap:** 6 non-urgent notices/reminders per person per tenant-local day. Overflow is marked `held_for_digest`. Escalations and urgent tickets are exempt.
- **Quiet hours:**
  - Every message passes the M1 guard. Urgent tickets use `urgency: 'urgent'` only if the policy sets `break_quiet_hours` (default no).
  - A recurring timer that comes due inside quiet hours pauses: time spent in quiet hours doesn't count, so re-pings resume after 08:00 at their usual spacing.
- **Escalation:** goes to the owner(s) at most once per reminder cycle and never within 24 h of the last one. An owner's own ticket never escalates. Acknowledging cancels a pending escalation.
- **Inngest** (apps/server only; core has no SDK dependency):
  - `ticket-timer` (`along/ticket.timer` event → `sleepUntil` → fire → send the next event; event id `ticket-timer:<ticket>:<version>`; a newer version cancels a sleeping run; it re-sleeps if woken early).
  - `ticket-sweep` cron every 5 min: the backstop for lost wakeups, plus digests.
  - Tests and the sim use `pollingScheduler` + `runTicketSweep` / `advanceClock`, which step a `ManualClock` through every due time.

### Default reminder policies (`DEFAULT_REMINDER_POLICIES`, seeded per tenant)

| Priority | On create  | Then                                                    | Escalation                 | Quiet hours                                        |
| -------- | ---------- | ------------------------------------------------------- | -------------------------- | -------------------------------------------------- |
| urgent   | notify now | re-ping at 15 and 45 min                                | owner at 60 min, once      | respected unless `break_quiet_hours` (default off) |
| high     | notify now | every 2 business hours                                  | owner after 1 business day | respected                                          |
| normal   | notify now | morning digest; one reminder at opening on the due date | none                       | respected                                          |
| low      | no ping    | morning digest only; after 7 days, weekly               | none                       | respected                                          |

### Running the tickets-tutoring scenario

`pnpm db:up && pnpm db:migrate && pnpm sim:tickets` (it reseeds the dev DB as of Mon Nov 23, 3:20 PM). The scenario:

1. Maria reports the worksheets (#14, high, to Dana).
2. A duplicate webhook is ignored.
3. Sam's similar report is linked.
4. Two business hours later Dana gets a reminder.
5. Dana snoozes for 1 h. Nothing arrives until the snooze ends, then the ticket comes back.
6. Dana sends "#14 done", and Maria and Sam are told.

In the REPL: `:tickets`, `advance 2h` (or `:advance`), `:reset 2026-11-23 15:20`.

### Decisions made in Milestone T

- Two M1 assertions changed: "we're almost out of markers/cups" was the unknown-intent example and is now a ticket by spec. No other M1 test changed.
- "I need Friday off" is now time off (it used to fall through to unknown).
- Ticket prompts and yes/no prompts never compete for the same answer, so open tickets never make a "yes" to an approval ambiguous.
- Reaching closing time counts as inside business hours (a 2-business-hour reminder can land at 20:00).

---

## 1. What we are building

An AI operations assistant that small business owners and their hourly employees text like a coworker. It handles scheduling chores: collecting availability, sending out schedules, time-off requests, shift coverage, late notices and reminders. It takes action through deterministic backend workflows. It is not a general chatbot.

Core promise to the owner: "Stop managing the schedule in your head and your texts. Text this number instead."

## 2. Users and their reality

- **Owners/managers:** non-technical. They schedule by hand today (paper, notes, group texts). They do NOT use Homebase, 7shifts or similar tools. They do not want to learn new software. They want to spend time on sales, not admin.
- **Employees:** hourly staff, mixed iPhone and Android, some may be minors (tutoring centers, camps).
- **Payroll:** often paid in cash. No payroll integration. A weekly hours summary is enough.
- Because owners schedule by hand, there is no existing data to import. **Onboarding must happen by text**, including photos of paper schedules or contact lists.

## 3. Locked product decisions

| Topic                | Decision                                                                                                                                                            |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Replace vs integrate | Replace manual scheduling. No integration with scheduling software.                                                                                                 |
| Channel              | Photon (Spectrum) for iMessage, with SMS/RCS fallback. WhatsApp via Photon as a later option. Build behind a channel adapter interface so Twilio can be swapped in. |
| Phone numbers        | Dedicated number per business.                                                                                                                                      |
| Conversations        | 1:1 only. No group chats in MVP.                                                                                                                                    |
| Manager interface    | Text-first, with no app and no login. Exception: a read-only schedule page opened by a signed link (see section 6).                                                 |
| Autonomy             | Suggest-only for each business's first 30 days. After that, the owner unlocks auto-approval rule by rule (see section 9).                                           |
| Payroll              | Out of scope. Send a weekly scheduled-hours summary to the owner instead.                                                                                           |
| Model hosting        | No hard requirement. Use the easiest option: hosted open-weights models through OpenRouter (or one OpenAI-compatible provider). No self-hosting.                    |
| Team                 | 3 people. Pilot as soon as possible.                                                                                                                                |
| Cost                 | Keep it cheap. Free or low tiers everywhere in the MVP.                                                                                                             |

## 4. Scope

### Phase 1 (pilot)

1. **Text onboarding:** owner sets up the business, roster, roles, staffing needs and basic rules by text. Accepts photos of paper schedules or contact lists (vision model extracts, owner confirms).
2. **Employee opt-in:** every employee gets a consent message and must reply before automated messages start.
3. **Availability collection:** recurring and one-off, by text, with scheduled nudges for missing replies.
4. **Schedule distribution:** the owner makes the schedule (text, photo or by confirming a proposed draft from availability). The system stores it as structured shifts and sends each employee their shifts.
5. **Time-off requests:** check rules and staffing, then approve (if a rule allows it) or forward to the owner.
6. **Call-outs and shift coverage:** find eligible coworkers, ask them, track replies, get owner approval if required, update the schedule, notify everyone affected.
7. **Late notices:** record and alert the owner.
8. **Shift reminders.**
9. **Weekly scheduled-hours summary** to the owner, adjusted for swaps and call-outs.

### Phase 2

- Auto-generated draft schedules from a constraint solver (OR-Tools CP-SAT in a small Python service). Deferred because it needs clean availability and staffing data, which Phase 1 collects.
- Company knowledge base (policies, procedures) with RAG.

### Current scope, pulled forward: issue tracking (Milestone T, built)

- Persistent tickets for tasks and problems ("we're out of printed algebra 2 worksheets for the 4pm group"), routed, reminded by priority until done. See section 0T.

### Later

- Onboarding Q&A, broader task tracking, group chats, WhatsApp, customer-facing support.

## 5. Architecture: message pipeline

```
Inbound webhook (Photon / Twilio / test adapter)
 -> Gateway: verify signature, dedupe on provider message ID, store raw message
 -> Identity: phone -> (tenant, user, role). No LLM. Unknown number -> verification/onboarding flow
 -> Fast path (no LLM): YES / NO / STOP / HELP, numbered replies to a pending prompt, tapbacks
 -> Router (small model): intent, entities, urgency, "is this a reply to something pending?"
 -> Agent (large model): only for multi-step or ambiguous turns; calls typed tools
 -> Workflow engine: deterministic actions and durable waits
 -> Guard: permission check, confirmation required?, quiet hours, rate limits
 -> Outbound composer -> channel adapter
```

Rules:

- **The LLM proposes. Deterministic code decides and executes.** No tool may change state without passing validation and permission checks in code.
- **Every inbound message is processed at most once.** Use idempotency keys. Webhooks will retry.
- **Every state change writes an audit log row.**

## 6. Manager experience

- All daily use is by text.
- A weekly schedule for 15+ people does not fit in a text. Send each employee only their own shifts. Send the owner a short summary plus a **signed, expiring, read-only link** to a simple schedule page (no login, mobile-first).
- Edits happen by text ("move Sam to Thursday"), never on the page in Phase 1.
- OPEN: whether owners also want a minimal editable web view later.

## 7. Memory model (four separate kinds)

1. **System of record (Postgres):** shifts, availability, requests, approvals, rules. This is the truth. The model reads it through tools. The model never "remembers" schedule facts.
2. **Working memory:** per-conversation state and **pending prompts** (for example: "waiting on Maria: can you cover Fri 3-8?"). This is how a bare "yes" maps to the right request.
   - One open pending prompt for that user: resolve it.
   - Several open: ask which one, with numbered options.
   - Use iMessage threaded-reply IDs when present, but correctness must NOT depend on them, because SMS has no threads.
3. **Knowledge (Phase 2):** each business's documents, chunked and embedded in pgvector, always filtered by tenant.
4. **Profile memory:** soft facts ("prefers mornings") extracted in the background by a small model. Anything that acts like a policy goes into structured rules, not here.

## 8. Model tiers

All model choices live in config so we can swap them by changing a string.

| Tier | Job                                                                 | Model                                                  |
| ---- | ------------------------------------------------------------------- | ------------------------------------------------------ |
| 0    | Confirmations, STOP/HELP, numbered replies, first-pass date parsing | No LLM (regex, chrono-node)                            |
| 1    | Intent classification, entity extraction, profile-memory extraction | Cheapest small model that passes router evals          |
| 2    | Multi-step requests, manager instructions, ambiguity                | Kimi K2.6, non-thinking mode, via OpenRouter           |
| 2v   | Photos of paper schedules and contact lists                         | A vision-capable model (Kimi K2.6 if quality holds up) |
| 3    | Rare hard cases                                                     | K2.6 thinking mode, or escalate to the owner           |
| emb  | Knowledge search (Phase 2)                                          | Hosted embedding model                                 |

Config keys: `MODEL_ROUTER`, `MODEL_AGENT`, `MODEL_AGENT_HARD`, `MODEL_VISION`, `MODEL_EMBED`.

Latency target: first reply within a few seconds. Avoid thinking mode on normal turns.

## 9. Autonomy and the trust ramp

- Every action type has an autonomy level per business: `suggest` (owner must approve), `act_and_notify`, or `auto` (silent, logged).
- Days 1-30 for each business: everything is `suggest`.
- After that, when the owner has approved the same kind of request several times, the assistant **proposes** a rule by text, such as: "You've approved the last 5 time-off requests with 2+ weeks notice. Want me to approve those on my own from now on?" The owner must say yes. **Never promote autonomy silently.**
- Rules are structured and editable by text ("stop auto-approving weekend swaps").
- Consequential or irreversible actions always need explicit confirmation, whatever the autonomy level.
- **Exempt from the 30-day suggest-only period (Milestone T):** creating tickets, confirming to requesters, reminders, digests, and escalations to the owner (`AUTONOMY_EXEMPT_ACTIONS`). They only record and remind. **Not exempt:** reassigning a ticket to another person (`ticket_reassign`) and anything that changes a shift or session. A manager's reassign needs the owner's YES, unless an owner-approved `autonomy_rules` row above `suggest` exists _and_ the business is past `trust_ramp_start + 30 days` (`autonomyAllows`). An owner's own instruction counts as the owner's confirmation.
- When unsure or lacking authority, escalate to the owner.

## 10. Data model sketch

- `tenants` (name, timezone, quiet hours, created_at, trust_ramp_start)
- `users` (tenant_id, name, phone, role: owner/manager/employee, is_minor, qualifications, consent status)
- `channel_lines` (tenant_id, provider, number/handle)
- `conversations`, `messages` (raw payload, provider message ID unique, direction, thread/reply ID)
- `pending_prompts` (user_id, kind, ref to request, options, expires_at, status)
- `availability_rules` (recurring) and `availability_exceptions` (one-off)
- `staffing_requirements` (day/time window, headcount, required qualification)
- `shifts`, `shift_assignments`
- `requests` (type: time_off / coverage / swap / late; state machine below)
- `approvals`
- `autonomy_rules` (tenant_id, action type, conditions, level, approved_by, approved_at)
- `profile_facts`
- `audit_log` (actor, action, before, after, timestamp)
- `outbound_messages` (queue, status, idempotency key)
- Phase 2: `knowledge_docs`, `knowledge_chunks`

Every table carries `tenant_id`. Enforce Postgres row-level security by tenant.

Request states: `draft -> pending_peer -> pending_manager -> approved | rejected -> applied`, plus `cancelled` and `expired`. Every transition is a function in code with an audit row.

Store all times in UTC. Convert with the tenant's timezone at the edges.

## 11. Key workflows

**Coverage:** "I can't work Friday 3-8, can someone cover?"

1. Identify the user and the matching shift. If ambiguous, ask.
2. Find eligible coworkers: available, qualified, not over hour limits, not a minor-hours violation.
3. Ask them one by one or in small batches (configurable). Create a pending prompt for each.
4. Wait durably for replies with a timeout. On timeout, escalate to the owner.
5. First "yes" claims it. Owner approves if the rule requires it.
6. Apply the change, notify the original employee, the coverer and the owner. Close the other pending prompts politely.

**Time off:** "Can I take next Tuesday off?" Resolve the date, find affected shifts, check rules and staffing, then approve or forward to the owner. Record the result and tell the employee.

**Late:** "Running 15 late." Record it, alert the owner, no approval needed.

**Availability:** weekly or per-period nudges, parse free text into structured rules, read back a summary for the employee to confirm.

**Onboarding (owner):** business name, timezone, roster (typed or photo), roles, minors, staffing needs, a few starter rules. Read everything back for confirmation. Then send employee opt-in messages.

## 12. Non-negotiable engineering requirements

- Multi-tenant isolation (RLS plus tenant checks in every query and tool).
- Role-based permissions: employees can act only on their own requests. Owners/managers can act on anything in their tenant.
- Idempotent inbound and outbound handling. Duplicate webhooks must not double-send or double-apply.
- Durable, resumable workflows for anything that waits on a human.
- Full audit log.
- Explicit confirmation for consequential actions.
- Escalation path whenever the model is unsure.
- Privacy: minimal employee data, no training on customer data, tenant-scoped retrieval only.

## 13. Compliance

- Consent opt-in from every employee before automated messages. Honor STOP and HELP on every channel.
- US SMS needs 10DLC registration. OPEN: confirm whether Photon's SMS fallback covers this.
- iMessage has no official Apple API. Photon is gray-market infrastructure. Keep the channel adapter swappable and keep SMS working at all times.
- Labor rules: the system **warns** the owner about likely problems (California daily overtime, meal breaks, minor work-hour limits) but the owner decides. We do not give legal advice.
- Quiet hours per tenant for non-urgent messages.

## 14. Stack

- **Language:** TypeScript everywhere in Phase 1 (pnpm monorepo). A Python solver service arrives in Phase 2.
- **Server:** Node + Hono.
- **Channels:** Photon `spectrum-ts` (iMessage, SMS/RCS fallback, WhatsApp later). Use Spectrum's terminal provider plus our own fake adapter for local dev and tests.
- **LLM:** Vercel AI SDK with an OpenAI-compatible provider (OpenRouter). Thin custom harness. No LangChain. Tool schemas in zod.
- **Durable workflows and cron:** Inngest (wait-for-event plus timeouts for human replies; scheduled reminders). In use since Milestone T for ticket timers and the digest cron (`inngest@4.26.2`, CLI `1.50.0`).
- **Database:** Postgres on Supabase, Drizzle ORM, RLS, pgvector (Phase 2).
- **Date parsing:** chrono-node first, LLM fallback.
- **Schedule link page:** server-rendered by Hono, mobile-first, signed expiring URLs.
- **Observability and evals:** Langfuse.
- **Tests:** Vitest. Simulated multi-employee conversation tests run against the fake adapter.
- **Hosting:** Fly.io or Railway.

## 15. Cost targets

- Use free or low tiers (Supabase, Inngest, Langfuse, Fly/Railway) for the pilot.
- LLM spend should stay small per business per month. Use Tier 0 and Tier 1 for most messages and Tier 2 only when needed. Log tokens per tenant from day one.
- OPEN: Photon dedicated-line pricing and new-conversation limits per line (the free tier caps new-conversation starts per shared line per day, which outbound blasts will hit).

## 16. Suggested build order

1. Monorepo skeleton, env config, Postgres schema with RLS, migrations.
2. Channel adapter interface, fake adapter, terminal adapter.
3. Gateway with idempotency, raw message storage.
4. Identity resolution and the unknown-number flow.
5. Pending prompts and the fast path.
6. Router and agent tool loop with typed tools (read schedule, create request, find coverers, propose change).
7. Inngest workflows: coverage, time off, late, availability nudges, reminders.
8. Autonomy rules and the trust ramp.
9. Owner onboarding by text, including the photo-of-schedule flow.
10. Schedule link page and weekly hours summary.
11. Eval suite of simulated conversations (happy paths, ambiguity, duplicates, wrong person replying, timeouts).
12. Live Photon adapter, dedicated numbers, consent flow, pilot.

## 17. Open questions

- ~~First vertical~~: decided, a tutoring company (see the top of this file).
- Design-partner notes from owner conversations (to be added here).
- Photon: dedicated-line pricing, outbound limits, 10DLC handling on SMS fallback.
- Whether owners need any editable web view later.
- Coverage strategy: ask one at a time vs a small batch at once.
- How long to keep message history.

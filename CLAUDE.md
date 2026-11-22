# Along

# Project Context: AI Ops Assistant for Small Businesses (iMessage / SMS / WhatsApp)

Status: planning only. No code exists yet. Everything below is the agreed design and the decisions made so far. Items marked OPEN are not decided; ask before building anything that depends on them.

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

### Later

- Issue tracking ("we're almost out of cups"), onboarding Q&A, task tracking, group chats, WhatsApp, customer-facing support.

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
- **Durable workflows and cron:** Inngest (wait-for-event plus timeouts for human replies; scheduled reminders).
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

- First vertical and pilot business type (tutoring center, restaurant, retail?).
- Design-partner notes from owner conversations (to be added here).
- Photon: dedicated-line pricing, outbound limits, 10DLC handling on SMS fallback.
- Whether owners need any editable web view later.
- Coverage strategy: ask one at a time vs a small batch at once.
- How long to keep message history.

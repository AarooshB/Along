# Milestone T: persistent tickets (plan)

Staff or the owner text a task or problem. Along turns it into a ticket, routes it to the right
person, keeps it alive with reminders scaled to its priority until it's done, and tells the
requester. The manager only sends short replies. Every piece below names the M1 module it
builds on (see `docs/m1-reuse-map.md`).

## 1. Schema changes

New migration `0002_tickets.sql` (drizzle-generated from `schema.ts`) plus a hand-written
`0003_tickets_rls.sql` (same pattern as `0001_rls.sql`).

### New enums (arrays defined in `packages/core/src/tickets/domain.ts`, like M1)

- `ticket_status`: `open, acknowledged, in_progress, snoozed, blocked, done, cancelled, merged`
- `ticket_priority`: `urgent, high, normal, low`
- `ticket_category`: `supplies, equipment, facilities, student_family, admin, other`
- `ticket_event_type`: `created, notified, linked_report, reminded, held_for_digest, snoozed, woke, status_changed, reassign_requested, reassigned, escalated, priority_changed, note_added, closed`
- `autonomy_action`: the M1 request types plus `ticket_reassign`. `autonomy_rules.action_type`
  moves from `request_type` to this enum (`USING action_type::text::autonomy_action`).

### Extended M1 enums

- `prompt_kind` + `ticket_followup` (yes, the M1 table: one open prompt per ticket per
  participant), `ticket_note` (free-text one-line note after done), `ticket_reassign_approval`
  (owner yes/no).
- `outbound_purpose` + `ticket_notice`, `ticket_reminder`, `ticket_escalation`,
  `ticket_digest`, `ticket_update`.

### Changed M1 tables

- `tenants` + `opens_at time default 09:00`, `closes_at time default 18:00`,
  `business_days smallint[] default {1,2,3,4,5}` (ISO weekday), `locations text[]`,
  `ticket_ping_cap int default 6`, `next_ticket_number int default 0`.
- `pending_prompts` + `ticket_id uuid null`, composite FK to `tickets`, index on open prompts by
  ticket (so closing a ticket can close its prompts).

### New tables (all with `tenant_id`, `unique(tenant_id, id)`, composite FKs, forced RLS)

- `tickets`: `tenant_id, number (unique per tenant), title, details, location, category,
priority, status, created_by, assignee_id, source_message_id, due_at, snoozed_until,
reminder_count, last_reminded_at, resolved_by, resolution_note, merged_into_ticket_id,
created_at, updated_at`, plus scheduling state: `version` (compare-and-set, bumped on every
  write), `timer_at` (next durable wakeup, null when nothing is scheduled),
  `reminder_anchor_at`, `reminder_step`, `escalated_at`, `due_reminded_at`,
  `held_for_digest_at`, `last_digest_mention_at`, `snooze_resume_status`.
- `ticket_events`: `id bigserial, tenant_id, ticket_id, type, actor_type, actor_id, data jsonb,
created_at`. Append-only for `along_app` (UPDATE/DELETE revoked, like `audit_log`).
- `ticket_reminder_policies`: `tenant_id, priority (unique per tenant), notify_on_create,
reping_minutes int[], repeat_business_minutes, escalate_after_minutes,
escalate_after_business_minutes, due_date_reminder, digest_weekly_after_days,
counts_toward_cap, break_quiet_hours`.
- `ticket_routing_rules`: `tenant_id, category (unique per tenant), assignee_id`.

### RLS (`0003_tickets_rls.sql`)

The M1 policy loop for the four new tables, grants, `REVOKE UPDATE, DELETE ON ticket_events`,
and one more ids-only `SECURITY DEFINER` lookup, `tenants_with_open_tickets()`, so the
reminder sweep and the digest cron can find which tenants to enter (same shape as
`tenants_with_due_outbound`). `TENANT_TABLES` gets the new tables, so the existing catalog test
covers them.

## 2. Interfaces (all in `packages/core`, no DB or HTTP deps)

```ts
// router.ts (M1): INTENTS gains 'ticket'. RuleBasedRouter gains ticket patterns.
interface IntentRouter { route(input): Promise<RouterResult> }          // unchanged

// tickets/extractor.ts: model-agnostic; output validated with ticketExtractionSchema.
interface TicketExtractor {
  extract(input: { text; senderRole; timezone; now; knownLocations }): Promise<TicketExtraction>
}
type TicketExtraction = { title; details; location; category; priority; dueAt?; selfAssign; confidence }
class RuleBasedTicketExtractor implements TicketExtractor

// tickets/duplicates.ts: embeddings later behind the same interface.
interface DuplicateDetector {
  findMatch(candidate: { title; details; category }, open: Ticket[]): Promise<{ ticketId; score } | null>
}
class KeywordOverlapDetector implements DuplicateDetector   // normalized keyword Jaccard ≥ 0.5

// tickets/scheduler.ts: durable wakeups, emitted after commit.
type TicketWakeup = { tenantId; ticketId; version; at }
interface TicketScheduler { schedule(wakeups: TicketWakeup[]): Promise<void> }
const pollingScheduler: TicketScheduler   // no-op; the sweep finds due timers (tests, sim)
// apps/server: InngestTicketScheduler sends `along/ticket.timer` events.

// ports.ts (M1): TenantStore gains `tickets: TicketStore`; Database gains tenantsWithOpenTickets().
// Clock (M1) is already the only time source; every new function takes `now` or a Clock.
```

`PipelineDeps` gains `ticketExtractor`, `duplicateDetector`, `ticketScheduler`.

## 3. Domain logic (pure, unit-tested)

- `tickets/state-machine.ts`: `open → acknowledged | in_progress | snoozed | blocked | done |
cancelled | merged`; `acknowledged`/`in_progress`/`blocked` → each other, `open` (reassign
  resets to open), `snoozed`, and the terminal states; `snoozed → open | acknowledged |
in_progress` (wake) or terminal. `done`, `cancelled`, `merged` are terminal.
- `tickets/permissions.ts`: system, owner and managers can do anything. An employee who is the
  assignee may ack/start/block/snooze/done/note; an employee who is the requester may
  done/cancel/note. Nobody else. Reassign, priority change and merge are owner/manager only.
- `tickets/commands.ts` `parseTicketCommand(text)`: done (with optional note) / on it /
  working on it / blocked / snooze `<2h|tomorrow|monday|until 3pm>` / give it to `<name>` /
  not needed / never mind / make it `<priority>` / merge, with an optional `#N` reference.
  Bare `cancel` stays a carrier STOP keyword (M1 `parseConsentKeyword` runs first and must keep
  doing so); ticket cancel is "not needed", "never mind", "cancel it" or "#14 cancel".
- `tickets/policy.ts` `planNextTimer(ticket, policy, tenant, now)`: earliest of re-ping
  (`anchor + reping_minutes[step]`), repeat (`addBusinessMinutes(last ping, repeat)`),
  escalation (open tickets only, assignee isn't an owner, not yet escalated since the anchor,
  and never within 24 h of the last one), due-date reminder (opening time on the due date),
  snooze end. Terminal and blocked tickets have no timer.
- `time.ts` (M1) gains `addBusinessMinutes`, `nextOpening`, `localTimeOn`.
- `DEFAULT_REMINDER_POLICIES` (seed and fallback):

| priority | on create | re-pings   | repeat       | escalate                        | due date                                | digest                        | cap    | quiet hours                          |
| -------- | --------- | ---------- | ------------ | ------------------------------- | --------------------------------------- | ----------------------------- | ------ | ------------------------------------ |
| urgent   | notify    | 15, 45 min | –            | 60 min (after the last re-ping) | –                                       | yes                           | exempt | respected unless `break_quiet_hours` |
| high     | notify    | –          | 2 business h | 1 business day                  | –                                       | yes                           | counts | respected                            |
| normal   | notify    | –          | –            | –                               | one reminder at opening on the due date | daily                         | counts | respected                            |
| low      | –         | –          | –            | –                               | –                                       | daily for 7 days, then weekly | –      | respected                            |

Acknowledging ("on it") cancels escalation but not the reminder cadence. Quiet hours: a timer
that comes due inside quiet hours for a ticket whose policy can't break them shifts its schedule
anchor to the end of quiet hours ("the clock pauses"), so re-pings don't pile up at 8 AM. Every
message still goes through the M1 guard, which defers anything non-urgent.

## 4. Workflows

### Capture (reuses M1 router, `Turn`, `enqueueOutbound`, audit)

1. `RuleBasedRouter` returns `intent: 'ticket'` for: out of, low on, almost out, running low,
   broken, not working, need, can someone/could someone, remind me to, leaking, etc. It runs
   after the M1 patterns, so "can someone cover Friday" stays a call-out and "I need Friday off"
   stays time off.
2. `handleIntent` sends `ticket` to `handleTicketCapture` before the M1 manager check, so
   owners and managers can create tickets too.
3. `TicketExtractor` produces fields. Below 0.5 confidence the priority is `normal`.
   Priority stub: safety/injury/unsupervised student, or a blocker for a session within 30
   minutes → urgent; out of / almost out / session in X minutes → high; "no rush" → low;
   else normal.
4. Duplicate check: `DuplicateDetector` over open tickets in the same category from the last
   48 hours. A match adds a `linked_report` event plus a requester prompt, and replies "Already
   on the list as #14, I added your note."
5. Otherwise `createTicket`: number from `tenants.next_ticket_number` (row lock), assignee =
   self for "remind me to", else the routing rule for the category, else an on-shift manager,
   else the owner. Writes `audit_log` `ticket.created` + `ticket_events.created`, opens a
   `ticket_followup` prompt for the assignee and one for the requester, notifies the assignee
   (unless it's the requester, or the policy says digest only, or the cap is hit), confirms to
   the requester, and plans the timer.

### Manager replies (reuses M1 `runFastPath`, prompts, disambiguation)

- `processKnownSender` order becomes: consent → opt-in gate → **explicit `#N <command>`**
  (works with no prompt; permission-checked) → fast path (`parseFastReply`, then
  `parseTicketCommand`) → router.
- `answerSchema` gains `{ kind: 'ticket', command }` and `{ kind: 'text', text }`, so ticket
  commands flow through the same `runFastPath`: reply-to id → the one open ticket prompt →
  else a `disambiguation` prompt. Ticket prompts accept only ticket answers, and yes/no prompts
  only yes/no, so a "yes" to an approval is never made ambiguous by open tickets. If only ticket
  prompts are open, "ok" counts as "on it".
- Ticket disambiguation options are keyed by ticket number ("Which one is done? #12 …, #14 …,
  #15 … Reply with the number, like 14"). `resolveDisambiguation` looks options up by key;
  M1's keys are "1", "2", …, so M1 behaviour is unchanged.
- done → `done`, requester (and linked reporters) told; for equipment/facilities, Along asks
  for an optional one-line note through a `ticket_note` prompt. on it/ok → `acknowledged`.
  snooze → `snoozed` until the chrono-node time in the tenant timezone (a bare day means opening
  time). give it to `<name>` → the owner gets a `ticket_reassign_approval` yes/no prompt unless
  the owner sent it or an autonomy rule for `ticket_reassign` allows it; the new assignee is
  notified. not needed/never mind → `cancelled`, requester (or assignee) told. make it
  `<priority>` → `priority_changed` and the timer is re-planned.

### Reminders and digests (Inngest + reusable core functions)

- Every ticket write recomputes `timer_at` and bumps `version`. The action returns a
  `TicketWakeup`. The turn collects wakeups, and `processInbound` hands them to
  `ticketScheduler.schedule()` after the transaction commits.
- `fireTicketTimer(deps, wakeup)`: one tenant transaction, `SELECT … FOR UPDATE`. It does
  nothing if the version is stale or the timer isn't due yet. Otherwise it applies the due step
  (reminder, escalation, due-date reminder, snooze end), writes an event and an audit row,
  enqueues through `enqueueOutbound` with key `ticket:<id>:<kind>:<version>:<recipient>`, then
  re-plans and returns the next wakeup.
- Ping cap: non-urgent `notified`/`reminded` events to that person today (tenant-local) are
  counted. At the cap the ticket is marked `held_for_digest`, nothing is sent, and the next
  digest lists held tickets first.
- `runDigests(deps)`: on business days at or after `opens_at`, each owner/manager with open
  assigned tickets gets one digest. Idempotency key `ticket-digest:<user>:<local date>`.
  Tickets are sorted by priority, then age, max 8 lines, plus "+N more". Snoozed tickets are
  left out. Low tickets older than 7 days appear weekly.
- `runTicketSweep(deps)`: for each tenant in `tenantsWithOpenTickets()`, fire due timers, then
  run digests. Used by tests and the sim on every clock move, and by an Inngest cron
  (`*/5 * * * *`) as the backstop for lost events.
- Inngest (apps/server only; core stays SDK-free): function `ticket-timer` on event
  `along/ticket.timer` → `step.sleepUntil(at)` → `step.run(fireTicketTimer)` → `step.sendEvent`
  for the next wakeup; superseded runs no-op on the version check. Function `ticket-sweep` is
  the cron. Served at `/api/inngest`; `pnpm inngest:dev` runs the local dev server.
- `advanceClock(deps, clock, ms)` (core, used by the harness and the sim) steps a
  `ManualClock` through every intermediate due time (timers, deferred outbound, openings), so
  "advance 2h" fires the 15- and 45-minute re-pings in order.

### Escalation

Goes to the owner(s) with a `ticket_followup` prompt (role `escalation`), at most once per
ticket per day and once per anchor cycle (no loops). It's skipped when the assignee is the
owner. Escalations are exempt from the ping cap.

## 5. Autonomy

`AUTONOMY_EXEMPT_ACTIONS = ticket_create, ticket_confirm, ticket_remind, ticket_digest,
ticket_escalate` run from day 1. `ticket_reassign` (and anything touching shifts or sessions)
is not exempt. It needs the owner's yes, or an `autonomy_rules` row with level ≠ `suggest`
that is only honoured once `trust_ramp_start + 30 days` has passed. This is recorded in
CLAUDE.md section 9.

## 6. Seed, simulator, M1 adjustments

- Seed: owner **Morgan** (new, `…0106`), manager **Dana** (`…0101`, was owner), tutors Maria /
  Sam / Jordan / Alex (minor, consent pending) with subjects as qualifications, locations
  Room 1–3 + Front desk, routing rules (supplies → Dana, equipment → Morgan, facilities →
  Morgan, student_family → Dana), default reminder policies, ticket counter at 13 (so the
  first new ticket is #14, matching the design-partner example). The seed also adds a second
  small tenant, **Lakeside Learning** (NY), for cross-tenant tests.
- M1 approvals, alerts and escalations go to `turn.approvers()`: managers if the tenant has
  any, else owners. This is the only way "Dana is the manager" and "all M1 tests pass" can
  both hold (M1 tests expect Dana to receive approvals). It matches the ticket fallback order
  (manager, then owner).
- Two M1 tests assert that "we're almost out of markers/cups" is `unknown`/escalated. The spec
  now makes those tickets, so those two assertions change to a different unknown phrase, and
  ticket assertions are added for the old phrase. No other M1 test changes.
- Sim: `:tickets`, `:advance` / `advance` runs the sweep through `advanceClock`, `:reset`
  seeds at the current sim clock. Scenario `apps/sim/scripts/tickets-tutoring.txt` and
  `pnpm sim:tickets`.

## 7. Test plan

Unit (core): extractor, command parser, duplicate detector, business-time math, timer planner,
ticket state machine, router ticket intent.

Integration (`test/tickets-*.test.ts`, real Postgres as `along_app`):

- A webhook delivered twice gives one ticket and one confirmation.
- A similar report within 48 hours links; a different category or one after 48 hours doesn't.
- Urgent re-pings at +15 and +45 minutes and escalates once at +60, never again that day.
- A low ticket gets no pings outside the digest over 10 days.
- Snooze suppresses reminders until the snooze time, then they resume.
- "#14 done" with no open prompt closes #14 and notifies the requester.
- An ambiguous "done" with 3 open tickets gives numbered disambiguation, and "15" closes #15.
- A tutor can't close or reassign someone else's ticket; the owner can.
- The ping cap holds at 6 and overflow tickets appear first in the next digest.
- Quiet hours defer non-urgent reminders (guard deferral and timer shift).
- Tenant B's digest never contains tenant A's tickets (RLS, both tenants seeded).
- Every ticket status change writes both `audit_log` and `ticket_events` (latest audit
  snapshot = current status).
- The M1 suite passes.

## 8. Out of scope (per the brief)

No LLM calls, Photon, web dashboard, photo attachments, or student/parent messaging. Inngest
replaces only the ticket timers and the digest cron. `InboundQueue` and the 5 s outbound
ticker stay as in M1.

## Self-check (Step 0)

| Check                                                                          | Result  | How                                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------------------ | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Reuses M1 pending prompts for manager replies (no new prompt table or matcher) | **Yes** | New `prompt_kind` values in `pending_prompts`. Ticket commands are a new `Answer` kind resolved by the same `runFastPath` (reply-to → single → `disambiguation`). The `#N` reference is a direct lookup by ticket number, not a prompt matcher.                                                    |
| Reuses M1 audit logging (ticket_events is extra)                               | **Yes** | Every ticket action calls `store.writeAudit` (`ticket.*` actions) and also writes a `ticket_events` row in the same transaction.                                                                                                                                                                   |
| Every message goes through the M1 outbound path with idempotency keys          | **Yes** | In-turn: `Turn.send` (inbound-id keys). Timers and digests: `enqueueOutbound` with `ticket:<id>:<kind>:<version>:<recipient>` / `ticket-digest:<user>:<date>`. Sent only by `dispatchDue`.                                                                                                         |
| M1 quiet hours and consent/STOP apply to every ticket message                  | **Yes** | All of them go through `evaluateOutbound` (consent first, quiet hours for normal urgency). Urgent tickets only use `urgency: 'urgent'` when the tenant policy allows breaking quiet hours. `dispatchDue` re-checks consent. STOP parsing stays first in the pipeline and bare "cancel" stays STOP. |
| Every new table has tenant_id and RLS matching M1                              | **Yes** | The four new tables have `tenant_id`, composite FKs, and ENABLE + FORCE + the `tenant_isolation` policy in `0003_tickets_rls.sql`. They are added to `TENANT_TABLES`, so the M1 catalog test enforces it.                                                                                          |
| Ticket capture goes through the M1 router interface (new intent)               | **Yes** | `INTENTS` += `ticket`, `RuleBasedRouter` patterns, `routerResultSchema` validation, `handleIntent` dispatch. No separate entry point.                                                                                                                                                              |
| No LLM calls, only interfaces with rule-based stubs                            | **Yes** | `IntentRouter`, `TicketExtractor`, `DuplicateDetector` each have a rule-based implementation only.                                                                                                                                                                                                 |

**Result: all seven checks pass, so I continued without waiting.** Two notes for review: (1) two
M1 assertions change because the spec reclassifies "almost out of …" from unknown to ticket;
(2) M1 approvals now go to managers before owners, because the seed makes Dana a manager.

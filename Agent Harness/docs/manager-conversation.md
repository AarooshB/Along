# Manager conversation

The manager texts one Photon number. The Interaction Interface (`MODE=manager`) relays each text to `POST /api/manager/messages`, served by `npm run start:manager` (or `npm run start:crunch` for the Crunch Tutor demo company). This page covers what happens to a text inside the Harness.

## Order of handling

`server/src/manager/routes.ts` tries code routes first. The first route that answers ends the turn, so the small model is never asked to do what code can do exactly.

| Order | Route | Example text | Source |
| --- | --- | --- | --- |
| 1 | Confirmation | `CONFIRM 1A2B3C4D`, `CANCEL 1A2B3C4D` | pending profile edit in `photon_manager_proposals` |
| 2 | Preference | “Remember that we prioritize weekend sessions” | long-term memory (`memory/`) |
| 3 | Task read | “What tasks do I have?”, “What tasks does Jamie have?” | `reads.ts` → `list_tickets` |
| 4 | Schedule read | “What’s the schedule?”, “Who’s working Saturday?”, “When am I working?” | `reads.ts` → `get_schedule` |
| 5 | Team schedule | “I got 3 employees A, B and C. A is off Tuesday … I can cover” | `teamSchedule.ts` → `generate_schedule` |
| 6 | Appointment | “Move Sarah’s appointment to 4 PM” | not supported; says so |
| 7 | Model loop | adding or changing tasks, roster schedules, policy questions | `agent.ts` with the guards in `actions.ts` |

Every route still runs tools through the registry, so role checks and company scoping apply.

## Write policy

| Change | Applied | Why |
| --- | --- | --- |
| Add or update a task | right away | It is the manager's own list and is easy to undo. |
| Staffing draft | right away | A draft is never published. The manager can redo it at any time. |
| Company profile edit | after `CONFIRM <code>` within 15 minutes | Profile facts feed every later answer. |

A change is applied when the manager asked for it in the current text or in one of their last three texts. Follow-ups such as “8:00”, “yes please” and “go ahead” therefore carry an earlier request. “Never mind” and hypothetical questions (“what if we …”) do not. Model-supplied values must still be grounded in the manager's own words: task titles, due dates (“Friday”, “in two days”), names and times. Assistant wording is never evidence.

A task with nobody named is assigned to the manager, and replies say “for you”.

## Team schedules

A team described in a text is parsed in code, not by the model:

- Team: “I got/have N employees/tutors/people A, B and C”, “my team is Maya, Jordan and Sam”.
- Days off: “A is unavailable on Tuesday”, then follow-ons such as “B on Thursday”. “only” or “available” makes it a limit instead.
- Cover: “I can make up / cover / fill the shifts” shows “+ you (covering A)” on those days.
- Period: “now/today” starts today; “next week” starts Monday; the default is next week; “for two weeks” extends it (up to 28 days).

The solver request uses that team as a custom roster and one shift per open day from the company's operating hours, staffed by everyone available. The CP-SAT solver makes the assignments and the draft is saved (`saveDraft: true`). The team is stored in `photon_manager_team`, so “make next week’s schedule, B is off Monday” works later without repeating it. Company staffing limits (such as maximum consecutive days) apply only to the stored roster, not to a custom team.

## Adding a behavior

Add a route in `routes.ts` only when code can answer exactly. Otherwise extend the model loop and its guard in `actions.ts`. Either way, add a test to `server/tests/manager-crunch-tutor.test.ts` (or `manager*.test.ts`) that replays the live text that failed.

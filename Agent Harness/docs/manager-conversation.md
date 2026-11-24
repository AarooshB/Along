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
| 5 | Task write | “need to order whiteboards”, “remind me to call the Johnsons tomorrow at 4”, “done with the whiteboards”, “move that to Wednesday” | `taskCapture.ts` → `create_ticket` / `update_ticket` |
| 6 | Team schedule | “I got 3 employees A, B and C, A is off Tuesday … I can cover” | `teamSchedule.ts` → `generate_schedule` |
| 7 | Appointment | “Move Sarah’s appointment to 4 PM” | not supported; says so |
| 8 | Acknowledgement | “thanks”, “ok”, “yes” when the last reply asked nothing | short reply, no model |
| 9 | Model loop | tasks for other people, roster schedules, policy questions, anything else | `agent.ts` with the guards in `actions.ts` |

Every route still runs tools through the registry, so role checks and company scoping apply.

## Write policy

| Change | Applied | Why |
| --- | --- | --- |
| Add or update a task | right away | It is the manager's own list and is easy to undo. |
| Staffing draft | right away | A draft is never published. The manager can redo it at any time. |
| Company profile edit | after `CONFIRM <code>` within 15 minutes | Profile facts feed every later answer. |

A change is applied when the manager asked for it in the current text or in one of their last three texts. A plain statement counts as a request (“call the Johnson parents tomorrow”); a question doesn't (“did I pay the tutors yet?”). Follow-ups such as “8:00”, “yes please” and “go ahead” carry an earlier request, but a “yes” or “ok” only counts as the current reply, never from history. “Never mind” and hypothetical questions (“what if we …”) never count. When the guard stops a task, the reply is a code-written question (“Want me to add “Pay the tutors” to your list?”), never the guard's wording. When the manager names a weekday and the model picks a date on another day, the date is corrected to that weekday. Model-supplied values must still be grounded in the manager's own words: task titles, due dates (“Friday”, “in two days”), names and times. Assistant wording is never evidence.

A task with nobody named is assigned to the manager, and replies say “for you”.

## Team schedules

A team described in a text is parsed in code, not by the model:

- Team: “I got/have N employees/tutors/people A, B and C”, “my team is Maya, Jordan and Sam”.
- Days off: “A is unavailable on Tuesday”, then follow-ons such as “B on Thursday”. “only” or “available” makes it a limit instead.
- Cover: “I can make up / cover / fill the shifts” shows “+ you (covering A)” on those days.
- Period: “now/today” starts today; “next week” starts Monday; the default is next week; “for two weeks” extends it (up to 28 days).

The solver request uses that team as a custom roster and one shift per open day from the company's operating hours, staffed by everyone available. The CP-SAT solver makes the assignments and the draft is saved (`saveDraft: true`). The team is stored in `photon_manager_team`, so “make next week’s schedule, B is off Monday” works later without repeating it. Company staffing limits (such as maximum consecutive days) apply only to the stored roster, not to a custom team.

## Voice

`voice.ts` makes every reply sound like a coworker texting. Code routes and the model loop share it, and it runs last, after every guard.

- **Confirm implicitly.** Restate the key detail and move on: “Added “Pay tutors” to your list for Fri (#3).” Ask a yes/no question only before something hard to undo (profile edits). This follows Google's conversation design guidance on confirmations.
- **People's dates and times.** “tomorrow at 4pm”, “Fri 11/27”, “3–9pm”, never `2026-11-27` or `15:00–21:00`. Overdue tasks are flagged in lists.
- **No filler or robot talk.** “Certainly!”, “Let me know if…”, “Is there anything else…”, markdown and “I'm unable to … without an explicit request” are removed. A failed write becomes “Heads up, that didn’t save. <reason>”.
- **Never a dead end.** Empty results suggest the next text, such as “Your list is clear 🎉 Text something like “remind me to call Jamie Friday”…”.
- **Personality, kept small.** Acknowledgements vary deterministically (seeded by the task id), with an occasional 👍/✅. Texting assistants such as Poke and Instinct use personality and memory as core features. The memory side here is `memory/`, which is read-only for the agent.

## Adding a behavior

Add a route in `routes.ts` only when code can answer exactly. Otherwise extend the model loop and its guard in `actions.ts`. Either way, add a test to `server/tests/manager-crunch-tutor.test.ts` (or `manager*.test.ts`) that replays the live text that failed.

# Personal assistants in group chats

Everyone in a staff iMessage group has their own assistant. The assistants share their person's
availability freely, commit a person to nothing without that person's YES, and change the schedule
only when a manager APPROVEs. The first flow is **shift coverage**.

All of it runs through **one Photon line**. Each assistant's text starts with whose assistant is
speaking ("Maya's assistant: …"), and each line is sent as its own iMessage.

## Example

```
Maya:               can't make Friday, can someone cover?
Maya's assistant:   Maya can't make Fri Nov 20, 3pm–9pm (Weekday sessions). Checking who can cover.
Priya's assistant:  Priya is free then and can cover it.
Jordan's assistant: Jordan isn't available then.
Lucas's assistant:  Lucas would go over their hours for the week.
Maya's assistant:   Priya, can you cover Fri Nov 20, 3pm–9pm for Maya? Reply YES or NO.
Priya:              yes
Priya's assistant:  Priya can cover Fri Nov 20, 3pm–9pm for Maya.
Maya's assistant:   Alex, OK for Priya to cover Maya's Fri Nov 20, 3pm–9pm? Reply APPROVE or NO.
Alex:               approve
Alex's assistant:   Approved. Priya now has Fri Nov 20, 3pm–9pm, and Maya is off.
```

After the APPROVE, every schedule read ("who's working Friday", `get_schedule`, the dashboard) shows
Priya on that shift.

## Design

- **No model talks to another model.** The assistants exchange typed messages
  (`server/src/bots/protocol.ts`, zod). Code decides every answer (`availability.ts`), and a renderer
  writes every line (`renderer.ts`). The model runs only when someone asks **their own** assistant
  something ("Maya's assistant, when am I working?"). That is a normal agent turn as that person, with
  the same tools and permissions.
- **Answers come from stored data.** For each other member, the check reads that person's roster
  availability, approved time off, the latest draft (already working? weekly hours vs max?), role
  match against the shift's requirements, and their own recent staff texts read by the intake rules.
  A firm "can't" means not available. A hedge ("I might not…") means **maybe**.
- **Privacy.** The group sees only yes/no/maybe and a public reason (free, unsure, already working,
  not available, over hours, not qualified). It never sees what someone said in a DM. Asking someone
  else's assistant gives only whether that person is free on a day.
- **One state machine per request** (`coverage_requests`):
  `asking → awaiting_person → awaiting_manager → applied`, with exits `declined_all`, `rejected`,
  `cancelled` ("never mind, I can make it") and `expired` (the shift started). Writes are
  compare-and-set on a version.
- **Prompts** (`group_prompts`). A bare YES/NO/APPROVE or a number resolves the open prompt for **that
  sender in that group**. Confirmations belong to the person asked, and approvals to any manager. When
  several prompts are open, a numbered "Which one?" follows. Hedged answers ("yes but only until 7")
  aren't taken as answers. Prompts expire lazily at the shift's start.
- **No published shift store.** An approved cover is a row in `schedule_overrides`.
  `LocalSchedulingService.getDraft/listDrafts` lays overrides over the immutable CP-SAT draft:
  assignments, names and hours change, and a note is added.
- **Limits.** At most 6 lines per text and 20 per request. At most 3 availability answers are shown;
  the rest are summed up as "N others can't". People with no hours (an owner) don't weigh in.
- **Idempotent.** A redelivered text returns the same lines (`group_turns`) and starts nothing twice.
- **Tenant isolation.** Membership is by the sender's company (`group_members` keyed by company). A
  number from another company in the same chat never joins, never sees prompts and can't answer them.
  Reported `participants` are added only if they resolve to the sender's company.

## Commands in the group

| Text | Who | Effect |
| --- | --- | --- |
| "can't make Friday, can someone cover?" / "can someone take my friday shift" | staff on that day's draft | starts a coverage request |
| "yes" / "no" | the person asked | confirms or declines (next person is asked) |
| "approve" / "no" | a manager | applies or rejects |
| "never mind, I can make it" | the requester | withdraws |
| "turn off my assistant" / "turn off Jordan's assistant" | the person / a manager | the assistant stays quiet in this chat |
| "Jordan's assistant, is Jordan free Saturday?" | anyone | day status only |
| "Maya's assistant, when am I working?" | Maya | agent turn as Maya |

Anything else works as before (wake word, problem reports, staff texts).

## Code

| File | What |
| --- | --- |
| `server/src/bots/coordinator.ts` | `GroupCoordinator.handle`: replay, membership, prompts, coverage, toggles, addressed questions |
| `server/src/bots/availability.ts` | `assessCover`: one person, one shift → yes/no/maybe + public reason |
| `server/src/bots/protocol.ts`, `renderer.ts` | typed messages and their one-line text |
| `server/src/bots/store.ts` | members, coverage, prompts, protocol log, turn replay |
| `server/src/local/scheduler/overrides.ts` | approved covers laid over drafts |
| `server/src/channels/imessageGateway.ts` | calls the coordinator for group texts (route `group_bots`, `messages[]`) |
| `Interaction Interface/src/engine.ts` | sends `messages[]` as separate texts, one receipt, stops at a failed part |

`GET /api/groups/:conversationId/coverage` (managers, own company) shows members, requests, open
prompts and the protocol log. `GROUP_BOTS=off` turns the feature off. Tests are in
`server/tests/p-group-bots.test.ts`.

## Not yet (Phase 2)

- Proactive texts: nothing is sent unless someone texts the group (no timeouts, reminders, DMs).
- The listener doesn't report group participants yet. Members join when they first text the group.
- **Not tested live on Photon.** Photon 2.0 delivers group chats only on a dedicated iMessage line
  (Business plan, $250 per line per month), and the test needs 2+ phones. As of 2026-12-23 the project is on
  the free shared line, so only DMs were verified live. The group flow was run end to end locally through the
  real listener code and harness server (5 people, one group). To watch for in the first live group run:
  that group events arrive, that the assistants' lines land in order, and how threaded replies
  (`parentMessageId` on every part) look in the group.

# Swapping two shifts in a draft

A registered manager can request a swap in a private staff chat. A successful swap creates one new, validated draft. Earlier drafts remain available for comparison. Nothing is published or sent to the team automatically.

| Manager text | How the assistant reads it |
| --- | --- |
| `swap Maya and Lucas on Wednesday` | Exchange their two different Wednesday shifts in the latest draft. |
| `swap Maya Monday and Lucas Tuesday` | Move Maya into Lucas’s Tuesday position and Lucas into Maya’s Monday position. |
| `swap Maya Patel 2027-04-12 at 09:00 and Lucas Brown 2027-04-13 at 14:00` | Identify exact shifts by full names, dates and local start times. |

Use a unique first name, full name or employee ID. A weekday must occur exactly once in the draft period. Supply a full date if the draft covers multiple weeks, and a 24-hour start time if the person has multiple shifts that day. `today`, `tomorrow`, `this Friday` and `next Friday` follow the company’s calendar. The week starts Monday. Both shifts must still be in the future when saved.

## What gets checked

- The staff gateway requires a manager DM and current operator permission to read, generate and validate schedules. If one operation is disabled or requires separate approval, the shortcut stops. The scheduling service also enforces the manager role and company scope.
- The latest draft must have a complete, verified snapshot for the stored company roster. A custom roster, an incomplete draft or a change in the underlying inputs calls for a fresh schedule. There is no fallback to an older draft.
- The service exchanges only two employee IDs. Each position retains its original shift, required role and skill index. All other assignments, coverage targets and availability restrictions remain fixed. The [scheduling validator](scheduling-api.md) checks the entire proposed schedule for qualifications, absences, weekly limits, overlap, rest and consecutive days. A swap that would require moving a third person stops here.
- The service cross-checks the new employee hours, checks that the latest draft and local inputs are still current, and saves a new draft within a SQLite write transaction. Its source records the parent draft ID and the requesting manager. The previous optimization score is cleared because the exchange is validated without running a new optimization search.
- The reply identifies the saved draft and both new shifts after reading the result back. A provider retry uses the original message key. A new text is a new instruction, so check the latest draft before asking for the same swap again.

## Integration

`handleShiftSwap({ scheduling, ctx, text })` in `server/src/scheduling/swaps.ts` handles explicit requests. The gateway intercepts unclear shift swaps before task routing and asks for details. `ctx` carries the trusted actor, company and stable inbound idempotency key. The local Action adapter implements `SchedulingService.swapShifts`. A remote Action adapter without that method leaves the schedule unchanged.

Run `npm test -- server/tests/shift-swaps.test.ts server/tests/staff-intent-boundaries.test.ts` from `Agent Harness`. The tests use fixture employees, an isolated SQLite database and the real scheduling service on a temporary loopback port.

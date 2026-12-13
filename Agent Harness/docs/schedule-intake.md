# Schedules from text messages

Most scheduling input arrives as text. Schedule intake turns text into solver constraints that are checked before anything reaches CP-SAT. Both entry modes share one pipeline in `server/src/scheduling/intake/`.

| Mode | Input | Who a first-person statement refers to |
| --- | --- | --- |
| `group_thread` | A pasted or exported multi-person thread, or structured `{speaker, text, sentAt?}` messages (e.g. from the iMessage/Photon interface) | The message's speaker |
| `manager_request` | One message written by the manager (the normal chat case) | The manager. A forwarded line such as `Priya: Sam can't work Saturday` is treated as Priya speaking. |

## Pipeline

1. **Parse** (`transcript.ts`). Supported line formats:
   - `Name: text`
   - `[11/20/26, 9:14 PM] Name: text`
   - `[2026-11-20 21:14] Name: text`
   - `20/11/2026, 21:14 - Name: text`
   - `Name (9:14 PM): text`
   - `- Name: text`

   A line that doesn't start a message continues the previous one. Labels such as `Note:`, `FYI:` or a weekday are never speakers.
2. **Rules** (`rules.ts`). Deterministic extraction of:
   - absences: whole or partial day, "leave by 2", "can't get there until 5"
   - "only" windows
   - soft preferences and avoidances
   - swap or cover offers
   - hedges
   - cancellations and corrections
   - "same as X"
   - date ranges and holidays

   Addressed names ("hey Dana, I'm out the 27th") and chatter ("we're out of milk Saturday", "Saturday was so busy") are not constraints. Questions are never rule constraints.
3. **Model, optional** (`modelExtractor.ts`). Qwen reads scheduling-related messages the rules couldn't fully explain. It reads bounded batches with overlapping excerpts for long individual messages, and each candidate must quote an excerpt verbatim. If a batch fails, the review flags it and keeps valid results from earlier batches. Disable it with `SCHEDULE_INTAKE_MODEL=false` or `useModel: false`.
4. **Validate** (`validate.ts`). This applies the same trust rules to rule and model candidates. Each candidate becomes `apply`, `needs_confirmation` or `rejected`, with a reason.

   | Check | Result when it fails |
   | --- | --- |
   | The quote must appear verbatim in the message | rejected |
   | The person must resolve to exactly one employee of this company | ambiguous or a role → needs confirmation; not found → rejected |
   | The speaker must be the person themself or a manager (primary role) | needs confirmation |
   | Times must be stated in the message, or implied by morning/afternoon/evening/closing | rejected |
   | The date must fall inside the period | rejected |
   | Hedge anywhere in the sentence ("might", "not 100% sure") | needs confirmation |
   | Swap or cover offer | always needs confirmation |

5. **Build request** (`request.ts`). Only `apply` items, plus `needs_confirmation` items the manager ticks, become `unavailability`, `availabilityLimits` and `preferences`.
   - A weekday is expanded to each matching date in the period.
   - Preferences map to the solver's preferred and undesired shift scoring, for that draft only.

## Entry points

| Where | How |
| --- | --- |
| Chat | Manager-only tool `schedule_from_messages`. The tool reads the pasted text from the turn itself, so the model passes only an optional `weekStart`/`periodEnd`. When a manager's message looks like a multi-person thread, the harness withholds `generate_schedule` for that turn (`focusScheduleTools`), and `generate_schedule` refuses a thread if it is called anyway. Without this routing, live qwen3.5:4b sent 12 of 12 pasted threads to `generate_schedule`. A normal manager request still uses `generate_schedule`. |
| HTTP | `POST /api/schedules/intake` `{mode?, text? \| messages?, weekStart?, periodEnd?, useModel?}` → `IntakeResult`.<br>`POST /api/schedules/intake/generate` `{intake, confirmedConstraintIds?}` → `{request, schedule, dropped}`. Generate rebuilds the request on the server and drops any constraint whose employee is not on this company's roster, whose quote is not in its message, that is a swap, or that is rejected. Both routes are manager only. |
| Dashboard | Schedule Planner → **From text messages**: group-thread or manager-message mode, sample threads per company, quotes highlighted, constraints grouped by status, tick boxes for confirmations, then the solver result. |

The planner accepts up to 500 messages and 64,000 characters per analysis. Chat also accepts speaker-labeled threads up to this size. For long pasted threads, put period instructions before the first staff message. The chat model gets those instructions and a reference to the thread. The intake tool reads the original transcript in order, including late corrections and withdrawals. When the conversation grows, the chat model receives the newest complete turns that fit its prompt budget. The stored transcript and detailed results remain available for review.

## Photon manager draft confirmations

The manager conversation resolves stated days and date ranges in the company timezone before showing the confirmation. A request without a period defaults to the next Monday through Sunday. The preview can cover one day, a continuous date range, or a two-week period. For a request such as Monday and Wednesday only, the assistant asks for a continuous range or separate drafts.

The existing rules-only intake checks staff names, dates, and work windows against the company's roster. If a draft includes multiple Fridays, a singular “Friday” needs an exact date and “every Friday” applies to each Friday. Unqualified hours such as “3 to 8” need a.m. or p.m. before the assistant offers a confirmation. For an immediate date clarification, the manager can reply with the day, such as “Friday.” Pasted staff messages use the time of the original proposal to resolve undated references such as “tomorrow,” even after local midnight.

The saved result keeps complete and incomplete coverage distinct. The solver validates assignments, and the conversation reports unfilled positions with the draft identifier. Employee coverage outreach, leave approvals, and schedule publishing remain separate workflows.

## Known limits

- One time window per clause. "Monday morning or Friday after 3" gives both days the same window.
- "Opening" and "closing" shifts are not mapped to the company's shift templates. "Closing" means from 17:00.
- he/she/they are not resolved to an earlier person.
- A question ("can I get Saturday off?") produces no rule constraint. It reaches the manager only through the model step.
- Hedge scope is the whole sentence, which errs toward asking.
- A later manager approval ("yes approved") is not linked to an earlier request.

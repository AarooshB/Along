# Scheduling from saved staff texts

The manager tool `schedule_from_staff_texts` reads the company's saved availability inbox. Staff can revise an earlier statement in another DM or group because the confirmed employee ID identifies the speaker. Only managers can build a draft from the inbox. A private “when can I work?” lookup checks the next two weeks plus specifically dated updates up to 366 days ahead. “Who's off?” reports approved leave separately.

## What happens to an update

Suppose Priya sends these texts during a year of work. The manager requests a two-week draft starting Monday, November 23, 2026.

| Message | Effect |
| --- | --- |
| “I can't work Fridays” in March | Blocks November 27 and December 4. |
| “I'm away November 24” in September | Blocks November 24 once. |
| “Actually I can work next Friday” on November 18 | Releases November 27. December 4 stays blocked. |
| “Maybe I can work December 4” | Keeps the earlier restriction and asks the manager to confirm. |
| “I can work Fridays from now on” | Lifts the weekly restriction. Independently dated leave stays in effect. |

This mirrors the distinction between recurring events and individual exceptions in [RFC 5545 §3.8.5.1](https://www.rfc-editor.org/rfc/rfc5545#section-3.8.5.1). The implementation handles simple work patterns directly in SQLite and TypeScript.

- The company's timezone determines the send date. “Today” and “tomorrow” are relative to sending. “This” and “next” use Monday–Sunday weeks. An ordinal such as “the 27th” resolves at send time and does not revive each month.
- A single text can name leave up to 366 days ahead for an immediate acknowledgement and memory entry. The initial reading expands only as far as the named date within that bound. Saved history checks explicit dates against the requested 1–28 days independently, so an older note with an exact year, month and day can still apply.
- A bare “Friday” applies to the first matching day in the requested draft through the end of the following calendar week. This keeps the channel's “next schedule” convention. It never repeats within a multi-week draft. For clarity use “this Friday”, “next Friday”, or an exact date. Conversational memory describes a bare day as the nearest occurrence.
- Plural weekdays, “every Friday”, “from now on”, and clear time-only patterns such as “I can only work mornings” can persist. A proposed change to a time limit needs explicit replacement wording. Unqualified hours, partial withdrawals, alternating weeks and unclear end dates require confirmation. For complex patterns, send exact dated exceptions.
- A first-person message like “im free on saturdays now” receives a plain-language acknowledgement of Saturday availability. It can lift that employee's earlier weekly absence. It leaves other days, dated leave, approved hours and assignments alone. A partial or conditional offer still needs review.
- “I can't work Sunday instead” can replace a single unambiguous absence from the same author and conversation within a day. A hedge or an offer to handle one task such as “I can do Friday pickup” cannot remove a firm limit. The current roster supplies the author's name. A reused display name never grants control over a previous employee's restrictions.
- The latest verified restriction and any pending question retain the original source. A corrected weekly restriction cannot override approved time off or expand roster availability. The [solver](scheduling-api.md) checks the resulting draft.

## A pattern for one month

If Jordan texts “i wont be able to work saturdays in january” in November 2026, the acknowledgement names **Saturdays in January 2027** and lists January 2, 9, 16, 23 and 30. A draft includes only the dates it covers. The February schedule and January 2028 have no such restriction. Each January occurrence has its own memory expiry.

- Use a plural weekday or “every Saturday” with one named month. “In January, I can only work Fridays after 4pm” gives each remaining Friday its own time limit. An explicit year such as “January 2028” takes precedence. Without a year the month means the current or next occurrence in the company's calendar when the employee sent the text. Past dates stay in the past.
- “Actually I can work January 9” releases only that date. “Actually I can work Saturdays in January” can lift the month’s absence. An independently dated restriction still applies. If a standing limit applies after 4pm, lifting a full-day absence preserves that limit. A conditional or partial change needs review.
- “Saturday in January”, “some Saturdays in January”, “every other Saturday in January” and “Saturdays in January and February” lack a supported single pattern. Specify exact dates or send a separate message per month. An unclear bound cannot create an indefinite weekly restriction.
- A private manager lookup such as “what has Jordan said about his availability?” shows the remaining dates and hours separately from the roster and approved leave. The reply omits reasons and quotes, including on tentative changes. The manager's scheduling review retains the source for verification. The rules do not approve leave or assign a shift.

## Bounds and review

The 200-message dashboard window is independent of scheduling. The store streams company rows through the request time in send order, using insertion order for timestamp ties. A provider ID is unique within its company, channel and conversation. The SQLite migration preserves existing rows and IDs.

`server/src/scheduling/intake/staffHistory.ts` checks candidate statements individually with the [intake rules](schedule-intake.md). This prevents “me too” in one DM from copying somebody else's message. Saved history uses deterministic extraction. Unsupported or ambiguous recent scheduling text can be flagged for review without sending historical conversations to a model. A manager-pasted thread keeps its separate optional model step.

Each analysis can examine up to 10,000 potentially relevant texts and two million characters after excluding stale entries. Active evidence and questions take priority over optional recent history. The returned intake allows 500 messages, 64,000 characters and 500 constraints. The schedule contract also limits each constraint array to 100 entries. A repeating daily window takes one entry when every date is identical. If mandatory evidence or the resulting schedule cannot fit, the tool asks for a shorter period or a reviewed set of messages and skips the solver. `staffTexts.omitted` counts optional source texts left out for space.

A single text that expands into more than 500 individual constraints or availability changes stays in the transcript and raises a review question for an affected draft. It cannot apply just part of the date range or block later memory updates. A question remains a request for manager review. It does not change the roster, approve leave or publish the draft. The parser uses deterministic English patterns. For unusual language, multi-window days or complex recurring exceptions, confirm the dates and hours with the employee and use an explicit manager draft.

## Verification

Run `./node_modules/.bin/vitest run server/tests/staff-history.test.ts` from `Agent Harness`. The suite uses a fictional business, a temporary legacy database and the local test solver. It checks provider ID reuse, restarts, old and corrected rules, company and employee boundaries, the date of an overnight text, the evidence budget and verified assignments. It also replays Jordan’s November update and the manager’s follow-up from `bench/live-channel/week-2.json` offline. The first 15 focused regressions were also run against `142e6d5`. Fourteen failed there. The updated code passed all 15.

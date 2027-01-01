# Harness tool contracts

The registry checks role and validates inputs with Zod before calling the service. It drops caller and company fields supplied inside tool arguments and records them in the trace. Every service call receives a company ID and role from the trusted actor. Write and read results use the same scope.

| Tool | Allowed | Input and result |
| --- | --- | --- |
| `generate_schedule` | Manager | Requested period and explicit restrictions. Returns solver status, draft status and ID when saved, assignments, gaps, checked hours, optimization and diagnostics. |
| `schedule_from_messages` | Manager | Pasted staff messages or a group thread (read from the turn) plus optional period. Returns the intake (constraints with status and quote, questions) and the solver result built only from applied constraints. See [schedule intake](schedule-intake.md). |
| `get_schedule` | Manager, employee | Optional numeric `scheduleId`. Reads the specified or latest draft in the current company. |
| `validate_schedule` | Manager | Optional numeric `scheduleId`. Validates that draft's assignments against its saved input snapshot. |
| `create_ticket`, `list_tickets` | Manager, employee | Uses company-scoped tickets and roster. |
| `update_ticket` | Manager, employee | Employees can change the status of tickets assigned to them or that they reported. |
| `schedule_from_staff_texts` | Manager | Optional period. Builds the draft from the staff texts collected by iMessage, using the same intake and solver path as `schedule_from_messages`. |
| `search_memory` | Manager, employee | `{query}` keywords. Returns the remembered facts (dated, with status) and past messages the actor may see. It is read-only; see [long-term memory](memory.md). |
| `get_company_profile` | Manager, employee | Returns stored profile or selected topics. |
| `calculate` | Manager, employee | `{expression}` numbers only (arithmetic, `%`, `pmt/fv/pv/compound/margin/markup`, `5 mi to km`). Returns `{expression, result}`; an unknown word is a validation error telling the model to ask for the number. Optional tool, see [external tools](external-tools.md). |
| `date_time` | Manager, employee | `{op: now\|resolve\|add\|between\|until\|hours, ...}` in the company timezone. `until` reads the next saved shift or task due date (read-only). |
| `research` | Manager, employee | `{question}`. Bounded, deterministic search → rank → read → extract; returns sources with ids and verbatim findings. No model calls inside. Registered only with a search provider. |
| `web_search` | Manager, employee | `{query}` (privacy-filtered). Offered for follow-ups after `research`. |
| `web_fetch` | Manager, employee | `{url}` the user sent or a search returned. Returns capped readable text marked untrusted. |
| `update_company_profile` | Manager | Updates stated business facts in the current company profile. |

### Business tools

Registered only with `BUSINESS_ENABLED=true` (email with `BUSINESS_EMAIL=mock`, browser with `BUSINESS_BROWSER`). All of them are manager-only (`allowedRoles`, checked at execution). A company policy can restrict them further but can't widen them. Every write is verified, and its outcome is `succeeded`, `failed`, `partial`, `uncertain` or `awaiting_approval`. See [business integrations](business-integrations.md).

| Tool | Access / effect | Input and result |
| --- | --- | --- |
| `create_document` | draft / local draft | `{title, format: md\|txt\|docx\|pdf\|csv\|xlsx, template?, sections[]}`. Code renders and stores the file in the artifact workspace and reopens it to verify. Returns the artifact ref. |
| `file_list`, `file_search`, `file_read` | internal read | Uploaded or authorized company files. Search returns at most 6 cited excerpts (file, section, line). Content is untrusted. |
| `sheet_list`, `sheet_query` | internal read | Workbooks by name or ID. Query takes filters `{column, op, value}`, sort, limit and aggregates (sum, average, count, group-by) computed in code. |
| `sheet_create`, `sheet_append`, `sheet_update` | business write | Revision-checked writes. Formula-like cells are neutralized. Verification rereads the new revision. |
| `sheet_export`, `sheet_chart` | draft | Exports CSV or XLSX, or renders a basic chart, as an artifact. |
| `email_search`, `email_read`, `email_thread`, `email_drafts` | internal read | Mailbox reads. Bodies are untrusted. |
| `email_draft` | draft / local draft | New email or reply (`replyTo`). Never sends. |
| `email_send` | external communication | `{draftId}`. Always returns `awaiting_approval` first. The send runs after `APPROVE <token>`, and the stored receipt verifies it. |
| `browser_open`, `browser_inspect`, `browser_follow` | public read | Allowlisted hosts only. Returns a compact page (title, text, ≤ 8 links, ≤ 8 fields). |
| `browser_fill` | external communication | Stages form values locally. Submitting needs approval. |

## Scheduling intent

```json
{
  "weekStart": "2026-11-23",
  "periodEnd": "2026-11-29",
  "unavailability": [{"employee": "Theo", "weekday": "tuesday"}],
  "availabilityLimits": [{"employee": "Sam", "end": "12:00"}]
}
```

`weekStart` names the first date and defaults to the next Monday in the company's timezone. `periodEnd` is inclusive and defaults to six days later. For a single day, provide the same start and end date. A restriction can use a concrete `date` or a `weekday` that occurs once in the period. An absence with neither time blocks the whole local day. An availability limit without a date or weekday applies on all days of the period and intersects the employee's existing availability.

For a manager's chat request, the harness checks each restriction against the employee, dates and hours in the same clause. It binds “Theo can't work Tuesday, and Sam can only work mornings” to Theo's Tuesday absence and Sam's noon cutoff throughout the draft period. It asks for clarification when a name, date or window is unclear or when two restrictions conflict. Approval, when required by company policy, uses the grounded dates and restrictions captured in the proposal. Requests to show the latest saved staffing draft can run `get_schedule` directly under the same read permissions, including when there is no draft yet.

The agent sees only the scheduling intent fields. Managers can use direct JSON to change headcounts for known shifts with `coverageOverrides: [{shiftId, requiredEmployees}]`, set `saveDraft: false`, or run a preview with explicit `employees` and `shifts`. Explicit rosters and shifts are test input and produce unsaved previews. The solver always enforces required qualifications and staffing rules.

POST to `/api/tools/generate_schedule` with the testing identity in `X-User-Id` and optional `Idempotency-Key` for retried draft requests. This calls the same service used by Qwen. `GET /api/schedules/inputs` serves the actor's roster options and concrete shifts for the planner. `GET /api/schedules` lists the actor's company's latest drafts.

## Result semantics

A tool can succeed at running the solver and return an infeasible, timeout or error outcome. Read `status`, `draftStatus`, and `validation` before reporting staffing coverage. An incomplete draft preserves employee constraints and reports open positions. A timeout is an unresolved search. A transport failure returns an execution error. The trace shows tool arguments, the actual API payload and response, and timing. The playback UI scopes trace entries by testing identity.

See [Scheduling API v1](scheduling-api.md) for the standalone solver wire format.

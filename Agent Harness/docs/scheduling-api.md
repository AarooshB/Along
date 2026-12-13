# Scheduling API v1

The FastAPI service solves and checks self-contained scheduling problems. It is stateless. In Along, the backend resolves the caller's company from the session, supplies its own roster and policies, and owns draft storage. The separate Action Engine can call these same endpoints with its own canonical data.

| Endpoint | Body | Response |
| --- | --- | --- |
| `GET /health` | — | `{"ok":true,"solver":"cp-sat"}` |
| `POST /v1/schedules/generate` | Scheduling problem | Solver outcome and independently checked assignments |
| `POST /v1/schedules/validate` | `{"problem":{...},"assignments":[...]}` | Constraint and coverage check for supplied assignments |

Send JSON with `Content-Type: application/json`. The harness sends `X-Company-Id` from its trusted context. If supplied, the header must match the problem's company ID, or the service returns 403. When `SCHEDULING_API_KEY` is configured on the service, both POST routes require `Authorization: Bearer <key>`. Treat the solver as a private backend service. A caller with service access supplies its own data and is responsible for deriving the scope from its authenticated session.

## Scheduling problem

```json
{
  "companyId": "example-coffee",
  "timezone": "America/Los_Angeles",
  "period": {"startDate": "2026-11-23", "endDate": "2026-11-29"},
  "operatingHours": [{"day": "monday", "open": "07:00", "close": "17:00"}],
  "employees": [
    {
      "employeeId": "barista-1",
      "name": "Sam",
      "roles": ["Barista"],
      "skills": ["Opening"],
      "minPreferredHours": 5,
      "maxWeeklyHours": 24,
      "availability": [{"day": "monday", "start": "06:30", "end": "12:00"}],
      "approvedTimeOff": [],
      "preferredShifts": [{"day": "monday", "start": "06:30", "end": "12:00"}]
    }
  ],
  "shifts": [
    {
      "shiftId": "monday-opening",
      "date": "2026-11-23",
      "start": "06:30",
      "end": "12:00",
      "requiredEmployees": 1,
      "requirements": [{"role": "Barista", "skills": ["Opening"], "count": 1}],
      "priority": 2
    }
  ],
  "constraints": {"minRestMinutes": 30, "maxConsecutiveDays": 5}
}
```

Save this example as `problem.json` and run the following commands.

```bash
curl --fail-with-body -sS http://127.0.0.1:8001/v1/schedules/generate \
  -H 'Content-Type: application/json' --data-binary @problem.json -o result.json
python3 -c 'import json; print(json.dumps({"problem": json.load(open("problem.json")), "assignments": json.load(open("result.json"))["assignments"]}))' > validate.json
curl --fail-with-body -sS http://127.0.0.1:8001/v1/schedules/validate \
  -H 'Content-Type: application/json' --data-binary @validate.json
```

The period is inclusive and contains at most 28 shift start dates. All dates use ISO `YYYY-MM-DD`. Times are local `HH:MM`. An earlier end rolls into the next local day and `24:00` means the following midnight. Equal times are invalid. An overnight shift can finish after the final date. Ambiguous and nonexistent local endpoints on clock changes are rejected with field details. Staffing is represented by concrete shifts, including setup and cleanup around customer-facing operating hours. Closed days have both `open` and `close` set to null.

Employees can have zero or more qualified roles and skills. Role and skill comparisons are case-insensitive. `availability` is recurring and must cover the entire shift. An empty array means unavailable. `approvedTimeOff` and optional `unavailability` contain `{date,start?,end?}` entries. Omitting both times blocks the entire date. `availabilityLimits` contains `{date?,start?,end?}` entries with at least one time boundary. They only narrow availability on the selected date or every day of the period when the date is omitted. `undesiredShifts` is a recurring array in the same format as `preferredShifts` and `availability`.

A shift's `requirements` reserve distinct positions within `requiredEmployees`. Each entry needs a role, one or more skills, or both. A position needs every listed qualification. Optional shift-level `requiredSkills` apply to every position. Remaining positions are general coverage. Priority is an integer from 1 to 10 and defaults to 1.

Optional `weights` fields are `fairness`, `preferredHours`, `shiftPreferences`, `undesirableShifts`, and `fragmentation`. Use integer weights 0–100. Optional `options` includes `solveTimeLimitMs` (default 2,000, maximum 5,000) and `diagnosticTimeLimitMs` (default 750, maximum 2,000). A positive minimum rest applies between any two shifts. Setting it to zero allows adjacent shifts. The weekly cap runs from local Monday to Monday and uses elapsed time, including shifts that cross midnight or a week boundary.

## Results and validation

Generation returns `companyId`, `period`, `solverStatus`, `draftStatus`, `assignments`, `shiftMinutes`, `diagnostics`, `validation`, `optimization`, and `stats`. An assignment contains `shiftId`, `employeeId`, and a zero-based `requirementIndex` or null for a general-coverage position. Validation accepts those same assignments. Duplicate entries and unknown IDs are violations.

| Solver status | Meaning |
| --- | --- |
| `feasible` | Complete coverage with checked assignments. Stats say whether the solver proved optimality. |
| `infeasible` | The full-coverage problem was proven impossible. A separate diagnostic solve may return an incomplete draft. |
| `timeout` | No full solution or proof was found within the budget. |
| `error` | The solver or an internal consistency check failed. No assignments are returned. |

`draftStatus` is `complete`, `incomplete`, or `none`. `validation.valid` describes assignment constraints and `validation.complete` requires valid assignments and full coverage. The validation object includes `constraintViolations`, `unfilledRequirements`, `totalScheduledMinutes`, and employees' total minutes and week-by-week minutes. The validation endpoint returns `{companyId, period, validation}`. Unknown IDs and other assignment conflicts return 200 with `valid: false` so the caller can inspect the violations. Missing/invalid request data returns 422 with `error.code`, `error.message`, and field-level `error.issues`.

Limits per problem are 75 employees, 160 shifts, and 500 positions. Endpoint and model schemas are available at `/docs` and `/openapi.json`.

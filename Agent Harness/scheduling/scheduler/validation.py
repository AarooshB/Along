"""Audit assignments independently of CP-SAT and its decision variables."""

from collections import Counter, defaultdict
from datetime import date

from .models import Assignment, EmployeeMinutes, Issue, UnfilledRequirement, Validation, WeekMinutes
from .problem import DAY, Duty, PreparedProblem, availability_issue, qualified


def check(problem: PreparedProblem, assignments: list[Assignment]) -> Validation:
    issues: list[Issue] = []
    coverage: Counter[tuple[str, int | None]] = Counter()
    worked: dict[str, list[Duty]] = defaultdict(list)
    seen: set[tuple[str, str]] = set()

    for assignment in assignments:
        employee_id, shift_id, slot = assignment.employeeId, assignment.shiftId, assignment.requirementIndex
        staff = problem.employees.get(employee_id)
        duty = problem.shifts.get(shift_id)

        def issue(code: str, message: str) -> None:
            issues.append(Issue(code=code, message=message, shiftId=shift_id, employeeId=employee_id))

        if staff is None:
            issue("unknown_employee", f"Unknown employee {employee_id}")
        if duty is None:
            issue("unknown_shift", f"Unknown shift {shift_id}")
        if staff is None or duty is None:
            continue
        if (employee_id, shift_id) in seen:
            issue("duplicate_assignment", f"{staff.employee.name} is assigned twice to {shift_id}")
            continue
        seen.add((employee_id, shift_id))
        worked[employee_id].append(duty)
        if slot not in duty.positions:
            issue("unknown_requirement", f"Shift {shift_id} has no position for requirement index {slot}")
            continue
        if not qualified(staff, duty, slot):
            issue("qualification", f"{staff.employee.name} lacks the qualifications for {shift_id}")
            continue
        if restriction := availability_issue(staff, duty):
            code, reason = restriction
            issue(code, f"{staff.employee.name} {reason} for {shift_id}")
            continue
        coverage[shift_id, slot] += 1
        if coverage[shift_id, slot] > duty.positions[slot]:
            issue("coverage_exceeded", f"Shift {shift_id} has too many assignments for requirement index {slot}")

    totals: list[EmployeeMinutes] = []
    for employee_id, staff in problem.employees.items():
        duties = sorted(worked[employee_id], key=lambda duty: duty.span)
        name = staff.employee.name
        weeks: Counter[date] = Counter()
        days: set[date] = set()
        for duty in duties:
            weeks.update(duty.weeks)
            days.update(duty.days)
        for earlier, later in zip(duties, duties[1:]):
            gap = later.span.start - earlier.span.end
            if gap < problem.problem.constraints.minRestMinutes:
                code = "overlap" if gap < 0 else "minimum_rest"
                description = "overlapping shifts" if gap < 0 else "insufficient rest"
                issues.append(Issue(
                    code=code, shiftId=later.shift.shiftId, employeeId=employee_id,
                    message=f"{name} has {description} between {earlier.shift.shiftId} and {later.shift.shiftId}",
                ))
        for week, minutes in sorted(weeks.items()):
            if minutes > staff.max_minutes:
                issues.append(Issue(
                    code="weekly_hours", employeeId=employee_id,
                    message=f"{name} exceeds the weekly limit for {week} ({minutes}/{staff.max_minutes} minutes)",
                ))
        if limit := problem.problem.constraints.maxConsecutiveDays:
            run = 0
            last = None
            for day in sorted(days):
                run = run + 1 if last is not None and day - last == DAY else 1
                if run == limit + 1:
                    issues.append(Issue(
                        code="consecutive_days", employeeId=employee_id,
                        message=f"{name} exceeds {limit} consecutive work days on {day}",
                    ))
                last = day
        totals.append(EmployeeMinutes(
            employeeId=employee_id,
            minutes=sum(weeks.values()),
            weeks=[WeekMinutes(weekStart=week, minutes=minutes) for week, minutes in sorted(weeks.items())],
        ))

    unfilled = [
        UnfilledRequirement(
            shiftId=shift_id, requirementIndex=slot, required=required, assigned=coverage[shift_id, slot],
            eligible=len(problem.candidates[shift_id, slot]),
        )
        for shift_id, duty in problem.shifts.items()
        for slot, required in duty.positions.items()
        if coverage[shift_id, slot] < required
    ]
    return Validation(
        valid=not issues,
        complete=not issues and not unfilled,
        constraintViolations=issues,
        unfilledRequirements=unfilled,
        totalScheduledMinutes=sum(employee.minutes for employee in totals),
        minutesByEmployee=totals,
    )

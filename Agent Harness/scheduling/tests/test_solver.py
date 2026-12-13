from copy import deepcopy

import pytest
from ortools.sat.python import cp_model
from pydantic import ValidationError

from scheduler import solver
from scheduler.models import Assignment, Problem
from scheduler.problem import ProblemTimeError, prepare
from scheduler.validation import check

MON = "2026-11-23"
TUE = "2026-11-24"
SUN = "2026-11-29"


def employee(id="a", *, day="monday", start="00:00", end="24:00", hours=40, **extra):
    return {
        "employeeId": id, "name": id.upper(), "maxWeeklyHours": hours,
        "availability": [{"day": day, "start": start, "end": end}], **extra,
    }


def shift(id="opening", start="08:00", end="12:00", date=MON, count=1, **extra):
    return {"shiftId": id, "date": date, "start": start, "end": end, "requiredEmployees": count, **extra}


def problem(employees, shifts, **extra):
    return Problem.model_validate({
        "companyId": "coffee-shop", "timezone": "America/Los_Angeles",
        "period": {"startDate": MON, "endDate": SUN},
        "operatingHours": [{"day": "monday", "open": "08:00", "close": "17:00"}],
        "employees": employees, "shifts": shifts, **extra,
    })


def solve(data):
    prepared = prepare(data)
    out = solver.generate(prepared)
    audited = check(prepared, out.assignments)
    assert audited == out.validation
    assert audited.valid, audited.constraintViolations
    if out.solverStatus == "feasible":
        assert audited.complete
        assert len(out.assignments) == sum(s.requiredEmployees for s in data.shifts)
    return out


def assigned(result):
    return {(a.employeeId, a.shiftId, a.requirementIndex) for a in result.assignments}


def test_valid_deterministic_and_counts_staff_minutes():
    data = problem([employee("a"), employee("b")], [shift(count=2)])
    a, b = solve(data), solve(data)
    assert a.solverStatus == "feasible"
    assert assigned(a) == assigned(b) == {("a", "opening", None), ("b", "opening", None)}
    assert a.validation.totalScheduledMinutes == 480
    assert a.stats.fullStatus == "OPTIMAL"


@pytest.mark.parametrize("employees,shifts,rules", [
    ([employee()], [shift(), shift("overlap", "11:00", "13:00")], {}),
    ([employee(start="09:00")], [shift()], {}),
    ([employee(approvedTimeOff=[{"date": MON, "start": "10:00", "end": "11:00"}])], [shift()], {}),
    ([employee(hours=5)], [shift(), shift("late", "12:00", "16:00")], {}),
    ([employee(roles=["Barista"])], [shift(requirements=[{"role": "Manager", "count": 1}])], {}),
    ([employee()], [shift(), shift("late", "12:00", "16:00")], {"minRestMinutes": 30}),
    ([employee(availability=[{"day": d, "start": "08:00", "end": "12:00"} for d in ["monday", "tuesday"]])],
     [shift(), shift("tue", date=TUE)], {"maxConsecutiveDays": 1}),
])
def test_hard_constraints_make_full_coverage_infeasible(employees, shifts, rules):
    out = solve(problem(employees, shifts, constraints=rules))
    assert out.solverStatus == "infeasible"
    assert out.stats.fullStatus == "INFEASIBLE"
    assert out.draftStatus == "incomplete"
    assert not out.validation.complete
    assert out.validation.unfilledRequirements


def test_role_and_skill_positions_require_distinct_people():
    data = problem(
        [employee("a", roles=["tutor", "admin"], skills=["math"]), employee("b", roles=["Tutor"], skills=["Literacy"])],
        [shift(count=2, requirements=[{"role": "Admin", "count": 1}, {"role": "Tutor", "skills": ["MATH"], "count": 1}])],
    )
    out = solve(data)
    assert out.solverStatus == "infeasible"
    assert len(out.assignments) == 1
    assert sum(slot.required - slot.assigned for slot in out.validation.unfilledRequirements) == 1


def test_qualification_and_general_slots_do_not_double_count():
    out = solve(problem(
        [employee("a", roles=["admin"], skills=["first aid"]), employee("b", skills=["first aid"])],
        [shift(count=2, requirements=[{"role": "Admin", "count": 1}], requiredSkills=["First Aid"])],
    ))
    assert assigned(out) == {("a", "opening", 0), ("b", "opening", None)}


def test_best_effort_prioritizes_coverage_then_priority():
    shifts = [shift("one", priority=1), shift("important", priority=10), shift("later", "12:00", "14:00")]
    out = solve(problem([employee()], shifts))
    assert out.stats.diagnosticStatus == "OPTIMAL"
    assert assigned(out) == {("a", "important", None), ("a", "later", None)}


def test_priority_never_beats_more_covered_positions():
    shifts = [shift("important", "08:00", "12:00", priority=10),
              shift("first", "08:00", "10:00"), shift("second", "10:00", "12:00")]
    out = solve(problem([employee()], shifts))
    assert assigned(out) == {("a", "first", None), ("a", "second", None)}


def test_prefer_allowed_preference_and_disfavor_undesired_window():
    preferred = [{"day": "monday", "start": "08:00", "end": "12:00"}]
    out = solve(problem(
        [employee("a", preferredShifts=preferred), employee("b", undesiredShifts=preferred)],
        [shift()],
        weights={"fairness": 0, "preferredHours": 0, "shiftPreferences": 30, "undesirableShifts": 70, "fragmentation": 0},
    ))
    assert assigned(out) == {("a", "opening", None)}
    assert out.optimization.score == 0


def test_preferred_minimum_and_fairness_can_be_configured_independently():
    staff = [employee("a", minPreferredHours=8), employee("b")]
    shifts = [shift(), shift("late", "12:00", "16:00")]
    fair = solve(problem(staff, shifts, weights={"fairness": 100, "preferredHours": 0, "fragmentation": 0}))
    target = solve(problem(staff, shifts, weights={"fairness": 0, "preferredHours": 100, "fragmentation": 0}))
    assert [h.minutes for h in fair.validation.minutesByEmployee] == [240, 240]
    assert [h.minutes for h in target.validation.minutesByEmployee] == [480, 0]
    assert fair.optimization.components.fairness == 0
    assert target.optimization.components.preferredHours == 0


def test_fragmentation_cost_prefers_one_duty_per_day():
    out = solve(problem([employee("a"), employee("b")], [shift(), shift("later", "13:00", "15:00")],
                        weights={"fairness": 0, "fragmentation": 100}))
    assert len({a.employeeId for a in out.assignments}) == 2
    assert out.optimization.components.fragmentation == 0


def test_unknown_is_timeout_without_diagnostic_search(monkeypatch):
    def time_out(model, _limit):
        timed_out = cp_model.CpSolver()
        timed_out.parameters.max_time_in_seconds = 0
        return timed_out, timed_out.solve(model)

    monkeypatch.setattr(solver, "solve", time_out)
    out = solve(problem([employee()], [shift()]))
    assert out.solverStatus == "timeout"
    assert out.stats.fullStatus == "UNKNOWN"
    assert out.stats.diagnosticStatus is None
    assert out.draftStatus == "none"
    assert not out.assignments


def test_diagnostic_timeout_preserves_proven_full_infeasibility(monkeypatch):
    original = solver.solve

    def limited(model, limit):
        if limit == 750:
            timed_out = cp_model.CpSolver()
            timed_out.parameters.max_time_in_seconds = 0
            return timed_out, timed_out.solve(model)
        return original(model, limit)

    monkeypatch.setattr(solver, "solve", limited)
    out = solve(problem([employee()], [shift(count=2)]))
    assert out.solverStatus == "infeasible"
    assert out.stats.diagnosticStatus == "UNKNOWN"
    assert out.draftStatus == "none"


def test_overnight_work_and_time_off_use_two_local_days_and_two_weeks():
    overnight = shift("overnight", "22:00", "02:00", SUN)
    staff = employee(day="sunday", start="21:00", end="03:00", hours=2)
    out = solve(problem([staff], [overnight]))
    assert out.solverStatus == "feasible"
    assert [(str(w.weekStart), w.minutes) for w in out.validation.minutesByEmployee[0].weeks] == [
        (MON, 120), ("2026-11-30", 120),
    ]
    staff["approvedTimeOff"] = [{"date": "2026-11-30", "start": "01:00", "end": "03:00"}]
    blocked = solve(problem([staff], [overnight]))
    assert blocked.solverStatus == "infeasible"
    assert not blocked.assignments


def test_recurring_adjacent_windows_can_cover_overnight_work():
    staff = employee(availability=[
        {"day": "monday", "start": "22:00", "end": "24:00"},
        {"day": "tuesday", "start": "00:00", "end": "02:00"},
    ])
    duty = shift("overnight", "23:00", "02:00")
    assert solve(problem([staff], [duty])).validation.totalScheduledMinutes == 180
    staff["availabilityLimits"] = [{"date": TUE, "end": "01:00"}]
    assert solve(problem([staff], [duty])).solverStatus == "infeasible"


def test_overnight_counts_as_two_consecutive_local_work_days():
    out = solve(problem([employee(start="22:00", end="04:00")], [shift("night", "23:00", "03:00")],
                        constraints={"maxConsecutiveDays": 1}))
    assert out.solverStatus == "infeasible"
    assert not out.assignments


@pytest.mark.parametrize("date,minutes", [("2026-03-08", 180), ("2026-11-01", 300)])
def test_dst_elapsed_hours_use_real_time(date, minutes):
    staff = employee(day="sunday", start="00:00", end="05:00")
    data = problem([staff], [shift("dst", "00:00", "04:00", date=date)],
                   period={"startDate": date, "endDate": date})
    assert solve(data).validation.totalScheduledMinutes == minutes


@pytest.mark.parametrize("date,start,reason", [("2026-03-08", "02:10", "nonexistent"), ("2026-11-01", "01:10", "ambiguous")])
def test_dst_invalid_endpoint_is_rejected(date, start, reason):
    data = problem([employee()], [shift(start=start, date=date)], period={"startDate": date, "endDate": date})
    with pytest.raises(ProblemTimeError, match=reason):
        prepare(data)


def test_rest_uses_elapsed_time_during_a_clock_change():
    day = "2026-03-08"
    data = problem([employee(day="sunday")], [shift("before", "00:00", "01:00", day), shift("after", "03:00", "05:00", day)],
                   period={"startDate": day, "endDate": day}, constraints={"minRestMinutes": 90})
    assert solve(data).solverStatus == "infeasible"


def test_independent_validation_detects_invalid_assignment_refs_and_work_limits():
    staff = [employee(hours=3, roles=["Barista"]), employee("b", start="12:00")]
    shifts = [shift(), shift("overlap", "11:00", "13:00", requirements=[{"role": "Manager", "count": 1}])]
    data = prepare(problem(staff, shifts))
    proposed = [
        Assignment(employeeId="a", shiftId="opening", requirementIndex=None),
        Assignment(employeeId="a", shiftId="opening", requirementIndex=None),
        Assignment(employeeId="a", shiftId="overlap", requirementIndex=0),
        Assignment(employeeId="b", shiftId="opening", requirementIndex=None),
        Assignment(employeeId="z", shiftId="x", requirementIndex=None),
    ]
    result = check(data, proposed)
    assert not result.valid
    assert not result.complete
    assert {issue.code for issue in result.constraintViolations} == {
        "duplicate_assignment", "qualification", "unavailable", "overlap", "weekly_hours",
        "unknown_employee", "unknown_shift",
    }


@pytest.mark.parametrize("mutate", [
    lambda data: data.update(timezone="not/a/zone"),
    lambda data: data.update(period={"startDate": "2026-02-30", "endDate": "2026-03-02"}),
    lambda data: data["shifts"][0].update(requiredEmployees=0),
    lambda data: data["shifts"][0].update(phase="invented"),
    lambda data: data["shifts"][0].update(end="08:00"),
    lambda data: data["shifts"][0].update(requirements=[{"role": "Manager", "count": 2}]),
    lambda data: data["employees"].append(deepcopy(data["employees"][0])),
    lambda data: data["employees"][0].update(maxWeeklyHours="12"),
])
def test_invalid_problem_rejected(mutate):
    data = problem([employee()], [shift()]).model_dump(mode="json")
    mutate(data)
    with pytest.raises(ValidationError):
        Problem.model_validate(data)

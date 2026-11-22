"""Full-coverage CP-SAT model and a separate coverage diagnostic."""

import logging
from collections import defaultdict
from dataclasses import dataclass
from datetime import date
from time import perf_counter

from ortools.sat.python import cp_model

from .models import Assignment, GenerationResponse, Issue, ObjectiveComponents, Optimization, ShiftMinutes, Stats
from .problem import PreparedProblem
from .validation import check

logger = logging.getLogger(__name__)
SlotKey = tuple[str, int | None]
AssignmentKey = tuple[str, str, int | None]
Term = cp_model.LinearExpr | int


@dataclass
class Model:
    model: cp_model.CpModel
    slots: dict[AssignmentKey, cp_model.IntVar]
    components: dict[str, Term]


def make_model(problem: PreparedProblem, *, partial: bool) -> Model:
    model = cp_model.CpModel()
    slots: dict[AssignmentKey, cp_model.IntVar] = {}
    by_employee: dict[str, dict[str, cp_model.IntVar]] = defaultdict(dict)
    coverage_value: list[Term] = []
    priority_bound = sum(duty.shift.priority * duty.shift.requiredEmployees for duty in problem.shifts.values())
    constraints = problem.problem.constraints

    for shift_id, duty in problem.shifts.items():
        staff_slots: dict[str, list[cp_model.IntVar]] = defaultdict(list)
        for slot, count in duty.positions.items():
            coverage = []
            for employee_id in problem.candidates[shift_id, slot]:
                choice = model.new_bool_var(f"{employee_id}@{shift_id}:{slot}")
                slots[employee_id, shift_id, slot] = choice
                staff_slots[employee_id].append(choice)
                coverage.append(choice)
            if partial:
                model.add(sum(coverage) <= count)
                coverage_value.append((priority_bound + 1 + duty.shift.priority) * sum(coverage))
            else:
                model.add(sum(coverage) == count)
        for employee_id, choices in staff_slots.items():
            works = model.new_bool_var(f"{employee_id}@{shift_id}")
            model.add(sum(choices) == works)
            by_employee[employee_id][shift_id] = works

    weekly: dict[date, list[cp_model.IntVar]] = defaultdict(list)
    costs: dict[str, list[Term]] = {name: [] for name in ObjectiveComponents.model_fields}
    for employee_id, shifts in by_employee.items():
        staff = problem.employees[employee_id]
        intervals = []
        per_week: dict[date, list[Term]] = defaultdict(list)
        per_day: dict[date, list[cp_model.IntVar]] = defaultdict(list)
        for shift_id, works in shifts.items():
            duty = problem.shifts[shift_id]
            intervals.append(model.new_optional_fixed_size_interval_var(
                duty.span.start, duty.span.minutes + constraints.minRestMinutes, works, f"{employee_id}/{shift_id}"
            ))
            for week, minutes in duty.weeks.items():
                per_week[week].append(minutes * works)
            for day in duty.days:
                per_day[day].append(works)
            if not partial:
                if staff.employee.preferredShifts and not any(span.contains(duty.span) for span in staff.preferred):
                    costs["shiftPreferences"].append(works)
                if any(span.overlaps(duty.span) for span in staff.undesired):
                    costs["undesirableShifts"].append(works)
        model.add_no_overlap(intervals)

        for week, minutes in per_week.items():
            worked = model.new_int_var(0, staff.max_minutes, f"minutes:{employee_id}:{week}")
            model.add(worked == sum(minutes))
            if partial:
                continue
            if staff.preferred_minutes:
                shortfall = model.new_int_var(0, staff.preferred_minutes, f"shortfall:{employee_id}:{week}")
                model.add_max_equality(shortfall, [0, staff.preferred_minutes - worked])
                costs["preferredHours"].append(shortfall)
            utilization = model.new_int_var(0, 100, f"utilization:{employee_id}:{week}")
            model.add_division_equality(utilization, 100 * worked, staff.max_minutes)
            weekly[week].append(utilization)

        if constraints.maxConsecutiveDays is not None or not partial:
            day_worked: dict[date, cp_model.IntVar] = {}
            for day, shifts_on_day in per_day.items():
                any_shift = model.new_bool_var(f"worked:{employee_id}:{day}")
                model.add_max_equality(any_shift, shifts_on_day)
                day_worked[day] = any_shift
                if not partial:
                    costs["fragmentation"].append(sum(shifts_on_day) - any_shift)
            if (limit := constraints.maxConsecutiveDays) is not None:
                for offset in range(len(problem.dates) - limit):
                    days = problem.dates[offset:offset + limit + 1]
                    model.add(sum(day_worked.get(day, 0) for day in days) <= limit)

    if partial:
        model.maximize(sum(coverage_value))
        return Model(model, slots, {})

    for week, utilization in weekly.items():
        if len(utilization) < 2:
            continue
        mean = model.new_int_var(0, 100, f"mean-utilization:{week}")
        model.add_division_equality(mean, sum(utilization), len(utilization))
        for i, value in enumerate(utilization):
            deviation = model.new_int_var(0, 100, f"utilization-deviation:{week}:{i}")
            model.add_abs_equality(deviation, value - mean)
            costs["fairness"].append(deviation)

    components = {name: sum(terms) for name, terms in costs.items()}
    model.minimize(sum(term * getattr(problem.problem.weights, name) for name, term in components.items()))
    return Model(model, slots, components)


def solve(model: cp_model.CpModel, limit_ms: int) -> tuple[cp_model.CpSolver, cp_model.CpSolverStatus]:
    solver = cp_model.CpSolver()
    solver.parameters.num_workers = 1
    solver.parameters.random_seed = 0
    solver.parameters.max_deterministic_time = limit_ms / 1000
    solver.parameters.max_time_in_seconds = limit_ms / 1000
    status = solver.solve(model)
    return solver, status


def extract(model: Model, solver: cp_model.CpSolver) -> list[Assignment]:
    return [
        Assignment(employeeId=employee_id, shiftId=shift_id, requirementIndex=slot)
        for (employee_id, shift_id, slot), choice in model.slots.items()
        if solver.boolean_value(choice)
    ]


def generate(problem: PreparedProblem) -> GenerationResponse:
    started = perf_counter()
    data = problem.problem
    assignments: list[Assignment] = []
    diagnostics: list[Issue] = []
    status = "error"
    draft = "none"
    full_status = "ERROR"
    diagnostic_status = None
    branches = 0
    optimization = None

    try:
        full = make_model(problem, partial=False)
        solver, outcome = solve(full.model, data.options.solveTimeLimitMs)
        full_status = solver.status_name(outcome)
        branches = solver.num_branches

        if outcome in (cp_model.OPTIMAL, cp_model.FEASIBLE):
            status, draft = "feasible", "complete"
            assignments = extract(full, solver)
            components = ObjectiveComponents(**{name: solver.value(term) for name, term in full.components.items()})
            score = sum(cost * getattr(data.weights, name) for name, cost in components.model_dump().items())
            optimization = Optimization(score=score, optimal=outcome == cp_model.OPTIMAL, components=components)
        elif outcome == cp_model.INFEASIBLE:
            status = "infeasible"
            partial = make_model(problem, partial=True)
            solver, outcome = solve(partial.model, data.options.diagnosticTimeLimitMs)
            diagnostic_status = solver.status_name(outcome)
            branches += solver.num_branches
            if outcome in (cp_model.OPTIMAL, cp_model.FEASIBLE):
                draft = "incomplete"
                assignments = extract(partial, solver)
                if outcome == cp_model.FEASIBLE:
                    diagnostics.append(Issue(
                        code="diagnostic_limit",
                        message="The coverage search reached its limit with a valid partial solution. More positions may be fillable.",
                    ))
            else:
                diagnostics.append(Issue(code="no_diagnostic_draft", message="The coverage search returned no draft."))
        elif outcome == cp_model.UNKNOWN:
            status = "timeout"
            diagnostics.append(Issue(
                code="solve_timeout", message="The search reached its limit without a full solution or proof."
            ))
        else:
            diagnostics.append(Issue(code="solver_error", message=f"CP-SAT returned {full_status}."))

        validation = check(problem, assignments)
        if not validation.valid or validation.complete != (draft == "complete"):
            raise RuntimeError(f"Generated assignments failed verification: {validation.constraintViolations}")
    except Exception:
        logger.exception("Scheduling solve failed")
        status, draft = "error", "none"
        assignments = []
        optimization = None
        validation = check(problem, assignments)
        diagnostics = [Issue(code="solver_error", message="The scheduler could not produce a verified result.")]

    if status == "infeasible":
        for shortage in validation.unfilledRequirements:
            if draft == "none":
                break
            if shortage.eligible < shortage.required:
                reason = f"Only {shortage.eligible} eligible staff for {shortage.required} positions."
                code = "insufficient_candidates"
            else:
                reason = "Eligible staff are limited by competing shifts, qualifications or work limits."
                code = "competing_constraints"
            diagnostics.append(Issue(code=code, message=reason, shiftId=shortage.shiftId))

    return GenerationResponse(
        companyId=data.companyId, period=data.period, solverStatus=status, draftStatus=draft,
        assignments=assignments,
        shiftMinutes=[ShiftMinutes(shiftId=shift_id, minutes=duty.span.minutes) for shift_id, duty in problem.shifts.items()],
        diagnostics=diagnostics, validation=validation, optimization=optimization,
        stats=Stats(
            durationMs=round((perf_counter() - started) * 1000, 2), fullStatus=full_status,
            diagnosticStatus=diagnostic_status, branches=branches,
        ),
    )

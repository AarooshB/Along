"""Resolve wall-clock input into one timeline, shared by the solver and validator."""

from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from zoneinfo import ZoneInfo

from .models import WEEKDAYS, Employee, Problem, Shift, WeeklyWindow

DAY = timedelta(days=1)
MINUTE = timedelta(minutes=1)
EPOCH = datetime(1970, 1, 1, tzinfo=UTC)


@dataclass(frozen=True, order=True)
class Interval:
    start: int
    end: int

    @property
    def minutes(self) -> int:
        return self.end - self.start

    def overlaps(self, other: "Interval") -> bool:
        return self.start < other.end and other.start < self.end

    def contains(self, other: "Interval") -> bool:
        return self.start <= other.start and other.end <= self.end


class ProblemTimeError(ValueError):
    def __init__(self, path: str, message: str):
        super().__init__(message)
        self.path = path


def wall_clock(day: date, value: str) -> datetime:
    if value == "24:00":
        return datetime.combine(day + DAY, time.min)
    return datetime.combine(day, time.fromisoformat(value))


def instants(local: datetime, tz: ZoneInfo) -> set[datetime]:
    candidates = {local.replace(tzinfo=tz, fold=fold).astimezone(UTC) for fold in (0, 1)}
    return {value for value in candidates if value.astimezone(tz).replace(tzinfo=None) == local}


def minute_of(instant: datetime, path: str) -> int:
    elapsed = instant - EPOCH
    if elapsed % MINUTE:
        raise ProblemTimeError(path, "This historical timezone offset is not minute-aligned")
    return elapsed // MINUTE


def local_minute(day: date, value: str, tz: ZoneInfo, path: str) -> int:
    candidates = instants(wall_clock(day, value), tz)
    if len(candidates) != 1:
        problem = "ambiguous" if candidates else "nonexistent"
        raise ProblemTimeError(path, f"{day} {value} in {tz.key} is {problem} during a clock change")
    return minute_of(candidates.pop(), path)


def day_boundary(day: date, tz: ZoneInfo) -> int:
    # Internal day and week boundaries use the first real instant of the local day.
    local = datetime.combine(day, time.min)
    while not (candidates := instants(local, tz)):
        local += MINUTE
    return minute_of(min(candidates), "period")


def interval(day: date, start: str | None, end: str | None, tz: ZoneInfo, path: str) -> Interval:
    overnight = (end or "24:00") < (start or "00:00")
    left = day_boundary(day, tz) if start is None else local_minute(day, start, tz, f"{path}.start")
    right = (
        day_boundary(day + DAY, tz) if end is None
        else local_minute(day + DAY if overnight else day, end, tz, f"{path}.end")
    )
    if right <= left:
        raise ProblemTimeError(path, "Window has no elapsed time")
    return Interval(left, right)


def windows(
    entries: list[WeeklyWindow], days: list[date], tz: ZoneInfo, path: str
) -> list[Interval]:
    return [
        interval(day, entry.start, entry.end, tz, f"{path}.{i}")
        for i, entry in enumerate(entries)
        for day in days
        if WEEKDAYS[day.weekday()] == entry.day
    ]


def merge(intervals: list[Interval]) -> list[Interval]:
    merged: list[Interval] = []
    for span in sorted(intervals):
        if merged and span.start <= merged[-1].end:
            merged[-1] = Interval(merged[-1].start, max(merged[-1].end, span.end))
        else:
            merged.append(span)
    return merged


@dataclass(frozen=True)
class Staff:
    employee: Employee
    roles: set[str]
    skills: set[str]
    available: list[Interval]
    time_off: list[Interval]
    unavailable: list[Interval]
    limits: dict[date, list[Interval]]
    preferred: list[Interval]
    undesired: list[Interval]
    max_minutes: int
    preferred_minutes: int


@dataclass(frozen=True)
class Duty:
    shift: Shift
    span: Interval
    days: dict[date, Interval]
    weeks: dict[date, int]
    positions: dict[int | None, int]
    required_skills: set[str]
    qualifications: dict[int | None, tuple[str | None, set[str]]]


@dataclass(frozen=True)
class PreparedProblem:
    problem: Problem
    employees: dict[str, Staff]
    shifts: dict[str, Duty]
    candidates: dict[tuple[str, int | None], list[str]]
    dates: list[date]


def prepare(problem: Problem) -> PreparedProblem:
    tz = ZoneInfo(problem.timezone)
    duties: dict[str, Duty] = {}
    dates: set[date] = set()
    for i, shift in enumerate(problem.shifts):
        span = interval(shift.date, shift.start, shift.end, tz, f"shifts.{i}")
        days: dict[date, Interval] = {}
        weeks: dict[date, int] = {}
        for day in (shift.date, shift.date + DAY):
            start = max(span.start, day_boundary(day, tz))
            end = min(span.end, day_boundary(day + DAY, tz))
            if start < end:
                days[day] = Interval(start, end)
                monday = day - timedelta(days=day.weekday())
                weeks[monday] = weeks.get(monday, 0) + end - start
        positions = {j: requirement.count for j, requirement in enumerate(shift.requirements)}
        qualifications = {
            j: (entry.role.casefold() if entry.role else None, {skill.casefold() for skill in entry.skills})
            for j, entry in enumerate(shift.requirements)
        }
        generic = shift.requiredEmployees - sum(positions.values())
        if generic:
            positions[None] = generic
            qualifications[None] = (None, set())
        duties[shift.shiftId] = Duty(
            shift, span, days, weeks, positions, {skill.casefold() for skill in shift.requiredSkills}, qualifications
        )
        dates.update(days)

    days_with_shifts = sorted(dates)
    # A prior evening's overnight availability can cover an early shift.
    recurring_days = sorted(dates | {day - DAY for day in dates})
    employees: dict[str, Staff] = {}
    for i, employee in enumerate(problem.employees):
        path = f"employees.{i}"
        time_off = [
            interval(entry.date, entry.start, entry.end, tz, f"{path}.approvedTimeOff.{j}")
            for j, entry in enumerate(employee.approvedTimeOff)
            if entry.date in recurring_days
        ]
        unavailable = [
            interval(entry.date, entry.start, entry.end, tz, f"{path}.unavailability.{j}")
            for j, entry in enumerate(employee.unavailability)
            if entry.date in recurring_days
        ]
        limits = {
            day: [
                interval(day, entry.start, entry.end, tz, f"{path}.availabilityLimits.{j}")
                for j, entry in enumerate(employee.availabilityLimits)
                if entry.date in (None, day)
            ]
            for day in days_with_shifts
        }
        employees[employee.employeeId] = Staff(
            employee=employee,
            roles={role.casefold() for role in employee.roles},
            skills={skill.casefold() for skill in employee.skills},
            available=merge(windows(employee.availability, recurring_days, tz, f"{path}.availability")),
            time_off=time_off,
            unavailable=unavailable,
            limits=limits,
            preferred=merge(windows(employee.preferredShifts, recurring_days, tz, f"{path}.preferredShifts")),
            undesired=windows(employee.undesiredShifts, recurring_days, tz, f"{path}.undesiredShifts"),
            max_minutes=int(employee.maxWeeklyHours * 60 + 1e-8),
            preferred_minutes=int(employee.minPreferredHours * 60 + 1e-8),
        )

    ordered_staff = dict(sorted(employees.items()))
    ordered_duties = dict(sorted(duties.items(), key=lambda item: (item[1].span.start, item[0])))
    candidates: dict[tuple[str, int | None], list[str]] = {}
    for shift_id, duty in ordered_duties.items():
        available = [
            employee_id for employee_id, staff in ordered_staff.items()
            if availability_issue(staff, duty) is None
            and all(minutes <= staff.max_minutes for minutes in duty.weeks.values())
        ]
        for slot in duty.positions:
            candidates[shift_id, slot] = [
                employee_id for employee_id in available if qualified(ordered_staff[employee_id], duty, slot)
            ]
    first, last = days_with_shifts[0], days_with_shifts[-1]
    all_days = [first + i * DAY for i in range((last - first).days + 1)]
    return PreparedProblem(problem, ordered_staff, ordered_duties, candidates, all_days)


def qualified(staff: Staff, duty: Duty, slot: int | None) -> bool:
    role, skills = duty.qualifications[slot]
    return (role is None or role in staff.roles) and (duty.required_skills | skills) <= staff.skills


def availability_issue(staff: Staff, duty: Duty) -> tuple[str, str] | None:
    if any(span.overlaps(duty.span) for span in staff.time_off):
        return "approved_time_off", "has approved time off"
    if any(span.overlaps(duty.span) for span in staff.unavailable):
        return "unavailable", "has a one-off absence"
    if not any(span.contains(duty.span) for span in staff.available):
        return "unavailable", "is outside recurring availability"
    if any(not limit.contains(segment) for day, segment in duty.days.items() for limit in staff.limits[day]):
        return "availability_limit", "is outside the temporary availability limit"
    return None

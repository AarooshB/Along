from datetime import date
from typing import Annotated, Literal, Self
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

Weekday = Literal["monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday"]
WEEKDAYS = ("monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday")
Text = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=160)]
ClockTime = Annotated[str, StringConstraints(pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]
EndTime = Annotated[str, StringConstraints(pattern=r"^(?:(?:[01][0-9]|2[0-3]):[0-5][0-9]|24:00)$")]
Int = Annotated[int, Field(strict=True, ge=0)]
Weight = Annotated[Int, Field(le=100)]
Hours = Annotated[float, Field(strict=True, ge=0, le=168)]


def parse_date(value: object) -> date:
    if isinstance(value, date) and type(value) is date:
        parsed = value
    elif isinstance(value, str):
        parsed = date.fromisoformat(value)
        if value != parsed.isoformat():
            raise ValueError("Expected a date in YYYY-MM-DD format")
    else:
        raise ValueError("Expected a date in YYYY-MM-DD format")
    # Leave room for overnight shifts and local week boundaries at the ends of the calendar.
    if not 2 <= parsed.year <= 9998:
        raise ValueError("Date year must be in 0002–9998")
    return parsed


LocalDate = Annotated[date, BeforeValidator(parse_date)]


class JsonModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Period(JsonModel):
    startDate: LocalDate
    endDate: LocalDate

    @model_validator(mode="after")
    def check_span(self) -> Self:
        if not 0 <= (self.endDate - self.startDate).days < 28:
            raise ValueError("Period must contain 1 to 28 days")
        return self


class WeeklyWindow(JsonModel):
    day: Weekday
    start: ClockTime
    end: EndTime

    @model_validator(mode="after")
    def check_length(self) -> Self:
        if self.start == self.end:
            raise ValueError("Window start and end must differ")
        return self


class OperatingHours(JsonModel):
    day: Weekday
    open: ClockTime | None
    close: EndTime | None

    @model_validator(mode="after")
    def check_hours(self) -> Self:
        if (self.open is None) != (self.close is None):
            raise ValueError("Set open and close together, or set both to null")
        if self.open is not None and self.open == self.close:
            raise ValueError("Opening and closing times must differ")
        return self


class DateWindow(JsonModel):
    date: LocalDate
    start: ClockTime | None = None
    end: EndTime | None = None

    @model_validator(mode="after")
    def check_length(self) -> Self:
        if (self.start or "00:00") == (self.end or "24:00"):
            raise ValueError("Window start and end must differ")
        return self


class AvailabilityLimit(JsonModel):
    date: LocalDate | None = None
    start: ClockTime | None = None
    end: EndTime | None = None

    @model_validator(mode="after")
    def check_length(self) -> Self:
        if self.start is None and self.end is None:
            raise ValueError("Provide at least one time boundary")
        if (self.start or "00:00") >= (self.end or "24:00"):
            raise ValueError("Availability limits must be within one day, with start before end")
        return self


class Employee(JsonModel):
    employeeId: Text
    name: Text
    roles: list[Text] = Field(default_factory=list, max_length=30)
    skills: list[Text] = Field(default_factory=list, max_length=30)
    minPreferredHours: Hours = 0
    maxWeeklyHours: Hours
    availability: list[WeeklyWindow] = Field(max_length=56)
    approvedTimeOff: list[DateWindow] = Field(default_factory=list, max_length=100)
    unavailability: list[DateWindow] = Field(default_factory=list, max_length=100)
    availabilityLimits: list[AvailabilityLimit] = Field(default_factory=list, max_length=100)
    preferredShifts: list[WeeklyWindow] = Field(default_factory=list, max_length=56)
    undesiredShifts: list[WeeklyWindow] = Field(default_factory=list, max_length=56)

    @model_validator(mode="after")
    def check_hours(self) -> Self:
        if self.minPreferredHours > self.maxWeeklyHours:
            raise ValueError("Preferred minimum hours cannot exceed the weekly maximum")
        return self


class Requirement(JsonModel):
    role: Text | None = None
    skills: list[Text] = Field(default_factory=list, max_length=30)
    count: Annotated[Int, Field(ge=1, le=50)]

    @model_validator(mode="after")
    def check_qualifications(self) -> Self:
        if self.role is None and not self.skills:
            raise ValueError("A requirement needs a role or skills")
        return self


class Shift(JsonModel):
    shiftId: Text
    date: LocalDate
    start: ClockTime
    end: EndTime
    requiredEmployees: Annotated[Int, Field(ge=1, le=50)]
    requirements: list[Requirement] = Field(default_factory=list, max_length=20)
    requiredSkills: list[Text] = Field(default_factory=list, max_length=30)
    label: Text | None = None
    priority: Annotated[Int, Field(ge=1, le=10)] = 1

    @model_validator(mode="after")
    def check_shift(self) -> Self:
        if self.start == self.end:
            raise ValueError("Shift start and end must differ")
        if sum(item.count for item in self.requirements) > self.requiredEmployees:
            raise ValueError("Reserved positions cannot exceed requiredEmployees")
        return self


class Constraints(JsonModel):
    minRestMinutes: Annotated[Int, Field(le=10_080)] = 0
    maxConsecutiveDays: Annotated[Int, Field(ge=1, le=29)] | None = None


class Weights(JsonModel):
    fairness: Weight = 4
    preferredHours: Weight = 2
    shiftPreferences: Weight = 25
    undesirableShifts: Weight = 45
    fragmentation: Weight = 35


class Options(JsonModel):
    solveTimeLimitMs: Annotated[Int, Field(ge=1, le=5000)] = 2000
    diagnosticTimeLimitMs: Annotated[Int, Field(ge=1, le=2000)] = 750


class Problem(JsonModel):
    companyId: Text
    timezone: Text
    period: Period
    operatingHours: list[OperatingHours] = Field(max_length=7)
    employees: list[Employee] = Field(min_length=1, max_length=75)
    shifts: list[Shift] = Field(min_length=1, max_length=160)
    constraints: Constraints = Field(default_factory=Constraints)
    weights: Weights = Field(default_factory=Weights)
    options: Options = Field(default_factory=Options)

    @field_validator("timezone")
    @classmethod
    def check_timezone(cls, value: str) -> str:
        try:
            ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError) as exc:
            raise ValueError("Expected an IANA timezone such as America/Los_Angeles") from exc
        return value

    @model_validator(mode="after")
    def check_problem(self) -> Self:
        for ids, label in (
            ([employee.employeeId for employee in self.employees], "employeeId"),
            ([shift.shiftId for shift in self.shifts], "shiftId"),
            ([entry.day for entry in self.operatingHours], "operating-hours weekday"),
        ):
            if len(set(ids)) != len(ids):
                raise ValueError(f"Duplicate {label}")
        if sum(shift.requiredEmployees for shift in self.shifts) > 500:
            raise ValueError("At most 500 positions are supported")
        for shift in self.shifts:
            if not self.period.startDate <= shift.date <= self.period.endDate:
                raise ValueError(f"Shift {shift.shiftId} starts outside the period")
        return self


class Assignment(JsonModel):
    shiftId: Text
    employeeId: Text
    requirementIndex: Int | None


class ValidationRequest(JsonModel):
    problem: Problem
    assignments: list[Assignment] = Field(max_length=1000)


class Issue(JsonModel):
    code: str
    message: str
    shiftId: str | None = None
    employeeId: str | None = None


class UnfilledRequirement(JsonModel):
    shiftId: str
    requirementIndex: int | None
    required: int
    assigned: int
    eligible: int


class WeekMinutes(JsonModel):
    weekStart: date
    minutes: int


class EmployeeMinutes(JsonModel):
    employeeId: str
    minutes: int
    weeks: list[WeekMinutes]


class Validation(JsonModel):
    valid: bool
    complete: bool
    constraintViolations: list[Issue]
    unfilledRequirements: list[UnfilledRequirement]
    totalScheduledMinutes: int
    minutesByEmployee: list[EmployeeMinutes]


class ValidationResponse(JsonModel):
    companyId: str
    period: Period
    validation: Validation


class ObjectiveComponents(JsonModel):
    fairness: int
    preferredHours: int
    shiftPreferences: int
    undesirableShifts: int
    fragmentation: int


class Optimization(JsonModel):
    score: int
    optimal: bool
    components: ObjectiveComponents


class Stats(JsonModel):
    durationMs: float
    fullStatus: str
    diagnosticStatus: str | None = None
    branches: int


class ShiftMinutes(JsonModel):
    shiftId: str
    minutes: int


class GenerationResponse(ValidationResponse):
    solverStatus: Literal["feasible", "infeasible", "timeout", "error"]
    draftStatus: Literal["complete", "incomplete", "none"]
    assignments: list[Assignment]
    shiftMinutes: list[ShiftMinutes]
    diagnostics: list[Issue]
    optimization: Optimization | None
    stats: Stats

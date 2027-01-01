import type { SolverProblem } from "../../adapters/scheduling";
import type { ScheduleDraft, ShiftSwapRequest, ShiftSwapTarget } from "../../contracts";
import type { ScheduleCheck, SolverAssignment } from "../../contracts/schedulingSchemas";
import { SwapRefusal } from "../../scheduling/swaps";
import { addDays, dateInTimezone, isValidDate, WEEKDAYS, weekdayOf, zonedToUtc } from "../../util/dates";
import { resolveRelativeDate } from "../../utility/dateTime";
import type { DraftSource } from "./draftStore";

const normalize = (s: string) => s.normalize("NFC").replace(/’/g, "'").toLowerCase().trim().replace(/\s+/g, " ");

function resolveDate(day: string, { startDate, endDate }: SolverProblem["period"], today: string): string {
  const weekday = WEEKDAYS.find(d => d === day.toLowerCase());
  if (weekday) {
    const offset = (WEEKDAYS.indexOf(weekday) - WEEKDAYS.indexOf(weekdayOf(startDate)) + 7) % 7;
    const date = addDays(startDate, offset);
    if (addDays(date, 7) <= endDate) throw new SwapRefusal(`There’s more than one ${weekday} in the draft. Give the exact dates as YYYY-MM-DD.`);
    day = date;
  } else if (!isValidDate(day)) day = resolveRelativeDate(day, today)?.date ?? "";
  if (!isValidDate(day) || day < startDate || day > endDate) {
    throw new SwapRefusal(`Give dates in the latest draft, ${startDate} through ${endDate}.`);
  }
  return day;
}

function resolveShift({ problem, assignments }: DraftSource, target: ShiftSwapTarget, today: string) {
  const name = normalize(target.employee);
  const people = problem.employees.filter((e) =>
    normalize(e.employeeId) === name || normalize(e.name) === name || normalize(e.name).split(" ")[0] === name);
  if (people.length !== 1) {
    throw new SwapRefusal(people.length
      ? "More than one person matches that name. Give both full names or employee IDs."
      : "I couldn’t match both names to the latest draft. Give both full names or employee IDs.");
  }
  const person = people[0];
  const date = resolveDate(target.day, problem.period, today);
  const duties = problem.shifts.filter((s) => s.date === date && (!target.start || s.start === target.start) &&
    assignments.some(a => a.shiftId === s.shiftId && a.employeeId === person.employeeId));
  if (!duties.length) throw new SwapRefusal(`${person.name} has no matching shift on ${date} in the latest draft.`);
  if (duties.length !== 1) throw new SwapRefusal(`${person.name} has multiple shifts on ${date}. Specify the start time, like “${person.name} ${date} at ${duties[0].start}”.`);
  const shift = duties[0];
  const index = assignments.findIndex(a => a.shiftId === shift.shiftId && a.employeeId === person.employeeId);
  const startsAt = zonedToUtc(date, shift.start, problem.timezone).getTime();
  return { person, shift, index, startsAt, when: `${date} ${shift.start}–${shift.end}` };
}

/** Keep each position (shiftId and requirementIndex) fixed. Only the two assignees may change. */
export function planSwap(draft: ScheduleDraft, source: DraftSource, pair: ShiftSwapRequest, now: Date) {
  // The manager acts on the displayed draft. A valid but different input snapshot
  // would make this swap silently replace assignments they never asked to change.
  const shown = draft.result.assignments.map(s => [s.shiftId, s.date, s.start, s.end, s.employeeIds]);
  const stored = source.problem.shifts.map(s => [s.shiftId, s.date, s.start, s.end,
    source.assignments.filter(a => a.shiftId === s.shiftId).map(a => a.employeeId)]);
  if (JSON.stringify(shown) !== JSON.stringify(stored) || draft.result.timezone !== source.problem.timezone) {
    throw new SwapRefusal("The draft and its input snapshot disagree. Generate a fresh draft first.");
  }
  const today = dateInTimezone(now, source.problem.timezone);
  const [a, b] = pair.map(target => resolveShift(source, target, today));
  if (a.person.employeeId === b.person.employeeId) throw new SwapRefusal("Choose two different employees.");
  if (a.shift.shiftId === b.shift.shiftId) throw new SwapRefusal("They’re already on the same shift.");
  const assignments = source.assignments.map((row, i) => {
    if (i === a.index) return { ...row, employeeId: b.person.employeeId };
    if (i === b.index) return { ...row, employeeId: a.person.employeeId };
    return row;
  });
  return {
    assignments,
    description: `${a.person.name} takes ${b.when} and ${b.person.name} takes ${a.when} (${source.problem.timezone}).`,
    checkFuture(now: Date) {
      if (!(Math.min(a.startsAt, b.startsAt) > now.getTime())) throw new SwapRefusal("Both shifts must start in the future.");
    },
  };
}

const REASONS: Record<string, string> = {
  overlap: "overlapping shifts", minimum_rest: "insufficient time between shifts",
  qualification: "a missing role or skill", weekly_hours: "the weekly hours limit",
  consecutive_days: "the consecutive workdays limit", duplicate_assignment: "a duplicate assignment",
  approved_time_off: "approved time off", unavailable: "staff availability or an absence",
  availability_limit: "an availability restriction",
};

/** A successful HTTP response may still describe an infeasible swap. Cross-check the
 * reported minutes against the original shift lengths before reusing them in the new draft. */
export function checkSwap(draft: ScheduleDraft, assignments: SolverAssignment[], check: ScheduleCheck) {
  if (!check.valid || !check.complete || check.constraintViolations.length || check.unfilledRequirements.length) {
    const code = check.constraintViolations[0]?.code;
    const reason = Object.hasOwn(REASONS, code) ? REASONS[code] : "a coverage or staffing constraint";
    throw new SwapRefusal(`That swap conflicts with ${reason}.`);
  }
  const shiftMinutes = draft.result.assignments.map(s => ({ shiftId: s.shiftId, minutes: Math.round(s.hours * 60) }));
  const duration = new Map(shiftMinutes.map(s => [s.shiftId, s.minutes]));
  const expected = new Map(draft.result.hoursByEmployee.map(e => [e.employeeId, 0]));
  for (const a of assignments) expected.set(a.employeeId, expected.get(a.employeeId)! + duration.get(a.shiftId)!);
  const mismatch = () => new SwapRefusal("I couldn’t verify the new hours against this draft. Generate a fresh draft first.");
  for (const e of check.minutesByEmployee) {
    if (expected.get(e.employeeId) !== e.minutes) throw mismatch();
    expected.delete(e.employeeId);
  }
  if (expected.size) throw mismatch();
  return shiftMinutes;
}

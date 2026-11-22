import { addDays, weekdayOf } from "../../util/dates";
import type { AvailabilityLimit, DateUnavailability, SchedulePreference, ScheduleRequest } from "../../contracts";
import type { ExtractedConstraint, IntakeResult } from "./types";

/**
 * Concrete dates for a constraint. A weekday becomes one dated entry per matching day, because the
 * scheduling service rejects a weekday that occurs more than once in a multi-week period.
 * No date and no weekday → one entry without a date (every day).
 */
function datesFor(c: ExtractedConstraint, period: IntakeResult["period"]): { date?: string }[] {
  if (c.date) return [{ date: c.date }];
  if (!c.weekday) return [{}];
  const out: { date: string }[] = [];
  for (let d = period.weekStart; d <= period.periodEnd; d = addDays(d, 1)) {
    if (weekdayOf(d) === c.weekday) out.push({ date: d });
  }
  return out;
}

/**
 * Build a ScheduleRequest from validated constraints: "apply" ones, plus "needs_confirmation" ones the
 * manager confirmed by id (only when they resolved to one employee). Never rejected, never swap/cover.
 */
export function toScheduleRequest(
  constraints: ExtractedConstraint[],
  period: IntakeResult["period"],
  confirmedIds: string[] = [],
): ScheduleRequest {
  const confirmed = new Set(confirmedIds);
  const unavailability: DateUnavailability[] = [];
  const availabilityLimits: AvailabilityLimit[] = [];
  const preferences: SchedulePreference[] = [];

  for (const c of constraints) {
    const usable = c.status === "apply" || (c.status === "needs_confirmation" && confirmed.has(c.id));
    if (!usable || !c.employeeId || !c.employeeName || c.kind === "swap_or_cover") continue;
    if (c.kind === "unavailable" && !c.date && !c.weekday) continue;
    const window = { ...(c.start ? { start: c.start } : {}), ...(c.end ? { end: c.end } : {}) };
    const employee = c.employeeName;
    for (const when of datesFor(c, period)) {
      if (c.kind === "unavailable") unavailability.push({ employee, ...when, ...window });
      else if (c.kind === "available_only") availabilityLimits.push({ employee, ...when, ...window });
      else preferences.push({ employee, kind: c.kind, ...when, ...window });
    }
  }

  return {
    weekStart: period.weekStart,
    periodEnd: period.periodEnd,
    ...(unavailability.length ? { unavailability } : {}),
    ...(availabilityLimits.length ? { availabilityLimits } : {}),
    ...(preferences.length ? { preferences } : {}),
  };
}

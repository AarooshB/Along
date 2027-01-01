import type { Weekday } from "../contracts";
import type { PrivateCheck } from "./briefing";
import { addDays, dateInTimezone, wallInstants, WEEKDAYS, weekdayOf } from "../util/dates";

/** A company-local wall clock, anchored to a day of the week. No server-zone arithmetic. */
export type ReminderRepeat = { timezone: string; time: string; days: Weekday[]; check?: PrivateCheck; since?: string };

export function repeatDays(piece: string): Weekday[] | undefined {
  const what = piece.trim().toLowerCase().replace(/\s+/g, " ");
  if (/^(?:daily|(?:each|every) (?:day|morning|afternoon|evening))$/.test(what)) return [...WEEKDAYS];
  if (/^(?:(?:each|every) weekday|weekdays)$/.test(what)) return WEEKDAYS.slice(0, 5);
  const prefix = /^(?:every|each|weekly on) ([a-z]{3})/.exec(what)?.[1];
  const day = prefix && WEEKDAYS.find((d) => d.startsWith(prefix));
  return day ? [day] : undefined;
}

export function repeatLabel(r: ReminderRepeat): string {
  if (r.days.length === 7) return "every day";
  if (r.days.length === 5) return "every weekday";
  return "every " + r.days[0][0].toUpperCase() + r.days[0].slice(1);
}

/**
 * After downtime we want one late reminder and one future occurrence, never a burst.
 * A skipped local minute is skipped for that day. During a repeated hour use only the
 * first occurrence, even when the worker comes back during the second occurrence.
 */
export function nextOccurrence(r: ReminderRepeat, after: Date): Date | undefined {
  const local = dateInTimezone(after, r.timezone);
  for (let delta = 0; delta <= 14; delta++) {
    const day = addDays(local, delta);
    if (!r.days.includes(weekdayOf(day))) continue;
    const [first] = wallInstants(day, r.time, r.timezone);
    if (first !== undefined && first > after.getTime()) return new Date(first);
  }
}

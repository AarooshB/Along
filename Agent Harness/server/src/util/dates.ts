import type { Weekday } from "../contracts";

export const WEEKDAYS: Weekday[] = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
];

export const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
export const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** "HH:MM" -> minutes since midnight. Accepts "24:00" as end-of-day. */
export function toMinutes(time: string): number {
  if (time === "24:00") return 24 * 60;
  if (!TIME_RE.test(time)) throw new Error(`Invalid time "${time}" (expected HH:MM)`);
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

export function isValidDate(date: string): boolean {
  if (!DATE_RE.test(date)) return false;
  const d = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === date;
}

/** Weekday of a calendar date (timezone-independent). */
export function weekdayOf(date: string): Weekday {
  const jsDay = new Date(`${date}T00:00:00Z`).getUTCDay(); // 0 = Sunday
  return WEEKDAYS[(jsDay + 6) % 7];
}

export function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// A wall-clock conversion probes the same zone several times. Reuse the formatter,
// never the UTC offset (which may change even within the same day).
function zonedFormatter(locale: string, options: Intl.DateTimeFormatOptions) {
  const cache = new Map<string, Intl.DateTimeFormat>();
  return (timeZone: string) => {
    const existing = cache.get(timeZone);
    if (existing) return existing;
    const formatter = new Intl.DateTimeFormat(locale, { ...options, timeZone });
    if (cache.size >= 32) cache.delete(cache.keys().next().value!);
    cache.set(timeZone, formatter);
    return formatter;
  };
}
const calendar = zonedFormatter("en-CA", { year: "numeric", month: "2-digit", day: "2-digit" });
const clock = zonedFormatter("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

/** Calendar date of `now` in the given IANA timezone, "YYYY-MM-DD". */
export function dateInTimezone(now: Date, timeZone: string): string {
  return calendar(timeZone).format(now);
}

/** The Monday strictly after `date` (i.e. the start of "next week"). */
export function nextMonday(date: string): string {
  const idx = WEEKDAYS.indexOf(weekdayOf(date)); // 0 = Monday
  return addDays(date, 7 - idx);
}

export function isValidTimezone(tz: string): boolean {
  try {
    calendar(tz);
    return true;
  } catch {
    return false;
  }
}

/** Minutes since midnight -> "HH:MM". */
export function fromMinutes(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** "HH:MM" local wall-clock time of `now` in `timeZone`. */
export function timeInTimezone(now: Date, timeZone: string): string {
  return clock(timeZone).format(now);
}

/** Wall-clock date and time in a timezone → the instant. A time skipped by daylight saving moves forward. */
export function zonedToUtc(date: string, time: string, timeZone: string): Date {
  const wanted = Date.parse(`${date}T${time}:00Z`);
  const shown = (at: number) => Date.parse(`${dateInTimezone(new Date(at), timeZone)}T${timeInTimezone(new Date(at), timeZone)}:00Z`);
  let at = wanted - (shown(wanted) - wanted);
  at -= shown(at) - wanted;
  return new Date(at);
}

// Sample the UTC offsets on both sides of a clock change. For a skipped local
// minute none will round-trip. During a repeated hour two distinct instants do.
export function wallInstants(date: string, time: string, tz: string): number[] {
  const wanted = Date.parse(`${date}T${time}:00Z`);
  const wall = (ms: number) => {
    const at = new Date(ms);
    return Date.parse(`${dateInTimezone(at, tz)}T${timeInTimezone(at, tz)}:00Z`);
  };
  const matches = new Set<number>();
  for (const probe of [wanted - 86_400_000, wanted + 86_400_000]) {
    const candidate = wanted - (wall(probe) - probe);
    if (!matches.has(candidate) && wall(candidate) === wanted) matches.add(candidate);
  }
  return Array.from(matches).sort((a, b) => a - b);
}

export function exactInstant(date: string, time: string, tz: string): number | undefined {
  const matches = wallInstants(date, time, tz);
  return matches.length === 1 ? matches[0] : undefined;
}

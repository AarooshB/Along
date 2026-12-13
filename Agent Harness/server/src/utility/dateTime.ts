/**
 * Deterministic date/time engine for the date_time tool. Pure functions over "YYYY-MM-DD"
 * calendar dates; timezone handling goes through Intl via util/dates.
 *
 * Conventions (match the harness prompt, which says "next week starts Monday nextMonday(today)"):
 * - "this friday"  = the Friday of the current Mon-Sun week (may already be past; explanation says so).
 * - "next friday"  = the Friday of NEXT week (the week starting nextMonday(today)).
 * - "last friday"  = the Friday of the previous week.
 * - "friday" / "coming friday" / "this coming friday" = the next Friday strictly after today.
 * - "Nov 27" / "11/27" without a year = the next occurrence on or after today.
 */
import type { CompanyProfile, OperatingHoursEntry, Weekday } from "../contracts";
import { hoursFor } from "../context/profileText";
import {
  WEEKDAYS,
  addDays,
  dateInTimezone,
  isValidDate,
  nextMonday,
  timeInTimezone,
  toMinutes,
  weekdayOf,
} from "../util/dates";

export interface ResolvedDate {
  date: string;
  explanation: string;
}

const WEEKDAY_ALIASES = new Map<string, Weekday>();
for (const d of WEEKDAYS) {
  WEEKDAY_ALIASES.set(d, d);
  WEEKDAY_ALIASES.set(d.slice(0, 3), d);
}
for (const [a, d] of [
  ["tues", "tuesday"],
  ["weds", "wednesday"],
  ["thur", "thursday"],
  ["thurs", "thursday"],
  ["fri", "friday"],
] as const) {
  WEEKDAY_ALIASES.set(a, d);
}
const WEEKDAY_RE = `(${[...WEEKDAY_ALIASES.keys()].sort((a, b) => b.length - a.length).join("|")})`;

const MONTHS = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];
const MONTH_ALIASES = new Map<string, number>();
MONTHS.forEach((m, i) => {
  MONTH_ALIASES.set(m, i + 1);
  MONTH_ALIASES.set(m.slice(0, 3), i + 1);
});
MONTH_ALIASES.set("sept", 9);
const MONTH_RE = `(${[...MONTH_ALIASES.keys()].sort((a, b) => b.length - a.length).join("|")})\\.?`;

const NUMBER_WORDS = new Map<string, number>([
  ["a", 1],
  ["an", 1],
  ["one", 1],
  ["two", 2],
  ["a couple of", 2],
  ["a couple", 2],
  ["couple of", 2],
  ["three", 3],
  ["a few", 3],
  ["four", 4],
  ["five", 5],
  ["six", 6],
  ["seven", 7],
  ["eight", 8],
  ["nine", 9],
  ["ten", 10],
  ["eleven", 11],
  ["twelve", 12],
  ["fourteen", 14],
  ["thirty", 30],
]);
const COUNT_RE = `(\\d{1,4}|${[...NUMBER_WORDS.keys()].sort((a, b) => b.length - a.length).join("|")})`;
const UNIT_RE = "(day|days|week|weeks|wk|wks|month|months|year|years)";

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const pad = (n: number) => String(n).padStart(2, "0");

function parseCount(s: string): number {
  return /^\d+$/.test(s) ? Number(s) : NUMBER_WORDS.get(s)!;
}

/** Monday of the Mon-Sun week containing `date`. */
export function weekStart(date: string): string {
  return addDays(date, -WEEKDAYS.indexOf(weekdayOf(date)));
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function ymd(date: string): [number, number, number] {
  const [y, m, d] = date.split("-").map(Number);
  return [y, m, d];
}

function makeDate(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, "0")}-${pad(m)}-${pad(d)}`;
}

function addMonths(date: string, months: number): string {
  const [y, m, d] = ymd(date);
  const total = y * 12 + (m - 1) + months;
  const ny = Math.floor(total / 12);
  const nm = (total % 12) + 1;
  return makeDate(ny, nm, Math.min(d, lastDayOfMonth(ny, nm)));
}

/** Add days/weeks/months (months first; a month add clamps to the end of the month: Jan 31 + 1 month = Feb 28). */
export function addToDate(date: string, delta: { days?: number; weeks?: number; months?: number }): string {
  if (!isValidDate(date)) throw new Error(`Invalid date "${date}" (expected YYYY-MM-DD)`);
  let out = delta.months ? addMonths(date, delta.months) : date;
  const days = (delta.weeks ?? 0) * 7 + (delta.days ?? 0);
  if (days) out = addDays(out, days);
  return out;
}

/** Whole calendar days from `from` to `to` (negative when `to` is earlier). */
export function diffDays(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/**
 * Open days after `from` up to and including `to` (negative when `to` is earlier).
 * E.g. Wed -> Fri with Mon-Fri open = 2 (Thu, Fri).
 */
export function businessDaysBetween(from: string, to: string, openDays: Weekday[]): number {
  const total = diffDays(from, to);
  const sign = total < 0 ? -1 : 1;
  const [start, n] = total < 0 ? [to, -total] : [from, total];
  const open = new Set(openDays);
  let count = 0;
  for (let i = 1; i <= n; i++) if (open.has(weekdayOf(addDays(start, i)))) count++;
  return sign * count;
}

function durationText(minutes: number): string {
  const sign = minutes < 0 ? "-" : "";
  const abs = Math.abs(minutes);
  const h = Math.floor(abs / 60);
  const m = abs % 60;
  if (h && m) return `${sign}${h}h ${m}m`;
  if (h) return `${sign}${h}h`;
  return `${sign}${m}m`;
}

/**
 * Duration between two "HH:MM" times on the same day (an end before the start is read as
 * overnight), or between two ISO datetimes.
 */
export function durationBetween(start: string, end: string): { minutes: number; hours: number; text: string } {
  let minutes: number;
  const hhmm = /^\d{1,2}:\d{2}$/;
  if (hhmm.test(start) && hhmm.test(end)) {
    const norm = (t: string) => (t.length === 4 ? `0${t}` : t);
    minutes = toMinutes(norm(end)) - toMinutes(norm(start));
    if (minutes < 0) minutes += 24 * 60;
  } else {
    const a = Date.parse(start);
    const b = Date.parse(end);
    if (Number.isNaN(a) || Number.isNaN(b)) throw new Error("Expected two HH:MM times or two ISO datetimes.");
    minutes = Math.round((b - a) / 60_000);
  }
  return { minutes, hours: Math.round((minutes / 60) * 100) / 100, text: durationText(minutes) };
}

// ───────────── Relative date phrases ─────────────

function nextOccurrence(today: string, day: Weekday): string {
  const diff = (WEEKDAYS.indexOf(day) - WEEKDAYS.indexOf(weekdayOf(today)) + 7) % 7;
  return addDays(today, diff === 0 ? 7 : diff);
}

/** A month/day with no year: the next occurrence on or after today. */
function inferYear(today: string, month: number, day: number): string | undefined {
  const [y] = ymd(today);
  for (const year of [y, y + 1]) {
    const date = makeDate(year, month, day);
    if (isValidDate(date) && date >= today) return date;
  }
  // Feb 29 in a non-leap year, etc.
  return undefined;
}

function explicitDate(p: string, today: string): ResolvedDate | undefined {
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(p);
  if (m) {
    const date = makeDate(+m[1], +m[2], +m[3]);
    return isValidDate(date) ? { date, explanation: "exact date" } : undefined;
  }
  // US style M/D or M/D/YYYY (or M/D/YY)
  m = /^(\d{1,2})\/(\d{1,2})(?:\/(\d{2}|\d{4}))?$/.exec(p);
  if (m) return monthDay(today, +m[1], +m[2], m[3]);
  // "Nov 27", "November 27th, 2026"
  m = new RegExp(`^${MONTH_RE}\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?$`).exec(p);
  if (m) return monthDay(today, MONTH_ALIASES.get(m[1])!, +m[2], m[3]);
  // "27 November", "27th of Nov 2026"
  m = new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_RE}(?:,?\\s+(\\d{4}))?$`).exec(p);
  if (m) return monthDay(today, MONTH_ALIASES.get(m[2])!, +m[1], m[3]);
  return undefined;
}

function monthDay(today: string, month: number, day: number, yearText?: string): ResolvedDate | undefined {
  if (yearText) {
    const year = yearText.length === 2 ? 2000 + Number(yearText) : Number(yearText);
    const date = makeDate(year, month, day);
    return isValidDate(date) ? { date, explanation: "exact date" } : undefined;
  }
  const date = inferYear(today, month, day);
  return date ? { date, explanation: "no year given: next occurrence on or after today" } : undefined;
}

function weekdayPhrase(p: string, today: string): ResolvedDate | undefined {
  let mod: string | undefined;
  let dayWord: string;
  const m = new RegExp(
    `^(?:(this coming|coming|this|next|last|past|previous)\\s+)?${WEEKDAY_RE}(?:\\s+(?:of\\s+)?(next|this|last) week)?$`,
  ).exec(p);
  if (m) {
    mod = m[3] ?? m[1];
    dayWord = m[2];
  } else {
    // "next week friday", "next week's friday"
    const alt = new RegExp(`^(next|this|last) week(?:'s)?\\s+${WEEKDAY_RE}$`).exec(p);
    if (!alt) return undefined;
    mod = alt[1];
    dayWord = alt[2];
  }
  const day = WEEKDAY_ALIASES.get(dayWord)!;
  const idx = WEEKDAYS.indexOf(day);
  const name = cap(day);
  switch (mod) {
    case "next": {
      const start = nextMonday(today);
      return {
        date: addDays(start, idx),
        explanation: `next ${name} = the ${name} of next week (week starting Monday ${start})`,
      };
    }
    case "this": {
      const date = addDays(weekStart(today), idx);
      const when = date < today ? " (already past)" : date === today ? " (today)" : "";
      return { date, explanation: `this ${name} = the ${name} of the current week${when}` };
    }
    case "last":
    case "past":
    case "previous": {
      const date = addDays(weekStart(today), idx - 7);
      return { date, explanation: `last ${name} = the ${name} of last week` };
    }
    default:
      return { date: nextOccurrence(today, day), explanation: `the next ${name} after today` };
  }
}

/** US holidays by rule: [month, day] for fixed dates, [month, weekday (0=Sun), nth (-1 = last)] otherwise. */
const HOLIDAYS: Array<[RegExp, string, (year: number) => string]> = [
  [/^(?:new year'?s?(?: day)?)$/, "New Year's Day", (y) => iso(y, 1, 1)],
  [/^(?:mlk|martin luther king(?: jr\.?)?)(?: day)?$/, "Martin Luther King Jr. Day", (y) => nthWeekday(y, 1, 1, 3)],
  [/^(?:presidents'? day|washington'?s birthday)$/, "Presidents' Day", (y) => nthWeekday(y, 2, 1, 3)],
  [/^valentine'?s(?: day)?$/, "Valentine's Day", (y) => iso(y, 2, 14)],
  [/^memorial day$/, "Memorial Day", (y) => nthWeekday(y, 5, 1, -1)],
  [/^juneteenth$/, "Juneteenth", (y) => iso(y, 6, 19)],
  [/^(?:(?:the )?(?:4th|fourth) of july|independence day|july (?:4th|4|fourth))$/, "Independence Day", (y) => iso(y, 7, 4)],
  [/^labor day$/, "Labor Day", (y) => nthWeekday(y, 9, 1, 1)],
  [/^(?:columbus|indigenous peoples'?) day$/, "Columbus / Indigenous Peoples' Day", (y) => nthWeekday(y, 10, 1, 2)],
  [/^halloween$/, "Halloween", (y) => iso(y, 10, 31)],
  [/^veterans'? day$/, "Veterans Day", (y) => iso(y, 11, 11)],
  [/^thanksgiving(?: day)?$/, "Thanksgiving", (y) => nthWeekday(y, 11, 4, 4)],
  [/^christmas eve$/, "Christmas Eve", (y) => iso(y, 12, 24)],
  [/^(?:christmas|xmas)(?: day)?$/, "Christmas Day", (y) => iso(y, 12, 25)],
  [/^new year'?s eve$/, "New Year's Eve", (y) => iso(y, 12, 31)],
];

function iso(y: number, m: number, d: number): string {
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

function nthWeekday(y: number, month: number, weekday: number, nth: number): string {
  if (nth > 0) {
    const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
    return iso(y, month, 1 + ((weekday - first + 7) % 7) + (nth - 1) * 7);
  }
  const lastDay = new Date(Date.UTC(y, month, 0));
  return iso(y, month, lastDay.getUTCDate() - ((lastDay.getUTCDay() - weekday + 7) % 7));
}

/** "thanksgiving", "thanksgiving this year", "next christmas", "labor day 2027": this year's, or the next one. */
function holiday(p: string, today: string): ResolvedDate | undefined {
  const m = /^(?:(this year'?s|next year'?s|next|this|last year'?s)\s+)?(.+?)(?:\s+(this year|next year|(\d{4})))?$/.exec(p);
  if (!m) return undefined;
  const rule = HOLIDAYS.find(([re]) => re.test(m[2]));
  if (!rule) return undefined;
  const year = Number(today.slice(0, 4));
  const which = (m[1] ?? m[3] ?? "").replace(/'?s$/, "");
  const explicit = m[4] ? Number(m[4]) : /next year/.test(which) ? year + 1 : /last year/.test(which) ? year - 1 : /this year/.test(which) ? year : undefined;
  let date = rule[2](explicit ?? year);
  if (explicit === undefined && date < today) date = rule[2](year + 1);
  return { date, explanation: `${rule[1]} ${date.slice(0, 4)}` };
}

function base(p: string, today: string): ResolvedDate | undefined {
  const named = holiday(p, today);
  if (named) return named;
  switch (p) {
    case "today":
    case "now":
    case "tonight":
    case "this evening":
    case "this morning":
    case "this afternoon":
      return { date: today, explanation: "today" };
    case "tomorrow":
    case "tmrw":
    case "tmr":
    case "tomorrow night":
    case "tomorrow morning":
      return { date: addDays(today, 1), explanation: "tomorrow" };
    case "yesterday":
      return { date: addDays(today, -1), explanation: "yesterday" };
    case "day after tomorrow":
    case "the day after tomorrow":
    case "overmorrow":
      return { date: addDays(today, 2), explanation: "the day after tomorrow" };
    case "day before yesterday":
    case "the day before yesterday":
      return { date: addDays(today, -2), explanation: "the day before yesterday" };
    case "next week":
    case "start of next week":
    case "beginning of next week": {
      const date = nextMonday(today);
      return { date, explanation: "next week starts Monday" };
    }
    case "this week":
    case "start of this week":
    case "start of the week":
    case "beginning of the week":
      return { date: weekStart(today), explanation: "Monday of the current week" };
    case "last week":
      return { date: addDays(weekStart(today), -7), explanation: "Monday of last week" };
    case "end of the week":
    case "end of this week":
    case "end of week":
    case "this weekend":
    case "weekend":
    case "the weekend":
      return p.includes("weekend")
        ? { date: addDays(weekStart(today), 5) < today ? today : addDays(weekStart(today), 5), explanation: "Saturday of the current week" }
        : { date: addDays(weekStart(today), 6), explanation: "Sunday, the last day of the current Mon-Sun week" };
    case "next weekend":
      return { date: addDays(nextMonday(today), 5), explanation: "Saturday of next week" };
    case "end of month":
    case "end of the month":
    case "end of this month":
    case "month end":
    case "the end of the month":
    case "the end of this month": {
      const [y, m] = ymd(today);
      return { date: makeDate(y, m, lastDayOfMonth(y, m)), explanation: "last day of the current month" };
    }
    case "end of next month":
    case "the end of next month": {
      const first = addMonths(makeDate(...(ymd(today).slice(0, 2) as [number, number]), 1), 1);
      const [y, m] = ymd(first);
      return { date: makeDate(y, m, lastDayOfMonth(y, m)), explanation: "last day of next month" };
    }
    case "next month":
    case "start of next month":
    case "beginning of next month":
    case "the start of next month":
    case "the beginning of next month":
    case "first of next month":
    case "the first of next month": {
      const [y, m] = ymd(today);
      return { date: addMonths(makeDate(y, m, 1), 1), explanation: "first day of next month" };
    }
    case "start of this month":
    case "start of the month":
    case "beginning of the month":
    case "beginning of this month":
    case "first of the month":
    case "first of this month": {
      const [y, m] = ymd(today);
      return { date: makeDate(y, m, 1), explanation: "first day of the current month" };
    }
    case "next year":
    case "start of next year": {
      const [y] = ymd(today);
      return { date: makeDate(y + 1, 1, 1), explanation: "first day of next year" };
    }
    case "end of the year":
    case "end of year":
    case "end of this year": {
      const [y] = ymd(today);
      return { date: makeDate(y, 12, 31), explanation: "last day of the current year" };
    }
  }
  return explicitDate(p, today) ?? weekdayPhrase(p, today);
}

function shift(date: string, n: number, unit: string): string {
  if (unit.startsWith("d")) return addToDate(date, { days: n });
  if (unit.startsWith("w")) return addToDate(date, { weeks: n });
  if (unit.startsWith("m")) return addToDate(date, { months: n });
  return addToDate(date, { months: 12 * n });
}

function normalizePhrase(phrase: string): string {
  let p = phrase.toLowerCase().replace(/[‘’]/g, "'").replace(/\s+/g, " ").trim();
  p = p.replace(/[?!.,;]+$/, "").trim();
  p = p.replace(/^(?:on|by|until|till|til|before|for|due|from|at)\s+/, "");
  p = p.replace(/^the\s+(?=\d|next|last|end|start|beginning|first|day)/, "");
  return p;
}

/**
 * Turn a date phrase ("next friday", "in 2 weeks", "Nov 27", "2026-11-20") into a calendar
 * date relative to `today` ("YYYY-MM-DD"). Returns undefined when the phrase isn't understood.
 */
export function resolveRelativeDate(phrase: string, today: string): ResolvedDate | undefined {
  if (typeof phrase !== "string" || !isValidDate(today) || phrase.length > 100) return undefined;
  const p = normalizePhrase(phrase);
  if (!p) return undefined;

  const direct = base(p, today);
  if (direct) return direct;

  // "in 3 days", "in two weeks", "3 days from now", "3 days later"
  let m = new RegExp(`^(?:in\\s+)?${COUNT_RE}\\s+${UNIT_RE}(?:\\s+(?:from now|from today|later|time))?$`).exec(p);
  if (m && (p.startsWith("in ") || /from now|from today|later|time$/.test(p))) {
    const n = parseCount(m[1]);
    return { date: shift(today, n, m[2]), explanation: `${n} ${m[2]} after today` };
  }
  // "3 days ago"
  m = new RegExp(`^${COUNT_RE}\\s+${UNIT_RE}\\s+ago$`).exec(p);
  if (m) {
    const n = parseCount(m[1]);
    return { date: shift(today, -n, m[2]), explanation: `${n} ${m[2]} before today` };
  }
  // "3 days after friday", "2 weeks from 2026-12-01", "5 days before nov 27"
  m = new RegExp(`^${COUNT_RE}\\s+${UNIT_RE}\\s+(from|after|before)\\s+(.+)$`).exec(p);
  if (m) {
    const anchor = base(normalizePhrase(m[4]), today);
    if (!anchor) return undefined;
    const n = parseCount(m[1]);
    const sign = m[3] === "before" ? -1 : 1;
    return {
      date: shift(anchor.date, sign * n, m[2]),
      explanation: `${n} ${m[2]} ${m[3] === "before" ? "before" : "after"} ${anchor.date} (${anchor.explanation})`,
    };
  }
  // "friday, nov 27" / "friday 11/27": the explicit date wins; flag a weekday mismatch.
  m = new RegExp(`^${WEEKDAY_RE},?\\s+(?:the\\s+)?(.+)$`).exec(p);
  if (m) {
    const exact = explicitDate(m[2], today);
    if (exact) {
      const said = WEEKDAY_ALIASES.get(m[1])!;
      const actual = weekdayOf(exact.date);
      return said === actual
        ? exact
        : { ...exact, explanation: `${exact.explanation}; NOTE: ${exact.date} is a ${cap(actual)}, not a ${cap(said)}` };
    }
  }
  return undefined;
}

// ───────────── Business hours ─────────────

export interface BusinessHoursStatus {
  /** Local date and time used. */
  date: string;
  time: string;
  weekday: Weekday;
  open: boolean;
  /** False when the profile does not list today's hours (open is then false but unknown). */
  hoursProvided: boolean;
  /** "15:00-21:00", "closed" or "NOT PROVIDED". */
  todayHours: string;
  closesAt?: string;
  nextOpen?: { date: string; time: string };
}

function entryFor(hours: OperatingHoursEntry[], day: Weekday) {
  return hours.find((h) => h.day === day);
}

/**
 * The next time the business opens at or after `fromTime` on `date` (searching up to 7 days ahead).
 * Undefined when no opening hours are on file.
 */
export function nextOpening(
  hours: OperatingHoursEntry[],
  date: string,
  fromTime = "00:00",
): { date: string; time: string } | undefined {
  for (let i = 0; i <= 7; i++) {
    const d = addDays(date, i);
    const e = entryFor(hours, weekdayOf(d));
    if (!e?.open || !e.close) continue;
    if (i > 0 || toMinutes(e.open) >= toMinutes(fromTime)) return { date: d, time: e.open };
  }
  return undefined;
}

export function businessHoursStatus(
  profile: Pick<CompanyProfile, "operatingHours" | "timezone">,
  at: Date,
): BusinessHoursStatus {
  const date = dateInTimezone(at, profile.timezone);
  const time = timeInTimezone(at, profile.timezone);
  const weekday = weekdayOf(date);
  const entry = entryFor(profile.operatingHours, weekday);
  const todayHours = hoursFor(entry);
  const now = toMinutes(time);
  let open = false;
  let closesAt: string | undefined;
  // Still inside yesterday's overnight hours (e.g. 18:00-02:00)?
  const prev = entryFor(profile.operatingHours, weekdayOf(addDays(date, -1)));
  if (prev?.open && prev.close && toMinutes(prev.close) <= toMinutes(prev.open) && now < toMinutes(prev.close)) {
    open = true;
    closesAt = prev.close;
  }
  if (!open && entry?.open && entry.close) {
    const o = toMinutes(entry.open);
    const c = toMinutes(entry.close);
    open = c > o ? now >= o && now < c : now >= o;
    if (open) closesAt = entry.close;
  }
  const status: BusinessHoursStatus = { date, time, weekday, open, hoursProvided: !!entry, todayHours };
  if (closesAt) status.closesAt = closesAt;
  if (!open) {
    const next = nextOpening(profile.operatingHours, date, time);
    if (next) status.nextOpen = next;
  }
  return status;
}

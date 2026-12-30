/** Language shared by staff-text intake and long-term memory. */
import type { Weekday } from "../../contracts";
import { addDays, dateInTimezone, isValidDate, nextMonday, WEEKDAYS, weekdayOf } from "../../util/dates";

const DAY = /\b(?:(?:mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun)|(?:mon|tues|wednes|thurs|fri|satur|sun)days?|weekends?|weekdays?|today|tonight|tomorrow|tmrw|tmr|every day|daily)\b/i;
const DATE = /\b(?:\d{4}-\d{2}-\d{2}|\d{1,2}\/\d{1,2}|\d{1,2}(?:st|nd|rd|th)|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.? \d{1,2}|thanksgiving|christmas|xmas|nye|new year['’]?s)\b/i;
export const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
export const MONTH_RE = String.raw`jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?`;
const MONTH = new RegExp(String.raw`\b(?:${MONTH_RE})\b`, "i");
const MONTH_RANGE = new RegExp(String.raw`\b(in|during|throughout|for|of|until|till|through|thru|starting|from|after|before|except|this|next)\s+(?:the\s+month\s+of\s+)?(${MONTH_RE})\b\.?(?:,?\s+(\d{4})\b)?`, "i");
const REPEATED_DAY = /\b(?:(?:every|each)\s+(?:mon|tue|tues|wed|weds|thu|thur|thurs|fri|sat|sun|\w+day|weekend)|(?:mon|tues|wednes|thurs|fri|satur|sun)days|weekends|weekdays)\b/i;
const REPEATED_DAYS = new RegExp(REPEATED_DAY.source, "gi");
const PARTIAL_MONTH = /\b(?:starting|beginning|except|excluding|other than|until further notice|from now on|going forward|every (?:other|second|third)|alternating|alternate|biweekly|next year|last year|this year|every year|first|last|second|third|fourth|fifth|some|even weeks?|odd weeks?|week \d+|every \d+ weeks?)\b/i;
const NUMBERED_DAYS = /\b(?:\d+|one|two|three|four|five|a few|several|most)\s+(?:(?:of )?the )?(?:\w+days|weekends)\b/i;

/** A named month on a weekly pattern is a bound, never permission to repeat indefinitely.
 * Keep dates like “on Jan 9” with the exact-date parser. Unsupported bounds stay for review. */
export function monthScope(text: string): { month: number; year?: number; start: number; end: number } | "unclear" | undefined {
  const hit = MONTH_RANGE.exec(text);
  if (!hit) {
    // Don't let an unparsed qualifier ("Saturdays next month", "January Saturdays")
    // disappear, silently turning a short absence into a weekly one. "May" can be a verb.
    if (REPEATED_DAY.test(text) && (MONTH.test(text.replace(/\bmay (?=not|need|have|be|i\b)/gi, "")) ||
        /\b(?:this|next|last|coming|following|every (?:other|second)) month\b/i.test(text))) return "unclear";
    return undefined;
  }
  const before = text.slice(0, hit.index);
  const end = hit.index + hit[0].length;
  const after = text.slice(end);
  if (!hit[3] && /^\s+\d{1,2}(?:st|nd|rd|th)?\b/i.test(after) && !REPEATED_DAY.test(text)) return undefined;
  const rest = before + " " + after;
  if (!/^(in|during|throughout|for|of)$/i.test(hit[1]) || !REPEATED_DAY.test(rest) ||
      DAY.test(rest.replace(REPEATED_DAYS, " ")) || (DAY.test(before) && DAY.test(after)) ||
      MONTH.test(rest) || DATE.test(rest) || weekQualifier(rest) || PARTIAL_MONTH.test(rest) || NUMBERED_DAYS.test(rest) ||
      /\b(?:because|due to|start|as of)\b/i.test(before) ||
      /\b(?:from|since|until|through|between|before|after|to|not)\s*$/i.test(before) ||
      /^\s*(?:\d|[-–—]|through|thru|until(?!\s+(?:\d|noon|midnight))|onward)/i.test(after) ||
      (hit[3] && Number(hit[3]) < 1000)) return "unclear";
  return { month: MONTHS.indexOf(hit[2].slice(0, 3).toLowerCase()) + 1, year: hit[3] ? Number(hit[3]) : undefined, start: hit.index, end };
}

export const isMonthPattern = (text: string) => typeof monthScope(text) === "object";
export const isMonthPrefix = (text: string) => MONTH_RANGE.exec(text.trim())?.[0] === text.trim();

/** Thread exports can carry a wall clock without an offset. Provider timestamps are instants. */
export function localDateOf(sentAt: string | undefined, ctx: { now: Date; timezone: string }): string {
  if (sentAt) {
    if (/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)?$/.test(sentAt)) {
      const date = sentAt.slice(0, 10);
      if (isValidDate(date)) return date;
    }
    const d = new Date(sentAt);
    if (!Number.isNaN(d.getTime())) return dateInTimezone(d, ctx.timezone);
  }
  return dateInTimezone(ctx.now, ctx.timezone);
}

/** Only the single-message acknowledgement and memory use this longer notice window.
 * A manager's actual schedule always validates the requested 1–28 days independently. */
export const MAX_NOTICE_DAYS = 366;
export const mentionsDate = (text: string) => DATE.test(text) || monthScope(text) !== undefined;

/** Only an explicit weekly pattern is open ended. "All week" and "this weekend" are finite. */
export function isRecurring(text: string): boolean {
  if (monthScope(text)) return false;
  return /\b(?:every|each)\s+(?:week(?:end|day)?|day|(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)|\w+day)\b|\ball\s+(?:\w+days|weekends)\b|\b(?:mon|tues|wednes|thurs|fri|satur|sun)days\b|\b(?:weekends|weekdays|weekly|daily|from now on|going forward)\b/i.test(text);
}

/** The company uses Monday through Sunday. "Next Friday" belongs to next week. */
export function weekQualifier(text: string): "this" | "next" | undefined {
  const hit = /\b(this|next)\s+(?:week(?:end)?|(?:mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b/i.exec(text);
  return hit?.[1].toLowerCase() as "this" | "next" | undefined;
}

/** These need a start, end or cadence that weekly expansion can't safely infer. */
export function unclearPeriod(text: string): boolean {
  if (monthScope(text) === "unclear") return true;
  // A lone endpoint ("I'm away until Friday") isn't a Friday-only absence.
  const end = /\b(?:out|off|away|unavailable|vacation|can['’]?t work|cannot work)\s+(?:until|till|through|thru)\s+(?:(?:next|this|the) )?(.+)/i.exec(text)?.[1];
  if (end && (DAY.exec(end)?.index === 0 || DATE.exec(end)?.index === 0)) return true;
  if (/\b(?:every (?:other|second|third)|alternating|alternate|biweekly|for now|for (?:the )?(?:next )?(?:\d+|one|two|three|four|a) (?:weeks?|months?))\b/i.test(text)) return true;
  if (!isRecurring(text) && !dailyPattern(text)) return false;
  return /\b(?:until|through|thru|starting|except|for)\s+(?!(?:\d{1,2}(?::\d{2})?\s*[ap]\.?m|\d{2}:\d{2}|noon|midnight|further notice)\b)(?:\d|(?:the |next |this )?(?:end|week|month|term|summer|winter|spring|fall|semester|on|after|christmas|thanksgiving)\b|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b)/i.test(text);
}

export function weekdayFromSend(day: Weekday, sent: string, evidence: string): string {
  const week = weekQualifier(evidence);
  const index = WEEKDAYS.indexOf(day);
  if (week) return addDays(nextMonday(sent), index - (week === "this" ? 7 : 0));
  return addDays(sent, (index - WEEKDAYS.indexOf(weekdayOf(sent)) + 7) % 7);
}

/** Positive availability is recorded as potential evidence only when it names a work day or
 * pattern. A generic "actually…" with no connection to work shouldn't reach the staff inbox. */
export function isAvailabilityCorrection(text: string): boolean {
  return (DAY.test(text) || DATE.test(text) || isRecurring(text)) &&
    !/\?|\b(?:tell|ask|message|text|remind|notify)\s+(?:me|\S+)\b/i.test(text) &&
    /\b(?:i\s+(?:can|could)\s+(?:(?:now|actually|still|definitely)\s+)?(?:work|do|make|come in|be there)|i(?:['’]?m| am)\s+(?:(?:now|actually|still|definitely)\s+)?(?:free|available|(?:not|no longer) (?:off|out|away|unavailable)))\b/i.test(text);
}

/** A time-only limit ("I can only work mornings") applies daily until revised. */
export function dailyPattern(text: string): boolean {
  return !DAY.test(text) && !mentionsDate(text) && !weekQualifier(text) &&
    /\b(?:only|can['’]?t|cannot|prefer|avoid)\b/i.test(text) &&
    /\b(?:mornings?|evenings?|afternoons?|nights?|closing|before|after|until|\d{1,2}\s*(?:am|pm)|\d{1,2}:\d{2})\b/i.test(text);
}

/** Cheap first pass for old rows. Exact dates, employee authority and meaning are validated later. */
export function mayStillApply(text: string): boolean {
  return isRecurring(text) || mentionsDate(text) || dailyPattern(text);
}

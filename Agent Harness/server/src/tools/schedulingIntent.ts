import type { ScheduleRequest } from "../contracts";
import { ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { extractDays, toScheduleRequest, type ExtractedConstraint, type IntakeResult } from "../scheduling/intake";
import { hasAmbiguousWindow, managerAbsenceDirective, managerAbsenceStatement, statedWeeks } from "../scheduling/intake/rules";
import { weekdayFromSend } from "../scheduling/intake/standing";
import type { IntakeService } from "../scheduling/intake/service";
import { addDays, dateInTimezone, nextMonday, WEEKDAYS, weekdayOf } from "../util/dates";
import { serviceCtx } from "./common";

const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthNames = months.map((month) => month.length > 3 ? `(?:${month}|${month.slice(0, 3)})` : month).join("|");
const dateToken = `(?:\\d{4}-\\d{2}-\\d{2}|(?:${monthNames})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)`;
const explicitRange = new RegExp(`\\b(${dateToken})\\s*(?:through|to|until|[–—-])\\s*(${dateToken})\\b`, "gi");
const explicitDate = new RegExp(String.raw`\b(?:${dateToken}|\d{1,2}/\d{1,2}(?:/\d{2,4})?)\b`, "gi");
const scheduledAbsence =
  /\b(?:off|out|unavailable|absent|away|not available|(?:can(?:not|['’]t)|won['’]t)\s+(?:work|be available))\b/i;

export function needsAbsenceDate(text: string): boolean {
  return scheduledAbsence.test(text) && (
    /\b(?:haven['’]t|hasn['’]t|don['’]t|doesn['’]t|not sure|unsure)\b[^.!?]*\bwhich (?:day|date)\b/i.test(text) ||
    /\b(?:date|day)\s+(?:is\s+)?(?:tbd|pending|unknown)\b/i.test(text)
  );
}

function dateMatches(spoken: string, iso: string | undefined): boolean {
  if (!iso) return false;
  if (/^\d/.test(spoken)) return spoken === iso;
  const [label, day, year] = spoken.split(/\s+/);
  const month = months.indexOf(months.find((name) => name.startsWith(label.slice(0, 3).toLowerCase())) ?? "");
  return month + 1 === Number(iso.slice(5, 7)) && Number.parseInt(day, 10) === Number(iso.slice(8, 10)) &&
    (!year || year === iso.slice(0, 4));
}

export function checkRequestedScheduleRange(said: string, input: ScheduleRequest): void {
  const range = Array.from(said.matchAll(explicitRange)).find(({ index }) => {
    const clause = said.slice(0, index).split(/[.!?,;]|\b(?:and|but|while)\b/i).at(-1) ?? "";
    return !scheduledAbsence.test(clause) && !managerAbsenceDirective.test(clause) && !managerAbsenceStatement.test(clause);
  });
  if (range && (!dateMatches(range[1], input.weekStart) || !dateMatches(range[2], input.periodEnd))) {
    throw new ToolInputError(`Set weekStart to ${range[1]} and periodEnd to ${range[2]}, both in YYYY-MM-DD.`);
  }
}

const scheduleRequest = /\b(?:draft|generate|schedule|staffing|roster|rota)\b/i;
const declaredRestriction = /\b(?:(?:can(?:not|['’]t)|couldn['’]t|won['’]t|will not|unable to)\s+(?:work|do|make|be (?:available|in|there))|(?:is|are|am|be)\s+(?:both\s+)?(?:unavailable|off|absent|away|out(?!\s+of)|on vacation)|(?:needs?|takes?)\b[^.!?;,]*?\boff|only\s+(?:can\s+)?(?:work|start|be available|available|mornings?|afternoons?|evenings?)|(?:mornings?|afternoons?|evenings?|available)\s+only|unavailable|not available)\b/iu;
const statedRestriction = new RegExp(`${declaredRestriction.source}|${managerAbsenceDirective.source}|${managerAbsenceStatement.source}`, "giu");
const possibleRestriction = /\b(?:(?:un)?availab\w*|off|away|out|absent|only|sick|busy|free|work|vacation|pto|prefers?|avoid|can['’]?t|cannot|won['’]?t)\b/i;
const shortDate =
  /^(?:on\s+)?(?:(?:this|next)\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday|today|tomorrow|\d{4}-\d{2}-\d{2})$/i;

function schedulingSource(conversation: NonNullable<ToolContext["conversation"]>): string {
  const current = conversation.userMessage.replace(/[.!]+\s*$/, "").trim();
  const previous = conversation.priorUserMessages.at(-1);
  const question = conversation.lastAssistantMessage;
  if (previous && question?.trim().endsWith("?") && scheduleRequest.test(previous) &&
      /\b(?:which day|which date|work date|availability change)\b/i.test(question) &&
      shortDate.test(current) && [...previous.matchAll(statedRestriction)].length === 1) {
    return `${previous.replace(/[.!?]+\s*$/, "")} ${current}.`;
  }
  return conversation.userMessage;
}

/** Resolve clearly stated periods before the manager sees a confirmation. */
function requestedPeriod(text: string, today: string): Pick<ScheduleRequest, "weekStart" | "periodEnd"> {
  let header = text.replace(/\b(jan|feb|mar|apr|jun|jul|aug|sep|oct|nov|dec)\.(?=\s+\d)/gi, "$1")
    .split(/(?:\.(?=\s|$)|[!?;:\n]|\s+(?:with|except|but)\s+|\s+and\s+(?=(?:leave|keep|tell|show|explain|then)\b))/i)
    .find((part) => scheduleRequest.test(part));
  if (!header) return {};

  const firstRestriction = [...header.matchAll(statedRestriction)][0];
  if (firstRestriction) {
    const prefix = header.slice(0, firstRestriction.index);
    const separator = [...prefix.matchAll(/,|\band\b/gi)].at(-1);
    header = separator ? header.slice(0, separator.index) : prefix;
  }

  const currentMonday = addDays(today, -WEEKDAYS.indexOf(weekdayOf(today)));
  const reference = { weekStart: today, periodEnd: addDays(today, 27) };
  const { days, dateSpans } = extractDays(header, reference);
  requireValidCalendarDates(header, dateSpans);
  const nextWeek = /\bnext\s+week\b/i.test(header);
  const thisWeek = /\bthis\s+week\b/i.test(header);
  const nextTwoWeeks = /\bnext\s+(?:two|2)\s+weeks\b/i.test(header);
  if (nextWeek && thisWeek || /\bor\b/i.test(header) && (nextWeek || thisWeek || days.length)) {
    throw new ToolInputError("What exact start and end dates should the draft cover?");
  }
  if (/\bweek after next\b/i.test(header)) {
    const weekStart = addDays(nextMonday(today), 7);
    return { weekStart, periodEnd: addDays(weekStart, 6) };
  }
  if (!days.length && nextTwoWeeks) {
    const weekStart = nextMonday(today);
    return { weekStart, periodEnd: addDays(weekStart, 13) };
  }
  const weekStartsMonday = days.length === 1 && /\b(?:start(?:ing|s)?|begin(?:ning|s)?)(?: on)? Monday\b/i.test(header);
  if ((!days.length || weekStartsMonday) && (nextWeek || thisWeek)) {
    const weekStart = nextWeek ? nextMonday(today) : currentMonday;
    return { weekStart, periodEnd: addDays(weekStart, 6) };
  }
  const nextDay = /\bnext\s+(?:mon|tue|wed|thu|fri|sat|sun)/i.test(header);
  const thisDay = /\bthis\s+(?:mon|tue|wed|thu|fri|sat|sun)/i.test(header);
  if (days.length > 1 && nextDay && thisDay) throw new ToolInputError("What exact start and end dates should the draft cover?");
  const anchor = nextWeek || nextDay ? nextMonday(today)
    : thisWeek || thisDay ? currentMonday
    : today;
  const dates = days.map(({ date, weekday, relativeDay }) => {
    if (date && weekday && weekdayOf(date) !== weekday) {
      throw new ToolInputError(`The named weekday and ${date} disagree. Which date should the draft cover?`);
    }
    if (date) return date;
    if (relativeDay) return addDays(today, relativeDay === "tomorrow" ? 1 : 0);
    return addDays(anchor, (WEEKDAYS.indexOf(weekday!) - WEEKDAYS.indexOf(weekdayOf(anchor)) + 7) % 7);
  });
  const distinct = [...new Set(dates)].sort();
  if (distinct.length > 1 && (/\bor\b/i.test(header) ||
    /(?:\band\b|&)/i.test(header) && distinct.some((date, i) => i > 0 && date !== addDays(distinct[i - 1], 1)))) {
    throw new ToolInputError("A draft covers consecutive dates. Would you like a date range or a separate draft for each day?");
  }
  const weekStart = dates[0];
  const periodEnd = dates.at(-1);
  if (weekStart && periodEnd && (periodEnd < weekStart || periodEnd > addDays(weekStart, 27))) {
    throw new ToolInputError("Choose a scheduling period of 1 to 28 days in calendar order.");
  }
  if (weekStart && dates.length === 1 && /\bweek\s+of\b/i.test(header)) {
    return { weekStart, periodEnd: addDays(weekStart, 6) };
  }
  if (!weekStart && /\b(?:(?:next|this|following)\s+(?:week|month)|biweekly|week\s+of|(?:\d+|two|three|four)\s+weeks?|\d{4}-\d{2}-\d{2})\b/i.test(header)) {
    throw new ToolInputError("What exact start and end dates should the draft cover?");
  }
  return weekStart ? { weekStart, periodEnd } : {};
}

function requireValidCalendarDates(text: string, dateSpans: [number, number][]): void {
  const invalid = [...text.matchAll(explicitDate)].find(({ index }) => !dateSpans.some(([start, end]) => start <= index && index < end));
  if (invalid) throw new ToolInputError(`I couldn't place “${invalid[0]}” on the calendar. What date did you mean?`);
}

function coversEveryRestriction(text: string, constraints: ExtractedConstraint[]): boolean {
  const evidenceSpans = [...new Set(constraints.map(({ evidence }) => evidence))].flatMap((evidence) => {
    const spans: Array<{ start: number; end: number }> = [];
    for (let start = text.indexOf(evidence); start !== -1; start = text.indexOf(evidence, start + evidence.length)) {
      spans.push({ start, end: start + evidence.length });
    }
    return spans;
  });
  const restrictions = [...text.matchAll(statedRestriction)];
  // A clause containing two work predicates needs two pieces of evidence. The
  // same interval cannot stand in for both an absence and an allowed window.
  return restrictions.every(({ index }) => evidenceSpans.some(({ start, end }) => start <= index && index < end)) &&
    evidenceSpans.every(({ start, end }) => restrictions.filter(({ index }) => start <= index && index < end).length <= 1);
}

function rejectConflictingWindows(constraints: ExtractedConstraint[], { weekStart, periodEnd }: IntakeResult["period"]): void {
  const employees = new Map<string, ExtractedConstraint[]>();
  for (const constraint of constraints) {
    if (!constraint.employeeId) continue;
    const windows = employees.get(constraint.employeeId) ?? [];
    windows.push(constraint);
    employees.set(constraint.employeeId, windows);
  }
  for (const windows of employees.values()) {
    const allowed = windows.filter(({ kind }) => kind === "available_only");
    if (!allowed.length) continue;
    for (let date = weekStart; date <= periodEnd; date = addDays(date, 1)) {
      const day = weekdayOf(date);
      const appliesOn = (entry: ExtractedConstraint) => entry.date ? entry.date === date : !entry.weekday || entry.weekday === day;
      const limits = allowed.filter(appliesOn);
      if (!limits.length) continue;
      const start = limits.reduce((latest, limit) => limit.start && limit.start > latest ? limit.start : latest, "00:00");
      const end = limits.reduce((earliest, limit) => limit.end && limit.end < earliest ? limit.end : earliest, "24:00");
      // A specific day off can coexist with general availability. Two specific
      // statements that separately permit and rule out the entire window need review.
      const blocked = limits.some(({ date, weekday }) => date || weekday) && windows.some((entry) =>
        entry.kind === "unavailable" && appliesOn(entry) && (entry.start ?? "00:00") <= start && (entry.end ?? "24:00") >= end);
      if (start >= end || blocked) {
        const employee = limits[0].employeeName ?? limits[0].employeeRef;
        throw new ToolInputError(`The availability statements for ${employee} on ${date} overlap with no time left to work. Which hours should I use?`);
      }
    }
  }
}

const askForRestriction = "Could you restate the availability change with the employee’s name and work date, and include times if it’s only part of the day?";
const explicitSelf = /\b(?:i|i['’]m|me|myself)\b/i;
const clockMention = /\b(?:at\s+(?:\d|noon|midnight)|\d{1,2}:\d{2}|\d{1,2}\s*[ap]\.?m\b|noon|midnight)\b/i;
const anotherPredicate = /\b(?:and|but|while|though)\s+(?:(?:he|she|they)\s+)?(?:can|could|will|works?|is|are|may|won['’]t)\b/i;
const nameKey = (name: string) => name.normalize("NFKC").toLowerCase().trim().replace(/\s+/g, " ");

function rosterReference(constraint: ExtractedConstraint): string | undefined {
  const { employeeRef, employeeName } = constraint;
  if (!employeeName || employeeRef === "self" || nameKey(employeeRef) === nameKey(employeeName)) return employeeName;
  const first = employeeName.split(/\s+/)[0];
  return nameKey(employeeRef) === nameKey(first) ? first : employeeRef;
}

/** Build temporary restrictions independently of the model's employee/day/time associations. */
export async function groundedScheduleIntent(
  intake: IntakeService | undefined, today: string, input: ScheduleRequest, ctx: ToolContext,
  options: { checkModelRange?: boolean; allowNoRestrictions?: boolean } = {},
): Promise<ScheduleRequest> {
  if (!ctx.conversation) return input;
  const text = schedulingSource(ctx.conversation);
  if (needsAbsenceDate(text)) throw new ToolInputError("Which day does the employee need off?");
  if (options.checkModelRange) checkRequestedScheduleRange(text, input);
  const period = requestedPeriod(text, today);
  const weekStart = period.weekStart ?? nextMonday(today);
  const periodEnd = period.periodEnd ?? addDays(weekStart, 6);
  checkRequestedScheduleRange(text, { weekStart, periodEnd });
  const proposedChanges = Boolean(input.unavailability?.length || input.availabilityLimits?.length);
  const mentionsRestriction = possibleRestriction.test(text) || managerAbsenceDirective.test(text) || managerAbsenceStatement.test(text);
  if (!mentionsRestriction && !proposedChanges) return { weekStart, periodEnd };
  if (!intake) throw new ToolInputError(askForRestriction);
  const analysis = await intake.analyze(serviceCtx(ctx), {
    mode: "manager_request", text, weekStart, periodEnd, useModel: false, actorName: ctx.actor.displayName,
    referenceTime: ctx.now, anchorExplicitWeeks: true,
  });
  const restrictions = analysis.constraints.filter(({ kind }) => kind === "unavailable" || kind === "available_only");
  for (const constraint of restrictions) {
    const { status, evidence, employeeRef, employeeName, date, weekday, start, end } = constraint;
    requireValidCalendarDates(evidence, extractDays(evidence, analysis.period).dateSpans);
    if (date && (date < weekStart || date > periodEnd)) {
      throw new ToolInputError(`${date} is outside the draft period (${weekStart} to ${periodEnd}). Which date should I use for ${employeeName ?? employeeRef}?`);
    }
    if (status !== "apply") {
      throw new ToolInputError(analysis.questions.find(({ messageIndex, text }) =>
        messageIndex === constraint.messageIndex && text.includes(evidence))?.text ??
        `Could you confirm ${employeeRef}'s availability? ${constraint.reason ?? ""}`);
    }
    if (employeeRef === "self" && !explicitSelf.test(evidence)) throw new ToolInputError(askForRestriction);
    if ((start || end) && hasAmbiguousWindow(evidence, analysis.period)) {
      throw new ToolInputError(`Are the hours for ${employeeName ?? employeeRef} a.m. or p.m.? Please give the exact start and end times you meant.`);
    }
    if (!start && !end && clockMention.test(evidence)) {
      throw new ToolInputError(`What time does ${employeeName ?? employeeRef}'s absence start and end?`);
    }
    if (!date && weekday) {
      const repeated = new RegExp(`\\b(?:(?:each|every|all)\\s+${weekday}s?|${weekday}s)\\b`, "i");
      if (!repeated.test(evidence)) {
        throw new ToolInputError(`This draft contains more than one ${weekday}. Which date should the restriction apply to?`);
      }
    }
    if (!date && !weekday) {
      const weeks = statedWeeks(evidence);
      const monday = weeks[0] ? weekdayFromSend("monday", today, `${weeks[0]} week`) : undefined;
      if (weeks.length > 1 || monday && (weekStart < monday || periodEnd > addDays(monday, 6))) {
        throw new ToolInputError(`Which dates should I use for ${employeeName ?? employeeRef}'s hours in this draft?`);
      }
    }
    if (/\b(?:or|either)\b/i.test(evidence) || anotherPredicate.test(evidence)) {
      throw new ToolInputError(`Which days and hours should I use for ${employeeName ?? employeeRef}?`);
    }
  }
  if (!coversEveryRestriction(text, restrictions) ||
      (!restrictions.length && proposedChanges && (!options.allowNoRestrictions || mentionsRestriction))) {
    throw new ToolInputError(askForRestriction);
  }
  if (restrictions.length && proposedChanges) {
    const names = new Set(restrictions.flatMap(({ employeeRef, employeeName }) =>
      [employeeRef, ...(employeeName ? [employeeName, employeeName.split(/\s+/)[0]] : [])].map(nameKey)));
    const unmatched = [...(input.unavailability ?? []), ...(input.availabilityLimits ?? [])]
      .find(({ employee }) => !names.has(nameKey(employee)));
    if (unmatched) throw new ToolInputError(`Could you confirm who "${unmatched.employee}" refers to in this request?`);
  }
  if (analysis.constraints.some(({ kind }) => kind === "prefers" || kind === "avoids")) {
    throw new ToolInputError("Please share soft shift preferences as staff messages with the employee’s name. I can then include those preferences in the draft.");
  }
  rejectConflictingWindows(restrictions, analysis.period);
  // Preserve the manager's roster reference after it resolves uniquely. Self
  // references need the already verified roster name so the scheduler can resolve it.
  return toScheduleRequest(restrictions.map((constraint) => ({
    ...constraint, employeeName: rosterReference(constraint),
  })), analysis.period);
}

export async function schedulingIntent(input: ScheduleRequest, ctx: ToolContext, options: {
  intake?: IntakeService;
  timezoneOf: (companyId: string) => Promise<string>;
}): Promise<ScheduleRequest> {
  if (!ctx.conversation) return input;
  const today = ctx.companyDate ?? dateInTimezone(ctx.now, await options.timezoneOf(ctx.actor.companyId));
  return groundedScheduleIntent(options.intake, today, input, ctx, { checkModelRange: true, allowNoRestrictions: true });
}

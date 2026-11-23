import type { ScheduleRequest } from "../contracts";
import { ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { extractDays } from "../scheduling/intake";
import { hasAmbiguousWindow } from "../scheduling/intake/rules";
import type { IntakeService } from "../scheduling/intake/service";
import { addDays, dateInTimezone, nextMonday, WEEKDAYS, weekdayOf } from "../util/dates";
import { serviceCtx } from "../tools/common";
import { checkRequestedScheduleRange, needsAbsenceDate } from "../tools/schedulingIntent";

const scheduleRequest = /\b(?:draft|generate|schedule|staffing|roster)\b/i;
const statedRestriction =
  /\b(?:(?:can(?:not|['’]t)|couldn['’]t|won['’]t|will not)\s+(?:work|be available)|(?:is|are|am|be)\s+(?:both\s+)?(?:unavailable|off|absent|away|out(?!\s+of))|only\s+(?:can\s+)?(?:work|available)|can\s+only\s+(?:work|be available))\b/gi;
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
    .split(/(?:\.(?=\s|$)|[!?;\n]|\s+(?:with|except|but)\s+|\s+and\s+(?=(?:leave|keep|tell|show|explain|then)\b))/i)
    .find((part) => scheduleRequest.test(part));
  if (!header) return {};

  const firstRestriction = [...header.matchAll(statedRestriction)][0];
  if (firstRestriction) {
    const prefix = header.slice(0, firstRestriction.index);
    const separator = [...prefix.matchAll(/,|\band\b/gi)].at(-1);
    if (separator) header = header.slice(0, separator.index);
  }

  const currentMonday = addDays(today, -WEEKDAYS.indexOf(weekdayOf(today)));
  const { days } = extractDays(header, { weekStart: today, periodEnd: addDays(today, 27) });
  const nextWeek = /\bnext\s+week\b/i.test(header);
  const thisWeek = /\bthis\s+week\b/i.test(header);
  const nextTwoWeeks = /\bnext\s+(?:two|2)\s+weeks\b/i.test(header);
  if (/\bweek after next\b/i.test(header)) {
    const weekStart = addDays(nextMonday(today), 7);
    return { weekStart, periodEnd: addDays(weekStart, 6) };
  }
  if (!days.length && nextTwoWeeks) {
    const weekStart = nextMonday(today);
    return { weekStart, periodEnd: addDays(weekStart, 13) };
  }
  if (!days.length && (nextWeek || thisWeek)) {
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

/** Use roster-verified statements when they supply the restrictions, independent of model omissions. */
export async function prepareManagerSchedule(
  intake: IntakeService, timezone: string, input: ScheduleRequest, ctx: ToolContext,
): Promise<ScheduleRequest> {
  const text = schedulingSource(ctx.conversation!);
  if (needsAbsenceDate(text)) throw new ToolInputError("Which day does the employee need off?");
  const today = dateInTimezone(ctx.now, timezone);
  const period = requestedPeriod(text, today);
  const weekStart = period.weekStart ?? nextMonday(today);
  const periodEnd = period.periodEnd ?? addDays(weekStart, 6);
  checkRequestedScheduleRange(text, { weekStart, periodEnd });
  const analysis = await intake.analyze(serviceCtx(ctx), {
    mode: "manager_request", text, weekStart, periodEnd, useModel: false, actorName: ctx.actor.displayName,
  });
  const restrictions = analysis.constraints.filter(({ kind }) => kind === "unavailable" || kind === "available_only");
  for (const constraint of restrictions) {
    if (constraint.status !== "apply") {
      throw new ToolInputError(
        analysis.questions.find(({ messageIndex }) => messageIndex === constraint.messageIndex)?.text ??
        `Could you confirm ${constraint.employeeRef}'s availability? ${constraint.reason ?? ""}`,
      );
    }
    if ((constraint.start || constraint.end) && hasAmbiguousWindow(constraint.evidence, analysis.period)) {
      throw new ToolInputError(`Are the hours for ${constraint.employeeName ?? constraint.employeeRef} a.m. or p.m.? Please give the exact start and end times you meant.`);
    }
    if (constraint.weekday && !constraint.date) {
      const day = constraint.weekday;
      const repeated = new RegExp(`\\b(?:(?:each|every|all)\\s+${day}s?|${day}s)\\b`, "i");
      if (!repeated.test(constraint.evidence)) {
        throw new ToolInputError(`This draft contains more than one ${day}. Which date should the restriction apply to?`);
      }
    }
  }
  const unsupported = [...text.matchAll(statedRestriction)].some((match) => !restrictions.some(({ evidence }) => {
    const at = text.indexOf(evidence);
    return at >= 0 && match.index >= at && match.index < at + evidence.length;
  }));
  if (unsupported || (!restrictions.length && (input.unavailability?.length || input.availabilityLimits?.length))) {
    throw new ToolInputError("Could you restate the availability change with the employee’s name and work date, and include times if it’s only part of the day?");
  }
  if (analysis.constraints.some(({ kind }) => kind === "prefers" || kind === "avoids")) {
    throw new ToolInputError("Please share soft shift preferences as staff messages with the employee’s name. I can then include those preferences in the draft.");
  }
  return {
    weekStart, periodEnd,
    unavailability: analysis.request.unavailability,
    availabilityLimits: analysis.request.availabilityLimits,
  };
}

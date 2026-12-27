import type { ScheduleRequest } from "../contracts";
import { ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { timesMentioned, userAuthoredText } from "./common";

const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const monthNames = months.map((month) => month.length > 3 ? `(?:${month}|${month.slice(0, 3)})` : month).join("|");
const dateToken = `(?:\\d{4}-\\d{2}-\\d{2}|(?:${monthNames})\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+\\d{4})?)`;
const explicitRange = new RegExp(`\\b(${dateToken})\\s*(?:through|to|until|[–—-])\\s*(${dateToken})\\b`, "gi");
const morningClause = /\bonly (?:work|works) (?:in the )?mornings?\s*[.!?]?$/i;
const morningWords = /\bmornings?\b/i;
const scheduledAbsence =
  /\b(?:off|out|unavailable|absent|away|not available|(?:can(?:not|['’]t)|won['’]t)\s+(?:work|be available))\b/i;

export function needsAbsenceDate(text: string): boolean {
  return scheduledAbsence.test(text) && (
    /\b(?:haven['’]t|hasn['’]t|don['’]t|doesn['’]t|not sure|unsure)\b[^.!?]*\bwhich (?:day|date)\b/i.test(text) ||
    /\b(?:date|day)\s+(?:is\s+)?(?:tbd|pending|unknown)\b/i.test(text)
  );
}

function words(value: string): string {
  return value.toLowerCase().normalize("NFKC").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

function mentionsName(text: string, employee: string): boolean {
  return ` ${words(text)} `.includes(` ${words(employee)} `);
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
    return !scheduledAbsence.test(clause);
  });
  if (range && (!dateMatches(range[1], input.weekStart) || !dateMatches(range[2], input.periodEnd))) {
    throw new ToolInputError(`Set weekStart to ${range[1]} and periodEnd to ${range[2]}, both in YYYY-MM-DD.`);
  }
}

/** Catch obvious mismatches before a validly shaped but unintended draft can be saved. */
export function schedulingIntent(input: ScheduleRequest, ctx: ToolContext): ScheduleRequest {
  if (ctx.source !== "agent" || !ctx.conversation) return input;
  const said = ctx.conversation.userMessage;
  if (needsAbsenceDate(said)) throw new ToolInputError("Which day does the employee need off?");
  const authored = userAuthoredText(ctx);
  // "jordan is off" sent as "Jordan Kim": use the name as it was said. Two Jordans are still asked about later.
  const asSaid = <T extends { employee: string }>(change: T): T => {
    const short = change.employee.trim().split(/\s+/)[0];
    return !mentionsName(authored, change.employee) && mentionsName(authored, short) ? { ...change, employee: short } : change;
  };
  let absences = (input.unavailability ?? []).map(asSaid);
  let limits = (input.availabilityLimits ?? []).map(asSaid);

  // A clear morning-only instruction can be applied even if Qwen expanded it
  // into dated entries or used the company's opening time as a start boundary.
  const clauses = said.split(/[,;.!?]+/).filter((part) => part.trim());
  const morning = clauses.find((part) => morningClause.test(part.trim()));
  if (morning) {
    const names = new Map([...absences, ...limits]
      .filter((item) => mentionsName(morning, item.employee))
      .map((item) => [words(item.employee), item.employee]));
    const [name] = names.values();
    const otherMentions = [...clauses.filter((part) => part !== morning), ...ctx.conversation.priorUserMessages];
    if (names.size === 1 && name && !otherMentions.some((part) => mentionsName(part, name))) {
      absences = absences.filter((item) => words(item.employee) !== words(name));
      limits = [...limits.filter((item) => words(item.employee) !== words(name)), { employee: name, end: "12:00" }];
    }
  }
  if (/\bonly\s+(?:work|start|stay|be available)\b/i.test(said) && !limits.length) {
    throw new ToolInputError("Use availabilityLimits for the allowed hours the user gave.");
  }
  // "schedule next week pls" with nobody's availability in it: a day off the model carried over from earlier
  // texts is dropped, not an error. Approved days off are already on the roster the solver uses.
  if (!/\b(?:off|out|away|sick|busy|vacation|only|until|till|after|before|not|no|without|except|un-?available|available|free|morning|afternoon|evening)\b|n['’]?t\b/i.test(said) &&
      [...absences, ...limits].every((change) => !mentionsName(said, change.employee))) {
    absences = [];
    limits = [];
  }
  const spokenHours = timesMentioned(authored);
  const knownTimes = new Set(["00:00", "24:00", ...spokenHours]);
  if (morningWords.test(authored)) knownTimes.add("12:00");
  for (const change of [...absences, ...limits]) {
    if (!mentionsName(authored, change.employee)) {
      throw new ToolInputError(`Use the employee name exactly as the user provided it. Confirm who "${change.employee}" refers to.`);
    }
    const invented = [change.start, change.end].find((time) => time && !knownTimes.has(time));
    if (invented) {
      throw new ToolInputError(`${change.employee}'s time ${invented} was not specified. Omit an unspecified time boundary or ask for it.`);
    }
  }
  checkRequestedScheduleRange(said, input);
  return {
    ...input,
    unavailability: absences.length ? absences : undefined,
    availabilityLimits: limits.length ? limits : undefined,
  };
}

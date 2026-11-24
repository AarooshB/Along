/**
 * Schedules for a team the manager describes in a text:
 *
 *   "starting now for a week. i got 3 employees a b and c
 *    a is unavailable on tuesday, b on thursday, c on friday.
 *    i can make up all unavailable shifts"
 *
 * Parsing is deterministic (no model). The plan becomes a solver request with a
 * custom roster (the named people) and one shift per open day from the company's
 * operating hours that everyone available works. The CP-SAT solver still makes
 * the assignments, and the draft is saved so "what's the schedule?" reads it back.
 */
import type { CompanyProfile, Employee, ScheduleDraft, Shift, Weekday } from "../contracts";
import { addDays, dateInTimezone, nextMonday, WEEKDAYS, weekdayOf } from "../util/dates";
import { hours, shortDate } from "./voice";

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};
const PEOPLE = String.raw`(?:employees?|people|staff(?:\s+members)?|tutors?|workers?|guys|team\s+members|members)`;
const COUNTED_TEAM = new RegExp(
  String.raw`\b(?:i|we)(?:['’]ve)?\s+(?:have|got|has)\s+(?:got\s+)?(\d+|${Object.keys(NUMBER_WORDS).join("|")})\s+${PEOPLE}\b` +
  String.raw`[\s,:-]*(?:named|called|which are|who are|:|-)?\s*([^\n.;!?]*)`, "i");
const LABELED_TEAM = new RegExp(
  String.raw`\b(?:my|our)\s+(?:team|staff|employees|tutors|workers)\s*(?:is|are|:|=|-)\s*([^\n.;!?]+)`, "i");
const NOT_NAMES = new Set([
  "and", "or", "the", "an", "is", "are", "with", "for", "who", "that", "which", "named", "called", "i", "me",
  "my", "we", "us", "you", "they", "them", "plus", "also", "employees", "employee", "people", "staff", "tutors",
  "workers", "guys", "thanks", "thank", "lmk", "pls", "please", "ok", "okay", "so", "but", "then", "now",
]);
const DAY = /\b(mon(?:day)?s?|tues?(?:day)?s?|wed(?:nesday)?s?|thu(?:rs?)?(?:day)?s?|fri(?:day)?s?|sat(?:urday)?s?|sun(?:day)?s?)\b/gi;
const POSITIVE = /\b(?:only|can work|works|working|is available|are available|available on|free on)\b/i;
const NEGATIVE = /\b(?:un-?available|not available|off|out|can['’]?t|cannot|won['’]t|busy|away|no)\b/i;
const MANAGER_COVERS = /\b(?:i|i['’]ll|i will|i can|i['’]m|me|myself)\b[^\n.]*\b(?:make up|cover|fill(?:\s+in)?|take|pick up|handle|work)\b/i;
const SCHEDULE_WORD = /\b(?:schedul\w*|roster|rota|shifts?)\b/i;
const MAKE = /\b(?:make|create|draft|generate|build|do|redo|plan|set up|put together|need|want|can you|could you|give me)\b/i;

export interface TeamPlan {
  team: string[];
  off: Map<string, Weekday[]>;
  only: Map<string, Weekday[]>;
  managerCovers: boolean;
  weekStart: string;
  periodEnd: string;
}

/** The team named in a message, or undefined when the message doesn't list one. */
export function parseTeam(text: string): string[] | undefined {
  const counted = COUNTED_TEAM.exec(text);
  const labeled = counted ? undefined : LABELED_TEAM.exec(text);
  const list = counted?.[2] ?? labeled?.[1];
  if (!list) return undefined;
  const names = namesPart(list);
  const count = counted ? Number(counted[1]) || NUMBER_WORDS[counted[1].toLowerCase()] : undefined;
  const byComma = /,/.test(names) ? namesIn(names.split(/,|\band\b|&/i)) : [];
  const bySpace = namesIn(names.split(/\band\b|&|,|\s+/i));
  const fits = (team: string[]) => team.length > 0 && team.length <= 30 && (!count || team.length >= count);
  const unique = fits(byComma) ? byComma : bySpace;
  const team = count ? unique.slice(0, count) : unique;
  return fits(team) ? team : undefined;
}

const CLAUSE = new RegExp(String.raw`\b(?:is|are|isn['’]t|aren['’]t|can|can['’]?t|cannot|won['’]t|has|have|works?|un-?available|available|off|out|only|on)\b|` + DAY.source, "i");

/** "a b and c, a is unavailable on tuesday" → "a b and c": the names end where a constraint clause starts. */
function namesPart(list: string): string {
  const segments = list.split(",");
  const end = segments.findIndex((segment) => CLAUSE.test(segment));
  return (end < 0 ? segments : segments.slice(0, end)).join(",");
}

/** The words that define the team, so they aren't read again as days off. */
function teamDefinition(text: string): string | undefined {
  const match = COUNTED_TEAM.exec(text);
  if (match) return match[0].slice(0, match[0].length - match[2].length) + namesPart(match[2]);
  const labeled = LABELED_TEAM.exec(text);
  return labeled ? labeled[0].slice(0, labeled[0].length - labeled[1].length) + namesPart(labeled[1]) : undefined;
}

function namesIn(parts: string[]): string[] {
  return [...new Set(parts.map((part) => part.trim().replace(/^(?:and|&)\s+/i, ""))
    .filter((part) => /^[\p{L}][\p{L}'’ -]*$/u.test(part) && !NOT_NAMES.has(part.toLowerCase()))
    .map(display))];
}

/** True when the text asks to make a schedule (as opposed to reading one). */
export function asksForSchedule(text: string): boolean {
  return SCHEDULE_WORD.test(text) && MAKE.test(text);
}

export function mentionsSchedule(text: string): boolean {
  return SCHEDULE_WORD.test(text);
}

export function planTeamSchedule(text: string, team: string[], profile: CompanyProfile, now: Date): TeamPlan {
  const listed = parseTeam(text);
  const definition = teamDefinition(text);
  const body = definition && listed ? text.replace(definition, " ") : text;
  const off = new Map<string, Weekday[]>();
  const only = new Map<string, Weekday[]>();
  let lastKind: "off" | "only" = "off";
  for (const clause of body.split(/[\n.;!?]+/)) {
    const hits = team.flatMap((name) => [...clause.matchAll(new RegExp(String.raw`(?<![\p{L}'’])${escape(name)}(?![\p{L}'’])`, "giu"))]
      .map((match) => ({ name, at: match.index! })))
      .sort((a, b) => a.at - b.at);
    hits.forEach((hit, i) => {
      const segment = clause.slice(hit.at, hits[i + 1]?.at ?? clause.length);
      const days = [...segment.matchAll(DAY)].map((match) => weekday(match[1]));
      if (!days.length) return;
      // "b on thursday" after "a is unavailable on tuesday" continues the same kind of statement.
      const kind = NEGATIVE.test(segment) ? "off" : POSITIVE.test(segment) ? "only" : lastKind;
      lastKind = kind;
      const target = kind === "off" ? off : only;
      target.set(hit.name, [...new Set([...(target.get(hit.name) ?? []), ...days])]);
    });
  }
  const { weekStart, periodEnd } = period(text, dateInTimezone(now, profile.timezone));
  return { team, off, only, managerCovers: MANAGER_COVERS.test(text), weekStart, periodEnd };
}

/** The solver request: the named team, one shift per open day that everyone available works. */
export function teamScheduleRequest(plan: TeamPlan, profile: CompanyProfile) {
  const employees: Employee[] = plan.team.map((name, i) => ({
    id: `team-${i + 1}-${name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-")}`,
    name,
    role: "Staff",
    maxHours: 168,
    availability: WEEKDAYS
      .filter((day) => !plan.only.has(name) || plan.only.get(name)!.includes(day))
      .map((day) => ({ day, start: "00:00", end: "24:00" })),
  }));
  const shifts: Shift[] = [];
  for (let date = plan.weekStart; date <= plan.periodEnd; date = addDays(date, 1)) {
    const hours = profile.operatingHours.find((entry) => entry.day === weekdayOf(date));
    if (!hours?.open || !hours.close) continue;
    shifts.push({ id: `team-${date}`, date, start: hours.open, end: hours.close, requiredEmployees: plan.team.length });
  }
  const unavailability = [...plan.off].flatMap(([employee, days]) => datesFor(days, plan)
    .map((date) => ({ employee, date })));
  return {
    weekStart: plan.weekStart,
    periodEnd: plan.periodEnd,
    employees,
    shifts,
    ...(unavailability.length ? { unavailability } : {}),
    saveDraft: true,
  };
}

export function teamScheduleReply(plan: TeamPlan, draft: { id?: number; result: ScheduleDraft["result"] }): string {
  const { result } = draft;
  const byDate = new Map(result.assignments.map((shift) => [shift.date, shift]));
  const dates = [...new Set([...result.assignments.map((s) => s.date), ...result.unfilledShifts.map((s) => s.date)])].sort();
  const lines = dates.map((date) => {
    const shift = byDate.get(date) ?? result.unfilledShifts.find((gap) => gap.date === date)!;
    const working = byDate.get(date)?.employeeNames ?? [];
    const away = plan.team.filter((name) => !working.includes(name) &&
      (plan.off.get(name)?.includes(weekdayOf(date)) || (plan.only.has(name) && !plan.only.get(name)!.includes(weekdayOf(date)))));
    const missing = plan.team.length - working.length;
    const cover = !missing ? "" : plan.managerCovers
      ? ` + you (covering ${away.length ? join(away) : "the open spot"})`
      : ` (${away.length ? `${join(away)} off, ` : ""}${missing} open spot${missing === 1 ? "" : "s"})`;
    return `${label(date)} ${hours(shift.start, shift.end)}: ${working.length ? join(working) : "nobody"}${cover}`;
  });
  const header = `Here’s your schedule, ${label(plan.weekStart)} to ${label(plan.periodEnd)}:`;
  const footer = plan.managerCovers || !dates.some((date) => (byDate.get(date)?.employeeNames.length ?? 0) < plan.team.length)
    ? "Saved ✅ Ask “who’s working Friday?” anytime, or tell me if anything changes."
    : "Saved ✅ Want to cover the open spots yourself? Just say so and I’ll redo it.";
  return [header, ...lines, footer].join("\n");
}

function period(text: string, today: string): { weekStart: string; periodEnd: string } {
  const weeks = /\b(?:for\s+)?(\d+|two|three|four)\s+weeks\b/i.exec(text)?.[1];
  const length = weeks ? 7 * (Number(weeks) || NUMBER_WORDS[weeks.toLowerCase()]) : 7;
  if (/\bnext\s+week\b/i.test(text)) return span(nextMonday(today), Math.min(length, 28));
  if (/\b(?:starting|from|beginning)\s+tomorrow\b/i.test(text)) return span(addDays(today, 1), Math.min(length, 28));
  if (/\bthis\s+week\b/i.test(text) && !/\bfor\s+(?:a|one|1)\s+week\b/i.test(text)) {
    return { weekStart: today, periodEnd: addDays(today, (7 - WEEKDAYS.indexOf(weekdayOf(today))) % 7 || 6) };
  }
  if (/\b(?:now|today|right away|asap|starting\s+(?:now|today))\b/i.test(text)) return span(today, Math.min(length, 28));
  return span(nextMonday(today), Math.min(length, 28));
}

function span(start: string, days: number) {
  return { weekStart: start, periodEnd: addDays(start, days - 1) };
}

function datesFor(days: Weekday[], plan: TeamPlan): string[] {
  const out: string[] = [];
  for (let date = plan.weekStart; date <= plan.periodEnd; date = addDays(date, 1)) {
    if (days.includes(weekdayOf(date))) out.push(date);
  }
  return out;
}

function weekday(word: string): Weekday {
  const w = word.toLowerCase().slice(0, 3);
  return WEEKDAYS.find((day) => day.startsWith(w))!;
}

function display(name: string): string {
  return name.trim().replace(/\s+/g, " ").split(" ")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(" ");
}

function label(date: string): string {
  return shortDate(date);
}

function join(names: string[]): string {
  return names.length <= 2 ? names.join(" and ") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

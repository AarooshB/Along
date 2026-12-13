/**
 * Deterministic read routes for the manager conversation.
 *
 * "What tasks do I have?" and "What's the schedule tomorrow?" are answered in code
 * from the stored tickets and the latest staffing draft, so a small model can't
 * skip the lookup, pick the wrong filter, or paraphrase records it never read.
 * The lookups still go through the tool registry (role checks, company scoping).
 * Anything that asks for a change, or that the patterns don't clearly cover,
 * falls through to the agent loop.
 */
import type { Actor, CompanyProfile, ScheduleDraft, Ticket } from "../contracts";
import type { ToolContext } from "../harness/types";
import type { ToolRegistry } from "../harness/toolRegistry";
import { looksLikeThread } from "../scheduling/intake/transcript";
import { addDays, dateInTimezone, WEEKDAYS, weekdayOf } from "../util/dates";
import type { Weekday } from "../contracts";
import { firstName, hours, join, shortDate, taskLine } from "./voice";

const CHANGE = /\b(?:add|assign|cancel|change|close|create|delete|draft|edit|file|generate|log|make|mark|move|put|reassign|record|redo|regenerate|remind|remove|rename|reopen|replace|save|set|update)\b/i;
const QUESTION_START = /^(?:(?:hey|hi|ok|okay|so|and|also|please|um)[,\s]+)*(?:what|what['’]?s|whats|which|who|who['’]?s|whos|when|how many|how['’]?s|hows|any|anything|show|list|see|view|tell me|give me|send me|pull up|let me see|can (?:you|i) (?:see|show|list|tell|pull|get|send)|could you (?:show|list|tell|pull|send)|do i|do we|is there|are there|am i|is|are|my|our|the|this|next|today|tomorrow)\b/i;

// "to do" with a space only counts as a list ("what did I ask Nora to do?" is not a task-list question).
const TASK_NOUN = /\b(?:tasks?|todos?|to-dos?|to do list|to-do list|task list|tickets?|reminders|(?:my|the|our) (?:list|plate))\b/i;
const MINE = /\b(?:my|mine|i have|i['’]ve got|i got|do i|for me|on me|assigned to me)\b/i;
const DONE = /\b(?:done|completed|finished|closed)\b/i;
const ASSIGNEE = /\b(?:does|do|has|have|for|assigned to)\s+([a-z][a-z'’-]+(?:\s+[a-z][a-z'’-]+)?)/i;
const NOT_A_NAME = new Set([
  "me", "i", "you", "we", "us", "the", "a", "an", "today", "tonight", "tomorrow", "this", "next", "now",
  "everyone", "anyone", "anybody", "everybody", "team", "the team", "staff", "all", "any", "open", "left",
  "to", "due", "this week", "next week", "my", "our", "it", "that", "them", "there",
]);

const SCHEDULE = /\b(?:schedule[ds]?|shifts?|staffing|rota|who(?:['’]s| is| are)?\s+(?:working|on|in|tutoring|scheduled|covering)|(?:am i|is \w+|are \w+) working|working (?:today|tonight|tomorrow|on|this|next))\b/i;
const SCHEDULE_EXCLUDE = /\bon (?:the|our|my) (?:team|staff)\b|\b(?:can|could|knows? how to|able to) (?:tutor|teach|help with|do|cover)\b|\b(?:appointments?|bookings?|calendar|conflicts?|valid(?:ate)?|can['’]?t|cannot|unavailable|off|only|instead|swap|again|from (?:the |these |those |my )?(?:staff )?(?:texts|messages))\b/i;
const MY_SCHEDULE = /\b(?:my|am i|i['’]m|do i|for me)\b/i;
const DAY_NAMES: Record<string, Weekday> = {
  mon: "monday", monday: "monday", tue: "tuesday", tues: "tuesday", tuesday: "tuesday",
  wed: "wednesday", wednesday: "wednesday", thu: "thursday", thur: "thursday", thurs: "thursday", thursday: "thursday",
  fri: "friday", friday: "friday", sat: "saturday", saturday: "saturday", sun: "sunday", sunday: "sunday",
};
const DAY = /\b(today|tonight|tomorrow|mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i;

export interface TaskQuery {
  mine: boolean;
  assignee?: string;
  done: boolean;
}

// "what does jamie have", "what's on jordan's plate": someone's open tasks (live 2026-12-13).
const PERSON_TASKS = /^(?:so\s+|and\s+)?(?:what(?:['’]s| is)? on ([a-z]+)['’]s (?:plate|list)|what (?:does|has) ([a-z]+) (?:have|got|get)(?: (?:to do|left|going on|on (?:her|his|their) (?:plate|list)))?|(?:is there )?anything (?:open|due|left|pending) for ([a-z]+)|what(?:['’]s| is) ([a-z]+) (?:working on|got going))\s*\??$/i;

export function taskQuery(text: string): TaskQuery | undefined {
  const t = text.trim();
  const person = PERSON_TASKS.exec(t);
  if (person) {
    const name = (person[1] ?? person[2] ?? person[3] ?? person[4]).toLowerCase();
    if (!NOT_A_NAME.has(name)) return { mine: false, assignee: name, done: false };
  }
  if (!TASK_NOUN.test(t) || CHANGE.test(t) || /#\s*\d/.test(t) || looksLikeThread(t)) return undefined;
  if (!QUESTION_START.test(t) && !/\?\s*$/.test(t)) return undefined;
  const mine = MINE.test(t);
  const named = ASSIGNEE.exec(t)?.[1]?.toLowerCase().replace(/\s+(?:have|got|need|left|due|today|tomorrow)$/, "");
  const assignee = !mine && named && !NOT_A_NAME.has(named) && !NOT_A_NAME.has(named.split(" ")[0]) ? named : undefined;
  return { mine, ...(assignee ? { assignee } : {}), done: DONE.test(t) };
}

export interface ScheduleQuery {
  mine: boolean;
  day?: string;
  /** "when is maya working", "is jordan working tuesday", "maya's shifts" */
  person?: string;
}

const PERSON_SCHEDULE = /\b(?:when (?:is|does) ([a-z]+) (?:working|work|on)|is ([a-z]+) (?:working|on|in|scheduled)|([a-z]+)['’]s (?:shifts?|schedule|hours))\b/i;

export function scheduleQuery(text: string): ScheduleQuery | undefined {
  const t = text.trim();
  if (!SCHEDULE.test(t) || SCHEDULE_EXCLUDE.test(t) || CHANGE.test(t) || looksLikeThread(t)) return undefined;
  if (!QUESTION_START.test(t) && !/\?\s*$/.test(t)) return undefined;
  const day = DAY.exec(t)?.[1]?.toLowerCase();
  const m = PERSON_SCHEDULE.exec(t);
  const person = (m?.[1] ?? m?.[2] ?? m?.[3])?.toLowerCase();
  const named = person && !NOT_A_NAME.has(person) && !DAY.test(person) && !/^(?:week|weekend|month|team|staff|company)$/.test(person) &&
    !["my", "your", "who", "anyone", "everyone", "somebody", "someone"].includes(person) ? person : undefined;
  return { mine: !named && MY_SCHEDULE.test(t), ...(day ? { day } : {}), ...(named ? { person: named } : {}) };
}

interface ReadDeps {
  registry: ToolRegistry;
  actor: Actor;
  profile: CompanyProfile;
  ctx: ToolContext;
  /** True for a team draft where the manager covers the open spots. */
  managerCovers?: (draftId: number) => boolean;
}

export async function answerTasks(query: TaskQuery, { registry, actor, profile, ctx }: ReadDeps): Promise<string> {
  const result = await registry.execute("list_tickets", {
    limit: 100,
    ...(query.done ? { status: "done" } : {}),
    ...(query.assignee ? { assignee: query.assignee } : {}),
  }, ctx);
  if (!result.ok) return "I couldn’t pull up your tasks just now. Try again in a minute?";
  const all = (result.output as { tickets: Ticket[] }).tickets;
  const mineOnly = (ticket: Ticket) => !!actor.employeeId && ticket.assigneeEmployeeId === actor.employeeId ||
    /^(?:manager|owner|owner\/manager)$/i.test(ticket.assignee);
  const tickets = all
    .filter((ticket) => query.done ? ticket.status === "done" : ticket.status !== "done")
    .filter((ticket) => !query.mine || mineOnly(ticket))
    .sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.id - b.id);

  const today = dateInTimezone(ctx.now, profile.timezone);
  const who = query.assignee ? firstName(titleCase(query.assignee)) : undefined;
  const n = tickets.length;
  const things = `${n} ${n === 1 ? "thing" : "things"}`;
  if (!n) {
    if (query.done) return query.mine ? "Nothing checked off yet." : `${who ?? "Nobody"} hasn’t finished any tasks yet.`;
    if (query.mine) return "Your list is clear 🎉 Text something like “remind me to call Jamie Friday” to add one.";
    return who ? `${who} has nothing open right now.` : "No open tasks right now. Text “add …” to start a list.";
  }
  const owner = (ticket: Ticket) => query.mine || query.assignee ? undefined
    : ticket.assigneeEmployeeId && ticket.assigneeEmployeeId === actor.employeeId ? "you" : firstName(ticket.assignee);
  const header = query.done
    ? `${query.mine ? "You’ve" : who ? `${who} has` : "The team has"} finished ${things}:`
    : query.mine ? `You’ve got ${things} on your list:`
    : who ? `${who} has ${things} open:` : `${n} open ${n === 1 ? "task" : "tasks"}:`;
  const overdue = query.done ? 0 : tickets.filter((ticket) => ticket.dueDate && ticket.dueDate < today).length;
  return [
    header,
    ...tickets.slice(0, 10).map((ticket) => taskLine(ticket, today, owner(ticket))),
    ...(n > 10 ? [`…plus ${n - 10} more.`] : []),
    ...(overdue ? [`${overdue === 1 ? "One is" : `${overdue} are`} overdue. Want to move ${overdue === 1 ? "it" : "them"}?`] : []),
  ].join("\n");
}

export async function answerSchedule(query: ScheduleQuery, { registry, actor, profile, ctx, managerCovers }: ReadDeps): Promise<string> {
  const result = await registry.execute("get_schedule", {}, ctx);
  if (!result.ok) {
    return result.errorType === "not_found"
      ? "No schedule yet. Tell me who’s on your team and who’s off when (like “I have 3 tutors, Maya, Sam and Leo, Sam’s off Tuesday”) and I’ll make one."
      : "I couldn’t pull up the schedule just now. Try again in a minute?";
  }
  const draft = result.output as ScheduleDraft;
  const today = dateInTimezone(ctx.now, profile.timezone);
  if (query.person) {
    const who = titleCase(query.person);
    let id: string | undefined;
    for (const shift of draft.result.assignments) {
      const i = shift.employeeNames.findIndex((name) => name.toLowerCase() === query.person || name.toLowerCase().split(/\s+/)[0] === query.person);
      if (i >= 0) { id = shift.employeeIds[i]; break; }
    }
    if (!id) return `${who} isn’t on the latest schedule.`;
    if (query.day) {
      const date = resolveDay(query.day, draft, today);
      const shifts = draft.result.assignments.filter((s) => s.date === date && s.employeeIds.includes(id!));
      if (shifts.length) return `Yes, ${who} works ${shortDate(date)} ${shifts.map((s) => hours(s.start, s.end)).join(" and ")}.`;
      return staffingOn(draft, date, id, false, who);
    }
    return weekView(draft, id, false, who);
  }
  const filter = query.mine ? actor.employeeId : undefined;
  if (query.mine && !filter) return "You’re not on the schedule. It only lists your team’s shifts.";
  const covered = !filter && !!managerCovers?.(draft.id);
  if (query.day) return staffingOn(draft, resolveDay(query.day, draft, today), filter, covered);
  return weekView(draft, filter, covered);
}

/** One day of a draft. Shared with the agent reply guard. */
export function staffingOn(draft: ScheduleDraft, date: string, employeeId?: string, covered = false, who?: string): string {
  const { result } = draft;
  const firstDay = result.weekStart ?? draft.weekStart;
  if (!firstDay) return "That schedule has no dates on it. Text “make next week’s schedule” to redo it.";
  const lastDay = result.periodEnd ?? addDays(firstDay, 6);
  if (date < firstDay || date > lastDay) {
    return `The latest schedule runs ${shortDate(firstDay)} to ${shortDate(lastDay)}, so nothing’s planned for ${shortDate(date)} yet. Want me to make that week?`;
  }
  const shifts = result.assignments.filter((shift) => shift.date === date &&
    (!employeeId || shift.employeeIds.includes(employeeId)));
  const allGaps = employeeId ? [] : result.unfilledShifts.filter((shift) => shift.date === date);
  const gaps = covered ? [] : allGaps;
  if (employeeId && !shifts.length) return who ? `${who} is off ${shortDate(date)}.` : `You’re off ${shortDate(date)}.`;
  if (!shifts.length && !allGaps.length) return `Nothing scheduled ${shortDate(date)}.`;
  const you = (shift: { start: string; end: string }) =>
    covered && allGaps.some((gap) => gap.start === shift.start && gap.end === shift.end) ? " + you" : "";
  const details = shifts.map((shift) => `• ${hours(shift.start, shift.end)}${shift.label ? ` ${shift.label}` : ""}: ${join(shift.employeeNames)}${you(shift)}`);
  return [
    `${shortDate(date)}:`,
    ...details.slice(0, 10),
    ...(details.length > 10 ? [`…plus ${details.length - 10} more shifts.`] : []),
    ...gaps.map((gap) => `• ${hours(gap.start, gap.end)} still needs ${gap.required - gap.assigned} more`),
  ].join("\n");
}

export function weekView(draft: Pick<ScheduleDraft, "id" | "weekStart" | "result">, employeeId?: string, covered = false, who?: string): string {
  const { result } = draft;
  const start = result.weekStart ?? draft.weekStart;
  const end = result.periodEnd ?? (start ? addDays(start, 6) : undefined);
  const range = start && end ? `${shortDate(start)} to ${shortDate(end)}` : "the latest schedule";
  const shifts = result.assignments
    .filter((shift) => !employeeId || shift.employeeIds.includes(employeeId))
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  if (employeeId && !shifts.length) return who ? `${who} has no shifts ${range}.` : `You don’t have any shifts ${range}.`;
  const gaps = employeeId || covered ? [] : result.unfilledShifts;
  const you = (shift: { date: string; start: string; end: string }) => covered &&
    result.unfilledShifts.some((gap) => gap.date === shift.date && gap.start === shift.start && gap.end === shift.end) ? " + you" : "";
  const lines = shifts.slice(0, 14).map((shift) =>
    `${dayLabel(shift.date)} ${hours(shift.start, shift.end)}${shift.label ? ` ${shift.label}` : ""}: ${employeeId ? who ?? "you" : join(shift.employeeNames) || "nobody yet"}${you(shift)}`);
  const gapLines = gaps.slice(0, 5).map((gap) => {
    const roles = gap.missingRoles?.map((m) => `${m.required - m.assigned} ${m.role}`).join(", ");
    return `Still open: ${dayLabel(gap.date)} ${hours(gap.start, gap.end)} needs ${gap.required - gap.assigned} more${roles ? ` (${roles})` : ""}`;
  });
  return [
    employeeId ? `${who ? `${who}’s` : "Your"} shifts, ${range}:` : `Here’s the schedule, ${range}:`,
    ...lines,
    ...(shifts.length > 14 ? [`…plus ${shifts.length - 14} more shifts.`] : []),
    ...gapLines,
    ...(gaps.length > 5 ? [`…and ${gaps.length - 5} more open shifts.`] : []),
  ].join("\n");
}

function resolveDay(word: string, draft: ScheduleDraft, today: string): string {
  if (word === "today" || word === "tonight") return today;
  if (word === "tomorrow") return addDays(today, 1);
  const weekday = DAY_NAMES[word.replace(/day$/, "")] ?? DAY_NAMES[word] ??
    WEEKDAYS.find((day) => day.startsWith(word.slice(0, 3)))!;
  const first = draft.result.weekStart ?? draft.weekStart;
  if (first) {
    const last = draft.result.periodEnd ?? addDays(first, 6);
    const inDraft: string[] = [];
    for (let d = first; d <= last; d = addDays(d, 1)) if (weekdayOf(d) === weekday) inDraft.push(d);
    const upcoming = inDraft.find((d) => d >= today) ?? inDraft[0];
    if (upcoming) return upcoming;
  }
  let d = today;
  while (weekdayOf(d) !== weekday) d = addDays(d, 1);
  return d;
}

function dayLabel(date: string): string {
  return shortDate(date);
}

function titleCase(text: string): string {
  return text.replace(/\b\w/g, (c) => c.toUpperCase());
}

/** "who can tutor science?", "who on the team teaches math" → the skill asked about. */
const SKILL_QUESTION = /^(?:so\s+)?who(?:['’]s| is)?(?: on (?:the|our|my) (?:team|staff))?\s+(?:can|could|is able to|knows how to|teaches|tutors|does|(?:is )?(?:good|great|best) (?:at|with)|handles)\s+(?:tutor\s+|teach\s+|do\s+|help with\s+|cover\s+)?([a-z][a-z /&+-]{1,30}?)\s*\??$/i;

export function skillQuery(text: string): string | undefined {
  return SKILL_QUESTION.exec(text.trim())?.[1]?.trim()
    .replace(/\s+(?:here|for us|at (?:the )?(?:center|crunch(?: tutor)?)|on (?:the|our) team|right now|these days)$/i, "") || undefined;
}

/**
 * Teammates whose listed skills match; answered from the roster, never guessed. Undefined when the word is not
 * a skill anyone has ("who can cover Saturday?"), so the question goes on to the other routes or the model.
 */
export function answerSkill(skill: string, roster: Array<{ name: string; skills?: string[] }>): string | undefined {
  const wanted = skill.toLowerCase().replace(/^(?:the\s+)?/, "");
  const people = roster.filter((e) => (e.skills ?? []).some((s) => s.toLowerCase() === wanted || s.toLowerCase().startsWith(wanted) || wanted.startsWith(s.toLowerCase())));
  if (!people.length) return undefined;
  return `${join(people.map((e) => e.name))} ${people.length === 1 ? "has" : "have"} ${titleCase(skill)} listed.`;
}

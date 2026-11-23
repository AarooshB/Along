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

const CHANGE = /\b(?:add|assign|cancel|change|close|create|delete|draft|edit|file|generate|log|make|mark|move|put|reassign|record|redo|regenerate|remind|remove|rename|reopen|replace|save|set|update)\b/i;
const QUESTION_START = /^(?:(?:hey|hi|ok|okay|so|and|also|please|um)[,\s]+)*(?:what|what['’]?s|whats|which|who|who['’]?s|whos|when|how many|how['’]?s|hows|any|anything|show|list|see|view|tell me|give me|send me|pull up|let me see|can (?:you|i) (?:see|show|list|tell|pull|get|send)|could you (?:show|list|tell|pull|send)|do i|do we|is there|are there|am i|is|are|my|our|the|this|next|today|tomorrow)\b/i;

// "to do" with a space only counts as a list ("what did I ask Nora to do?" is not a task-list question).
const TASK_NOUN = /\b(?:tasks?|todos?|to-dos?|to do list|to-do list|task list|tickets?|reminders)\b/i;
const MINE = /\b(?:my|mine|i have|i['’]ve got|i got|do i|for me|on me|assigned to me)\b/i;
const DONE = /\b(?:done|completed|finished|closed)\b/i;
const ASSIGNEE = /\b(?:does|do|has|have|for|assigned to)\s+([a-z][a-z'’-]+(?:\s+[a-z][a-z'’-]+)?)/i;
const NOT_A_NAME = new Set([
  "me", "i", "you", "we", "us", "the", "a", "an", "today", "tonight", "tomorrow", "this", "next", "now",
  "everyone", "anyone", "anybody", "everybody", "team", "the team", "staff", "all", "any", "open", "left",
  "to", "due", "this week", "next week", "my", "our", "it", "that", "them", "there",
]);

const SCHEDULE = /\b(?:schedule[ds]?|shifts?|staffing|rota|who(?:['’]s| is| are)?\s+(?:working|on|in|tutoring|scheduled|covering)|(?:am i|is \w+|are \w+) working|working (?:today|tonight|tomorrow|on|this|next))\b/i;
const SCHEDULE_EXCLUDE = /\b(?:appointments?|bookings?|calendar|conflicts?|valid(?:ate)?|can['’]?t|cannot|unavailable|off|only|instead|swap|again|from (?:the |these |those |my )?(?:staff )?(?:texts|messages))\b/i;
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

export function taskQuery(text: string): TaskQuery | undefined {
  const t = text.trim();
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
}

export function scheduleQuery(text: string): ScheduleQuery | undefined {
  const t = text.trim();
  if (!SCHEDULE.test(t) || SCHEDULE_EXCLUDE.test(t) || CHANGE.test(t) || looksLikeThread(t)) return undefined;
  if (!QUESTION_START.test(t) && !/\?\s*$/.test(t)) return undefined;
  const day = DAY.exec(t)?.[1]?.toLowerCase();
  return { mine: MY_SCHEDULE.test(t), ...(day ? { day } : {}) };
}

interface ReadDeps {
  registry: ToolRegistry;
  actor: Actor;
  profile: CompanyProfile;
  ctx: ToolContext;
}

export async function answerTasks(query: TaskQuery, { registry, actor, ctx }: ReadDeps): Promise<string> {
  const result = await registry.execute("list_tickets", {
    limit: 100,
    ...(query.done ? { status: "done" } : {}),
    ...(query.assignee ? { assignee: query.assignee } : {}),
  }, ctx);
  if (!result.ok) return "I couldn’t load the task list right now. Please try again in a moment.";
  const all = (result.output as { tickets: Ticket[] }).tickets;
  const mineOnly = (ticket: Ticket) => !!actor.employeeId && ticket.assigneeEmployeeId === actor.employeeId ||
    /^(?:manager|owner|owner\/manager)$/i.test(ticket.assignee);
  const tickets = all
    .filter((ticket) => query.done ? ticket.status === "done" : ticket.status !== "done")
    .filter((ticket) => !query.mine || mineOnly(ticket))
    .sort((a, b) => (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.id - b.id);

  const kind = query.done ? "completed" : "open";
  const whose = query.mine ? "You have" : query.assignee ? `${titleCase(query.assignee)} has`
    : tickets.length === 1 ? "There is" : "There are";
  if (!tickets.length) {
    return query.mine && !query.done
      ? "You have no open tasks. Text something like “add a task to follow up on unpaid invoices by Friday” to add one."
      : `${whose} no ${kind} tasks.`;
  }
  const lines = tickets.slice(0, 10).map((ticket) => {
    const due = ticket.dueDate ? ` (due ${ticket.dueDate}${ticket.dueTime ? ` ${ticket.dueTime}` : ""})` : "";
    const who = query.mine ? "" : ` – ${ticket.assigneeEmployeeId && ticket.assigneeEmployeeId === actor.employeeId ? "you" : ticket.assignee}`;
    const status = ticket.status === "in_progress" ? " [in progress]" : "";
    return `#${ticket.id} ${ticket.title}${who}${due}${status}`;
  });
  const more = tickets.length > 10 ? [`…and ${tickets.length - 10} more.`] : [];
  const count = `${tickets.length} ${kind} task${tickets.length === 1 ? "" : "s"}`;
  return [`${whose} ${count}:`, ...lines, ...more].join("\n");
}

export async function answerSchedule(query: ScheduleQuery, { registry, actor, profile, ctx }: ReadDeps): Promise<string> {
  const result = await registry.execute("get_schedule", {}, ctx);
  if (!result.ok) {
    return result.errorType === "not_found"
      ? "There’s no saved schedule yet. Text “make next week’s schedule” and I’ll draft one for you to confirm."
      : "I couldn’t load the schedule right now. Please try again in a moment.";
  }
  const draft = result.output as ScheduleDraft;
  const today = dateInTimezone(ctx.now, profile.timezone);
  const filter = query.mine ? actor.employeeId : undefined;
  if (query.mine && !filter) return "You aren’t on the staff roster, so you have no shifts.";
  if (query.day) return staffingOn(draft, resolveDay(query.day, draft, today), filter);
  return weekView(draft, filter);
}

/** One day of a draft. Shared with the agent reply guard. */
export function staffingOn(draft: ScheduleDraft, date: string, employeeId?: string): string {
  const { result } = draft;
  const firstDay = result.weekStart ?? draft.weekStart;
  if (!firstDay) return `Staffing draft #${draft.id} has no verified date range.`;
  const lastDay = result.periodEnd ?? addDays(firstDay, 6);
  if (date < firstDay || date > lastDay) {
    return `Staffing draft #${draft.id} covers ${firstDay} to ${lastDay}, not ${date}. Text “make next week’s schedule” to draft a new week.`;
  }
  const shifts = result.assignments.filter((shift) => shift.date === date &&
    (!employeeId || shift.employeeIds.includes(employeeId)));
  const gaps = employeeId ? [] : result.unfilledShifts.filter((shift) => shift.date === date);
  if (employeeId && !shifts.length) return `You have no shifts on ${dayLabel(date)} in staffing draft #${draft.id}.`;
  if (!shifts.length && !gaps.length) return `Staffing draft #${draft.id} has no shifts on ${date}.`;
  const details = shifts.map((shift) => `${shift.label ?? "Shift"}, ${shift.start}–${shift.end}: ${shift.employeeNames.join(", ")}`);
  return [
    `Staffing draft #${draft.id} for ${date}:`,
    ...details.slice(0, 10),
    ...(details.length > 10 ? [`${details.length - 10} more shifts are in the draft.`] : []),
    ...(gaps.length ? [`${gaps.length} shift(s) have open positions.`] : []),
  ].join("\n");
}

function weekView(draft: ScheduleDraft, employeeId?: string): string {
  const { result } = draft;
  const start = result.weekStart ?? draft.weekStart ?? "?";
  const end = result.periodEnd ?? (draft.weekStart ? addDays(draft.weekStart, 6) : "?");
  const shifts = result.assignments
    .filter((shift) => !employeeId || shift.employeeIds.includes(employeeId))
    .sort((a, b) => a.date.localeCompare(b.date) || a.start.localeCompare(b.start));
  if (employeeId && !shifts.length) return `You have no shifts in staffing draft #${draft.id} (${start} to ${end}).`;
  const gaps = employeeId ? [] : result.unfilledShifts;
  const lines = shifts.slice(0, 14).map((shift) =>
    `${dayLabel(shift.date)} ${shift.start}–${shift.end}${shift.label ? ` ${shift.label}` : ""}: ${employeeId ? "you" : shift.employeeNames.join(", ") || "nobody yet"}`);
  const gapLines = gaps.slice(0, 5).map((gap) => {
    const roles = gap.missingRoles?.map((m) => `${m.required - m.assigned} ${m.role}`).join(", ");
    return `Open: ${dayLabel(gap.date)} ${gap.start}–${gap.end} needs ${gap.required - gap.assigned} more${roles ? ` (${roles})` : ""}`;
  });
  return [
    `${employeeId ? "Your shifts in staffing draft" : "Staffing draft"} #${draft.id}, ${start} to ${end}:`,
    ...lines,
    ...(shifts.length > 14 ? [`…and ${shifts.length - 14} more shifts.`] : []),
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
  const day = weekdayOf(date);
  return `${day.charAt(0).toUpperCase()}${day.slice(1, 3)} ${date.slice(5)}`;
}

function titleCase(text: string): string {
  return text.replace(/\b\w/g, (c) => c.toUpperCase());
}

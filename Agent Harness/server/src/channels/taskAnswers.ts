/** Exact staff task questions. Nothing in this module creates, edits, or completes a task. */
import { can } from "../access/levels";
import type {
  Actor, CompanyProfile, EmployeeDirectory, TaskAssigneeCount, TaskView, TaskViewFilter, Ticket, TicketService,
} from "../contracts";
import { canReadTicket } from "../tools/ticketTools";
import { resolveRelativeDate } from "../utility/dateTime";
import { addDays, dateInTimezone, timeInTimezone, WEEKDAYS, weekdayOf } from "../util/dates";
import { shortDate, shortTime } from "./classifyStaffText";
import { readText } from "./factContext";
import { contextOf } from "./messenger";

type Deadline = TaskViewFilter["deadline"];
type TaskQuery =
  | { kind: "detail"; id: number }
  | { kind: "clarify"; reply: string }
  | TaskListQuery;

interface TaskListQuery {
  kind: "list";
  who?: "mine" | "team" | { name: string };
  individualOnly?: boolean;
  view: "list" | "count" | "each" | "people" | "priority";
  status: TaskViewFilter["status"];
  when?: string;
}

const TASK = "(?:tasks?|tickets?|to[- ]?dos?)";
const STATUS = "(?:open|outstanding|unfinished|active|pending|remaining|in progress|started|done|completed|finished|overdue|late|past due)";
const PERSON = "[\\p{L}][\\p{L}'’-]*(?: [\\p{L}][\\p{L}'’-]*){0,2}";
const WHEN = /^(?:(?:on|for) )?(?:today|tomorrow|tmrw|tmr|yesterday|(?:this|next) (?:week|weekend)|(?:(?:next|this|coming|last) )?(?:mon(?:day)?|tues?(?:day)?|wed(?:nesday)?|thu(?:rs?)?(?:day)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)|\d{4}-\d{2}-\d{2})$/;
const BAD_DATE = "Which deadline should I check? Try one day or a range like “this week”.";
const PAGE = 12;
const LEGACY_PAGE = 100;
const NO_START = /^(?:a|an|the|each|for|my|our|any|all|every|due|on|in|to|if|then|and|or|by|before|after)\b/;
const DEADLINE_WORD = /^(?:due\b|(?:on |for |by |before )?(?:\d|today\b|tomorrow\b|tmr\b|tmrw\b|yesterday\b|this\b|next\b|last\b|coming\b|(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*\b|(?:the )?weekend\b))/;

function dateClause(raw: string): string | undefined {
  const phrase = raw.replace(/^due\s+/, "");
  if (/^(?:overdue|late|past due|(?:without|have no|no) (?:a )?(?:due dates?|deadlines?))$/.test(phrase)) return phrase;
  if (/^before (?:the )?weekend$/.test(phrase)) return "before the weekend";
  const modifier = /^(?:by|before) (.+)$/.exec(phrase);
  if (modifier && WHEN.test(modifier[1]) && !/\b(?:week|weekend)\b/.test(modifier[1])) return phrase;
  if (WHEN.test(phrase)) return phrase.replace(/^(?:on|for) /, "").replace(/^tmr$/, "tomorrow");
}

function statusOf(word = ""): Pick<TaskListQuery, "status" | "when"> {
  if (/^(?:done|completed|finished)$/.test(word)) return { status: "done" };
  if (/^(?:in progress|started)$/.test(word)) return { status: "in_progress" };
  return { status: "active", ...(/^(?:overdue|late|past due)$/.test(word) ? { when: "overdue" } : {}) };
}

function list(query: Partial<Omit<TaskListQuery, "kind">> = {}): TaskListQuery {
  return { kind: "list", view: "list", status: "active", ...query };
}

function withWhen(query: TaskListQuery, tail = ""): TaskQuery | undefined {
  if (!tail) return query;
  const when = dateClause(tail);
  if (when && !query.when) return { ...query, when };
  if (DEADLINE_WORD.test(tail)) return { kind: "clarify", reply: BAD_DATE };
}

function person(name: string): TaskListQuery["who"] | undefined {
  if (/^(?:i|me|mine|myself)$/.test(name)) return "mine";
  if (/^(?:everyone|everybody|we|us|the team|the staff|all staff)$/.test(name)) return "team";
  if (!NO_START.test(name) && !WHEN.test(name) && new RegExp(`^${PERSON}$`, "u").test(name)) return { name };
}

function assigned(query: TaskListQuery, phrase: string): TaskQuery | undefined {
  const words = phrase.split(" ");
  for (let i = 1; i < words.length && i <= 3; i++) {
    const tail = words.slice(i).join(" ");
    if (!dateClause(tail) && !DEADLINE_WORD.test(tail)) continue;
    const who = person(words.slice(0, i).join(" "));
    if (who) return withWhen({ ...query, who, individualOnly: who === "mine" }, tail);
  }
  const who = person(phrase);
  if (who) return { ...query, who, individualOnly: who === "mine" };
}

const NUMBER = "(?:(?:my |the )?(?:task|ticket)\\s*#?\\s*|#\\s*)(\\d+)";
const DETAIL = new RegExp(
  `^(?:(?:(?:show|list|check|open|pull up|tell me|look up)(?: me)?(?: (?:the )?details (?:of|for)| about)? |what(?:'s| is) (?:the (?:status|deadline|due date) (?:of|for) )?|what happened to |who (?:has|owns) )?${NUMBER}|(?:when (?:is|was) )${NUMBER} due|(?:is|was|has) ${NUMBER} (?:(?:still|already|been) )?(?:open|outstanding|in progress|started|done|finished|completed|closed|overdue|late)(?: (?:now|yet))?)$`,
);

/** A last explicit task number can support a read after a short in-thread continuation of that same task. */
function detailQuestion(text: string, previous: TaskQuery | undefined): TaskQuery | undefined {
  if (/^#\s*\d+$/.test(text) || /^open\b/.test(text)) return;
  const exact = DETAIL.exec(text);
  const raw = exact?.[1] ?? exact?.[2] ?? exact?.[3];
  if (raw) {
    const id = Number(raw);
    return id > 0 && Number.isSafeInteger(id) ? { kind: "detail", id }
      : { kind: "clarify", reply: "Which task number should I look up?" };
  }
  if (previous?.kind === "detail" && /^(?:is (?:it|that task) (?:still )?(?:done|open|finished|overdue)(?: (?:now|yet))?|when is (?:it|that task) due|what(?:'s| is) (?:its|the) (?:deadline|status)(?: now)?|show (?:me )?(?:that|the same) task)$/.test(text)) {
    return previous;
  }
}

function readExplicitList(text: string): TaskQuery | undefined {
  const each = new RegExp(`^(?:how many (${STATUS})? ?${TASK} (?:does each (?:person|employee|team member) have|(?:are there )?(?:by|per) (?:person|assignee))|(?:show (?:me )?|give me )?(?:a )?(?:breakdown|count) of (${STATUS})? ?${TASK} by (?:person|assignee))$`).exec(text);
  if (each) return list({ who: "team", view: "each", ...statusOf(each[1] ?? each[2]) });
  const people = new RegExp(`^who (?:has|have) (${STATUS}) ${TASK}$`).exec(text);
  if (people) return list({ who: "team", view: "people", ...statusOf(people[1]) });

  const counted = new RegExp(`^how many (?:(my|our) )?(${STATUS})? ?${TASK}(?: (?:do (i|we) have|are there|does (.+?) have|are (.+)|(.+)))?$`).exec(text);
  if (counted) {
    const [, possessive, status, subject, named, afterAre, tail] = counted;
    const qualifier = afterAre ?? tail;
    const ownership = /^(?:assigned to|belong to) (.+)$/.exec(qualifier ?? "");
    if (ownership) return assigned(list({ view: "count", ...statusOf(status) }), ownership[1]);
    const who = named ? person(named) : subject === "i" || possessive === "my" ? "mine" : subject === "we" || possessive === "our" ? "team" : undefined;
    if (named && !who) return;
    const finished = /^(?:were )?(?:done|completed|finished) (.+)$/.exec(qualifier ?? "");
    if (!status && finished) return withWhen(list({ who, view: "count", status: "done" }), finished[1]);
    return withWhen(list({ who, view: "count", ...statusOf(status) }), qualifier);
  }

  const whose = new RegExp(`^(?:which|what) (?:(${STATUS}) )?${TASK} (?:belong to|are assigned to|are for) (.+)$`).exec(text);
  if (whose) return assigned(list(statusOf(whose[1])), whose[2]);
  const possessive = new RegExp(`^(?:which|what) (?:(${STATUS}) )?${TASK} (?:does|do) (${PERSON}) have(?: (.+))?$`, "u").exec(text);
  if (possessive && person(possessive[2])) return withWhen(list({ who: person(possessive[2]), ...statusOf(possessive[1]) }), possessive[3]);

  const shown = text.replace(/^(?:show|list|check)(?: me)? |^(?:what(?: (?:are|is)|'s)?|which(?: (?:are|is))?|any) /, "");
  const named = new RegExp(`^(?:on )?(${PERSON})'s (?:(${STATUS}) )?(?:plate|outstanding work|${TASK})(?: (.+))?$`, "u").exec(shown);
  if (named && person(named[1])) return withWhen(list({ who: person(named[1]), ...statusOf(named[2]) }), named[3]);
  const mine = /^(?:on my (?:plate|list)|left for me)(?: (.+))?$/.exec(shown);
  if (mine) return withWhen(list({ who: "mine" }), mine[1]);

  const of = new RegExp(`^which (?:of )?(my|our|the team's) ${TASK} (?:are|is) (${STATUS})$`).exec(text);
  if (of) return list({ who: of[1] === "my" ? "mine" : "team", ...statusOf(of[2]) });

  const simple = new RegExp(`^(?:(my|our|the team's|team|all|the) )?(?:(${STATUS}) )?${TASK}(?: (?:that are |are )?(?:still )?(.+))?$`).exec(shown);
  if (simple) {
    const [, owner, status, tail] = simple;
    const who = owner === "my" ? "mine" : owner && owner !== "the" ? "team" : undefined;
    if (tail && new RegExp(`^${STATUS}$`).test(tail) && !status) return list({ who, ...statusOf(tail) });
    return withWhen(list({ who, ...statusOf(status) }), tail);
  }

  const due = /^(?:(what(?:'s| is)|what was|anything|any tasks|is anything|do (i|we) have anything|are there any tasks) |(?:only )?)((?:still )?(?:due\b.*|overdue|late|past due))(?: (?:for (me|us)( personally)?))?$/.exec(shown);
  if (due) {
    // Greedy deadline text may include the personal scope at the end.
    const scope = / for (me|us)(?: personally)?$/.exec(due[3]);
    const raw = (scope ? due[3].slice(0, scope.index) : due[3]).replace(/^still /, "");
    const who = due[2] === "i" || (scope?.[1] ?? due[4]) === "me" ? "mine"
      : due[2] === "we" || (scope?.[1] ?? due[4]) === "us" ? "team" : undefined;
    return raw === "due" ? { kind: "clarify", reply: BAD_DATE } : withWhen(list({ who }), raw);
  }
  const nextDay = /^do (i|we) have anything coming up (.+)$/.exec(text);
  if (nextDay) return withWhen(list({ who: nextDay[1] === "i" ? "mine" : "team" }), nextDay[2]);
}

function readTask(text: string, previous?: TaskQuery): TaskQuery | undefined {
  const lastList = previous?.kind === "list" ? previous : undefined;
  const direct = detailQuestion(text, previous) ?? readExplicitList(text);
  if (direct) {
    if (direct.kind === "list" && !direct.who && lastList &&
      /^(?:anything due|is anything (?:overdue|late)|(?:show )?(?:what(?:'s| is) )?due)\b/.test(text)) {
      return { ...direct, who: lastList.who };
    }
    return direct;
  }
  if (lastList && /^(?:check|show|list) (?:it |that )?again$/.test(text)) return lastList;
  const countScope = /^how many do (i|we) have left$/.exec(text);
  if (lastList && countScope) return list({ who: countScope[1] === "i" ? "mine" : "team", view: "count" });
  if (lastList && /^how many (?:are (?:still )?open|are there|in total)$/.test(text)) {
    return list({ who: lastList.who, view: "count", ...(/\bopen\b/.test(text) ? {} : { status: lastList.status, when: lastList.when }) });
  }
  if (lastList && /^(?:(?:can i get|show me|give me) )?(?:a )?breakdown by (?:person|assignee)$/.test(text)) {
    return { ...lastList, who: "team", view: "each" };
  }
  if (/^(?:which of (?:my|our) tasks (?:are|is) most urgent|(?:what(?:'s| is) )?(?:my|our) most urgent tasks?)$/.test(text)) {
    return list({ who: /\bour\b/.test(text) ? "team" : "mine", view: "priority" });
  }
  if (lastList && /^(?:what(?:'s| is) (?:the )?(?:most urgent|highest priority)|what should i do first|which (?:ones?|tasks) should (?:i|we) (?:do|prioriti[sz]e) first)$/.test(text)) {
    return list({ who: lastList.who, view: "priority" });
  }
  const follow = /^(?:and(?: (?:what|how) about)?|(?:what|how) about|actually[:,]?) (.+)$/.exec(text);
  if (lastList && follow) {
    const when = dateClause(follow[1]);
    if (when && (lastList.when || !/^actually\b/.test(text))) return { ...lastList, view: lastList.view === "priority" ? "list" : lastList.view, when };
    if (/^(?:me|us)$/.test(follow[1])) return { ...lastList, who: follow[1] === "me" ? "mine" : "team" };
  }
}

export function taskQuestion(text: string, earlier: string[] = []): TaskQuery | undefined {
  const request = readText(text);
  // Keep the conversational task-list entry points, including their assignment notices.
  // Earlier questions in those forms can still scope an exact follow-up.
  if (!request || /^(?:what tasks do i have|what(?:'s| is) on my plate)$/.test(request)) return;
  let previous: TaskQuery | undefined;
  for (const item of earlier) {
    const normalized = readText(item);
    // These short corrections still refer to the last explicit task number. They never authorize a write here.
    if (previous?.kind === "detail" && /^(?:mark (?:it|that task) (?:as )?done|move (?:it|that task) to (?:\d{1,2}(?::\d{2})?\s*(?:am|pm)|noon|midnight))$/.test(normalized)) continue;
    previous = readTask(normalized, previous);
  }
  return readTask(request, previous);
}

function makeDeadline(when: string, day: string, time: string): Deadline {
  if (when === "overdue" || when === "late" || when === "past due") return { before: { day, time } };
  if (/^(?:without|have no|no)\b/.test(when)) return { missing: true };
  const weekday = WEEKDAYS.indexOf(weekdayOf(day));
  const monday = addDays(day, -weekday);
  if (when === "this week") return { from: monday, through: addDays(monday, 6) };
  if (when === "next week") return { from: addDays(monday, 7), through: addDays(monday, 13) };
  if (when === "this weekend") return { from: addDays(monday, 5), through: addDays(monday, 6) };
  if (when === "next weekend") return { from: addDays(monday, 12), through: addDays(monday, 13) };
  if (when === "before the weekend") return { from: day, before: { day: addDays(day, (5 - weekday + 7) % 7 || 7) } };
  const exact = resolveRelativeDate(when.replace(/^(?:by|before) /, ""), day)?.date;
  if (!exact) return;
  if (when.startsWith("by ")) return { through: exact };
  if (when.startsWith("before ")) return { before: { day: exact } };
  return { from: exact, through: exact };
}

const matchesDeadline = (t: Ticket, d: Deadline) => !d || (d.missing ? !t.dueDate
  : !!t.dueDate && (!d.from || t.dueDate >= d.from) && (!d.through || t.dueDate <= d.through)
    && (!d.before || t.dueDate < d.before.day
      || (t.dueDate === d.before.day && !!t.dueTime && !!d.before.time && t.dueTime < d.before.time)));

const assigneeKey = (id: string | null, name: string) => id ? `employee:${id}` : `role:${name.trim().toLowerCase()}`;

async function legacyTaskView(tickets: TicketService, actor: Actor, filter: TaskViewFilter): Promise<TaskView & { partial: boolean }> {
  const statuses = filter.status === "active" ? ["open", "in_progress"] as const : [filter.status];
  const ctx = contextOf(actor);
  const pages = await Promise.all(statuses.map(status => tickets.listTickets(ctx, { status, limit: LEGACY_PAGE })));
  const partial = pages.some(page => page.length >= LEGACY_PAGE);
  const filtered = pages.flat().filter(t => canReadTicket(actor, t) && matchesDeadline(t, filter.deadline)
    && (!filter.assignedTo || (!!filter.assignedTo.employeeId && t.assigneeEmployeeId === filter.assignedTo.employeeId)
      || (!t.assigneeEmployeeId && filter.assignedTo.roles?.includes(t.assignee.trim().toLowerCase()))));
  filtered.sort((a, b) =>
    (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999")
    || (a.dueTime ?? "99:99").localeCompare(b.dueTime ?? "99:99") || a.id - b.id);
  const breakdown = new Map<string, TaskAssigneeCount>();
  if (filter.byAssignee) for (const t of filtered) {
    const key = assigneeKey(t.assigneeEmployeeId, t.assignee);
    const entry = breakdown.get(key) ?? { employeeId: t.assigneeEmployeeId, name: t.assignee, count: 0 };
    entry.count++;
    breakdown.set(key, entry);
  }
  return { partial, count: filtered.length, tasks: filtered.slice(0, filter.limit), assignees: [...breakdown.values()] };
}

function formatTask(t: Ticket, day: string, time: string, detail = false): string {
  const late = t.status !== "done" && matchesDeadline(t, { before: { day, time } });
  const date = t.dueDate === day ? "today" : t.dueDate
    ? shortDate(t.dueDate) + (t.dueDate.slice(0, 4) !== day.slice(0, 4) ? " " + t.dueDate.slice(0, 4) : "") : undefined;
  const status = t.status === "in_progress" ? "in progress" : t.status;
  const deadline = date ? `${late ? "overdue, due" : "due"} ${date}${t.dueTime ? " at " + shortTime(t.dueTime) : ""}` : "no deadline";
  const title = t.title.replace(/\s+/g, " ").slice(0, detail ? 200 : 100);
  return `#${t.id} ${title} · ${t.assignee} · ${status} · ${deadline}`;
}

function whenLabel(when: string | undefined, deadline: Deadline) {
  if (!when) return "";
  if (/^(?:overdue|late|past due)$/.test(when)) return " overdue";
  if (deadline?.missing) return " without deadlines";
  if (deadline?.from && deadline.from === deadline.through) {
    return " due " + (/^(?:today|tomorrow|tmrw|yesterday)$/.test(when) ? when.replace(/^tmrw$/, "tomorrow") : shortDate(deadline.from));
  }
  if (deadline?.from && deadline.through) return ` due ${when} (${shortDate(deadline.from)}–${shortDate(deadline.through)})`;
  return ` due ${when}`;
}

export async function answerTaskQuestion(query: TaskQuery, deps: {
  actor: Actor; tickets: TicketService; employees: EmployeeDirectory; profile: () => Promise<CompanyProfile | null>;
  now: Date; timezoneFallback: string;
}): Promise<string> {
  if (query.kind === "clarify") return query.reply;
  const { actor, tickets, employees, profile, now } = deps;
  const ctx = contextOf(actor);
  if (query.kind === "detail") {
    const task = await tickets.getTicket(ctx, query.id);
    if (!task || task.id !== query.id || !canReadTicket(actor, task)) return `I couldn’t find a task you can view with number #${query.id}.`;
    const timezone = (await profile())?.timezone ?? deps.timezoneFallback;
    return formatTask(task, dateInTimezone(now, timezone), timeInTimezone(now, timezone), true)
      + (task.description ? `\n${task.description.slice(0, 500)}` : "");
  }

  const teamAccess = can(actor, "tasks.view_team");
  const who = query.who ?? (teamAccess ? "team" : "mine");
  if (who !== "mine" && !teamAccess) return "Team task lists are available to leads and managers. Try “show my tasks”.";
  let assignedTo: TaskViewFilter["assignedTo"];
  let subject = who === "mine" ? "Your" : "Team";
  if (who === "mine") {
    const employee = (await employees.listEmployees(ctx)).find(e => e.id === actor.employeeId);
    const role = employee?.role?.trim().toLowerCase();
    const roles = new Set(role ? [role, ...role.split("/").map(part => part.trim())] : []);
    if (actor.role === "manager") { roles.add("manager"); roles.add("owner"); roles.add("owner/manager"); }
    if (!actor.employeeId && (query.individualOnly || !roles.size)) return "I need a linked staff account to check your assignments.";
    assignedTo = { employeeId: actor.employeeId, roles: query.individualOnly ? [] : [...roles] };
  } else if (typeof who === "object") {
    const match = await employees.resolveEmployee(ctx, who.name);
    if (match.status === "ambiguous") return "Which person did you mean? Please send their full name.";
    if (match.status === "not_found") return "I couldn’t find that name on your team roster. Try their full name.";
    if (match.status === "matched") {
      assignedTo = { employeeId: match.employee.id };
      subject = match.employee.name + "’s";
    } else {
      assignedTo = { roles: [match.role.trim().toLowerCase()] };
      subject = match.role;
    }
  }
  const timezone = (await profile())?.timezone ?? deps.timezoneFallback;
  const day = dateInTimezone(now, timezone), time = timeInTimezone(now, timezone);
  const deadline = query.view === "priority" ? { from: "0000-01-01" } : query.when ? makeDeadline(query.when, day, time) : undefined;
  if (query.when && !deadline) return BAD_DATE;
  const byAssignee = query.view === "each" || query.view === "people";
  const filter = { status: query.status, assignedTo, deadline, byAssignee,
    limit: byAssignee || query.view === "count" ? 0 : query.view === "priority" ? 3 : PAGE };
  const view = tickets.readTaskView ? await tickets.readTaskView(ctx, filter) : await legacyTaskView(tickets, actor, filter);
  const partial = "partial" in view && view.partial;
  const limitNote = partial ? "\nThe task service returned a limited set of recent records." : "";
  const status = query.status === "active" ? "open" : query.status === "done" ? "completed" : "in-progress";
  const total = query.view === "priority" ? "open tasks with deadlines" : `${status} tasks${whenLabel(query.when, deadline)}`;
  const count = partial ? (view.count ? `at least ${view.count}` : "count unavailable") : String(view.count);
  const simpleOwnList = who === "mine" && query.view === "list" && query.status === "active" && !query.when && !partial;
  const heading = simpleOwnList
    ? `You have ${view.count || "no"} open task${view.count === 1 ? "" : "s"}${view.count ? ":" : "."}`
    : `${subject} ${total} · ${count}`;
  if (query.view === "count" || (!view.count && query.view !== "each")) return heading + limitNote;
  if (byAssignee) {
    const counts = new Map((view.assignees ?? []).map(row => [assigneeKey(row.employeeId, row.name), row]));
    const roster = await employees.listEmployees(ctx);
    for (const employee of roster) {
      const key = assigneeKey(employee.id, employee.name), row = counts.get(key);
      if (row || (query.view === "each" && !partial && (view.assignees?.length ?? 0) < 100)) {
        counts.set(key, { employeeId: employee.id, name: employee.name, count: row?.count ?? 0 });
      }
    }
    const rows = [...counts.values()].sort((a, b) => a.name.localeCompare(b.name));
    const shown = rows.slice(0, 24);
    const omitted = view.count - shown.reduce((sum, row) => sum + row.count, 0);
    return [heading, ...shown.map(row =>
      `• ${row.name}${row.employeeId ? "" : " (no individual assigned)"} · ${partial ? "at least " : ""}${row.count}`),
      ...(omitted ? [`${omitted} more task${omitted === 1 ? "" : "s"} across other assignments.`] : []),
      ...(rows.length > shown.length && !omitted ? [`Showing ${shown.length} of ${rows.length} assignments.`] : []),
    ].join("\n") + limitNote;
  }
  const omitted = view.count - view.tasks.length;
  return [query.view === "priority" ? `${heading} · earliest deadlines first` : heading,
    ...view.tasks.map(t => `• ${formatTask(t, day, time)}`),
    ...(omitted > 0 ? [`${omitted} more matching task${omitted === 1 ? "" : "s"}.`] : []),
  ].join("\n") + limitNote;
}

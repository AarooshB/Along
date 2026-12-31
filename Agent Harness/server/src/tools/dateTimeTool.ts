/**
 * date_time: exact dates for this company (its timezone and opening hours), so the model never
 * does calendar math itself. Read-only; schedule drafts and tickets are only looked up.
 */
import { z } from "zod";
import { canReadTicket } from "./ticketTools";
import type {
  CompanyProfile,
  CompanyProfileService,
  SchedulingService,
  TicketService,
  Weekday,
} from "../contracts";
import { hoursOnDay } from "../context/profileText";
import { ToolInputError, ToolPermissionError, defineTool, repairLooseArgs } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { dateInTimezone, timeInTimezone, weekdayOf } from "../util/dates";
import {
  addToDate,
  businessDaysBetween,
  businessHoursStatus,
  diffDays,
  nextOpening,
  resolveRelativeDate,
} from "../utility/dateTime";
import { serviceCtx } from "./common";

const count = (what: string) =>
  z.number().int().min(-3650).max(3650).optional().describe(`${what} to add (negative to go back). For op "add".`);

export const dateTimeSchema = z.strictObject({
  op: z
    .enum(["now", "resolve", "add", "between", "until", "hours"])
    .describe(
      'now = current date/time; resolve = turn "text" into a date; add = date + days/weeks/months; ' +
        'between = days from "date" to "to"; until = days until "date" or "event"; hours = opening hours on "date".',
    ),
  text: z.string().max(100).optional().describe('A date phrase for op "resolve", e.g. "next friday", "in 2 weeks".'),
  date: z
    .string()
    .max(100)
    .optional()
    .describe('A date as YYYY-MM-DD or a phrase like "tomorrow". Defaults to today.'),
  days: count("Days"),
  weeks: count("Weeks"),
  months: count("Months"),
  to: z.string().max(100).optional().describe('End date (YYYY-MM-DD or phrase) for op "between" or "until".'),
  event: z
    .enum(["next_shift", "next_task_due"])
    .optional()
    .describe('For op "until" without a date: the next scheduled shift or the next task due date.'),
});
export type DateTimeInput = z.infer<typeof dateTimeSchema>;

type Dependency = "get_company_profile" | "get_schedule" | "list_tickets";
export interface DateTimeToolDeps {
  companyProfile: CompanyProfileService;
  scheduling?: SchedulingService;
  tickets?: TicketService;
  defaultTimezone: string;
  timezoneOf?: (companyId: string) => Promise<string>;
  canRead?: (name: Dependency, ctx: ToolContext) => boolean;
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const dayName = (date: string) => cap(weekdayOf(date));

function openDays(profile: CompanyProfile | null): Weekday[] | undefined {
  if (!profile?.operatingHours.length) return undefined;
  return profile.operatingHours.filter((h) => h.open && h.close).map((h) => h.day);
}

export function createDateTimeTool(deps: DateTimeToolDeps) {
  const canRead = (name: Dependency, ctx: ToolContext) =>
    (!ctx.allowedTools || ctx.allowedTools.includes(name)) && (deps.canRead?.(name, ctx) ?? true);

  async function context(ctx: ToolContext) {
    // An operator can disable the profile while still allowing date arithmetic.
    // Use the trusted timezone internally, without returning restricted fields.
    const visible = canRead("get_company_profile", ctx);
    const profile = visible ? await deps.companyProfile.getCompanyProfile(serviceCtx(ctx)) : null;
    const timezone = (visible ? profile?.timezone : await deps.timezoneOf?.(ctx.actor.companyId)) ?? deps.defaultTimezone;
    return { profile, visible, timezone, today: dateInTimezone(ctx.now, timezone) };
  }

  function resolveDate(text: string, today: string): string {
    const r = resolveRelativeDate(text, today);
    if (!r) throw new ToolInputError(`Could not read the date "${text}". Ask the user for the exact date.`);
    return r.date;
  }

  async function nextShift(ctx: ToolContext, today: string) {
    if (!deps.scheduling) return undefined;
    const draft = await deps.scheduling.getDraft(serviceCtx(ctx));
    if (!draft) return undefined;
    // Employees get their own next shift; managers get the next shift of anyone.
    const own = ctx.actor.role !== "manager" && ctx.actor.employeeId ? ctx.actor.employeeId : undefined;
    const upcoming = draft.result.assignments
      .filter((a) => a.date >= today && a.employeeIds.length > 0 && (!own || a.employeeIds.includes(own)))
      .sort((a, b) => (a.date + a.start).localeCompare(b.date + b.start));
    const a = upcoming[0];
    if (!a) return undefined;
    return {
      target: a.date,
      time: a.start,
      label: `${own ? "your " : ""}${a.label ? `${a.label} ` : ""}shift ${a.start}-${a.end} (${a.employeeNames.join(", ")})`,
    };
  }

  async function nextTaskDue(ctx: ToolContext, today: string) {
    const service = deps.tickets;
    if (!service || ctx.actor.group) return undefined;
    const sctx = serviceCtx(ctx);
    // Ask local stores for the earliest visible deadline in each status. The
    // HTTP API only supports newest-first pages of at most 100 tickets.
    const due = (status: "open" | "in_progress") =>
      service.listVisibleTickets?.(sctx, { status, nextDueFrom: today, limit: 1 })
        ?? service.listTickets(sctx, { status, limit: 100 });
    const tickets = [...await due("open"), ...await due("in_progress")];
    const t = tickets
      .filter((x) => x.dueDate && x.dueDate >= today && canReadTicket(ctx.actor, x))
      .sort((a, b) => `${a.dueDate}${a.dueTime ?? "99:99"}`.localeCompare(`${b.dueDate}${b.dueTime ?? "99:99"}`))[0];
    if (!t) return undefined;
    return {
      target: t.dueDate!,
      ...(t.dueTime ? { time: t.dueTime } : {}),
      label: `task #${t.id} "${t.title}" (${t.assignee})`,
    };
  }

  return defineTool({
    name: "date_time",
    repairArgs: repairLooseArgs(["days", "weeks", "months"]),
    description:
      'Exact dates and times for this company: today\'s date, relative dates ("next friday"), adding days, days ' +
      "between dates, days until a date or the next shift/task, and opening hours. Use instead of doing date math yourself.",
    inputSchema: dateTimeSchema,
    resultKind: "date_time",
    maxCallsPerTurn: 3,
    aliases: ["datetime", "date_calc", "calendar_math", "days_until"],
    examples: [
      { label: "Now", input: { op: "now" } },
      { label: "Next Friday", input: { op: "resolve", text: "next friday" } },
      { label: "Days until Dec 25", input: { op: "until", date: "Dec 25" } },
      { label: "Next task due", input: { op: "until", event: "next_task_due" } },
      { label: "Hours tomorrow", input: { op: "hours", date: "tomorrow" } },
    ],
    execute: async (input: DateTimeInput, ctx: ToolContext): Promise<Record<string, unknown>> => {
      const { profile, visible, timezone, today } = await context(ctx);
      const hoursFor = (date: string) => (profile ? hoursOnDay(profile, weekdayOf(date)) : "NOT PROVIDED");

      switch (input.op) {
        case "now": {
          const out: Record<string, unknown> = {
            date: today,
            weekday: dayName(today),
            time: timeInTimezone(ctx.now, timezone),
            ...(visible ? { timezone } : {}),
          };
          if (profile) {
            const s = businessHoursStatus(profile, ctx.now);
            out.open = s.hoursProvided ? s.open : "unknown (hours not provided)";
            out.todayHours = s.todayHours;
          } else if (visible) {
            out.todayHours = "NOT PROVIDED";
          }
          return out;
        }
        case "resolve": {
          const text = input.text ?? input.date;
          if (!text) throw new ToolInputError('Give "text", e.g. "next friday".');
          const r = resolveRelativeDate(text, today);
          if (!r) throw new ToolInputError("Could not read that date. Ask the user for the exact date.");
          return { date: r.date, weekday: dayName(r.date), explanation: r.explanation };
        }
        case "add": {
          if (input.days === undefined && input.weeks === undefined && input.months === undefined) {
            throw new ToolInputError('Give "days", "weeks" or "months" to add.');
          }
          const from = input.date ? resolveDate(input.date, today) : today;
          const result = addToDate(from, { days: input.days, weeks: input.weeks, months: input.months });
          return { from, result, weekday: dayName(result) };
        }
        case "between": {
          const toText = input.to ?? input.text;
          if (!toText) throw new ToolInputError('Give "to", the end date.');
          const from = input.date ? resolveDate(input.date, today) : today;
          const to = resolveDate(toText, today);
          const days = diffDays(from, to);
          const open = openDays(profile);
          return {
            from,
            to,
            days,
            ...(open ? { businessDays: businessDaysBetween(from, to, open) } : {}),
            weeks: Math.round((days / 7) * 100) / 100,
          };
        }
        case "until": {
          const text = input.to ?? input.date ?? input.text;
          let found: { target: string; label: string; time?: string } | undefined;
          if (text) {
            const target = resolveDate(text, today);
            found = { target, label: text };
          } else {
            // "Next scheduled event" is ambiguous for a small model: look at both saved kinds.
            // The requested kind wins; if nothing of that kind is upcoming, report the other one, labelled.
            const group = ctx.actor.group || ctx.sessionId.startsWith("imessage:group:");
            const shifts = !group && canRead("get_schedule", ctx);
            const tasks = !group && canRead("list_tickets", ctx);
            if ((!shifts && !tasks) || (input.event === "next_shift" && !shifts) || (input.event === "next_task_due" && !tasks)) {
              throw new ToolPermissionError("I can't look up that event here. Please give me a date.");
            }
            const [shift, task] = await Promise.all([shifts ? nextShift(ctx, today) : undefined, tasks ? nextTaskDue(ctx, today) : undefined]);
            const wanted = input.event === "next_shift" ? shift : input.event === "next_task_due" ? task : undefined;
            const earliest = [shift, task].filter((x): x is NonNullable<typeof x> => !!x)
              .sort((a, b) => a.target.localeCompare(b.target))[0];
            found = wanted ?? earliest;
            if (!found) return { found: false, note: shifts && tasks
              ? "No upcoming shift or task due date is saved. Say so; do not guess."
              : "No upcoming event found in the records available here." };
            if (input.event && !wanted) {
              const missing = input.event === "next_shift" ? "shift" : "task due date";
              found = { ...found, label: `${found.label} (no upcoming ${missing} is saved)` };
            }
          }
          return {
            found: true,
            target: found.target,
            weekday: dayName(found.target),
            ...(found.time ? { time: found.time } : {}),
            label: found.label,
            days: diffDays(today, found.target),
            weeks: Math.round((diffDays(today, found.target) / 7) * 10) / 10,
          };
        }
        case "hours": {
          if (!visible) throw new ToolPermissionError("I can't look up opening hours here.");
          const date = input.date ? resolveDate(input.date, today) : today;
          if (!profile) return { date, weekday: dayName(date), hours: "NOT PROVIDED" };
          const out: Record<string, unknown> = { date, weekday: dayName(date), hours: hoursFor(date) };
          if (date === today) {
            const s = businessHoursStatus(profile, ctx.now);
            out.openNow = s.hoursProvided ? s.open : "unknown (hours not provided)";
            if (s.closesAt) out.closesAt = s.closesAt;
            if (s.nextOpen) out.nextOpen = s.nextOpen;
          } else {
            const next = nextOpening(profile.operatingHours, date);
            if (next) out.nextOpen = next;
          }
          return out;
        }
      }
    },
    formatForModel: (out) => JSON.stringify(out),
  });
}

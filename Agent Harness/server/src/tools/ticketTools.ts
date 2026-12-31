import { z } from "zod";
import type { CompanyProfileService, Employee, EmployeeDirectory, ListTicketsInput, ServiceContext, Ticket, TicketService } from "../contracts";
import { createTicketResultSchema, createTicketSchema, listTicketsSchema, ticketSchema, updateTicketSchema } from "../contracts/schemas";
import { can } from "../access/levels";
import type { GroupStore } from "../channels/groups";
import type { HarnessActor } from "../harness/types";
import { defineTool, ToolError, ToolInputError, ToolPermissionError } from "../harness/toolRegistry";
import type { ToolContext, ToolVerification } from "../harness/types";
import { MANAGER_ROLE } from "../channels/classifyStaffText";
import { assertStaffAssignee, assertStaffDetails, assertStaffUpdate, staffTicketRequest } from "../understanding/ticketIntent";
import { addDays, dateInTimezone, fromMinutes, toMinutes, weekdayOf } from "../util/dates";
import { resolveRelativeDate } from "../utility/dateTime";
import { assertDueDateGrounded, assertTitleGrounded, serviceCtx } from "./common";

export { assertTitleGrounded } from "./common";

export interface TicketToolDeps {
  groups?: GroupStore;
  canReadProfile?: (ctx: ToolContext) => boolean;
  tickets: TicketService;
  employees: EmployeeDirectory;
  companyProfile: CompanyProfileService;
  /** Company timezone (for "is this due date in the past?"). */
  timezoneOf: (companyId: string) => Promise<string>;
}

/** Consistent visibility across lists, duplicate receipts and due-date lookups. */
export function canReadTicket(actor: HarnessActor, ticket: Ticket, groups?: GroupStore): boolean {
  if (actor.companyId !== ticket.companyId) return false;
  if (actor.group && !groups?.contains(actor, ticket)) return false;
  return can(actor, "tasks.view_team") || ticket.assigneeEmployeeId === null ||
    ticket.assigneeEmployeeId === actor.employeeId || ticket.createdBy === actor.userId;
}

const ticketPreview = ticketSchema.pick({ id: true, title: true, assignee: true, dueDate: true, dueTime: true, status: true, description: true })
  .partial({ description: true });

export function createTicketTools(deps: TicketToolDeps) {
  async function assignment(ctx: ToolContext, sctx: ServiceContext, text: string | undefined, name: string,
    options: { update: boolean; problem: boolean }) {
    const roster = await deps.employees.listEmployees(sctx);
    const raw = text && ctx.actor.employeeId && /^(?:me|myself)$/i.test(name) ? ctx.actor.employeeId : name;
    const group = !!ctx.actor.group || ctx.sessionId.startsWith("imessage:group:");
    const who = await resolveAssignee(deps.employees, sctx, raw, roster, group);
    if (text) assertStaffAssignee(text, who, roster, ctx, options);
    if (!options.update && !can(ctx.actor, "tasks.assign_others") && who.assigneeEmployeeId && who.assigneeEmployeeId !== ctx.actor.employeeId) {
      // Staff can add their own tasks or report a problem to a manager. Handing a coworker work needs a lead.
      const manager = roster.find((e) => e.id === who.assigneeEmployeeId && MANAGER_ROLE.test(e.role ?? ""));
      if (!manager && group) throw new ToolPermissionError("Only a lead or manager can assign a coworker a task.");
      if (!manager) throw new ToolPermissionError(`Only a lead or manager can give ${who.assignee} a task. Offer to pass ${who.assignee} a message instead.`);
    }
    return who;
  }

  const createTicket = defineTool({
    name: "create_ticket",
    description:
      "Create and save a task ticket for the current company. Requires a title and an assignee (a person's name or a role " +
      "like 'manager'); the name is matched against the company's staff. Optional dueDate (YYYY-MM-DD) and dueTime (HH:MM). " +
      "If the user did not say WHAT the task is or WHO should do it, do not call this tool: ask instead.",
    inputSchema: createTicketSchema,
    outputSchema: createTicketResultSchema.extend({ assigneeResolution: z.enum(["employee", "role", "unresolved"]) }),
    mutating: true,
    resultKind: "ticket",
    onReplay: (output) => ({ ...output, deduplicated: true }),
    examples: [
      {
        label: "Valid ticket (role assignee)",
        input: { title: "Order supplies", description: "Order cups, lids and coffee beans", assignee: "manager", dueDate: "2026-11-27" },
      },
      { label: "Invalid (missing assignee, bad date)", input: { title: "Fix sink", dueDate: "Friday" } },
      { label: "Unknown employee", input: { title: "Count register", assignee: "Zed" } },
    ],
    execute: async (input, ctx) => {
      const problem = PROBLEM_REPORT.test(ctx.conversation?.userMessage ?? "");
      const text = staffTicketRequest(ctx, problem);
      if (text && input.status && input.status !== "open") throw new ToolInputError("New tasks start open. Please confirm the task separately before changing its status.");
      if (!text) assertTitleGrounded(input.title, ctx);
      assertDueDateGrounded(input.dueDate, ctx);
      const sctx = serviceCtx(ctx);
      const relative = await relativeToOperatingHours(deps, input.dueDate, ctx);
      const today = await assertNotPast(deps, ctx, relative?.dueDate ?? input.dueDate);
      if (text) assertStaffDetails(text, input, ctx, today, { problem, relativeHours: !!relative });
      const who = await assignment(ctx, sctx, text, input.assignee, { update: false, problem });
      const result = await deps.tickets.createTicket(sctx, {
        ...input,
        ...relative,
        assignee: who.assignee,
        assigneeEmployeeId: who.assigneeEmployeeId,
      });
      if (ctx.actor.group && !result.deduplicated) deps.groups?.share(ctx.actor.companyId, ctx.actor.group, result.ticket.id);
      if (!canReadTicket(ctx.actor, result.ticket, deps.groups)) {
        throw new ToolPermissionError("That task isn't visible in this conversation. Ask a manager privately.");
      }
      return { ...result, assigneeResolution: who.resolution };
    },
    verify: (_input, result, ctx) => verifyTicket(deps.tickets, result.ticket, ctx,
      result.deduplicated ? "Found existing" : "Saved"),
    formatForModel: (r) =>
      JSON.stringify({
        saved: true,
        ticket: pickTicket(r.ticket),
        deduplicated: r.deduplicated,
        note: r.deduplicated
          ? "An identical open ticket already existed, so no duplicate was created. Tell the user it already exists."
          : "Confirm to the user using this ticket number.",
      }),
  });

  function ticketCandidates(ctx: ToolContext, filter: ListTicketsInput) {
    const sctx = serviceCtx(ctx);
    if (!ctx.actor.group && can(ctx.actor, "tasks.view_team")) return deps.tickets.listTickets(sctx, filter);
    // Legacy/HTTP providers have no group data. Keep their existing wire filters.
    return deps.tickets.listVisibleTickets?.(sctx, filter, ctx.actor.group)
      ?? deps.tickets.listTickets(sctx, { ...filter, limit: 100 });
  }

  const listTickets = defineTool({
    name: "list_tickets",
    description:
      "List the current company's task tickets, newest first. Optional filters: status (open, in_progress, done) and assignee (name or role).",
    inputSchema: listTicketsSchema,
    outputSchema: z.object({ count: z.number().int().nonnegative(), tickets: z.array(ticketSchema) }),
    resultKind: "tickets",
    examples: [
      { label: "All tickets", input: {} },
      { label: "Open tickets for manager", input: { status: "open", assignee: "manager" } },
    ],
    execute: async (input, ctx) => {
      const tickets = (await ticketCandidates(ctx, input))
        .filter((t) => canReadTicket(ctx.actor, t, deps.groups))
        .slice(0, input.limit ?? 20);
      return { count: tickets.length, tickets };
    },
    formatForModel: (r) => JSON.stringify({ count: r.count, tickets: r.tickets.map(pickTicket) }),
  });

  const updateTicket = defineTool({
    name: "update_ticket",
    description:
      "Change an existing ticket of the current company: title (rename), status (open, in_progress, done), assignee, dueDate or dueTime. " +
      "Needs the ticket number (call list_tickets first if you don't know it). Employees may only change the status of tickets assigned to them or that they reported.",
    inputSchema: updateTicketSchema,
    outputSchema: z.object({ ticket: ticketSchema, previous: ticketPreview }),
    mutating: true,
    resultKind: "ticket",
    examples: [
      { label: "Mark ticket #1 done", input: { ticketId: 1, status: "done" } },
      { label: "Reassign ticket #1", input: { ticketId: 1, assignee: "manager" } },
    ],
    execute: async (input, ctx) => {
      const sctx = serviceCtx(ctx);
      const current = await deps.tickets.getTicket(sctx, input.ticketId);
      // Tickets of other companies are indistinguishable from non-existent ones.
      if (!current || (ctx.actor.group && !canReadTicket(ctx.actor, current, deps.groups))) {
        throw new ToolError("not_found", `Ticket #${input.ticketId} was not found in this conversation.`);
      }
      if (!can(ctx.actor, "tasks.edit_team")) {
        // Someone's own task for themselves is theirs to rename and re-date.
        const theirOwn = !!ctx.actor.employeeId && current.assigneeEmployeeId === ctx.actor.employeeId && current.createdBy === ctx.actor.userId;
        if (input.assignee !== undefined || (!theirOwn && (input.dueDate !== undefined || input.dueTime !== undefined || input.title !== undefined))) {
          throw new ToolPermissionError("Employees can only change the status of a ticket, not its assignee or due date.");
        }
        // A staff member may close what is assigned to them, and what they reported themselves
        // ("the dishwasher is fixed" in the group chat closes the ticket they opened).
        const assignedToThem = !!ctx.actor.employeeId && current.assigneeEmployeeId === ctx.actor.employeeId;
        const reportedByThem = current.createdBy === ctx.actor.userId;
        if (!assignedToThem && !reportedByThem) {
          throw new ToolPermissionError(
            `Ticket #${current.id} is assigned to ${current.assignee}; employees can only update tickets assigned to them or that they reported.`,
          );
        }
      }
      const text = staffTicketRequest(ctx);
      if (text) await assertStaffUpdate(text, input, current, async () => {
        const tickets = await ticketCandidates(ctx, { limit: 100 });
        if (tickets.length >= 100) throw new ToolInputError("Please include the task number.");
        return tickets.filter((t) => canReadTicket(ctx.actor, t, deps.groups));
      });
      if (!text && input.title !== undefined && ctx.source === "agent") assertTitleGrounded(input.title, ctx);
      if (input.dueDate !== current.dueDate) assertDueDateGrounded(input.dueDate, ctx);
      const today = await assertNotPast(deps, ctx, input.dueDate);
      if (text) assertStaffDetails(text, input, ctx, today, { current });
      let assignee: { assignee?: string; assigneeEmployeeId?: string | null } = {};
      if (input.assignee !== undefined) {
        const who = await assignment(ctx, sctx, text, input.assignee, { update: true, problem: false });
        assignee = { assignee: who.assignee, assigneeEmployeeId: who.assigneeEmployeeId };
      }
      const updated = await deps.tickets.updateTicket(sctx, { ...input, ...assignee });
      if (!updated) throw new ToolError("not_found", `Ticket #${input.ticketId} does not exist for this company.`);
      return { ticket: updated, previous: pickTicket(current) };
    },
    verify: (_input, { ticket }, ctx) => verifyTicket(deps.tickets, ticket, ctx, "Updated"),
    formatForModel: (r) => JSON.stringify({ saved: true, ticket: pickTicket(r.ticket), previous: r.previous }),
  });

  return [createTicket, listTickets, updateTicket];
}

async function verifyTicket(service: TicketService, expected: Ticket, ctx: ToolContext, action: string): Promise<ToolVerification> {
  const stored = await service.getTicket(serviceCtx(ctx), expected.id);
  const comparable: (keyof Ticket)[] = [
    "id", "title", "description", "status", "assignee", "assigneeEmployeeId", "dueDate", "dueTime",
  ];
  if (expected.companyId !== ctx.actor.companyId || stored?.companyId !== ctx.actor.companyId ||
      !comparable.every((key) => stored[key] === expected[key])) {
    return { status: "uncertain", evidence: { summary: "The task update may have applied. I couldn't verify the saved ticket." } };
  }
  return { status: "verified", evidence: {
    summary: `${action} ticket #${stored.id}.`,
    ticketId: stored.id, dueDate: stored.dueDate, dueTime: stored.dueTime, status: stored.status,
  } };
}

const OPENING_OFFSET = /\b(\d+(?:\.\d+)?|half an?|one|an?)\s*(minutes?|mins?|hours?|hrs?)\s+(before|after)\s+(?:(?:our |the )?(opening|closing)(?: time)?|we (open|close))\b(?!\s+(?:the|a|an)\b)/gi;
const DATE_REFERENCE = /\b(?:(?:the )?day (?:after tomorrow|before yesterday)|today|tomorrow|tmrw|tonight|\d{4}-\d{2}-\d{2}|(?:(?:next|this coming|this|last|coming) )?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday))\b/gi;

/** The requested offset is grounded in the current turn and uses the company's local hours. */
async function relativeToOperatingHours(deps: TicketToolDeps, suggestedDate: string | null | undefined, ctx: ToolContext) {
  if (ctx.source !== "agent" || !ctx.conversation) return undefined;
  const text = ctx.conversation.userMessage;
  const offsets = [...text.matchAll(OPENING_OFFSET)];
  if (offsets.length === 0) return undefined;
  if ((ctx.allowedTools && !ctx.allowedTools.includes("get_company_profile")) || deps.canReadProfile?.(ctx) === false) {
    throw new ToolPermissionError("I can't look up opening hours here. Please give an exact deadline.");
  }
  if (offsets.length > 1) throw new ToolInputError("Which opening or closing time should this task be due relative to?");
  const [, amount, unit, direction, event, shortEvent] = offsets[0];
  const count = /^half/i.test(amount) ? 0.5 : /^(?:an?|one)$/i.test(amount) ? 1 : Number(amount);
  const minutes = /^h/i.test(unit) ? count * 60 : count;
  if (!Number.isSafeInteger(minutes) || minutes > 1440) {
    throw new ToolInputError("Give a time offset of at most 24 hours, in whole minutes.");
  }

  const profile = await deps.companyProfile.getCompanyProfile(serviceCtx(ctx));
  if (!profile) throw new ToolInputError("What time should the task be due? I couldn't find company operating hours.");
  const today = dateInTimezone(ctx.now, profile.timezone);
  const dates = new Set([...text.matchAll(DATE_REFERENCE)].flatMap(([phrase]) => {
    const parsed = resolveRelativeDate(phrase, today);
    return parsed ? [parsed.date] : [];
  }));
  if (dates.size > 1) throw new ToolInputError("Which day's opening or closing time should I use for the task?");
  const date = dates.values().next().value ?? suggestedDate;
  if (!date) throw new ToolInputError("Which day should the task be due?");
  const hours = profile.operatingHours.find((entry) => entry.day === weekdayOf(date));
  if (!hours?.open || !hours.close) {
    throw new ToolInputError("What time should the task be due? There are no opening hours on file for that date.");
  }

  const opening = toMinutes(hours.open);
  const closing = toMinutes(hours.close);
  const anchor = /^open/i.test(event ?? shortEvent) ? opening : closing < opening ? closing + 1440 : closing;
  const shifted = anchor + (direction.toLowerCase() === "before" ? -minutes : minutes);
  const dayShift = Math.floor(shifted / 1440);
  return { dueDate: addDays(date, dayShift), dueTime: fromMinutes(shifted - dayShift * 1440) };
}

function pickTicket(t: Ticket) {
  return {
    id: t.id,
    title: t.title,
    assignee: t.assignee,
    dueDate: t.dueDate,
    dueTime: t.dueTime,
    status: t.status,
    ...(t.description ? { description: t.description } : {}),
  };
}

async function assertNotPast(deps: TicketToolDeps, ctx: ToolContext, dueDate: string | null | undefined) {
  if (!dueDate) return;
  const today = dateInTimezone(ctx.now, await deps.timezoneOf(ctx.actor.companyId));
  if (dueDate < today) {
    throw new ToolInputError(`Due date ${dueDate} is in the past (today is ${today}). Ask the user for the correct date.`);
  }
  return today;
}

/**
 * Resolve the assignee against THIS company's roster: a unique person -> their
 * canonical name; a role -> the role; ambiguous / unknown -> error so the model
 * asks instead of guessing. Companies with no roster on file accept free text.
 */
export async function resolveAssignee(directory: EmployeeDirectory, sctx: ServiceContext, raw: string, knownRoster?: Employee[], group = false) {
  const roster = knownRoster ?? await directory.listEmployees(sctx);
  if (roster.length === 0) {
    return { assignee: raw, assigneeEmployeeId: null, resolution: "unresolved" as const };
  }
  const match = await directory.resolveEmployee(sctx, raw);
  switch (match.status) {
    case "matched":
      return { assignee: match.employee.name, assigneeEmployeeId: match.employee.id, resolution: "employee" as const };
    case "role":
      return { assignee: match.role, assigneeEmployeeId: null, resolution: "role" as const };
    case "ambiguous":
      if (group) throw new ToolInputError("More than one person matches. Please give the intended teammate's full name.");
      throw new ToolInputError(
        `"${raw}" matches more than one employee: ${match.candidates.map((c) => `${c.name} (${c.role ?? "staff"})`).join(", ")}. Ask the user which one.`,
      );
    case "not_found":
      if (group) throw new ToolInputError("I couldn't match that assignee. Which teammate should do the task?");
      throw new ToolInputError(
        `Nobody named "${raw}" works at this company, and it is not a known role. ` +
          `Staff: ${roster.map((e) => `${e.name} (${e.role ?? "staff"})`).join(", ")}. Ask the user who should do it.`,
      );
  }
}

/** A problem report ("the espresso machine is broken again"). */
export const PROBLEM_REPORT =
  /\b(broken|broke|leak(?:s|ing|y)?|jammed|not working|isn['’]?t working|doesn['’]?t work|stopped working|won['’]?t (?:start|turn on|work)|ran out of|run out of|out of stock|we(?:['’]re| are) out of|spill(?:ed)?)\b/i;
/** A task finished ("fixed the espresso machine", "restocked the lids"). */
export const TASK_RESOLVED = /\b(fixed|repaired|restocked|replaced|working again|took care of|all done|finished (?:the|cleaning|restocking|fixing))\b/i;

/**
 * Deterministic routing for task texts (a code guard, not prompt wording): a problem report only
 * gets the tools to file it, a "fixed it" only the tools to close it. Without this a small model
 * may answer a NEW report from memory ("that was already fixed") instead of filing it.
 */
export function focusTicketTools({ text, allowedTools }: { text: string; allowedTools: string[] }): string[] | undefined {
  if (/\?\s*$/.test(text.trim())) return undefined;
  const keep = (tools: string[]) => {
    const kept = allowedTools.filter((t) => tools.includes(t));
    return kept.length ? kept : undefined;
  };
  if (TASK_RESOLVED.test(text)) return keep(["list_tickets", "update_ticket"]);
  if (PROBLEM_REPORT.test(text)) return keep(["create_ticket", "list_tickets"]);
  return undefined;
}

import type { EmployeeDirectory, ServiceContext, Ticket, TicketService } from "../contracts";
import { createTicketSchema, listTicketsSchema, updateTicketSchema } from "../contracts/schemas";
import { defineTool, ToolError, ToolInputError, ToolPermissionError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";
import { dateInTimezone } from "../util/dates";
import { assertDueDateGrounded, assertTitleGrounded, serviceCtx } from "./common";

export { assertTitleGrounded } from "./common";

export interface TicketToolDeps {
  tickets: TicketService;
  employees: EmployeeDirectory;
  /** Company timezone (for "is this due date in the past?"). */
  timezoneOf: (companyId: string) => Promise<string>;
}

export function createTicketTools(deps: TicketToolDeps) {
  const createTicket = defineTool({
    name: "create_ticket",
    description:
      "Create and save a task ticket for the current company. Requires a title and an assignee (a person's name or a role " +
      "like 'manager'); the name is matched against the company's staff. Optional dueDate (YYYY-MM-DD) and dueTime (HH:MM). " +
      "If the user did not say WHAT the task is or WHO should do it, do not call this tool: ask instead.",
    inputSchema: createTicketSchema,
    mutating: true,
    resultKind: "ticket",
    examples: [
      {
        label: "Valid ticket (role assignee)",
        input: { title: "Order supplies", description: "Order cups, lids and coffee beans", assignee: "manager", dueDate: "2026-11-27" },
      },
      { label: "Invalid (missing assignee, bad date)", input: { title: "Fix sink", dueDate: "Friday" } },
      { label: "Unknown employee", input: { title: "Count register", assignee: "Zed" } },
    ],
    execute: async (input, ctx) => {
      assertTitleGrounded(input.title, ctx);
      assertDueDateGrounded(input.dueDate, ctx);
      const sctx = serviceCtx(ctx);
      await assertNotPast(deps, ctx, input.dueDate);
      const who = await resolveAssignee(deps.employees, sctx, input.assignee);
      const result = await deps.tickets.createTicket(sctx, {
        ...input,
        assignee: who.assignee,
        assigneeEmployeeId: who.assigneeEmployeeId,
      });
      return { ...result, assigneeResolution: who.resolution };
    },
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

  const listTickets = defineTool({
    name: "list_tickets",
    description:
      "List the current company's task tickets, newest first. Optional filters: status (open, in_progress, done) and assignee (name or role).",
    inputSchema: listTicketsSchema,
    resultKind: "tickets",
    examples: [
      { label: "All tickets", input: {} },
      { label: "Open tickets for manager", input: { status: "open", assignee: "manager" } },
    ],
    execute: async (input, ctx) => {
      const tickets = await deps.tickets.listTickets(serviceCtx(ctx), input);
      return { count: tickets.length, tickets };
    },
    formatForModel: (r) => JSON.stringify({ count: r.count, tickets: r.tickets.map(pickTicket) }),
  });

  const updateTicket = defineTool({
    name: "update_ticket",
    description:
      "Change an existing ticket of the current company: status (open, in_progress, done), assignee, dueDate or dueTime. " +
      "Needs the ticket number (call list_tickets first if you don't know it). Employees may only change the status of tickets assigned to them or that they reported.",
    inputSchema: updateTicketSchema,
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
      if (!current) throw new ToolError("not_found", `Ticket #${input.ticketId} does not exist for this company.`);
      if (ctx.actor.role !== "manager") {
        if (input.assignee !== undefined || input.dueDate !== undefined || input.dueTime !== undefined) {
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
      if (input.dueDate !== current.dueDate) assertDueDateGrounded(input.dueDate, ctx);
      await assertNotPast(deps, ctx, input.dueDate);
      let assignee: { assignee?: string; assigneeEmployeeId?: string | null } = {};
      if (input.assignee !== undefined) {
        const who = await resolveAssignee(deps.employees, sctx, input.assignee);
        assignee = { assignee: who.assignee, assigneeEmployeeId: who.assigneeEmployeeId };
      }
      const updated = await deps.tickets.updateTicket(sctx, { ...input, ...assignee });
      if (!updated) throw new ToolError("not_found", `Ticket #${input.ticketId} does not exist for this company.`);
      return { ticket: updated, previous: pickTicket(current) };
    },
    formatForModel: (r) => JSON.stringify({ saved: true, ticket: pickTicket(r.ticket), previous: r.previous }),
  });

  return [createTicket, listTickets, updateTicket];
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
}

/**
 * Resolve the assignee against THIS company's roster: a unique person -> their
 * canonical name; a role -> the role; ambiguous / unknown -> error so the model
 * asks instead of guessing. Companies with no roster on file accept free text.
 */
export async function resolveAssignee(directory: EmployeeDirectory, sctx: ServiceContext, raw: string) {
  const roster = await directory.listEmployees(sctx);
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
      throw new ToolInputError(
        `"${raw}" matches more than one employee: ${match.candidates.map((c) => `${c.name} (${c.role ?? "staff"})`).join(", ")}. Ask the user which one.`,
      );
    case "not_found":
      throw new ToolInputError(
        `Nobody named "${raw}" works at this company, and it is not a known role. ` +
          `Staff: ${roster.map((e) => `${e.name} (${e.role ?? "staff"})`).join(", ")}. Ask the user who should do it.`,
      );
  }
}

/** A problem report ("the espresso machine is broken again"). */
export const PROBLEM_REPORT =
  /\b(broken|broke|leak(?:s|ing|y)?|jammed|not working|stopped working|won'?t (?:start|turn on|work)|ran out of|run out of|out of stock|we(?:'re| are) out of|spill(?:ed)?)\b/i;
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

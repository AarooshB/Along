import type { TicketService } from "../contracts";
import { createTicketSchema, listTicketsSchema } from "../contracts/schemas";
import { defineTool, ToolInputError } from "../harness/toolRegistry";
import type { ToolContext } from "../harness/types";

export function createTicketTools(service: TicketService) {
  const createTicket = defineTool({
    name: "create_ticket",
    description:
      "Create and save a task ticket. Requires a title and an assignee (a name or a role like 'manager'). " +
      "Due date is optional (YYYY-MM-DD). If the user did not say WHAT the task is or WHO should do it, " +
      "do not call this tool: ask the user a short clarification question instead.",
    inputSchema: createTicketSchema,
    resultKind: "ticket",
    examples: [
      {
        label: "Valid ticket",
        input: {
          title: "Order supplies",
          description: "Order cups, lids and coffee beans for next week",
          assignee: "manager",
          dueDate: "2026-11-27",
        },
      },
      { label: "Invalid (missing assignee, bad date)", input: { title: "Fix sink", dueDate: "Friday" } },
    ],
    execute: (input, ctx) => {
      assertTitleGrounded(input.title, ctx);
      return service.createTicket(input);
    },
  });

  const listTickets = defineTool({
    name: "list_tickets",
    description:
      "List saved task tickets, newest first. Optionally filter by status (open, in_progress, done) or assignee.",
    inputSchema: listTicketsSchema,
    resultKind: "tickets",
    examples: [
      { label: "All tickets", input: {} },
      { label: "Open tickets for manager", input: { status: "open", assignee: "manager" } },
    ],
    execute: async (input) => {
      const tickets = await service.listTickets(input);
      return { count: tickets.length, tickets };
    },
  });

  return [createTicket, listTickets];
}

// ── Grounding guard ──
// Small models sometimes invent a task (or copy an earlier one) when the user just
// says "Create a task." We require at least one meaningful word of the title to
// appear in the user's current message, or in the clarification question the agent
// just asked (so "Who should fix the sink?" -> "Sam." still works). Words are
// compared by their first 5 letters so "napkin"/"napkins", "clean"/"cleaning" match.
// Direct tool calls (no conversation) skip the check.

const GENERIC_WORDS = new Set([
  "task", "tasks", "ticket", "tickets", "todo", "reminder", "remind", "item", "thing", "things",
  "something", "stuff", "create", "make", "new", "general", "please", "the", "and", "for", "with",
]);

function stems(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^\p{L}\p{N}]+/u)
      .filter((w) => w.length >= 3 && !GENERIC_WORDS.has(w))
      .map((w) => w.slice(0, 5)),
  );
}

export function assertTitleGrounded(title: string, ctx: ToolContext): void {
  const convo = ctx.conversation;
  if (!convo) return;
  const sources = [convo.userMessage];
  if (convo.lastAssistantMessage?.trim().endsWith("?")) sources.push(convo.lastAssistantMessage);
  const said = stems(sources.join(" "));
  const titleStems = [...stems(title)];
  if (titleStems.length > 0 && titleStems.some((s) => said.has(s))) return;
  throw new ToolInputError(
    `The task title "${title}" is not based on anything the user said in this request. ` +
      `Do not guess. Ask the user what the task is and who should do it.`,
  );
}

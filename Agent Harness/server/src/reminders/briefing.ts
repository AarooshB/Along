import { can } from "../access/levels";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { contextOf, type PeopleMessenger } from "../channels/messenger";
import type { Actor, Ticket, TicketService } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import { canReadTicket } from "../tools/ticketTools";
import { dateInTimezone, timeInTimezone } from "../util/dates";
import type { SourceCheck, SourceChecks } from "./sources";

/** Only the user's request and a stable subject ID travel with the schedule, never results or privileges. */
export type PrivateCheck = { kind: "tasks"; employeeId: string } | { kind: "task"; ticketId: number } | SourceCheck;

const WORK = /^(?:(?:check|review|track|show me|send me)\s+)?(?:my day|(?:my|([\p{L}.'’ -]{1,80})['’]s) (?:open )?tasks)$/iu;
// Match the whole subject. "Ask about task #7" is an ordinary reminder.
const TASK = /^(?:(?:check|review|track)\s+)?(?:my\s+)?(?:task|ticket)\s*#\s*(\d+)$/i;
const DENIED = "I can't read those tasks with your current permissions.";
const LIMIT = 8;

export class WorkBriefings {
  constructor(private readonly opts: {
    registry: ToolRegistry; messenger: PeopleMessenger; tickets: TicketService; clock: () => Date; sources: SourceChecks;
  }) {}

  matches(what: string) { return WORK.test(what) || TASK.test(what) || this.opts.sources.matches(what); }

  now(text: string) {
    return /^(?:(?:show me|check) )?my day$/i.test(text) ||
      (/^(?:check|review|track)\s+/i.test(text) && !!WORK.exec(text)?.[1]) || this.opts.sources.matches(text);
  }

  private async activeAssignment(actor: Actor, ticketId: number): Promise<Ticket | undefined> {
    if (!actor.employeeId || !Number.isSafeInteger(ticketId) || ticketId < 1 ||
        !this.opts.registry.allowsWithoutApproval("list_tickets", actor, "imessage:briefing")) return;
    const ticket = await this.opts.tickets.getTicket(contextOf(actor), ticketId);
    if (ticket && ticket.id === ticketId && ticket.assigneeEmployeeId === actor.employeeId &&
        ticket.status !== "done" && canReadTicket(actor, ticket)) return ticket;
  }

  async resolve(actor: Actor, what: string): Promise<PrivateCheck | { reply: string }> {
    if (!actor.employeeId) return { reply: "I need a linked staff account to run a private check." };
    const task = TASK.exec(what);
    if (task) {
      const ticketId = Number(task[1]);
      return await this.activeAssignment(actor, ticketId) ? { kind: "task", ticketId }
        : { reply: "I couldn't find that number among open tasks assigned to you. Try “my day”." };
    }
    const match = WORK.exec(what);
    if (!match) return this.opts.sources.resolve(actor, what);
    if (!this.opts.registry.allowsWithoutApproval("list_tickets", actor, "imessage:briefing")) return { reply: DENIED };
    if (!match[1]) return { kind: "tasks", employeeId: actor.employeeId };
    if (!can(actor, "tasks.view_team")) return { reply: "Only a lead or manager can check another person's tasks. Try “my day”." };
    const person = await this.opts.messenger.find(actor, match[1]);
    if (person.status === "self") return { kind: "tasks", employeeId: actor.employeeId };
    if (person.status !== "found") return { reply: "I couldn't identify one teammate. Please use their full name." };
    return { kind: "tasks", employeeId: person.person.employeeId };
  }

  /** Undefined means access or the subject went away. Never substitute team-wide results. */
  async render(actor: Actor, check: PrivateCheck, timezone: string, since?: Date): Promise<string | undefined> {
    const { registry, messenger, tickets, clock, sources } = this.opts;
    if (!actor.employeeId) return;
    if (check.kind === "task") {
      const task = await this.activeAssignment(actor, check.ticketId);
      if (!task) return;
      const date = task.dueDate ? " · due " + shortDate(task.dueDate) : "";
      const time = task.dueTime ? " at " + shortTime(task.dueTime) : "";
      return `Task #${task.id} · ${task.title.replace(/\s+/g, " ")} · ${task.status.replace("_", " ")}${date}${time}`;
    }
    if (check.kind !== "tasks") return sources.render(actor, check, timezone, since);
    const self = actor.employeeId === check.employeeId;
    if (!registry.allowsWithoutApproval("list_tickets", actor, "imessage:briefing") || (!self && !can(actor, "tasks.view_team"))) return;
    const subject = (await messenger.team(actor)).find(p => p.employeeId === check.employeeId);
    if (!subject) return;
    const ctx = contextOf(actor);
    const now = clock(), day = dateInTimezone(now, timezone), time = timeInTimezone(now, timezone);
    const rows = tickets.listVisibleTickets
      ? await tickets.listVisibleTickets(ctx, { briefing: { employeeId: check.employeeId, day, time }, limit: LIMIT + 1 })
      : (await Promise.all((["open", "in_progress"] as const).map(status => tickets.listTickets(ctx, { status, limit: 100 })))).flat();
    const lines = [`${self ? "Your day" : subject.fullName + "’s tasks"} · ${shortDate(day)}`];
    const assigned = rows.filter(t => t.assigneeEmployeeId === check.employeeId && t.status !== "done" && canReadTicket(actor, t));
    const deadline = (t: Ticket) => (t.dueDate ?? "9999-12-31") + (t.dueTime ?? "99:99");
    const byDate = (a: Ticket, b: Ticket) => deadline(a).localeCompare(deadline(b)) || b.id - a.id;
    // The local service interleaves deadline groups. Preserve that selection before sorting for display.
    if (!tickets.listVisibleTickets) assigned.sort(byDate);
    let last = "";
    for (const t of assigned.slice(0, LIMIT).sort(byDate)) {
      const past = t.dueDate && (t.dueDate < day || (t.dueDate === day && t.dueTime && t.dueTime < time));
      const section = !t.dueDate ? "No deadline" : past ? "Overdue" : t.dueDate === day ? "Due today" : "Upcoming";
      if (section !== last) {
        lines.push(section);
        last = section;
      }
      const date = t.dueDate && t.dueDate !== day ? " · " + shortDate(t.dueDate) : "";
      const due = t.dueTime ? " · " + shortTime(t.dueTime) : "";
      lines.push(`• #${t.id} ${t.title.replace(/\s+/g, " ").slice(0, 100)}${date}${due}`);
    }
    if (!assigned.length) lines.push("No open assignments found.");
    if (assigned.length > LIMIT) lines.push("Showing " + LIMIT + " active assignments. Ask for your task list to see more.");
    if (!tickets.listVisibleTickets && rows.length >= 100) lines.push("Checked up to 100 recent tasks per status.");
    if (self && registry.allowsWithoutApproval("message_person", actor, "imessage:briefing")) {
      const pending = messenger.requests.forPerson(actor.companyId, actor.employeeId).filter(q => !q.answeredAt);
      const waiting = pending.filter(q => q.toEmployeeId === actor.employeeId).length;
      const sent = pending.filter(q => q.fromEmployeeId === actor.employeeId).length;
      if (waiting) lines.push(`${waiting} ${waiting === 1 ? "question needs" : "questions need"} your reply.`);
      if (sent) lines.push(`Unanswered questions · ${sent} waiting on others.`);
    }
    return lines.join("\n");
  }
}

import { can } from "../access/levels";
import type { StaffBookings } from "../bookings";
import { startOfDay } from "../bookings/commands";
import { shortDate, shortTime } from "../channels/classifyStaffText";
import { contextOf, type PeopleMessenger } from "../channels/messenger";
import type { Actor, Ticket, TicketService } from "../contracts";
import type { ToolRegistry } from "../harness/toolRegistry";
import { canReadTicket } from "../tools/ticketTools";
import { addDays, dateInTimezone, timeInTimezone } from "../util/dates";
import type { SourceCheck, SourceChecks } from "./sources";

/** Only the user's request and a stable subject ID travel with the schedule, never results or privileges. */
export type PrivateCheck = { kind: "tasks"; employeeId: string } | { kind: "task"; ticketId: number } | { kind: "inbox" } | SourceCheck;

const WORK = /^(?:(?:check|review|track|show me|send me)\s+)?(?:my day|(?:my|([\p{L}.'’ -]{1,80})['’]s) (?:open )?tasks)$/iu;
// Match the whole subject. "Ask about task #7" is an ordinary reminder.
const TASK = /^(?:(?:check|review|track)\s+)?(?:my\s+)?(?:task|ticket)\s*#\s*(\d+)$/i;
const INBOX = /^(?:(?:check|review|show|show me|send me|summari[sz]e)\s+)?my (?:work )?inbox$/i;
const LOOKUP = /^(?:show (?:me )?)?(my (?:task|ticket)|question)\s*#\s*(\d+)$/i;
const DENIED = "I can't read those tasks with your current permissions.";
const LIMIT = 8;
const INBOX_LIMIT = 3;

function deadline(ticket: Ticket, day: string, time: string): string {
  const { dueDate, dueTime } = ticket;
  if (!dueDate) return "No deadline";
  if (dueDate < day || (dueDate === day && dueTime && dueTime < time)) return "Overdue";
  return dueDate === day ? "Due today" : "Upcoming";
}

function taskDetails(task: Ticket): string {
  const date = task.dueDate ? " · due " + shortDate(task.dueDate) : "";
  const time = task.dueTime ? " at " + shortTime(task.dueTime) : "";
  return `Task #${task.id} · ${task.title.replace(/\s+/g, " ")} · ${task.status.replace("_", " ")}${date}${time}`;
}

export class WorkBriefings {
  constructor(private readonly opts: {
    registry: ToolRegistry; messenger: PeopleMessenger; tickets: TicketService; clock: () => Date; sources: SourceChecks;
    bookings?: StaffBookings;
  }) {}

  matches(what: string) { return INBOX.test(what) || WORK.test(what) || TASK.test(what) || this.opts.sources.matches(what); }

  now(text: string) {
    return INBOX.test(text) || /^(?:(?:show me|check) )?my day$/i.test(text) ||
      (/^(?:check|review|track)\s+/i.test(text) && !!WORK.exec(text)?.[1]) || this.opts.sources.matches(text);
  }

  lookup(text: string) { return LOOKUP.exec(text); }

  async readLookup(actor: Actor, match: RegExpExecArray): Promise<string> {
    const id = Number(match[2]);
    if (match[1].toLowerCase() !== "question") {
      const task = await this.activeAssignment(actor, id);
      return task ? taskDetails(task) : "I couldn't find that number among open tasks assigned to you.";
    }
    const { registry, messenger } = this.opts;
    const question = actor.employeeId && Number.isSafeInteger(id) && id > 0 &&
      registry.allowsWithoutApproval("message_person", actor, "imessage:briefing") &&
      messenger.requests.getFor(actor.companyId, actor.employeeId, id);
    if (!question) return "I couldn't find a question you can view with that number.";
    const outgoing = question.fromEmployeeId === actor.employeeId;
    const lead = outgoing ? `You asked ${question.toName}` : `${question.fromName} asked you`;
    const status = question.answeredAt ? `Answered: ${question.answer ?? question.decision ?? ""}` : outgoing
      ? (question.seenAt ? "Waiting for a reply." : "Waiting for delivery.")
      : `Waiting for your reply. Name ${question.fromName} when you answer.`;
    return `Question #${id} · ${lead}: “${question.text}”\n${status}`;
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
    if (INBOX.test(what)) return { kind: "inbox" };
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
    const { registry, messenger, clock, sources } = this.opts;
    if (!actor.employeeId) return;
    if (check.kind === "task") {
      const task = await this.activeAssignment(actor, check.ticketId);
      return task && taskDetails(task);
    }
    if (check.kind === "inbox") return this.workInbox(actor, actor.employeeId, timezone);
    if (check.kind !== "tasks") return sources.render(actor, check, timezone, since);
    const self = actor.employeeId === check.employeeId;
    if (!registry.allowsWithoutApproval("list_tickets", actor, "imessage:briefing") || (!self && !can(actor, "tasks.view_team"))) return;
    const subject = (await messenger.team(actor)).find(p => p.employeeId === check.employeeId);
    if (!subject) return;
    const now = clock(), day = dateInTimezone(now, timezone), time = timeInTimezone(now, timezone);
    const { assigned, boundedFallback } = await this.assignments(actor, check.employeeId, day, time, LIMIT + 1);
    const lines = [`${self ? "Your day" : subject.fullName + "’s tasks"} · ${shortDate(day)}`];
    let last = "";
    for (const t of assigned.slice(0, LIMIT).sort(byDate)) {
      const section = deadline(t, day, time);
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
    if (boundedFallback) lines.push("Checked up to 100 recent tasks per status.");
    if (self && registry.allowsWithoutApproval("message_person", actor, "imessage:briefing")) {
      const pending = messenger.requests.forPerson(actor.companyId, actor.employeeId).filter(q => !q.answeredAt);
      const waiting = pending.filter(q => q.toEmployeeId === actor.employeeId).length;
      const sent = pending.filter(q => q.fromEmployeeId === actor.employeeId).length;
      if (waiting) lines.push(`${waiting} ${waiting === 1 ? "question needs" : "questions need"} your reply.`);
      if (sent) lines.push(`Unanswered questions · ${sent} waiting on others.`);
    }
    return lines.join("\n");
  }

  private async assignments(actor: Actor, employeeId: string, day: string, time: string, limit: number) {
    const { tickets } = this.opts;
    const ctx = contextOf(actor);
    const rows = tickets.listVisibleTickets
      ? await tickets.listVisibleTickets(ctx, { briefing: { employeeId, day, time }, limit })
      : (await Promise.all((["open", "in_progress"] as const).map(status => tickets.listTickets(ctx, { status, limit: 100 })))).flat();
    const assigned = rows.filter(t => t.assigneeEmployeeId === employeeId && t.status !== "done" && canReadTicket(actor, t));
    // Keep the local service's interleaved deadline groups until the display limit is applied.
    if (!tickets.listVisibleTickets) assigned.sort(byDate);
    return { assigned, boundedFallback: !tickets.listVisibleTickets && rows.length >= 100 };
  }

  private async workInbox(actor: Actor, employeeId: string, timezone: string): Promise<string> {
    const { registry, messenger, bookings, clock } = this.opts;
    const now = clock(), day = dateInTimezone(now, timezone), time = timeInTimezone(now, timezone);
    const lines = [`Your work inbox · ${shortDate(day)}`];
    const take = INBOX_LIMIT + 1;
    if (registry.allowsWithoutApproval("list_tickets", actor, "imessage:briefing")) {
      const { assigned, boundedFallback } = await this.assignments(actor, employeeId, day, time, take);
      if (assigned.length) {
        lines.push("Your open tasks");
        for (const task of assigned.slice(0, INBOX_LIMIT).sort(byDate)) {
          const date = task.dueDate && task.dueDate !== day ? ` · ${shortDate(task.dueDate)}` : "";
          const at = task.dueTime ? ` at ${shortTime(task.dueTime)}` : "";
          lines.push(`• My task #${task.id} · ${deadline(task, day, time)}${date}${at}`);
        }
        if (assigned.length > INBOX_LIMIT) lines.push('Text “my day” for more tasks.');
      }
      if (boundedFallback) lines.push("Checked up to 100 recent tasks per status.");
    }
    if (registry.allowsWithoutApproval("message_person", actor, "imessage:briefing")) {
      const { received, sent } = messenger.requests.inbox(actor.companyId, employeeId, take);
      if (received.length) {
        lines.push("Questions to answer", ...received.slice(0, INBOX_LIMIT).map(q => `• Question #${q.id}`));
        if (received.length > INBOX_LIMIT) lines.push('Text “any pending questions?” for more.');
      }
      if (sent.length) {
        lines.push("Questions you sent", ...sent.slice(0, INBOX_LIMIT).map(q =>
          `• Question #${q.id} · ${q.seen_at ? "waiting for a reply" : "waiting for delivery"}`));
        if (sent.length > INBOX_LIMIT) lines.push('Text “any replies?” for more.');
      }
    }
    if (bookings) {
      const { pending, confirmed } = bookings.inbox(actor, startOfDay(addDays(day, 2), timezone), take);
      const preview = (entry: (typeof pending)[number]) => {
        const start = new Date(entry.starts_at);
        return `• Booking #${entry.id} · ${shortDate(dateInTimezone(start, timezone))} at ${shortTime(timeInTimezone(start, timezone))}`;
      };
      if (pending.length) {
        lines.push(actor.role === "manager" ? "Booking requests to review" : "Your booking requests awaiting review",
          ...pending.slice(0, INBOX_LIMIT).map(preview));
        if (pending.length > INBOX_LIMIT) lines.push('Text “pending bookings” for more.');
      }
      if (confirmed.length) {
        lines.push("Your confirmed bookings today and tomorrow", ...confirmed.slice(0, INBOX_LIMIT).map(preview));
        if (confirmed.length > INBOX_LIMIT) lines.push('Text “upcoming bookings” for more.');
      }
    }
    if (lines.length === 1) lines.push("Nothing open in your inbox.");
    else lines.push("Text an item's label and number to open it.");
    return lines.join("\n");
  }
}

const deadlineKey = (ticket: Ticket) => (ticket.dueDate ?? "9999-12-31") + (ticket.dueTime ?? "99:99");
const byDate = (a: Ticket, b: Ticket) => deadlineKey(a).localeCompare(deadlineKey(b)) || b.id - a.id;

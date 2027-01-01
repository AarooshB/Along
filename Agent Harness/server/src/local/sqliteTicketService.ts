import type {
  CreateTicketInput,
  CreateTicketResult,
  ListTicketsInput,
  ServiceContext,
  Ticket,
  TicketGroup,
  TicketService,
  TicketStatus,
  UpdateTicketInput,
  VisibleTicketsInput,
} from "../contracts";
import { can } from "../access/levels";
import { ServiceError } from "../contracts/errors";
import type { DB } from "./db";

interface TicketRow {
  id: number;
  company_id: string;
  title: string;
  description: string;
  assignee: string;
  assignee_employee_id: string | null;
  due_date: string | null;
  due_time: string | null;
  status: TicketStatus;
  created_by: string;
  created_at: string;
  updated_at: string;
}

/**
 * MOCK Action Engine task API: tickets in local SQLite, isolated by company_id.
 *
 * Duplicate protection: creating a ticket identical to an existing OPEN ticket of
 * the same company (same normalized title, assignee, due date and time) returns
 * the existing ticket with `deduplicated: true`. This makes model retries and
 * re-delivered messages safe.
 */
export class SqliteTicketService implements TicketService {
  constructor(
    private readonly db: DB,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  async createTicket(ctx: ServiceContext, input: CreateTicketInput): Promise<CreateTicketResult> {
    // Hold the write lock through the duplicate check and insert, including when
    // the same database is opened by more than one process.
    return this.db.transaction(() => {
      const dueDate = input.dueDate ?? null;
      const dueTime = input.dueTime ?? null;
      const existing = this.db
        .prepare(
          `SELECT * FROM tickets
           WHERE company_id = ? AND status = 'open'
             AND LOWER(TRIM(title)) = LOWER(TRIM(?)) AND LOWER(assignee) = LOWER(?)
             AND due_date IS ? AND due_time IS ?
           ORDER BY id LIMIT 1`,
        )
        .get(ctx.companyId, input.title, input.assignee, dueDate, dueTime) as TicketRow | undefined;
      if (existing) return { ticket: toTicket(existing), deduplicated: true };

      const now = this.clock().toISOString();
      const row = this.db
        .prepare(
          `INSERT INTO tickets (company_id, title, description, assignee, assignee_employee_id, due_date, due_time,
                                status, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
        )
        .get(
          ctx.companyId,
          input.title,
          input.description ?? "",
          input.assignee,
          input.assigneeEmployeeId ?? null,
          dueDate,
          dueTime,
          input.status ?? "open",
          ctx.actor.userId,
          now,
          now,
        ) as TicketRow;
      return { ticket: toTicket(row), deduplicated: false };
    }).immediate();
  }

  async getTicket(ctx: ServiceContext, ticketId: number): Promise<Ticket | null> {
    const row = this.findTicket(ctx.companyId, ticketId);
    return row ? toTicket(row) : null;
  }

  async updateTicket(ctx: ServiceContext, input: UpdateTicketInput): Promise<Ticket | null> {
    // Read and authorize against the current assignment under the same lock as the write.
    return this.db.transaction(() => {
      const current = this.findTicket(ctx.companyId, input.ticketId);
      if (!current) return null;

      if (!can(ctx.actor, "tasks.edit_team")) {
        const editsDetails = [input.assignee, input.assigneeEmployeeId, input.dueDate, input.dueTime]
          .some((value) => value !== undefined);
        const assigned = !!ctx.actor.employeeId && ctx.actor.employeeId === current.assignee_employee_id;
        const reported = current.created_by === ctx.actor.userId;
        const theirOwn = assigned && reported && input.assignee === undefined && input.assigneeEmployeeId === undefined;
        if (((editsDetails || input.title !== undefined) && !theirOwn) || (!assigned && !reported)) {
          throw new ServiceError("permission_denied", "Employees can change only the status of tickets assigned to them or that they reported.");
        }
      }

      const row = this.db
        .prepare(
          `UPDATE tickets SET title = ?, status = ?, assignee = ?, assignee_employee_id = ?, due_date = ?, due_time = ?, updated_at = ?
           WHERE id = ? AND company_id = ? RETURNING *`,
        )
        .get(
          input.title ?? current.title,
          input.status ?? current.status,
          input.assignee ?? current.assignee,
          input.assignee !== undefined ? (input.assigneeEmployeeId ?? null) : current.assignee_employee_id,
          input.dueDate !== undefined ? input.dueDate : current.due_date,
          input.dueTime !== undefined ? input.dueTime : current.due_time,
          this.clock().toISOString(),
          input.ticketId,
          ctx.companyId,
        ) as TicketRow | undefined;
      return row ? toTicket(row) : null;
    }).immediate();
  }

  async listTickets(ctx: ServiceContext, filter: ListTicketsInput = {}): Promise<Ticket[]> {
    return this.queryTickets(ctx, filter);
  }

  async listVisibleTickets(ctx: ServiceContext, filter: VisibleTicketsInput, group?: TicketGroup): Promise<Ticket[]> {
    return this.queryTickets(ctx, filter, { group });
  }

  private queryTickets(ctx: ServiceContext, filter: VisibleTicketsInput, audience?: { group?: TicketGroup }): Ticket[] {
    const where = ["tickets.company_id = ?"];
    const params: unknown[] = [ctx.companyId];
    // Mirror canReadTicket before LIMIT. Private and unrelated group tasks
    // must not crowd this conversation's tickets out of a page.
    if (audience && !can(ctx.actor, "tasks.view_team")) {
      where.push("(assignee_employee_id IS NULL OR assignee_employee_id = ? OR created_by = ?)");
      params.push(ctx.actor.employeeId ?? null, ctx.actor.userId);
    }
    const group = audience?.group;
    if (group) {
      where.push("g.channel = ? AND g.conversation_id = ?");
      params.push(group.channel, group.conversationId);
    }
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.assignee) {
      // Match the display name, the first name, or the role the ticket was assigned to.
      where.push("(LOWER(assignee) = LOWER(?) OR INSTR(LOWER(assignee), LOWER(?) || ' ') = 1)");
      params.push(filter.assignee, filter.assignee);
    }
    const join = group ? "JOIN group_tickets g ON g.company_id = tickets.company_id AND g.ticket_id = tickets.id" : "";
    let order = group ? "g.ticket_id DESC" : "tickets.id DESC";
    if (filter.briefing) {
      where.push("assignee_employee_id = ? AND status <> 'done'");
      const { employeeId, day, time } = filter.briefing;
      params.push(employeeId, day, day, time, day);
      // Interleave deadlines before LIMIT so a backlog can't hide all of today's work.
      const byDate = "due_date IS NULL, due_date, COALESCE(due_time, '99:99'), tickets.id DESC";
      order = `ROW_NUMBER() OVER (PARTITION BY CASE
        WHEN due_date IS NULL THEN 3
        WHEN due_date < ? OR (due_date = ? AND due_time < ?) THEN 0
        WHEN due_date = ? THEN 1 ELSE 2 END ORDER BY ${byDate}), ${byDate}`;
    } else if (filter.nextDueFrom) {
      where.push("due_date >= ?");
      params.push(filter.nextDueFrom);
      order = "due_date, COALESCE(due_time, '99:99'), tickets.id DESC";
    }
    const sql = `SELECT tickets.* FROM tickets ${join} WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, filter.limit ?? 20) as TicketRow[];
    return rows.map(toTicket);
  }

  private findTicket(companyId: string, ticketId: number): TicketRow | undefined {
    return this.db
      .prepare(`SELECT * FROM tickets WHERE id = ? AND company_id = ?`)
      .get(ticketId, companyId) as TicketRow | undefined;
  }
}

function toTicket(r: TicketRow): Ticket {
  return {
    id: r.id,
    companyId: r.company_id,
    title: r.title,
    description: r.description,
    assignee: r.assignee,
    assigneeEmployeeId: r.assignee_employee_id,
    dueDate: r.due_date,
    dueTime: r.due_time,
    status: r.status,
    createdBy: r.created_by,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

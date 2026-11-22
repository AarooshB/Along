import type {
  CreateTicketInput,
  CreateTicketResult,
  ListTicketsInput,
  ServiceContext,
  Ticket,
  TicketService,
  TicketStatus,
  UpdateTicketInput,
} from "../contracts";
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
    const info = this.db
      .prepare(
        `INSERT INTO tickets (company_id, title, description, assignee, assignee_employee_id, due_date, due_time,
                              status, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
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
      );
    return { ticket: (await this.getTicket(ctx, Number(info.lastInsertRowid)))!, deduplicated: false };
  }

  async getTicket(ctx: ServiceContext, ticketId: number): Promise<Ticket | null> {
    const row = this.db
      .prepare(`SELECT * FROM tickets WHERE id = ? AND company_id = ?`)
      .get(ticketId, ctx.companyId) as TicketRow | undefined;
    return row ? toTicket(row) : null;
  }

  async updateTicket(ctx: ServiceContext, input: UpdateTicketInput): Promise<Ticket | null> {
    const current = await this.getTicket(ctx, input.ticketId);
    if (!current) return null;
    const next = {
      status: input.status ?? current.status,
      assignee: input.assignee ?? current.assignee,
      assigneeEmployeeId:
        input.assignee !== undefined ? (input.assigneeEmployeeId ?? null) : current.assigneeEmployeeId,
      dueDate: input.dueDate !== undefined ? input.dueDate : current.dueDate,
      dueTime: input.dueTime !== undefined ? input.dueTime : current.dueTime,
    };
    this.db
      .prepare(
        `UPDATE tickets SET status = ?, assignee = ?, assignee_employee_id = ?, due_date = ?, due_time = ?, updated_at = ?
         WHERE id = ? AND company_id = ?`,
      )
      .run(
        next.status,
        next.assignee,
        next.assigneeEmployeeId,
        next.dueDate,
        next.dueTime,
        this.clock().toISOString(),
        input.ticketId,
        ctx.companyId,
      );
    return this.getTicket(ctx, input.ticketId);
  }

  async listTickets(ctx: ServiceContext, filter: ListTicketsInput = {}): Promise<Ticket[]> {
    const where: string[] = ["company_id = ?"];
    const params: unknown[] = [ctx.companyId];
    if (filter.status) {
      where.push("status = ?");
      params.push(filter.status);
    }
    if (filter.assignee) {
      // Match the display name, the first name, or the role the ticket was assigned to.
      where.push("(LOWER(assignee) = LOWER(?) OR LOWER(assignee) LIKE LOWER(?) || ' %')");
      params.push(filter.assignee, filter.assignee);
    }
    const sql = `SELECT * FROM tickets WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`;
    const rows = this.db.prepare(sql).all(...params, filter.limit ?? 20) as TicketRow[];
    return rows.map(toTicket);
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

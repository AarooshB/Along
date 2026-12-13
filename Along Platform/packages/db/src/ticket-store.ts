import {
  DEFAULT_REMINDER_POLICIES,
  TICKET_TERMINAL_STATUSES,
  ticketEventDataSchema,
  type AutonomyAction,
  type AutonomyLevel,
  type NewTicket,
  type NewTicketEvent,
  type PendingPrompt,
  type ReminderPolicy,
  type Ticket,
  type TicketCategory,
  type TicketEvent,
  type TicketPatch,
  type TicketPriority,
  type TicketStatus,
  type TicketStore,
  type User,
  type UserRole,
} from '@along/core';
import { and, asc, eq, gt, gte, inArray, isNotNull, lte, min, notInArray, sql } from 'drizzle-orm';
import type { Tx } from './client';
import {
  autonomyRules,
  outboundMessages,
  pendingPrompts,
  shiftAssignments,
  shifts,
  tenants,
  ticketEvents,
  ticketReminderPolicies,
  ticketRoutingRules,
  tickets,
  users,
} from './schema';

type TicketRow = typeof tickets.$inferSelect;

const toTicket = (r: TicketRow): Ticket => ({
  id: r.id,
  tenantId: r.tenantId,
  number: r.number,
  title: r.title,
  details: r.details,
  location: r.location,
  category: r.category,
  priority: r.priority,
  status: r.status,
  createdBy: r.createdBy,
  assigneeId: r.assigneeId,
  sourceMessageId: r.sourceMessageId,
  dueAt: r.dueAt,
  snoozedUntil: r.snoozedUntil,
  reminderCount: r.reminderCount,
  lastRemindedAt: r.lastRemindedAt,
  resolvedBy: r.resolvedBy,
  resolutionNote: r.resolutionNote,
  mergedIntoTicketId: r.mergedIntoTicketId,
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
  version: r.version,
  timerAt: r.timerAt,
  reminderAnchorAt: r.reminderAnchorAt,
  reminderStep: r.reminderStep,
  escalatedAt: r.escalatedAt,
  dueRemindedAt: r.dueRemindedAt,
  heldForDigestAt: r.heldForDigestAt,
  lastDigestMentionAt: r.lastDigestMentionAt,
  snoozeResumeStatus: r.snoozeResumeStatus,
});

const OPEN = notInArray(tickets.status, [...TICKET_TERMINAL_STATUSES] as TicketStatus[]);

/**
 * TicketStore over the same transaction as DrizzleTenantStore. RLS is the guarantee; every
 * query also filters tenant_id explicitly as defense in depth.
 */
export class DrizzleTicketStore implements TicketStore {
  constructor(
    private readonly tx: Tx,
    private readonly tenantId: string,
    private readonly loadPrompts: (ids: string[]) => Promise<PendingPrompt[]>,
    private readonly loadUser: (row: typeof users.$inferSelect) => User,
  ) {}

  private mine() {
    return eq(tickets.tenantId, this.tenantId);
  }

  async allocateTicketNumber(): Promise<number> {
    const [r] = await this.tx
      .update(tenants)
      .set({ nextTicketNumber: sql`${tenants.nextTicketNumber} + 1` })
      .where(eq(tenants.id, this.tenantId))
      .returning({ n: tenants.nextTicketNumber });
    if (!r) throw new Error('Tenant not visible in current context');
    return r.n;
  }

  async createTicket(t: NewTicket, at: Date): Promise<Ticket> {
    const [r] = await this.tx
      .insert(tickets)
      .values({ ...t, tenantId: this.tenantId, status: 'open', createdAt: at, updatedAt: at })
      .returning();
    if (!r) throw new Error('Failed to create ticket');
    return toTicket(r);
  }

  async getTicket(id: string, opts: { forUpdate?: boolean } = {}): Promise<Ticket | null> {
    const q = this.tx
      .select()
      .from(tickets)
      .where(and(this.mine(), eq(tickets.id, id)));
    const [r] = opts.forUpdate ? await q.for('update') : await q;
    return r ? toTicket(r) : null;
  }

  async getTicketByNumber(n: number): Promise<Ticket | null> {
    const [r] = await this.tx
      .select()
      .from(tickets)
      .where(and(this.mine(), eq(tickets.number, n)))
      .for('update');
    return r ? toTicket(r) : null;
  }

  async updateTicket(
    id: string,
    expectedVersion: number,
    patch: TicketPatch,
    at: Date,
  ): Promise<Ticket | null> {
    const [r] = await this.tx
      .update(tickets)
      .set({ ...patch, version: sql`${tickets.version} + 1`, updatedAt: at })
      .where(and(this.mine(), eq(tickets.id, id), eq(tickets.version, expectedVersion)))
      .returning();
    return r ? toTicket(r) : null;
  }

  async listOpenTickets(
    filter: {
      assigneeId?: string;
      category?: TicketCategory;
      createdSince?: Date;
      statuses?: TicketStatus[];
    } = {},
  ): Promise<Ticket[]> {
    const rows = await this.tx
      .select()
      .from(tickets)
      .where(
        and(
          this.mine(),
          OPEN,
          filter.assigneeId ? eq(tickets.assigneeId, filter.assigneeId) : undefined,
          filter.category ? eq(tickets.category, filter.category) : undefined,
          filter.createdSince ? gte(tickets.createdAt, filter.createdSince) : undefined,
          filter.statuses ? inArray(tickets.status, filter.statuses) : undefined,
        ),
      )
      .orderBy(asc(tickets.createdAt), asc(tickets.number));
    return rows.map(toTicket);
  }

  async listTickets(): Promise<Ticket[]> {
    const rows = await this.tx
      .select()
      .from(tickets)
      .where(this.mine())
      .orderBy(asc(tickets.number));
    return rows.map(toTicket);
  }

  async listDueTicketTimers(now: Date, limit: number): Promise<Ticket[]> {
    const rows = await this.tx
      .select()
      .from(tickets)
      .where(and(this.mine(), OPEN, isNotNull(tickets.timerAt), lte(tickets.timerAt, now)))
      .orderBy(asc(tickets.timerAt))
      .limit(limit);
    return rows.map(toTicket);
  }

  async nextTicketTimerAt(): Promise<Date | null> {
    const [r] = await this.tx
      .select({ at: min(tickets.timerAt) })
      .from(tickets)
      .where(and(this.mine(), OPEN, isNotNull(tickets.timerAt)));
    return r?.at ?? null;
  }

  async addTicketEvent(e: NewTicketEvent, at: Date): Promise<void> {
    await this.tx.insert(ticketEvents).values({
      tenantId: this.tenantId,
      ticketId: e.ticketId,
      type: e.type,
      actorType: e.actor.type,
      actorId: e.actor.type === 'user' ? e.actor.userId : null,
      actorReason: e.actor.type === 'system' ? e.actor.reason : null,
      data: e.data,
      createdAt: at,
    });
  }

  async listTicketEvents(ticketId: string): Promise<TicketEvent[]> {
    const rows = await this.tx
      .select()
      .from(ticketEvents)
      .where(and(eq(ticketEvents.tenantId, this.tenantId), eq(ticketEvents.ticketId, ticketId)))
      .orderBy(asc(ticketEvents.id));
    return rows.map((r) => ({
      id: r.id,
      ticketId: r.ticketId,
      type: r.type,
      actor:
        r.actorType === 'user' && r.actorId
          ? { type: 'user' as const, userId: r.actorId }
          : { type: 'system' as const, reason: r.actorReason ?? '' },
      data: ticketEventDataSchema.parse(r.data),
      createdAt: r.createdAt,
    }));
  }

  async countTicketPings(userId: string, since: Date): Promise<number> {
    const [r] = await this.tx
      .select({ n: sql<number>`count(*)::int` })
      .from(ticketEvents)
      .where(
        and(
          eq(ticketEvents.tenantId, this.tenantId),
          inArray(ticketEvents.type, ['notified', 'reminded']),
          gte(ticketEvents.createdAt, since),
          sql`${ticketEvents.data}->>'toUserId' = ${userId}`,
          sql`(${ticketEvents.data}->>'countsTowardCap')::boolean`,
        ),
      );
    return r?.n ?? 0;
  }

  async getReminderPolicy(priority: TicketPriority): Promise<ReminderPolicy> {
    const [r] = await this.tx
      .select()
      .from(ticketReminderPolicies)
      .where(
        and(
          eq(ticketReminderPolicies.tenantId, this.tenantId),
          eq(ticketReminderPolicies.priority, priority),
        ),
      );
    if (!r) return DEFAULT_REMINDER_POLICIES[priority];
    return {
      priority: r.priority,
      notifyOnCreate: r.notifyOnCreate,
      repingMinutes: r.repingMinutes,
      repeatBusinessMinutes: r.repeatBusinessMinutes,
      escalateAfterMinutes: r.escalateAfterMinutes,
      escalateAfterBusinessMinutes: r.escalateAfterBusinessMinutes,
      dueDateReminder: r.dueDateReminder,
      digestWeeklyAfterDays: r.digestWeeklyAfterDays,
      countsTowardCap: r.countsTowardCap,
      breakQuietHours: r.breakQuietHours,
    };
  }

  async getRoutingRule(category: TicketCategory): Promise<{ assigneeId: string } | null> {
    const [r] = await this.tx
      .select({ assigneeId: ticketRoutingRules.assigneeId })
      .from(ticketRoutingRules)
      .where(
        and(
          eq(ticketRoutingRules.tenantId, this.tenantId),
          eq(ticketRoutingRules.category, category),
        ),
      );
    return r ?? null;
  }

  async listOpenPromptsForTicket(ticketId: string): Promise<PendingPrompt[]> {
    const rows = await this.tx
      .select({ id: pendingPrompts.id })
      .from(pendingPrompts)
      .where(
        and(
          eq(pendingPrompts.tenantId, this.tenantId),
          eq(pendingPrompts.ticketId, ticketId),
          eq(pendingPrompts.status, 'open'),
        ),
      )
      .orderBy(asc(pendingPrompts.createdAt));
    return this.loadPrompts(rows.map((r) => r.id));
  }

  async hasOutboundKey(key: string): Promise<boolean> {
    const [r] = await this.tx
      .select({ id: outboundMessages.id })
      .from(outboundMessages)
      .where(
        and(eq(outboundMessages.tenantId, this.tenantId), eq(outboundMessages.idempotencyKey, key)),
      );
    return Boolean(r);
  }

  async getAutonomyLevel(action: AutonomyAction): Promise<AutonomyLevel | null> {
    const [r] = await this.tx
      .select({ level: autonomyRules.level })
      .from(autonomyRules)
      .where(
        and(
          eq(autonomyRules.tenantId, this.tenantId),
          eq(autonomyRules.actionType, action),
          isNotNull(autonomyRules.approvedAt),
        ),
      )
      .orderBy(asc(autonomyRules.createdAt))
      .limit(1);
    return r?.level ?? null;
  }

  async listUsersOnShift(at: Date, roles: UserRole[]): Promise<User[]> {
    const rows = await this.tx
      .selectDistinct({ u: users })
      .from(users)
      .innerJoin(
        shiftAssignments,
        and(eq(shiftAssignments.userId, users.id), eq(shiftAssignments.tenantId, users.tenantId)),
      )
      .innerJoin(
        shifts,
        and(
          eq(shifts.id, shiftAssignments.shiftId),
          eq(shifts.tenantId, shiftAssignments.tenantId),
        ),
      )
      .where(
        and(
          eq(users.tenantId, this.tenantId),
          inArray(users.role, roles),
          lte(shifts.startsAt, at),
          gt(shifts.endsAt, at),
        ),
      );
    return rows.map((r) => this.loadUser(r.u));
  }
}

import type { ActionContext } from '../actions';
import type { JsonValue, Tenant } from '../domain';
import { ConflictError, InvalidTransitionError, NotFoundError } from '../errors';
import { assertCanActFor, auditActor } from '../permissions';
import type { BusinessHours } from '../time';
import type {
  Ticket,
  TicketCategory,
  TicketEventType,
  TicketPriority,
  TicketStatus,
} from './domain';
import { assertCanTicket, type TicketOp } from './permissions';
import { planNextTimer, type PlanContext } from './policy';
import type { TicketPatch } from './ports';
import type { TicketWakeup } from './scheduler';
import { canTransitionTicket, isTicketClosed } from './state-machine';

/**
 * Ticket command functions: the only code that changes tickets. Each one checks permissions
 * and the status machine, re-plans the ticket's timer, applies a compare-and-set update, and
 * writes an audit_log row plus a ticket_events row, all in the caller's tenant transaction.
 * The planned wakeup is pushed onto ctx.wakeups for scheduling after commit.
 */
export interface TicketContext extends ActionContext {
  tenant: Tenant;
  wakeups: TicketWakeup[];
}

export const businessHours = (t: Tenant): BusinessHours => ({
  timezone: t.timezone,
  opensAt: t.opensAt,
  closesAt: t.closesAt,
  businessDays: t.businessDays,
});

const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const snapshotTicket = (t: Ticket): JsonValue => ({
  number: t.number,
  status: t.status,
  priority: t.priority,
  category: t.category,
  assigneeId: t.assigneeId,
  snoozedUntil: iso(t.snoozedUntil),
  dueAt: iso(t.dueAt),
  resolutionNote: t.resolutionNote,
});

export async function planContext(
  ctx: TicketContext,
  t: Pick<Ticket, 'priority' | 'assigneeId'>,
): Promise<PlanContext> {
  const policy = await ctx.store.tickets.getReminderPolicy(t.priority);
  const assignee = t.assigneeId ? await ctx.store.getUser(t.assigneeId) : null;
  return {
    policy,
    businessHours: businessHours(ctx.tenant),
    assigneeIsOwner: assignee?.role === 'owner',
  };
}

export interface TicketRecord {
  /** audit_log action, e.g. ticket.transition. Omit for pure scheduling bookkeeping. */
  audit?: string;
  event?: { type: TicketEventType; data?: Record<string, JsonValue> };
}

/**
 * Applies a patch, re-plans the timer, and records it. Every ticket write goes through here,
 * so the version (and therefore any older wakeup) always moves together with the new timer.
 */
export async function saveTicket(
  ctx: TicketContext,
  current: Ticket,
  patch: TicketPatch,
  record: TicketRecord = {},
): Promise<Ticket> {
  const merged: Ticket = { ...current, ...patch };
  const timerAt = planNextTimer(merged, await planContext(ctx, merged));
  const updated = await ctx.store.tickets.updateTicket(
    current.id,
    current.version,
    { ...patch, timerAt },
    ctx.now,
  );
  if (!updated) throw new ConflictError(`Ticket #${current.number} changed concurrently`);
  const actor = auditActor(ctx.actor);
  if (record.audit) {
    await ctx.store.writeAudit(
      {
        actor,
        action: record.audit,
        entityType: 'ticket',
        entityId: updated.id,
        before: snapshotTicket(current),
        after: snapshotTicket(updated),
      },
      ctx.now,
    );
  }
  if (record.event) {
    await ctx.store.tickets.addTicketEvent(
      { ticketId: updated.id, type: record.event.type, actor, data: record.event.data ?? {} },
      ctx.now,
    );
  }
  if (updated.timerAt) {
    ctx.wakeups.push({
      tenantId: ctx.store.tenantId,
      ticketId: updated.id,
      version: updated.version,
      at: updated.timerAt,
    });
  }
  return updated;
}

/** Records an event (and optionally an audit row) that doesn't change the ticket row. */
export async function recordTicketEvent(
  ctx: TicketContext,
  ticket: Ticket,
  type: TicketEventType,
  data: Record<string, JsonValue>,
  audit?: string,
): Promise<void> {
  const actor = auditActor(ctx.actor);
  await ctx.store.tickets.addTicketEvent({ ticketId: ticket.id, type, actor, data }, ctx.now);
  if (audit) {
    await ctx.store.writeAudit(
      {
        actor,
        action: audit,
        entityType: 'ticket',
        entityId: ticket.id,
        before: null,
        after: data,
      },
      ctx.now,
    );
  }
}

export interface CreateTicketInput {
  title: string;
  details: string;
  location: string | null;
  category: TicketCategory;
  priority: TicketPriority;
  createdBy: string;
  assigneeId: string | null;
  sourceMessageId: string | null;
  dueAt: Date | null;
}

export async function createTicket(ctx: TicketContext, input: CreateTicketInput): Promise<Ticket> {
  assertCanActFor(ctx.actor, ctx.store.tenantId, input.createdBy);
  const number = await ctx.store.tickets.allocateTicketNumber();
  const draft = {
    status: 'open' as const,
    assigneeId: input.assigneeId,
    createdAt: ctx.now,
    dueAt: input.dueAt,
    snoozedUntil: null,
    lastRemindedAt: null,
    reminderAnchorAt: ctx.now,
    reminderStep: 0,
    escalatedAt: null,
    dueRemindedAt: null,
  };
  const timerAt = planNextTimer(draft, await planContext(ctx, input));
  const ticket = await ctx.store.tickets.createTicket(
    { ...input, number, reminderAnchorAt: ctx.now, timerAt },
    ctx.now,
  );
  const actor = auditActor(ctx.actor);
  await ctx.store.writeAudit(
    {
      actor,
      action: 'ticket.created',
      entityType: 'ticket',
      entityId: ticket.id,
      before: null,
      after: snapshotTicket(ticket),
    },
    ctx.now,
  );
  await ctx.store.tickets.addTicketEvent(
    {
      ticketId: ticket.id,
      type: 'created',
      actor,
      data: { priority: ticket.priority, category: ticket.category, assigneeId: ticket.assigneeId },
    },
    ctx.now,
  );
  if (ticket.timerAt) {
    ctx.wakeups.push({
      tenantId: ctx.store.tenantId,
      ticketId: ticket.id,
      version: ticket.version,
      at: ticket.timerAt,
    });
  }
  return ticket;
}

async function load(ctx: TicketContext, ticketId: string): Promise<Ticket> {
  const t = await ctx.store.tickets.getTicket(ticketId, { forUpdate: true });
  if (!t) throw new NotFoundError('Ticket not found');
  return t;
}

function assertTransition(t: Ticket, to: TicketStatus): void {
  if (!canTransitionTicket(t.status, to)) {
    throw new InvalidTransitionError(`Cannot move #${t.number} from ${t.status} to ${to}`);
  }
}

const OP_FOR_STATUS: Partial<Record<TicketStatus, TicketOp>> = {
  acknowledged: 'ack',
  in_progress: 'start',
  blocked: 'block',
  done: 'done',
  cancelled: 'cancel',
};

/** ack / start / block / done / cancel. Terminal moves record who resolved it and the note. */
export async function transitionTicket(
  ctx: TicketContext,
  ticketId: string,
  to: Extract<TicketStatus, 'acknowledged' | 'in_progress' | 'blocked' | 'done' | 'cancelled'>,
  opts: { note?: string } = {},
): Promise<Ticket> {
  const t = await load(ctx, ticketId);
  assertCanTicket(ctx.actor, t, OP_FOR_STATUS[to]!);
  assertTransition(t, to);
  const closing = isTicketClosed(to);
  return saveTicket(
    ctx,
    t,
    {
      status: to,
      snoozedUntil: null,
      ...(closing
        ? {
            resolvedBy: ctx.actor.kind === 'user' ? ctx.actor.user.id : null,
            resolutionNote: opts.note ?? null,
            heldForDigestAt: null,
          }
        : {}),
    },
    {
      audit: 'ticket.transition',
      event: closing
        ? { type: 'closed', data: { status: to, ...(opts.note ? { note: opts.note } : {}) } }
        : {
            type: 'status_changed',
            data: { from: t.status, to, ...(opts.note ? { note: opts.note } : {}) },
          },
    },
  );
}

export async function snoozeTicket(
  ctx: TicketContext,
  ticketId: string,
  until: Date,
): Promise<Ticket> {
  const t = await load(ctx, ticketId);
  assertCanTicket(ctx.actor, t, 'snooze');
  if (until.getTime() <= ctx.now.getTime())
    throw new InvalidTransitionError('Snooze must end in the future');
  if (t.status !== 'snoozed') assertTransition(t, 'snoozed');
  return saveTicket(
    ctx,
    t,
    {
      status: 'snoozed',
      snoozedUntil: until,
      snoozeResumeStatus: t.status === 'snoozed' ? t.snoozeResumeStatus : t.status,
    },
    {
      audit: 'ticket.transition',
      event: { type: 'snoozed', data: { until: until.toISOString() } },
    },
  );
}

/** Snooze over: back to the previous working status with a fresh reminder cycle. System only. */
export async function wakeTicket(ctx: TicketContext, t: Ticket): Promise<Ticket> {
  const resume: TicketStatus =
    t.snoozeResumeStatus &&
    t.snoozeResumeStatus !== 'blocked' &&
    !isTicketClosed(t.snoozeResumeStatus)
      ? t.snoozeResumeStatus
      : 'open';
  assertTransition(t, resume);
  return saveTicket(
    ctx,
    t,
    {
      status: resume,
      snoozedUntil: null,
      snoozeResumeStatus: null,
      reminderAnchorAt: ctx.now,
      reminderStep: 0,
    },
    { audit: 'ticket.transition', event: { type: 'woke', data: { status: resume } } },
  );
}

export async function reassignTicket(
  ctx: TicketContext,
  ticketId: string,
  toUserId: string,
): Promise<Ticket> {
  const t = await load(ctx, ticketId);
  assertCanTicket(ctx.actor, t, 'reassign');
  if (isTicketClosed(t.status)) throw new InvalidTransitionError(`#${t.number} is closed`);
  const to = await ctx.store.getUser(toUserId);
  if (!to) throw new NotFoundError('User not found');
  // A new owner hasn't seen it yet: back to open, fresh reminder cycle.
  return saveTicket(
    ctx,
    t,
    {
      assigneeId: to.id,
      status: 'open',
      snoozedUntil: null,
      snoozeResumeStatus: null,
      reminderAnchorAt: ctx.now,
      reminderStep: 0,
      heldForDigestAt: null,
    },
    {
      audit: 'ticket.reassigned',
      event: { type: 'reassigned', data: { from: t.assigneeId, to: to.id } },
    },
  );
}

export async function changeTicketPriority(
  ctx: TicketContext,
  ticketId: string,
  priority: TicketPriority,
): Promise<Ticket> {
  const t = await load(ctx, ticketId);
  assertCanTicket(ctx.actor, t, 'priority');
  if (isTicketClosed(t.status)) throw new InvalidTransitionError(`#${t.number} is closed`);
  return saveTicket(
    ctx,
    t,
    { priority, reminderAnchorAt: ctx.now, reminderStep: 0 },
    {
      audit: 'ticket.priority_changed',
      event: { type: 'priority_changed', data: { from: t.priority, to: priority } },
    },
  );
}

export async function mergeTicket(
  ctx: TicketContext,
  ticketId: string,
  intoId: string,
): Promise<Ticket> {
  const t = await load(ctx, ticketId);
  assertCanTicket(ctx.actor, t, 'merge');
  const into = await ctx.store.tickets.getTicket(intoId);
  if (!into || isTicketClosed(into.status)) throw new NotFoundError('Target ticket not open');
  if (into.id === t.id) throw new InvalidTransitionError('Cannot merge a ticket into itself');
  assertTransition(t, 'merged');
  return saveTicket(
    ctx,
    t,
    { status: 'merged', mergedIntoTicketId: into.id, snoozedUntil: null, heldForDigestAt: null },
    {
      audit: 'ticket.transition',
      event: { type: 'closed', data: { status: 'merged', into: into.number } },
    },
  );
}

export async function addTicketNote(
  ctx: TicketContext,
  ticketId: string,
  note: string,
): Promise<Ticket> {
  const t = await ctx.store.tickets.getTicket(ticketId, { forUpdate: true });
  if (!t) throw new NotFoundError('Ticket not found');
  assertCanTicket(ctx.actor, t, 'note');
  return saveTicket(
    ctx,
    t,
    { resolutionNote: note },
    { audit: 'ticket.note_added', event: { type: 'note_added', data: { note } } },
  );
}

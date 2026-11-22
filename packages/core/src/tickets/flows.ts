import { closePrompt, createPrompt } from '../actions';
import type {
  JsonValue,
  OutboundPurpose,
  OutboundRecord,
  PendingPrompt,
  Urgency,
  User,
} from '../domain';
import { formatDay, formatTime, localDate, localDayRange } from '../time';
import { recordTicketEvent, saveTicket, type TicketContext } from './actions';
import type { ReminderPolicy, Ticket } from './domain';
import type { TicketRole } from './enums';
import type { TicketPatch } from './ports';

/** Ticket prompts stay open while the ticket is on someone's plate. */
export const TICKET_PROMPT_TTL_MS = 30 * 24 * 3600_000;

/**
 * Where ticket messages go. In a turn it's Turn.send (keys derived from the inbound message);
 * from a timer or digest it's enqueueOutbound with keys derived from the ticket version.
 * Either way every message passes the M1 guard and gets an idempotency key.
 */
export interface TicketOutbox {
  send(
    to: User,
    body: string,
    opts: { purpose: OutboundPurpose; urgency: Urgency; slot: string },
  ): Promise<OutboundRecord>;
}

/** Urgent tickets only break quiet hours when the tenant's policy allows it. */
export function messageUrgency(t: Pick<Ticket, 'priority'>, policy: ReminderPolicy): Urgency {
  return t.priority === 'urgent' && policy.breakQuietHours ? 'urgent' : 'normal';
}

/** ", Room 3, due 4 PM today" */
export function ticketExtra(t: Ticket, timezone: string, now: Date): string {
  const parts: string[] = [];
  if (t.location && !t.title.toLowerCase().includes(t.location.toLowerCase()))
    parts.push(t.location);
  if (t.dueAt) {
    // Date-only due times are stored as 11:59 PM, so "past" is right for both kinds.
    const past = t.dueAt.getTime() < now.getTime();
    parts.push(`${past ? 'was due' : 'due'} ${formatDue(t.dueAt, timezone, now)}`);
  }
  return parts.length ? `, ${parts.join(', ')}` : '';
}

/** "4 PM today", "Fri Nov 27", "Fri Nov 27, 4 PM" */
export function formatDue(dueAt: Date, timezone: string, now: Date): string {
  const dateOnly = formatTime(dueAt, timezone) === '11:59 PM';
  const sameDay = localDate(dueAt, timezone) === localDate(now, timezone);
  if (dateOnly) return sameDay ? 'today' : formatDay(dueAt, timezone);
  return sameDay
    ? `${formatTime(dueAt, timezone)} today`
    : `${formatDay(dueAt, timezone)}, ${formatTime(dueAt, timezone)}`;
}

export function ticketAge(t: Ticket, now: Date): string {
  const mins = Math.round((now.getTime() - t.createdAt.getTime()) / 60_000);
  if (mins < 90) return `${Math.max(mins, 1)} min`;
  const hours = Math.round(mins / 60);
  if (hours < 36) return `${hours} hr`;
  return `${Math.round(hours / 24)} days`;
}

export async function openTicketPromptsFor(
  ctx: TicketContext,
  ticketId: string,
): Promise<PendingPrompt[]> {
  return (await ctx.store.tickets.listOpenPromptsForTicket(ticketId)).filter(
    (p) => p.expiresAt.getTime() > ctx.now.getTime(),
  );
}

/**
 * Makes sure `user` has exactly one open `ticket_followup` prompt for the ticket (an M1
 * pending prompt), replacing an older one so threaded replies point at the latest message.
 */
export async function openTicketPrompt(
  ctx: TicketContext,
  ticket: Ticket,
  user: User,
  role: TicketRole,
  question: string,
  outboundId: string | null,
): Promise<PendingPrompt> {
  const sys: TicketContext = {
    ...ctx,
    actor: { kind: 'system', reason: `ticket #${ticket.number} prompt` },
  };
  for (const p of await ctx.store.tickets.listOpenPromptsForTicket(ticket.id)) {
    if (p.kind === 'ticket_followup' && p.userId === user.id) {
      await closePrompt(sys, p.id, 'cancelled', 'superseded');
    }
  }
  const prompt = await createPrompt(sys, {
    userId: user.id,
    kind: 'ticket_followup',
    requestId: null,
    ticketId: ticket.id,
    question,
    summary: `#${ticket.number} ${ticket.title}`,
    options: [],
    payload: { kind: 'ticket_followup', ticketId: ticket.id, ticketNumber: ticket.number, role },
    expiresAt: new Date(ctx.now.getTime() + TICKET_PROMPT_TTL_MS),
  });
  if (outboundId) await ctx.store.linkPromptOutbound(prompt.id, outboundId);
  return prompt;
}

/** Closes a ticket's open prompts (follow-ups and pending reassign approvals) once it's resolved. */
export async function closeTicketPrompts(
  ctx: TicketContext,
  ticket: Ticket,
  reason: string,
  kinds: PendingPrompt['kind'][] = ['ticket_followup', 'ticket_reassign_approval'],
  onlyUserId?: string,
): Promise<void> {
  const sys: TicketContext = {
    ...ctx,
    actor: { kind: 'system', reason: `ticket #${ticket.number} ${reason}` },
  };
  for (const p of await ctx.store.tickets.listOpenPromptsForTicket(ticket.id)) {
    if (!kinds.includes(p.kind)) continue;
    if (onlyUserId && p.userId !== onlyUserId) continue;
    await closePrompt(sys, p.id, 'cancelled', reason);
  }
}

/** Start of the tenant-local day containing `now`. */
export function localDayStart(now: Date, timezone: string): Date {
  return localDayRange(localDate(now, timezone), timezone).from;
}

export async function atPingCap(
  ctx: TicketContext,
  user: User,
  policy: ReminderPolicy,
): Promise<boolean> {
  if (!policy.countsTowardCap) return false;
  const since = localDayStart(ctx.now, ctx.tenant.timezone);
  return (await ctx.store.tickets.countTicketPings(user.id, since)) >= ctx.tenant.ticketPingCap;
}

export interface PingInput {
  to: User;
  body: string;
  purpose: OutboundPurpose;
  slot: string;
  event: 'notified' | 'reminded';
  /** Bookkeeping to save with the ping (reminder counters). Empty for a first notice. */
  patch: TicketPatch;
  data?: Record<string, JsonValue>;
}

/**
 * Sends one ticket ping (notice or reminder) to the assignee, unless they've hit today's ping
 * cap, in which case the ticket is held for the next digest instead. Either way the assignee
 * has an open prompt for the ticket afterwards.
 */
export async function pingAssignee(
  ctx: TicketContext,
  outbox: TicketOutbox,
  ticket: Ticket,
  input: PingInput,
): Promise<{ ticket: Ticket; sent: boolean }> {
  const policy = await ctx.store.tickets.getReminderPolicy(ticket.priority);
  const data: Record<string, JsonValue> = {
    toUserId: input.to.id,
    countsTowardCap: policy.countsTowardCap,
    ...input.data,
  };
  if (await atPingCap(ctx, input.to, policy)) {
    const held = await saveTicket(
      ctx,
      ticket,
      { ...input.patch, heldForDigestAt: ticket.heldForDigestAt ?? ctx.now },
      { audit: 'ticket.held_for_digest', event: { type: 'held_for_digest', data } },
    );
    await openTicketPrompt(ctx, held, input.to, 'assignee', input.body, null);
    return { ticket: held, sent: false };
  }
  const out = await outbox.send(input.to, input.body, {
    purpose: input.purpose,
    urgency: messageUrgency(ticket, policy),
    slot: input.slot,
  });
  const updated =
    Object.keys(input.patch).length > 0
      ? await saveTicket(ctx, ticket, input.patch, {
          audit: `ticket.${input.event}`,
          event: { type: input.event, data },
        })
      : (await recordTicketEvent(ctx, ticket, input.event, data), ticket);
  await openTicketPrompt(ctx, updated, input.to, 'assignee', input.body, out.id);
  return { ticket: updated, sent: true };
}

/** Everyone who reported the ticket: the creator plus anyone whose report was linked to it. */
export async function ticketReporters(ctx: TicketContext, ticket: Ticket): Promise<User[]> {
  const ids = new Set<string>([ticket.createdBy]);
  for (const e of await ctx.store.tickets.listTicketEvents(ticket.id)) {
    const r = e.type === 'linked_report' ? e.data.reporterId : undefined;
    if (typeof r === 'string') ids.add(r);
  }
  const users: User[] = [];
  for (const id of ids) {
    const u = await ctx.store.getUser(id);
    if (u) users.push(u);
  }
  return users;
}

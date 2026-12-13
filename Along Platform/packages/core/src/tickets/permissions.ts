import { PermissionError } from '../errors';
import { assertSameTenant, isManager, type Actor } from '../permissions';
import type { Ticket } from './domain';

export const TICKET_OPS = [
  'ack',
  'start',
  'block',
  'snooze',
  'done',
  'cancel',
  'note',
  'reassign',
  'priority',
  'merge',
] as const;
export type TicketOp = (typeof TICKET_OPS)[number];

const ASSIGNEE_OPS: ReadonlySet<TicketOp> = new Set([
  'ack',
  'start',
  'block',
  'snooze',
  'done',
  'note',
]);
const REQUESTER_OPS: ReadonlySet<TicketOp> = new Set(['done', 'cancel', 'note']);

/**
 * Owners, managers and the system may do anything to a ticket in their tenant. An employee
 * may work a ticket assigned to them, and close (done/cancel) a ticket they reported.
 * Reassigning, changing priority and merging are owner/manager only.
 */
export function assertCanTicket(actor: Actor, ticket: Ticket, op: TicketOp): void {
  assertSameTenant(actor, ticket.tenantId);
  if (actor.kind === 'system' || isManager(actor.user)) return;
  const u = actor.user;
  if (ticket.assigneeId === u.id && ASSIGNEE_OPS.has(op)) return;
  if (ticket.createdBy === u.id && REQUESTER_OPS.has(op)) return;
  throw new PermissionError(`Employees cannot ${op} ticket #${ticket.number}`);
}

export function canTicket(actor: Actor, ticket: Ticket, op: TicketOp): boolean {
  try {
    assertCanTicket(actor, ticket, op);
    return true;
  } catch {
    return false;
  }
}

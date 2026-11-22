import type { TicketStatus } from './domain';

/**
 * Allowed ticket status transitions:
 *   open -> acknowledged -> in_progress -> done, plus snoozed, blocked, cancelled, merged.
 * Working states can move between each other, back to open (reassignment resets
 * acknowledgement), or into a terminal state. A snooze ends in a working state.
 */
const WORKING: readonly TicketStatus[] = ['open', 'acknowledged', 'in_progress', 'blocked'];
const TERMINAL: readonly TicketStatus[] = ['done', 'cancelled', 'merged'];

const TRANSITIONS: Record<TicketStatus, readonly TicketStatus[]> = {
  open: ['acknowledged', 'in_progress', 'snoozed', 'blocked', ...TERMINAL],
  acknowledged: ['open', 'in_progress', 'snoozed', 'blocked', ...TERMINAL],
  in_progress: ['open', 'acknowledged', 'snoozed', 'blocked', ...TERMINAL],
  blocked: ['open', 'acknowledged', 'in_progress', 'snoozed', ...TERMINAL],
  snoozed: ['open', 'acknowledged', 'in_progress', ...TERMINAL],
  done: [],
  cancelled: [],
  merged: [],
};

export const TICKET_TERMINAL_STATUSES = TERMINAL;
export const TICKET_WORKING_STATUSES = WORKING;

export const isTicketClosed = (s: TicketStatus): boolean => TERMINAL.includes(s);

export function canTransitionTicket(from: TicketStatus, to: TicketStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

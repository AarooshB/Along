// Leaf module (imports nothing from core) so M1's domain.ts can use ticket schemas.

// ---- Enumerations (the db package builds its Postgres enums from these arrays) ----

export const TICKET_STATUSES = [
  'open',
  'acknowledged',
  'in_progress',
  'snoozed',
  'blocked',
  'done',
  'cancelled',
  'merged',
] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];

export const TICKET_PRIORITIES = ['urgent', 'high', 'normal', 'low'] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];

export const TICKET_CATEGORIES = [
  'supplies',
  'equipment',
  'facilities',
  'student_family',
  'admin',
  'other',
] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

export const TICKET_EVENT_TYPES = [
  'created',
  'notified',
  'linked_report',
  'reminded',
  'held_for_digest',
  'snoozed',
  'woke',
  'status_changed',
  'reassign_requested',
  'reassigned',
  'escalated',
  'priority_changed',
  'note_added',
  'closed',
] as const;
export type TicketEventType = (typeof TICKET_EVENT_TYPES)[number];

/** A ticket's place in a person's day: who is involved and how. */
export const TICKET_ROLES = ['assignee', 'requester', 'escalation'] as const;
export type TicketRole = (typeof TICKET_ROLES)[number];

import type {
  AuditActor,
  AutonomyAction,
  AutonomyLevel,
  JsonValue,
  PendingPrompt,
  User,
  UserRole,
} from '../domain';
import type { ReminderPolicy, Ticket, TicketEvent } from './domain';
import type { TicketCategory, TicketEventType, TicketPriority, TicketStatus } from './enums';

export interface NewTicket {
  number: number;
  title: string;
  details: string;
  location: string | null;
  category: TicketCategory;
  priority: TicketPriority;
  createdBy: string;
  assigneeId: string | null;
  sourceMessageId: string | null;
  dueAt: Date | null;
  reminderAnchorAt: Date;
  timerAt: Date | null;
}

/** Fields a ticket write may change. id, tenant, number, creator and timestamps are fixed. */
export type TicketPatch = Partial<
  Pick<
    Ticket,
    | 'title'
    | 'details'
    | 'location'
    | 'category'
    | 'priority'
    | 'status'
    | 'assigneeId'
    | 'dueAt'
    | 'snoozedUntil'
    | 'reminderCount'
    | 'lastRemindedAt'
    | 'resolvedBy'
    | 'resolutionNote'
    | 'mergedIntoTicketId'
    | 'timerAt'
    | 'reminderAnchorAt'
    | 'reminderStep'
    | 'escalatedAt'
    | 'dueRemindedAt'
    | 'heldForDigestAt'
    | 'lastDigestMentionAt'
    | 'snoozeResumeStatus'
  >
>;

export interface NewTicketEvent {
  ticketId: string;
  type: TicketEventType;
  actor: AuditActor;
  data: Record<string, JsonValue>;
}

/** Ticket data access, bound to the same tenant transaction as its TenantStore. */
export interface TicketStore {
  /** Next per-tenant ticket number (row-locks the tenant until commit). */
  allocateTicketNumber(): Promise<number>;
  createTicket(t: NewTicket, at: Date): Promise<Ticket>;
  /** forUpdate takes a row lock, serializing timers against inbound replies. */
  getTicket(id: string, opts?: { forUpdate?: boolean }): Promise<Ticket | null>;
  getTicketByNumber(n: number): Promise<Ticket | null>;
  /** Compare-and-set on version; bumps it. Returns null when the version moved. */
  updateTicket(
    id: string,
    expectedVersion: number,
    patch: TicketPatch,
    at: Date,
  ): Promise<Ticket | null>;
  /** Tickets not in a terminal status, oldest first. */
  listOpenTickets(filter?: {
    assigneeId?: string;
    category?: TicketCategory;
    createdSince?: Date;
    statuses?: TicketStatus[];
  }): Promise<Ticket[]>;
  listTickets(): Promise<Ticket[]>;
  /** Tickets whose timer is due at `now`. */
  listDueTicketTimers(now: Date, limit: number): Promise<Ticket[]>;
  /** Earliest pending timer, for the simulator's clock stepping. */
  nextTicketTimerAt(): Promise<Date | null>;

  addTicketEvent(e: NewTicketEvent, at: Date): Promise<void>;
  listTicketEvents(ticketId: string): Promise<TicketEvent[]>;
  /** Non-urgent `notified`/`reminded` events addressed to the user since `since`. */
  countTicketPings(userId: string, since: Date): Promise<number>;

  /** The tenant's policy for that priority, or the built-in default. */
  getReminderPolicy(priority: TicketPriority): Promise<ReminderPolicy>;
  getRoutingRule(category: TicketCategory): Promise<{ assigneeId: string } | null>;

  /** Open prompts (any kind) about this ticket. */
  listOpenPromptsForTicket(ticketId: string): Promise<PendingPrompt[]>;
  hasOutboundKey(key: string): Promise<boolean>;
  getAutonomyLevel(action: AutonomyAction): Promise<AutonomyLevel | null>;
  /** Users with one of the roles who are assigned a shift in progress at `at`. */
  listUsersOnShift(at: Date, roles: UserRole[]): Promise<User[]>;
}

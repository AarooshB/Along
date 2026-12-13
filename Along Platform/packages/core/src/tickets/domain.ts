import { z } from 'zod';
import { jsonValueSchema, type AuditActor, type JsonValue } from '../domain';

export * from './enums';
import type { TicketCategory, TicketPriority, TicketStatus, TicketEventType } from './enums';
import { TICKET_PRIORITIES } from './enums';

/** Rank for sorting: urgent first. */
export const PRIORITY_RANK: Record<TicketPriority, number> = {
  urgent: 0,
  high: 1,
  normal: 2,
  low: 3,
};

/** Categories where Along asks for an optional one-line note on completion. */
export const NOTE_CATEGORIES: ReadonlySet<TicketCategory> = new Set(['equipment', 'facilities']);

// ---- Entities ----

export interface Ticket {
  id: string;
  tenantId: string;
  number: number;
  title: string;
  details: string;
  location: string | null;
  category: TicketCategory;
  priority: TicketPriority;
  status: TicketStatus;
  createdBy: string;
  assigneeId: string | null;
  sourceMessageId: string | null;
  dueAt: Date | null;
  snoozedUntil: Date | null;
  reminderCount: number;
  lastRemindedAt: Date | null;
  resolvedBy: string | null;
  resolutionNote: string | null;
  mergedIntoTicketId: string | null;
  createdAt: Date;
  updatedAt: Date;
  // Scheduling state.
  /** Bumped on every write; compare-and-set key and timer staleness check. */
  version: number;
  /** Next durable wakeup; null when nothing is scheduled. */
  timerAt: Date | null;
  /** Start of the current reminder cycle (creation, reassign, priority change, wake). */
  reminderAnchorAt: Date;
  /** Re-pings sent in the current cycle. */
  reminderStep: number;
  escalatedAt: Date | null;
  dueRemindedAt: Date | null;
  heldForDigestAt: Date | null;
  lastDigestMentionAt: Date | null;
  /** Status to return to when a snooze ends. */
  snoozeResumeStatus: TicketStatus | null;
}

export interface ReminderPolicy {
  priority: TicketPriority;
  notifyOnCreate: boolean;
  /** Wall-clock minutes after the anchor for each re-ping. */
  repingMinutes: number[];
  /** Business minutes between repeat reminders. */
  repeatBusinessMinutes: number | null;
  escalateAfterMinutes: number | null;
  escalateAfterBusinessMinutes: number | null;
  dueDateReminder: boolean;
  /** Low priority: after this many days, include in the digest only once a week. */
  digestWeeklyAfterDays: number | null;
  countsTowardCap: boolean;
  breakQuietHours: boolean;
}

export const reminderPolicySchema = z.object({
  priority: z.enum(TICKET_PRIORITIES),
  notifyOnCreate: z.boolean(),
  repingMinutes: z.array(z.number().int().positive()),
  repeatBusinessMinutes: z.number().int().positive().nullable(),
  escalateAfterMinutes: z.number().int().positive().nullable(),
  escalateAfterBusinessMinutes: z.number().int().positive().nullable(),
  dueDateReminder: z.boolean(),
  digestWeeklyAfterDays: z.number().int().positive().nullable(),
  countsTowardCap: z.boolean(),
  breakQuietHours: z.boolean(),
});

/**
 * Default reminder policies (seeded per tenant, and the fallback if a row is missing).
 * Business-day length comes from the tenant's opening hours, so "1 business day" is stored as
 * a sentinel and resolved by the planner (see BUSINESS_DAY).
 */
export const BUSINESS_DAY = -1;

export const DEFAULT_REMINDER_POLICIES: Record<TicketPriority, ReminderPolicy> = {
  urgent: {
    priority: 'urgent',
    notifyOnCreate: true,
    repingMinutes: [15, 45],
    repeatBusinessMinutes: null,
    // "then escalate": 15 minutes after the last re-ping.
    escalateAfterMinutes: 60,
    escalateAfterBusinessMinutes: null,
    dueDateReminder: false,
    digestWeeklyAfterDays: null,
    countsTowardCap: false,
    breakQuietHours: false,
  },
  high: {
    priority: 'high',
    notifyOnCreate: true,
    repingMinutes: [],
    repeatBusinessMinutes: 120,
    escalateAfterMinutes: null,
    escalateAfterBusinessMinutes: BUSINESS_DAY,
    dueDateReminder: false,
    digestWeeklyAfterDays: null,
    countsTowardCap: true,
    breakQuietHours: false,
  },
  normal: {
    priority: 'normal',
    notifyOnCreate: true,
    repingMinutes: [],
    repeatBusinessMinutes: null,
    escalateAfterMinutes: null,
    escalateAfterBusinessMinutes: null,
    dueDateReminder: true,
    digestWeeklyAfterDays: null,
    countsTowardCap: true,
    breakQuietHours: false,
  },
  low: {
    priority: 'low',
    notifyOnCreate: false,
    repingMinutes: [],
    repeatBusinessMinutes: null,
    escalateAfterMinutes: null,
    escalateAfterBusinessMinutes: null,
    dueDateReminder: false,
    digestWeeklyAfterDays: 7,
    countsTowardCap: true,
    breakQuietHours: false,
  },
};

export interface TicketEvent {
  id: number;
  ticketId: string;
  type: TicketEventType;
  actor: AuditActor;
  data: Record<string, JsonValue>;
  createdAt: Date;
}

export const ticketEventDataSchema = z.record(z.string(), jsonValueSchema);

/**
 * Actions exempt from the 30-day suggest-only period (CLAUDE.md section 9): they only record,
 * confirm and remind. Anything that moves work to another person or touches a shift is not.
 */
export const AUTONOMY_EXEMPT_ACTIONS = [
  'ticket_create',
  'ticket_confirm',
  'ticket_remind',
  'ticket_digest',
  'ticket_escalate',
] as const;

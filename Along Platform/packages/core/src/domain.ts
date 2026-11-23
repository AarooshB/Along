import { z } from 'zod';
import { ticketCommandSchema } from './tickets/commands';
import { TICKET_ROLES } from './tickets/enums';

// ---- Enumerations (the db package builds its Postgres enums from these arrays) ----

export const USER_ROLES = ['owner', 'manager', 'employee'] as const;
export type UserRole = (typeof USER_ROLES)[number];

export const CONSENT_STATUSES = ['pending', 'opted_in', 'opted_out'] as const;
export type ConsentStatus = (typeof CONSENT_STATUSES)[number];

export const MESSAGE_DIRECTIONS = ['inbound', 'outbound'] as const;
export type MessageDirection = (typeof MESSAGE_DIRECTIONS)[number];

export const REQUEST_TYPES = ['time_off', 'coverage', 'swap', 'late', 'escalation'] as const;
export type RequestType = (typeof REQUEST_TYPES)[number];

export const REQUEST_STATES = [
  'draft',
  'pending_peer',
  'pending_manager',
  'approved',
  'rejected',
  'applied',
  'cancelled',
  'expired',
] as const;
export type RequestState = (typeof REQUEST_STATES)[number];

export const APPROVAL_DECISIONS = ['approved', 'rejected'] as const;
export type ApprovalDecision = (typeof APPROVAL_DECISIONS)[number];

export const PROMPT_KINDS = [
  'coverage_offer',
  'manager_approval',
  'disambiguation',
  // Milestone T: one open prompt per ticket per participant; free-text note; owner yes/no.
  'ticket_followup',
  'ticket_note',
  'ticket_reassign_approval',
] as const;
export type PromptKind = (typeof PROMPT_KINDS)[number];

export const PROMPT_STATUSES = ['open', 'resolved', 'expired', 'cancelled'] as const;
export type PromptStatus = (typeof PROMPT_STATUSES)[number];

export const AUTONOMY_LEVELS = ['suggest', 'act_and_notify', 'auto'] as const;
export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

/** Action types an autonomy rule can cover: the request types plus ticket reassignment. */
export const AUTONOMY_ACTIONS = [...REQUEST_TYPES, 'ticket_reassign'] as const;
export type AutonomyAction = (typeof AUTONOMY_ACTIONS)[number];

export const OUTBOUND_STATUSES = [
  'queued', // ready to send once send_after passes
  'scheduled', // deferred by the guard (quiet hours)
  'sending', // claimed by a dispatcher; never re-sent automatically
  'sent',
  'failed', // gave up after retries
  'blocked', // guard refused (consent)
] as const;
export type OutboundStatus = (typeof OUTBOUND_STATUSES)[number];

export const URGENCIES = ['normal', 'urgent'] as const;
export type Urgency = (typeof URGENCIES)[number];

/** Why an outbound message exists. Drives consent exemptions and idempotency keys. */
export const OUTBOUND_PURPOSES = [
  'reply',
  'opt_in_prompt',
  'opt_in_confirmation',
  'stop_confirmation',
  'help',
  'unknown_sender',
  'owner_alert',
  'prompt',
  'request_update',
  'ticket_notice',
  'ticket_reminder',
  'ticket_escalation',
  'ticket_digest',
  'ticket_update',
] as const;
export type OutboundPurpose = (typeof OUTBOUND_PURPOSES)[number];

// ---- Answers to pending prompts ----

export const answerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('yes') }),
  z.object({ kind: z.literal('no') }),
  z.object({ kind: z.literal('number'), value: z.number().int().positive() }),
  z.object({ kind: z.literal('ticket'), command: ticketCommandSchema }),
  z.object({ kind: z.literal('text'), text: z.string().min(1) }),
]);
export type Answer = z.infer<typeof answerSchema>;

// ---- JSON payloads (validated whenever read from the database) ----

export const promptPayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('coverage_offer'),
    requestId: z.uuid(),
    shiftId: z.uuid().nullable(),
    forUserId: z.uuid(),
  }),
  z.object({ kind: z.literal('manager_approval'), requestId: z.uuid() }),
  z.object({
    kind: z.literal('disambiguation'),
    candidatePromptIds: z.array(z.uuid()).min(2),
    answer: answerSchema,
  }),
  z.object({
    kind: z.literal('ticket_followup'),
    ticketId: z.uuid(),
    ticketNumber: z.number().int().positive(),
    role: z.enum(TICKET_ROLES),
  }),
  z.object({ kind: z.literal('ticket_note'), ticketId: z.uuid() }),
  z.object({
    kind: z.literal('ticket_reassign_approval'),
    ticketId: z.uuid(),
    toUserId: z.uuid(),
    requestedById: z.uuid(),
  }),
]);
export type PromptPayload = z.infer<typeof promptPayloadSchema>;

export const promptOptionSchema = z.object({ key: z.string(), label: z.string() });
export type PromptOption = z.infer<typeof promptOptionSchema>;

export const requestDetailsSchema = z.object({
  text: z.string().optional(),
  intent: z.string().optional(),
  /** Tenant-local calendar date the request is about, YYYY-MM-DD. */
  localDate: z.string().optional(),
  minutesLate: z.number().int().nonnegative().optional(),
  coverUserId: z.uuid().optional(),
  reason: z.string().optional(),
  sourceMessageId: z.uuid().optional(),
});
export type RequestDetails = z.infer<typeof requestDetailsSchema>;

export const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);
export type JsonValue = string | number | boolean | null | JsonValue[] | { [k: string]: JsonValue };

// ---- Entities ----

export interface Tenant {
  id: string;
  name: string;
  timezone: string;
  /** Local wall-clock times, "HH:MM". Equal values mean no quiet hours. */
  quietHoursStart: string;
  quietHoursEnd: string;
  trustRampStart: Date | null;
  createdAt: Date;
  /** Local "HH:MM" opening time (morning digests, business-hour reminders). */
  opensAt: string;
  closesAt: string;
  /** ISO weekdays, 1 = Monday … 7 = Sunday. */
  businessDays: number[];
  /** Named places reports can mention ("Room 3"). */
  locations: string[];
  /** Max non-urgent ticket pings per person per day; overflow goes to the next digest. */
  ticketPingCap: number;
}

export interface User {
  id: string;
  tenantId: string;
  name: string;
  phone: string;
  role: UserRole;
  isMinor: boolean;
  qualifications: string[];
  consentStatus: ConsentStatus;
  consentUpdatedAt: Date | null;
}

export interface ChannelLine {
  id: string;
  tenantId: string;
  provider: string;
  address: string;
}

export interface StoredInboundMessage {
  id: string;
  tenantId: string;
  channelLineId: string;
  provider: string;
  providerMessageId: string;
  from: string;
  to: string;
  text: string;
  replyToProviderMessageId: string | null;
  occurredAt: Date;
  processedAt: Date | null;
}

export interface PendingPrompt {
  id: string;
  tenantId: string;
  userId: string;
  kind: PromptKind;
  requestId: string | null;
  ticketId: string | null;
  /** Full text that was sent. */
  question: string;
  /** Short label used when listing prompts for disambiguation. */
  summary: string;
  options: PromptOption[];
  payload: PromptPayload;
  outboundMessageId: string | null;
  /** Provider id of the outbound message that asked it, once sent. */
  outboundProviderMessageId: string | null;
  status: PromptStatus;
  expiresAt: Date;
  createdAt: Date;
}

export interface Shift {
  id: string;
  tenantId: string;
  startsAt: Date;
  endsAt: Date;
  role: string | null;
}

export interface ShiftRequest {
  id: string;
  tenantId: string;
  type: RequestType;
  state: RequestState;
  requesterId: string;
  shiftId: string | null;
  details: RequestDetails;
  createdAt: Date;
  updatedAt: Date;
}

export interface OutboundRecord {
  id: string;
  tenantId: string;
  userId: string | null;
  channelLineId: string;
  toAddress: string;
  body: string;
  purpose: OutboundPurpose;
  urgency: Urgency;
  idempotencyKey: string;
  status: OutboundStatus;
  sendAfter: Date;
  attempts: number;
  lastError: string | null;
  providerMessageId: string | null;
  sentAt: Date | null;
  sourceMessageId: string | null;
  createdAt: Date;
}

export type AuditActor = { type: 'user'; userId: string } | { type: 'system'; reason: string };

export interface AuditEntry {
  actor: AuditActor;
  action: string;
  entityType: string;
  entityId: string;
  before: JsonValue;
  after: JsonValue;
}

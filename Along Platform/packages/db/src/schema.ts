import {
  APPROVAL_DECISIONS,
  AUTONOMY_ACTIONS,
  AUTONOMY_LEVELS,
  CONSENT_STATUSES,
  MESSAGE_DIRECTIONS,
  OUTBOUND_PURPOSES,
  OUTBOUND_STATUSES,
  PROMPT_KINDS,
  PROMPT_STATUSES,
  REQUEST_STATES,
  REQUEST_TYPES,
  TICKET_CATEGORIES,
  TICKET_EVENT_TYPES,
  TICKET_PRIORITIES,
  TICKET_STATUSES,
  URGENCIES,
  USER_ROLES,
} from '@along/core';
import { sql } from 'drizzle-orm';
import {
  bigserial,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  smallint,
  text,
  time,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

// Row-level security is enabled in a hand-written migration (0001_rls.sql) rather than via
// drizzle's pgPolicy, because we also need FORCE ROW LEVEL SECURITY, role grants and a
// SECURITY DEFINER lookup function that drizzle-kit does not model.

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: 'date' });
const createdAt = () => ts('created_at').notNull().defaultNow();

export const userRole = pgEnum('user_role', USER_ROLES);
export const consentStatus = pgEnum('consent_status', CONSENT_STATUSES);
export const messageDirection = pgEnum('message_direction', MESSAGE_DIRECTIONS);
export const requestType = pgEnum('request_type', REQUEST_TYPES);
export const requestState = pgEnum('request_state', REQUEST_STATES);
export const approvalDecision = pgEnum('approval_decision', APPROVAL_DECISIONS);
export const promptKind = pgEnum('prompt_kind', PROMPT_KINDS);
export const promptStatus = pgEnum('prompt_status', PROMPT_STATUSES);
export const autonomyLevel = pgEnum('autonomy_level', AUTONOMY_LEVELS);
export const outboundStatus = pgEnum('outbound_status', OUTBOUND_STATUSES);
export const outboundPurpose = pgEnum('outbound_purpose', OUTBOUND_PURPOSES);
export const urgency = pgEnum('urgency', URGENCIES);
export const autonomyAction = pgEnum('autonomy_action', AUTONOMY_ACTIONS);
export const ticketStatus = pgEnum('ticket_status', TICKET_STATUSES);
export const ticketPriority = pgEnum('ticket_priority', TICKET_PRIORITIES);
export const ticketCategory = pgEnum('ticket_category', TICKET_CATEGORIES);
export const ticketEventType = pgEnum('ticket_event_type', TICKET_EVENT_TYPES);

export const tenants = pgTable('tenants', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: text('name').notNull(),
  timezone: text('timezone').notNull(),
  quietHoursStart: time('quiet_hours_start').notNull().default('21:00'),
  quietHoursEnd: time('quiet_hours_end').notNull().default('08:00'),
  trustRampStart: ts('trust_ramp_start'),
  createdAt: createdAt(),
  // Milestone T
  opensAt: time('opens_at').notNull().default('09:00'),
  closesAt: time('closes_at').notNull().default('18:00'),
  /** ISO weekdays, 1 = Monday. */
  businessDays: smallint('business_days')
    .array()
    .notNull()
    .default(sql`'{1,2,3,4,5}'::smallint[]`),
  locations: text('locations')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  ticketPingCap: integer('ticket_ping_cap').notNull().default(6),
  /** Last ticket number handed out; incremented under a row lock. */
  nextTicketNumber: integer('next_ticket_number').notNull().default(0),
});

export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    name: text('name').notNull(),
    phone: text('phone').notNull(),
    role: userRole('role').notNull(),
    isMinor: boolean('is_minor').notNull().default(false),
    qualifications: text('qualifications')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    consentStatus: consentStatus('consent_status').notNull().default('pending'),
    consentUpdatedAt: ts('consent_updated_at'),
    createdAt: createdAt(),
  },
  (t) => [unique('users_tenant_phone_uq').on(t.tenantId, t.phone), unique().on(t.tenantId, t.id)],
);

export const channelLines = pgTable(
  'channel_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    provider: text('provider').notNull(),
    address: text('address').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('channel_lines_provider_address_uq').on(t.provider, t.address),
    unique().on(t.tenantId, t.id),
  ],
);

export const conversations = pgTable(
  'conversations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    channelLineId: uuid('channel_line_id').notNull(),
    lastMessageAt: ts('last_message_at').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('conversations_user_line_uq').on(t.tenantId, t.userId, t.channelLineId),
    unique().on(t.tenantId, t.id),
    foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({
      columns: [t.tenantId, t.channelLineId],
      foreignColumns: [channelLines.tenantId, channelLines.id],
    }),
  ],
);

export const messages = pgTable(
  'messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    channelLineId: uuid('channel_line_id').notNull(),
    conversationId: uuid('conversation_id'),
    userId: uuid('user_id'),
    direction: messageDirection('direction').notNull(),
    provider: text('provider').notNull(),
    providerMessageId: text('provider_message_id').notNull(),
    fromAddress: text('from_address').notNull(),
    toAddress: text('to_address').notNull(),
    body: text('body').notNull(),
    media: jsonb('media')
      .notNull()
      .default(sql`'[]'::jsonb`),
    replyToProviderMessageId: text('reply_to_provider_message_id'),
    raw: text('raw'),
    occurredAt: ts('occurred_at').notNull(),
    processedAt: ts('processed_at'),
    outcome: text('outcome'),
    createdAt: createdAt(),
  },
  (t) => [
    // Global, not per tenant: dedupe happens before we trust anything else in the payload.
    unique('messages_provider_message_uq').on(t.provider, t.providerMessageId),
    unique().on(t.tenantId, t.id),
    index('messages_conversation_idx').on(t.tenantId, t.conversationId, t.occurredAt),
    foreignKey({
      columns: [t.tenantId, t.channelLineId],
      foreignColumns: [channelLines.tenantId, channelLines.id],
    }),
    foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({
      columns: [t.tenantId, t.conversationId],
      foreignColumns: [conversations.tenantId, conversations.id],
    }),
  ],
);

export const shifts = pgTable(
  'shifts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    startsAt: ts('starts_at').notNull(),
    endsAt: ts('ends_at').notNull(),
    role: text('role'),
    notes: text('notes'),
    createdAt: createdAt(),
  },
  (t) => [unique().on(t.tenantId, t.id), index('shifts_time_idx').on(t.tenantId, t.startsAt)],
);

export const shiftAssignments = pgTable(
  'shift_assignments',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    shiftId: uuid('shift_id').notNull(),
    userId: uuid('user_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('shift_assignments_shift_user_uq').on(t.shiftId, t.userId),
    index('shift_assignments_user_idx').on(t.tenantId, t.userId),
    foreignKey({ columns: [t.tenantId, t.shiftId], foreignColumns: [shifts.tenantId, shifts.id] }),
    foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
  ],
);

export const requests = pgTable(
  'requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    type: requestType('type').notNull(),
    state: requestState('state').notNull().default('draft'),
    requesterId: uuid('requester_id').notNull(),
    shiftId: uuid('shift_id'),
    details: jsonb('details')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.tenantId, t.id),
    index('requests_state_idx').on(t.tenantId, t.state),
    foreignKey({
      columns: [t.tenantId, t.requesterId],
      foreignColumns: [users.tenantId, users.id],
    }),
    foreignKey({ columns: [t.tenantId, t.shiftId], foreignColumns: [shifts.tenantId, shifts.id] }),
  ],
);

export const approvals = pgTable(
  'approvals',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    requestId: uuid('request_id').notNull(),
    approverId: uuid('approver_id').notNull(),
    decision: approvalDecision('decision').notNull(),
    note: text('note'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.requestId],
      foreignColumns: [requests.tenantId, requests.id],
    }),
    foreignKey({
      columns: [t.tenantId, t.approverId],
      foreignColumns: [users.tenantId, users.id],
    }),
  ],
);

export const outboundMessages = pgTable(
  'outbound_messages',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id'),
    channelLineId: uuid('channel_line_id').notNull(),
    toAddress: text('to_address').notNull(),
    body: text('body').notNull(),
    purpose: outboundPurpose('purpose').notNull(),
    urgency: urgency('urgency').notNull().default('normal'),
    idempotencyKey: text('idempotency_key').notNull(),
    status: outboundStatus('status').notNull().default('queued'),
    sendAfter: ts('send_after').notNull(),
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    providerMessageId: text('provider_message_id'),
    sentAt: ts('sent_at'),
    sourceMessageId: uuid('source_message_id'),
    createdAt: createdAt(),
  },
  (t) => [
    unique('outbound_idempotency_key_uq').on(t.idempotencyKey),
    unique().on(t.tenantId, t.id),
    index('outbound_due_idx')
      .on(t.status, t.sendAfter)
      .where(sql`status in ('queued', 'scheduled')`),
    index('outbound_to_idx').on(t.tenantId, t.toAddress, t.createdAt),
    foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({
      columns: [t.tenantId, t.channelLineId],
      foreignColumns: [channelLines.tenantId, channelLines.id],
    }),
  ],
);

export const tickets = pgTable(
  'tickets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    number: integer('number').notNull(),
    title: text('title').notNull(),
    details: text('details').notNull().default(''),
    location: text('location'),
    category: ticketCategory('category').notNull(),
    priority: ticketPriority('priority').notNull(),
    status: ticketStatus('status').notNull().default('open'),
    createdBy: uuid('created_by').notNull(),
    assigneeId: uuid('assignee_id'),
    sourceMessageId: uuid('source_message_id'),
    dueAt: ts('due_at'),
    snoozedUntil: ts('snoozed_until'),
    reminderCount: integer('reminder_count').notNull().default(0),
    lastRemindedAt: ts('last_reminded_at'),
    resolvedBy: uuid('resolved_by'),
    resolutionNote: text('resolution_note'),
    mergedIntoTicketId: uuid('merged_into_ticket_id'),
    // Scheduling state (see core/tickets/policy.ts).
    version: integer('version').notNull().default(1),
    timerAt: ts('timer_at'),
    reminderAnchorAt: ts('reminder_anchor_at').notNull(),
    reminderStep: integer('reminder_step').notNull().default(0),
    escalatedAt: ts('escalated_at'),
    dueRemindedAt: ts('due_reminded_at'),
    heldForDigestAt: ts('held_for_digest_at'),
    lastDigestMentionAt: ts('last_digest_mention_at'),
    snoozeResumeStatus: ticketStatus('snooze_resume_status'),
    createdAt: createdAt(),
    updatedAt: ts('updated_at').notNull().defaultNow(),
  },
  (t) => [
    unique('tickets_tenant_number_uq').on(t.tenantId, t.number),
    unique().on(t.tenantId, t.id),
    check('tickets_number_positive', sql`${t.number} > 0`),
    index('tickets_status_idx').on(t.tenantId, t.status),
    index('tickets_assignee_idx').on(t.tenantId, t.assigneeId),
    index('tickets_timer_idx')
      .on(t.tenantId, t.timerAt)
      .where(sql`timer_at is not null`),
    foreignKey({ columns: [t.tenantId, t.createdBy], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({ columns: [t.tenantId, t.assigneeId], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({ columns: [t.tenantId, t.resolvedBy], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({
      columns: [t.tenantId, t.sourceMessageId],
      foreignColumns: [messages.tenantId, messages.id],
    }),
    foreignKey({
      columns: [t.tenantId, t.mergedIntoTicketId],
      foreignColumns: [t.tenantId, t.id],
    }),
  ],
);

export const pendingPrompts = pgTable(
  'pending_prompts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    userId: uuid('user_id').notNull(),
    kind: promptKind('kind').notNull(),
    requestId: uuid('request_id'),
    ticketId: uuid('ticket_id'),
    question: text('question').notNull(),
    summary: text('summary').notNull(),
    options: jsonb('options')
      .notNull()
      .default(sql`'[]'::jsonb`),
    payload: jsonb('payload').notNull(),
    outboundMessageId: uuid('outbound_message_id'),
    status: promptStatus('status').notNull().default('open'),
    expiresAt: ts('expires_at').notNull(),
    resolution: jsonb('resolution'),
    resolvedAt: ts('resolved_at'),
    createdAt: createdAt(),
  },
  (t) => [
    index('pending_prompts_open_idx')
      .on(t.tenantId, t.userId, t.expiresAt)
      .where(sql`status = 'open'`),
    foreignKey({ columns: [t.tenantId, t.userId], foreignColumns: [users.tenantId, users.id] }),
    foreignKey({
      columns: [t.tenantId, t.requestId],
      foreignColumns: [requests.tenantId, requests.id],
    }),
    foreignKey({
      columns: [t.tenantId, t.ticketId],
      foreignColumns: [tickets.tenantId, tickets.id],
    }),
    index('pending_prompts_ticket_idx')
      .on(t.tenantId, t.ticketId)
      .where(sql`status = 'open' and ticket_id is not null`),
    foreignKey({
      columns: [t.tenantId, t.outboundMessageId],
      foreignColumns: [outboundMessages.tenantId, outboundMessages.id],
    }),
  ],
);

export const autonomyRules = pgTable(
  'autonomy_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    actionType: autonomyAction('action_type').notNull(),
    conditions: jsonb('conditions')
      .notNull()
      .default(sql`'{}'::jsonb`),
    level: autonomyLevel('level').notNull().default('suggest'),
    approvedBy: uuid('approved_by'),
    approvedAt: ts('approved_at'),
    createdAt: createdAt(),
  },
  (t) => [
    foreignKey({
      columns: [t.tenantId, t.approvedBy],
      foreignColumns: [users.tenantId, users.id],
    }),
  ],
);

export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    actorReason: text('actor_reason'),
    action: text('action').notNull(),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    before: jsonb('before'),
    after: jsonb('after'),
    createdAt: createdAt(),
  },
  (t) => [index('audit_log_entity_idx').on(t.tenantId, t.entityType, t.entityId)],
);

export const ticketEvents = pgTable(
  'ticket_events',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    tenantId: uuid('tenant_id').notNull(),
    ticketId: uuid('ticket_id').notNull(),
    type: ticketEventType('type').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: uuid('actor_id'),
    actorReason: text('actor_reason'),
    data: jsonb('data')
      .notNull()
      .default(sql`'{}'::jsonb`),
    createdAt: createdAt(),
  },
  (t) => [
    index('ticket_events_ticket_idx').on(t.tenantId, t.ticketId, t.id),
    index('ticket_events_type_idx').on(t.tenantId, t.type, t.createdAt),
    foreignKey({
      columns: [t.tenantId, t.ticketId],
      foreignColumns: [tickets.tenantId, tickets.id],
    }),
  ],
);

export const ticketReminderPolicies = pgTable(
  'ticket_reminder_policies',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id')
      .notNull()
      .references(() => tenants.id),
    priority: ticketPriority('priority').notNull(),
    notifyOnCreate: boolean('notify_on_create').notNull(),
    repingMinutes: integer('reping_minutes')
      .array()
      .notNull()
      .default(sql`'{}'::integer[]`),
    repeatBusinessMinutes: integer('repeat_business_minutes'),
    escalateAfterMinutes: integer('escalate_after_minutes'),
    /** -1 means one business day (resolved from the tenant's opening hours). */
    escalateAfterBusinessMinutes: integer('escalate_after_business_minutes'),
    dueDateReminder: boolean('due_date_reminder').notNull().default(false),
    digestWeeklyAfterDays: integer('digest_weekly_after_days'),
    countsTowardCap: boolean('counts_toward_cap').notNull().default(true),
    breakQuietHours: boolean('break_quiet_hours').notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [unique('ticket_reminder_policies_tenant_priority_uq').on(t.tenantId, t.priority)],
);

export const ticketRoutingRules = pgTable(
  'ticket_routing_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    tenantId: uuid('tenant_id').notNull(),
    category: ticketCategory('category').notNull(),
    assigneeId: uuid('assignee_id').notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    unique('ticket_routing_rules_tenant_category_uq').on(t.tenantId, t.category),
    foreignKey({ columns: [t.tenantId, t.assigneeId], foreignColumns: [users.tenantId, users.id] }),
  ],
);

/** Every table that carries tenant data and gets an RLS policy. */
export const TENANT_TABLES = [
  'users',
  'channel_lines',
  'conversations',
  'messages',
  'shifts',
  'shift_assignments',
  'requests',
  'approvals',
  'outbound_messages',
  'pending_prompts',
  'autonomy_rules',
  'audit_log',
  'tickets',
  'ticket_events',
  'ticket_reminder_policies',
  'ticket_routing_rules',
] as const;

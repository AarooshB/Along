import type {
  AuditEntry,
  ChannelLine,
  ConsentStatus,
  OutboundPurpose,
  OutboundRecord,
  OutboundStatus,
  PendingPrompt,
  PromptKind,
  PromptOption,
  PromptPayload,
  PromptStatus,
  RequestDetails,
  RequestState,
  RequestType,
  Shift,
  ShiftRequest,
  StoredInboundMessage,
  Tenant,
  Urgency,
  User,
  UserRole,
} from './domain';
import type { TicketStore } from './tickets/ports';

export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };

/** A clock tests and the simulator can move by hand. */
export class ManualClock implements Clock {
  constructor(private current: Date) {}
  now(): Date {
    return new Date(this.current);
  }
  set(date: Date): void {
    this.current = new Date(date);
  }
  advance(ms: number): void {
    this.current = new Date(this.current.getTime() + ms);
  }
}

export interface NewInboundMessage {
  channelLineId: string;
  provider: string;
  providerMessageId: string;
  from: string;
  to: string;
  text: string;
  media: { url: string; contentType?: string }[];
  replyToProviderMessageId: string | null;
  occurredAt: Date;
  raw: string;
}

export interface NewPrompt {
  userId: string;
  kind: PromptKind;
  requestId: string | null;
  ticketId?: string | null;
  question: string;
  summary: string;
  options: PromptOption[];
  payload: PromptPayload;
  expiresAt: Date;
}

export interface NewRequest {
  type: RequestType;
  requesterId: string;
  shiftId: string | null;
  details: RequestDetails;
}

export interface NewOutbound {
  userId: string | null;
  channelLineId: string;
  toAddress: string;
  body: string;
  purpose: OutboundPurpose;
  urgency: Urgency;
  idempotencyKey: string;
  status: Extract<OutboundStatus, 'queued' | 'scheduled' | 'blocked'>;
  sendAfter: Date;
  lastError: string | null;
  sourceMessageId: string | null;
}

/**
 * Everything core may do to tenant data. Every instance is bound to exactly one tenant
 * and one database transaction (see Database.withTenant); implementations must enforce
 * that at the database level (RLS), not just by filtering.
 */
export interface TenantStore {
  readonly tenantId: string;
  /** Ticket data in the same tenant transaction (Milestone T). */
  readonly tickets: TicketStore;

  getTenant(): Promise<Tenant>;
  getPrimaryChannelLine(): Promise<ChannelLine>;
  getChannelLine(id: string): Promise<ChannelLine | null>;

  findUserByPhone(phone: string): Promise<User | null>;
  getUser(id: string): Promise<User | null>;
  listUsers(roles?: UserRole[]): Promise<User[]>;
  setUserConsent(userId: string, status: ConsentStatus, at: Date): Promise<User>;

  ensureConversation(userId: string, channelLineId: string, at: Date): Promise<string>;

  /** Inserts unless (provider, providerMessageId) already exists. */
  insertInboundMessage(msg: NewInboundMessage): Promise<{ id: string } | null>;
  /** Marks an inbound message processed. Returns null if it was already processed. */
  claimInboundMessage(id: string, at: Date): Promise<StoredInboundMessage | null>;
  annotateInboundMessage(
    id: string,
    patch: { userId?: string; conversationId?: string; outcome?: string },
  ): Promise<void>;
  recordOutboundMessage(msg: {
    userId: string | null;
    channelLineId: string;
    provider: string;
    providerMessageId: string;
    from: string;
    to: string;
    text: string;
    occurredAt: Date;
  }): Promise<void>;

  /** Open prompts whose expires_at is in the future, oldest first. */
  listOpenPrompts(userId: string, now: Date): Promise<PendingPrompt[]>;
  /** Open prompts whose expires_at has passed (not yet marked expired). */
  listLapsedPrompts(userId: string, now: Date): Promise<PendingPrompt[]>;
  getPrompt(id: string): Promise<PendingPrompt | null>;
  createPrompt(prompt: NewPrompt, at: Date): Promise<PendingPrompt>;
  /** Compare-and-set on status. Returns null when the prompt was not in `from`. */
  updatePromptStatus(
    id: string,
    from: PromptStatus,
    to: PromptStatus,
    resolution: unknown,
    at: Date,
  ): Promise<PendingPrompt | null>;
  linkPromptOutbound(promptId: string, outboundId: string): Promise<void>;

  createRequest(req: NewRequest, at: Date): Promise<ShiftRequest>;
  getRequest(id: string): Promise<ShiftRequest | null>;
  /** Compare-and-set on state. Returns null when the request was not in `from`. */
  updateRequestState(
    id: string,
    from: RequestState,
    to: RequestState,
    detailsPatch: RequestDetails | null,
    at: Date,
  ): Promise<ShiftRequest | null>;
  listRequests(): Promise<ShiftRequest[]>;

  createApproval(a: {
    requestId: string;
    approverId: string;
    decision: 'approved' | 'rejected';
    note: string | null;
    at: Date;
  }): Promise<{ id: string }>;

  getShift(id: string): Promise<Shift | null>;
  /** Shifts assigned to the user that overlap [from, to). */
  listShiftsForUser(userId: string, from: Date, to: Date): Promise<Shift[]>;

  writeAudit(entry: AuditEntry, at: Date): Promise<void>;

  /** Inserts unless the idempotency key exists. Returns the stored row either way. */
  enqueueOutbound(o: NewOutbound, at: Date): Promise<{ record: OutboundRecord; created: boolean }>;
  listDueOutbound(now: Date, limit: number): Promise<OutboundRecord[]>;
  /** queued|scheduled -> sending, if due. Returns null if someone else claimed it. */
  claimOutbound(id: string, now: Date): Promise<OutboundRecord | null>;
  markOutboundSent(id: string, providerMessageId: string, at: Date): Promise<void>;
  markOutboundRetry(id: string, error: string, retryAt: Date): Promise<void>;
  markOutboundFinal(id: string, status: 'failed' | 'blocked', error: string): Promise<void>;
  countRecentOutbound(toAddress: string, purpose: OutboundPurpose, since: Date): Promise<number>;
  listOutbound(): Promise<OutboundRecord[]>;
  /** Earliest send_after among deferred messages, for the simulator's clock stepping. */
  nextScheduledOutboundAt(): Promise<Date | null>;
}

export interface Database {
  /**
   * Runs fn in one transaction with the tenant context set. The only way to reach
   * tenant-scoped data.
   */
  withTenant<T>(tenantId: string, fn: (store: TenantStore) => Promise<T>): Promise<T>;
  /** Cross-tenant lookup of the line a message was sent to. */
  resolveChannelLine(
    provider: string,
    address: string,
  ): Promise<{ tenantId: string; channelLineId: string } | null>;
  /** Tenants that have outbound messages due at `now`. */
  tenantsWithDueOutbound(now: Date): Promise<string[]>;
  /** Tenants with at least one ticket not in a terminal status (reminder sweep, digests). */
  tenantsWithOpenTickets(): Promise<string[]>;
}

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

export function consoleLogger(level: 'debug' | 'info' | 'warn' | 'error' = 'info'): Logger {
  const order = ['debug', 'info', 'warn', 'error'];
  const min = order.indexOf(level);
  const emit =
    (l: 'debug' | 'info' | 'warn' | 'error') => (msg: string, data?: Record<string, unknown>) => {
      if (order.indexOf(l) < min) return;
      const line = JSON.stringify({ level: l, msg, ...data });
      if (l === 'error' || l === 'warn') console.error(line);
      else console.log(line);
    };
  return { debug: emit('debug'), info: emit('info'), warn: emit('warn'), error: emit('error') };
}

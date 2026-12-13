import {
  promptOptionSchema,
  promptPayloadSchema,
  requestDetailsSchema,
  type AuditEntry,
  type ChannelLine,
  type ConsentStatus,
  type NewInboundMessage,
  type NewOutbound,
  type NewPrompt,
  type NewRequest,
  type OutboundPurpose,
  type OutboundRecord,
  type PendingPrompt,
  type PromptStatus,
  type RequestDetails,
  type RequestState,
  type Shift,
  type ShiftRequest,
  type StoredInboundMessage,
  type Tenant,
  type TenantStore,
  type TicketStore,
  type User,
  type UserRole,
} from '@along/core';
import { and, asc, eq, gt, gte, inArray, isNull, lt, lte, min, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Tx } from './client';
import { DrizzleTicketStore } from './ticket-store';
import {
  approvals,
  auditLog,
  channelLines,
  conversations,
  messages,
  outboundMessages,
  pendingPrompts,
  requests,
  shiftAssignments,
  shifts,
  tenants,
  users,
} from './schema';

const optionsSchema = z.array(promptOptionSchema);

type UserRow = typeof users.$inferSelect;
type PromptRow = typeof pendingPrompts.$inferSelect;
type RequestRow = typeof requests.$inferSelect;
type OutboundRow = typeof outboundMessages.$inferSelect;
type MessageRow = typeof messages.$inferSelect;

const toUser = (r: UserRow): User => ({
  id: r.id,
  tenantId: r.tenantId,
  name: r.name,
  phone: r.phone,
  role: r.role,
  isMinor: r.isMinor,
  qualifications: r.qualifications,
  consentStatus: r.consentStatus,
  consentUpdatedAt: r.consentUpdatedAt,
});

const toPrompt = (r: PromptRow, outboundProviderMessageId: string | null): PendingPrompt => ({
  id: r.id,
  tenantId: r.tenantId,
  userId: r.userId,
  kind: r.kind,
  requestId: r.requestId,
  ticketId: r.ticketId,
  question: r.question,
  summary: r.summary,
  options: optionsSchema.parse(r.options),
  payload: promptPayloadSchema.parse(r.payload),
  outboundMessageId: r.outboundMessageId,
  outboundProviderMessageId,
  status: r.status,
  expiresAt: r.expiresAt,
  createdAt: r.createdAt,
});

const toRequest = (r: RequestRow): ShiftRequest => ({
  id: r.id,
  tenantId: r.tenantId,
  type: r.type,
  state: r.state,
  requesterId: r.requesterId,
  shiftId: r.shiftId,
  details: requestDetailsSchema.parse(r.details),
  createdAt: r.createdAt,
  updatedAt: r.updatedAt,
});

const toOutbound = (r: OutboundRow): OutboundRecord => ({ ...r });

const toInbound = (r: MessageRow): StoredInboundMessage => ({
  id: r.id,
  tenantId: r.tenantId,
  channelLineId: r.channelLineId,
  provider: r.provider,
  providerMessageId: r.providerMessageId,
  from: r.fromAddress,
  to: r.toAddress,
  text: r.body,
  replyToProviderMessageId: r.replyToProviderMessageId,
  occurredAt: r.occurredAt,
  processedAt: r.processedAt,
});

const hhmm = (t: string) => t.slice(0, 5);

/**
 * TenantStore over one drizzle transaction. RLS (keyed on app.tenant_id) is the real
 * guarantee; every query also filters on tenant_id explicitly as defense in depth.
 */
export class DrizzleTenantStore implements TenantStore {
  readonly tickets: TicketStore;

  constructor(
    private readonly tx: Tx,
    readonly tenantId: string,
  ) {
    this.tickets = new DrizzleTicketStore(tx, tenantId, (ids) => this.getPrompts(ids), toUser);
  }

  private async getPrompts(ids: string[]): Promise<PendingPrompt[]> {
    if (ids.length === 0) return [];
    const rows = await this.promptQuery()
      .where(and(eq(pendingPrompts.tenantId, this.tenantId), inArray(pendingPrompts.id, ids)))
      .orderBy(asc(pendingPrompts.createdAt), asc(pendingPrompts.id));
    return rows.map((r) => toPrompt(r.p, r.providerId));
  }

  async getTenant(): Promise<Tenant> {
    const [r] = await this.tx.select().from(tenants).where(eq(tenants.id, this.tenantId));
    if (!r) throw new Error('Tenant not visible in current context');
    return {
      id: r.id,
      name: r.name,
      timezone: r.timezone,
      quietHoursStart: hhmm(r.quietHoursStart),
      quietHoursEnd: hhmm(r.quietHoursEnd),
      trustRampStart: r.trustRampStart,
      createdAt: r.createdAt,
      opensAt: hhmm(r.opensAt),
      closesAt: hhmm(r.closesAt),
      businessDays: r.businessDays,
      locations: r.locations,
      ticketPingCap: r.ticketPingCap,
    };
  }

  async getPrimaryChannelLine(): Promise<ChannelLine> {
    const [r] = await this.tx
      .select()
      .from(channelLines)
      .where(eq(channelLines.tenantId, this.tenantId))
      .orderBy(asc(channelLines.createdAt))
      .limit(1);
    if (!r) throw new Error('Tenant has no channel line');
    return { id: r.id, tenantId: r.tenantId, provider: r.provider, address: r.address };
  }

  async getChannelLine(id: string): Promise<ChannelLine | null> {
    const [r] = await this.tx
      .select()
      .from(channelLines)
      .where(and(eq(channelLines.tenantId, this.tenantId), eq(channelLines.id, id)));
    return r ? { id: r.id, tenantId: r.tenantId, provider: r.provider, address: r.address } : null;
  }

  async findUserByPhone(phone: string): Promise<User | null> {
    const [r] = await this.tx
      .select()
      .from(users)
      .where(and(eq(users.tenantId, this.tenantId), eq(users.phone, phone)));
    return r ? toUser(r) : null;
  }

  async getUser(id: string): Promise<User | null> {
    const [r] = await this.tx
      .select()
      .from(users)
      .where(and(eq(users.tenantId, this.tenantId), eq(users.id, id)));
    return r ? toUser(r) : null;
  }

  async listUsers(roles?: UserRole[]): Promise<User[]> {
    const rows = await this.tx
      .select()
      .from(users)
      .where(and(eq(users.tenantId, this.tenantId), roles ? inArray(users.role, roles) : undefined))
      .orderBy(asc(users.createdAt), asc(users.name));
    return rows.map(toUser);
  }

  async setUserConsent(userId: string, status: ConsentStatus, at: Date): Promise<User> {
    const [r] = await this.tx
      .update(users)
      .set({ consentStatus: status, consentUpdatedAt: at })
      .where(and(eq(users.tenantId, this.tenantId), eq(users.id, userId)))
      .returning();
    if (!r) throw new Error(`User ${userId} not found`);
    return toUser(r);
  }

  async ensureConversation(userId: string, channelLineId: string, at: Date): Promise<string> {
    const [r] = await this.tx
      .insert(conversations)
      .values({ tenantId: this.tenantId, userId, channelLineId, lastMessageAt: at })
      .onConflictDoUpdate({
        target: [conversations.tenantId, conversations.userId, conversations.channelLineId],
        set: { lastMessageAt: at },
      })
      .returning({ id: conversations.id });
    if (!r) throw new Error('Failed to upsert conversation');
    return r.id;
  }

  async insertInboundMessage(msg: NewInboundMessage): Promise<{ id: string } | null> {
    const [r] = await this.tx
      .insert(messages)
      .values({
        tenantId: this.tenantId,
        channelLineId: msg.channelLineId,
        direction: 'inbound',
        provider: msg.provider,
        providerMessageId: msg.providerMessageId,
        fromAddress: msg.from,
        toAddress: msg.to,
        body: msg.text,
        media: msg.media,
        replyToProviderMessageId: msg.replyToProviderMessageId,
        raw: msg.raw,
        occurredAt: msg.occurredAt,
      })
      .onConflictDoNothing({ target: [messages.provider, messages.providerMessageId] })
      .returning({ id: messages.id });
    return r ?? null;
  }

  async claimInboundMessage(id: string, at: Date): Promise<StoredInboundMessage | null> {
    const [r] = await this.tx
      .update(messages)
      .set({ processedAt: at })
      .where(
        and(
          eq(messages.tenantId, this.tenantId),
          eq(messages.id, id),
          eq(messages.direction, 'inbound'),
          isNull(messages.processedAt),
        ),
      )
      .returning();
    return r ? toInbound(r) : null;
  }

  async annotateInboundMessage(
    id: string,
    patch: { userId?: string; conversationId?: string; outcome?: string },
  ): Promise<void> {
    await this.tx
      .update(messages)
      .set(patch)
      .where(and(eq(messages.tenantId, this.tenantId), eq(messages.id, id)));
  }

  async recordOutboundMessage(msg: {
    userId: string | null;
    channelLineId: string;
    provider: string;
    providerMessageId: string;
    from: string;
    to: string;
    text: string;
    occurredAt: Date;
  }): Promise<void> {
    const conversationId = msg.userId
      ? await this.ensureConversation(msg.userId, msg.channelLineId, msg.occurredAt)
      : null;
    await this.tx
      .insert(messages)
      .values({
        tenantId: this.tenantId,
        channelLineId: msg.channelLineId,
        conversationId,
        userId: msg.userId,
        direction: 'outbound',
        provider: msg.provider,
        providerMessageId: msg.providerMessageId,
        fromAddress: msg.from,
        toAddress: msg.to,
        body: msg.text,
        occurredAt: msg.occurredAt,
        processedAt: msg.occurredAt,
      })
      .onConflictDoNothing({ target: [messages.provider, messages.providerMessageId] });
  }

  private promptQuery() {
    return this.tx
      .select({ p: pendingPrompts, providerId: outboundMessages.providerMessageId })
      .from(pendingPrompts)
      .leftJoin(
        outboundMessages,
        and(
          eq(outboundMessages.id, pendingPrompts.outboundMessageId),
          eq(outboundMessages.tenantId, pendingPrompts.tenantId),
        ),
      );
  }

  async listOpenPrompts(userId: string, now: Date): Promise<PendingPrompt[]> {
    const rows = await this.promptQuery()
      .where(
        and(
          eq(pendingPrompts.tenantId, this.tenantId),
          eq(pendingPrompts.userId, userId),
          eq(pendingPrompts.status, 'open'),
          gt(pendingPrompts.expiresAt, now),
        ),
      )
      .orderBy(asc(pendingPrompts.createdAt), asc(pendingPrompts.id));
    return rows.map((r) => toPrompt(r.p, r.providerId));
  }

  async listLapsedPrompts(userId: string, now: Date): Promise<PendingPrompt[]> {
    const rows = await this.promptQuery().where(
      and(
        eq(pendingPrompts.tenantId, this.tenantId),
        eq(pendingPrompts.userId, userId),
        eq(pendingPrompts.status, 'open'),
        lte(pendingPrompts.expiresAt, now),
      ),
    );
    return rows.map((r) => toPrompt(r.p, r.providerId));
  }

  async getPrompt(id: string): Promise<PendingPrompt | null> {
    const [r] = await this.promptQuery().where(
      and(eq(pendingPrompts.tenantId, this.tenantId), eq(pendingPrompts.id, id)),
    );
    return r ? toPrompt(r.p, r.providerId) : null;
  }

  async createPrompt(p: NewPrompt, at: Date): Promise<PendingPrompt> {
    const [r] = await this.tx
      .insert(pendingPrompts)
      .values({
        tenantId: this.tenantId,
        userId: p.userId,
        kind: p.kind,
        requestId: p.requestId,
        ticketId: p.ticketId ?? null,
        question: p.question,
        summary: p.summary,
        options: p.options,
        payload: p.payload,
        expiresAt: p.expiresAt,
        createdAt: at,
      })
      .returning();
    if (!r) throw new Error('Failed to create prompt');
    return toPrompt(r, null);
  }

  async updatePromptStatus(
    id: string,
    from: PromptStatus,
    to: PromptStatus,
    resolution: unknown,
    at: Date,
  ): Promise<PendingPrompt | null> {
    const [r] = await this.tx
      .update(pendingPrompts)
      .set({ status: to, resolution: resolution ?? null, resolvedAt: at })
      .where(
        and(
          eq(pendingPrompts.tenantId, this.tenantId),
          eq(pendingPrompts.id, id),
          eq(pendingPrompts.status, from),
        ),
      )
      .returning({ id: pendingPrompts.id });
    return r ? this.getPrompt(r.id) : null;
  }

  async linkPromptOutbound(promptId: string, outboundId: string): Promise<void> {
    await this.tx
      .update(pendingPrompts)
      .set({ outboundMessageId: outboundId })
      .where(and(eq(pendingPrompts.tenantId, this.tenantId), eq(pendingPrompts.id, promptId)));
  }

  async createRequest(req: NewRequest, at: Date): Promise<ShiftRequest> {
    const [r] = await this.tx
      .insert(requests)
      .values({
        tenantId: this.tenantId,
        type: req.type,
        state: 'draft',
        requesterId: req.requesterId,
        shiftId: req.shiftId,
        details: req.details,
        createdAt: at,
        updatedAt: at,
      })
      .returning();
    if (!r) throw new Error('Failed to create request');
    return toRequest(r);
  }

  async getRequest(id: string): Promise<ShiftRequest | null> {
    const [r] = await this.tx
      .select()
      .from(requests)
      .where(and(eq(requests.tenantId, this.tenantId), eq(requests.id, id)));
    return r ? toRequest(r) : null;
  }

  async updateRequestState(
    id: string,
    from: RequestState,
    to: RequestState,
    detailsPatch: RequestDetails | null,
    at: Date,
  ): Promise<ShiftRequest | null> {
    const [r] = await this.tx
      .update(requests)
      .set({
        state: to,
        updatedAt: at,
        ...(detailsPatch
          ? { details: sql`${requests.details} || ${JSON.stringify(detailsPatch)}::jsonb` }
          : {}),
      })
      .where(
        and(eq(requests.tenantId, this.tenantId), eq(requests.id, id), eq(requests.state, from)),
      )
      .returning();
    return r ? toRequest(r) : null;
  }

  async listRequests(): Promise<ShiftRequest[]> {
    const rows = await this.tx
      .select()
      .from(requests)
      .where(eq(requests.tenantId, this.tenantId))
      .orderBy(asc(requests.createdAt));
    return rows.map(toRequest);
  }

  async createApproval(a: {
    requestId: string;
    approverId: string;
    decision: 'approved' | 'rejected';
    note: string | null;
    at: Date;
  }): Promise<{ id: string }> {
    const [r] = await this.tx
      .insert(approvals)
      .values({
        tenantId: this.tenantId,
        requestId: a.requestId,
        approverId: a.approverId,
        decision: a.decision,
        note: a.note,
        createdAt: a.at,
      })
      .returning({ id: approvals.id });
    if (!r) throw new Error('Failed to create approval');
    return r;
  }

  async getShift(id: string): Promise<Shift | null> {
    const [r] = await this.tx
      .select()
      .from(shifts)
      .where(and(eq(shifts.tenantId, this.tenantId), eq(shifts.id, id)));
    return r
      ? { id: r.id, tenantId: r.tenantId, startsAt: r.startsAt, endsAt: r.endsAt, role: r.role }
      : null;
  }

  async listShiftsForUser(userId: string, from: Date, to: Date): Promise<Shift[]> {
    const rows = await this.tx
      .select({ s: shifts })
      .from(shifts)
      .innerJoin(
        shiftAssignments,
        and(
          eq(shiftAssignments.shiftId, shifts.id),
          eq(shiftAssignments.tenantId, shifts.tenantId),
        ),
      )
      .where(
        and(
          eq(shifts.tenantId, this.tenantId),
          eq(shiftAssignments.userId, userId),
          lt(shifts.startsAt, to),
          gt(shifts.endsAt, from),
        ),
      )
      .orderBy(asc(shifts.startsAt));
    return rows.map(({ s }) => ({
      id: s.id,
      tenantId: s.tenantId,
      startsAt: s.startsAt,
      endsAt: s.endsAt,
      role: s.role,
    }));
  }

  async writeAudit(entry: AuditEntry, at: Date): Promise<void> {
    await this.tx.insert(auditLog).values({
      tenantId: this.tenantId,
      actorType: entry.actor.type,
      actorId: entry.actor.type === 'user' ? entry.actor.userId : null,
      actorReason: entry.actor.type === 'system' ? entry.actor.reason : null,
      action: entry.action,
      entityType: entry.entityType,
      entityId: entry.entityId,
      before: entry.before,
      after: entry.after,
      createdAt: at,
    });
  }

  async enqueueOutbound(
    o: NewOutbound,
    at: Date,
  ): Promise<{ record: OutboundRecord; created: boolean }> {
    const [inserted] = await this.tx
      .insert(outboundMessages)
      .values({ ...o, tenantId: this.tenantId, createdAt: at })
      .onConflictDoNothing({ target: outboundMessages.idempotencyKey })
      .returning();
    if (inserted) return { record: toOutbound(inserted), created: true };
    const [existing] = await this.tx
      .select()
      .from(outboundMessages)
      .where(
        and(
          eq(outboundMessages.tenantId, this.tenantId),
          eq(outboundMessages.idempotencyKey, o.idempotencyKey),
        ),
      );
    if (!existing) throw new Error('Idempotency key collision with another tenant');
    return { record: toOutbound(existing), created: false };
  }

  async listDueOutbound(now: Date, limit: number): Promise<OutboundRecord[]> {
    const rows = await this.tx
      .select()
      .from(outboundMessages)
      .where(
        and(
          eq(outboundMessages.tenantId, this.tenantId),
          inArray(outboundMessages.status, ['queued', 'scheduled']),
          lte(outboundMessages.sendAfter, now),
        ),
      )
      .orderBy(asc(outboundMessages.sendAfter), asc(outboundMessages.createdAt))
      .limit(limit);
    return rows.map(toOutbound);
  }

  async claimOutbound(id: string, now: Date): Promise<OutboundRecord | null> {
    const [r] = await this.tx
      .update(outboundMessages)
      .set({ status: 'sending', attempts: sql`${outboundMessages.attempts} + 1` })
      .where(
        and(
          eq(outboundMessages.tenantId, this.tenantId),
          eq(outboundMessages.id, id),
          inArray(outboundMessages.status, ['queued', 'scheduled']),
          lte(outboundMessages.sendAfter, now),
        ),
      )
      .returning();
    return r ? toOutbound(r) : null;
  }

  async markOutboundSent(id: string, providerMessageId: string, at: Date): Promise<void> {
    await this.tx
      .update(outboundMessages)
      .set({ status: 'sent', providerMessageId, sentAt: at, lastError: null })
      .where(and(eq(outboundMessages.tenantId, this.tenantId), eq(outboundMessages.id, id)));
  }

  async markOutboundRetry(id: string, error: string, retryAt: Date): Promise<void> {
    await this.tx
      .update(outboundMessages)
      .set({ status: 'queued', lastError: error, sendAfter: retryAt })
      .where(and(eq(outboundMessages.tenantId, this.tenantId), eq(outboundMessages.id, id)));
  }

  async markOutboundFinal(id: string, status: 'failed' | 'blocked', error: string): Promise<void> {
    await this.tx
      .update(outboundMessages)
      .set({ status, lastError: error })
      .where(and(eq(outboundMessages.tenantId, this.tenantId), eq(outboundMessages.id, id)));
  }

  async countRecentOutbound(
    toAddress: string,
    purpose: OutboundPurpose,
    since: Date,
  ): Promise<number> {
    const [r] = await this.tx
      .select({ n: sql<number>`count(*)::int` })
      .from(outboundMessages)
      .where(
        and(
          eq(outboundMessages.tenantId, this.tenantId),
          eq(outboundMessages.toAddress, toAddress),
          eq(outboundMessages.purpose, purpose),
          gte(outboundMessages.createdAt, since),
        ),
      );
    return r?.n ?? 0;
  }

  async nextScheduledOutboundAt(): Promise<Date | null> {
    const [r] = await this.tx
      .select({ at: min(outboundMessages.sendAfter) })
      .from(outboundMessages)
      .where(
        and(
          eq(outboundMessages.tenantId, this.tenantId),
          inArray(outboundMessages.status, ['queued', 'scheduled']),
        ),
      );
    return r?.at ?? null;
  }

  async listOutbound(): Promise<OutboundRecord[]> {
    const rows = await this.tx
      .select()
      .from(outboundMessages)
      .where(eq(outboundMessages.tenantId, this.tenantId))
      .orderBy(asc(outboundMessages.createdAt), asc(outboundMessages.id));
    return rows.map(toOutbound);
  }
}

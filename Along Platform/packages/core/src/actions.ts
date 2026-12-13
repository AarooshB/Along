import type {
  Answer,
  ConsentStatus,
  JsonValue,
  PendingPrompt,
  RequestDetails,
  RequestState,
  RequestType,
  ShiftRequest,
  User,
} from './domain';
import { ConflictError, InvalidTransitionError, NotFoundError, PermissionError } from './errors';
import {
  assertCanActFor,
  assertCanResolvePrompt,
  assertCanTransition,
  auditActor,
  type Actor,
} from './permissions';
import type { NewPrompt, TenantStore } from './ports';
import { canTransition } from './state-machine';

/**
 * Typed command functions. These are the only code paths that change domain state.
 * Each one: validates, checks permissions, applies a compare-and-set update, and writes an
 * audit row, all inside the caller's tenant transaction.
 */
export interface ActionContext {
  store: TenantStore;
  actor: Actor;
  now: Date;
}

const snapshotRequest = (r: ShiftRequest): JsonValue => ({
  type: r.type,
  state: r.state,
  requesterId: r.requesterId,
  shiftId: r.shiftId,
  details: r.details as JsonValue,
});

export async function createRequest(
  ctx: ActionContext,
  input: {
    type: RequestType;
    requesterId: string;
    shiftId: string | null;
    details: RequestDetails;
    submitTo: Extract<RequestState, 'pending_peer' | 'pending_manager' | 'applied'>;
  },
): Promise<ShiftRequest> {
  assertCanActFor(ctx.actor, ctx.store.tenantId, input.requesterId);
  if (!canTransition(input.type, 'draft', input.submitTo)) {
    throw new InvalidTransitionError(`${input.type} cannot be submitted to ${input.submitTo}`);
  }
  if (input.shiftId && !(await ctx.store.getShift(input.shiftId))) {
    throw new NotFoundError('Shift not found');
  }
  const draft = await ctx.store.createRequest(
    {
      type: input.type,
      requesterId: input.requesterId,
      shiftId: input.shiftId,
      details: input.details,
    },
    ctx.now,
  );
  await ctx.store.writeAudit(
    {
      actor: auditActor(ctx.actor),
      action: 'request.created',
      entityType: 'request',
      entityId: draft.id,
      before: null,
      after: snapshotRequest(draft),
    },
    ctx.now,
  );
  return transitionRequest(ctx, draft.id, input.submitTo);
}

export async function transitionRequest(
  ctx: ActionContext,
  requestId: string,
  to: RequestState,
  opts: { detailsPatch?: RequestDetails; note?: string } = {},
): Promise<ShiftRequest> {
  const current = await ctx.store.getRequest(requestId);
  if (!current) throw new NotFoundError('Request not found');
  assertCanTransition(ctx.actor, current, to);
  if (!canTransition(current.type, current.state, to)) {
    throw new InvalidTransitionError(`Cannot move ${current.type} from ${current.state} to ${to}`);
  }
  const updated = await ctx.store.updateRequestState(
    requestId,
    current.state,
    to,
    opts.detailsPatch ?? null,
    ctx.now,
  );
  if (!updated) throw new ConflictError('Request changed concurrently');

  await ctx.store.writeAudit(
    {
      actor: auditActor(ctx.actor),
      action: 'request.transition',
      entityType: 'request',
      entityId: requestId,
      before: snapshotRequest(current),
      after: snapshotRequest(updated),
    },
    ctx.now,
  );

  if ((to === 'approved' || to === 'rejected') && ctx.actor.kind === 'user') {
    const approval = await ctx.store.createApproval({
      requestId,
      approverId: ctx.actor.user.id,
      decision: to,
      note: opts.note ?? null,
      at: ctx.now,
    });
    await ctx.store.writeAudit(
      {
        actor: auditActor(ctx.actor),
        action: 'approval.created',
        entityType: 'approval',
        entityId: approval.id,
        before: null,
        after: { requestId, decision: to, note: opts.note ?? null },
      },
      ctx.now,
    );
  }
  return updated;
}

/** Creates a pending prompt for a user. */
export async function createPrompt(ctx: ActionContext, input: NewPrompt): Promise<PendingPrompt> {
  // Prompts are addressed *to* someone, typically by the system on another user's behalf,
  // so this checks the actor may act within the tenant, not on the recipient's items.
  if (ctx.actor.kind === 'user' && ctx.actor.user.tenantId !== ctx.store.tenantId) {
    throw new PermissionError('Actor belongs to a different tenant');
  }
  const prompt = await ctx.store.createPrompt(input, ctx.now);
  await ctx.store.writeAudit(
    {
      actor: auditActor(ctx.actor),
      action: 'prompt.created',
      entityType: 'pending_prompt',
      entityId: prompt.id,
      before: null,
      after: { kind: prompt.kind, userId: prompt.userId, requestId: prompt.requestId },
    },
    ctx.now,
  );
  return prompt;
}

/**
 * Resolves an open, unexpired prompt with an answer. Throws ConflictError if the prompt is
 * no longer open or has expired; expiry is checked against ctx.now, not just status.
 */
export async function resolvePrompt(
  ctx: ActionContext,
  promptId: string,
  answer: Answer,
): Promise<PendingPrompt> {
  const prompt = await ctx.store.getPrompt(promptId);
  if (!prompt) throw new NotFoundError('Prompt not found');
  assertCanResolvePrompt(ctx.actor, prompt);
  if (prompt.status !== 'open') throw new ConflictError(`Prompt is ${prompt.status}`);
  if (prompt.expiresAt.getTime() <= ctx.now.getTime()) throw new ConflictError('Prompt expired');
  const updated = await ctx.store.updatePromptStatus(promptId, 'open', 'resolved', answer, ctx.now);
  if (!updated) throw new ConflictError('Prompt changed concurrently');
  await ctx.store.writeAudit(
    {
      actor: auditActor(ctx.actor),
      action: 'prompt.resolved',
      entityType: 'pending_prompt',
      entityId: promptId,
      before: { status: 'open' },
      after: { status: 'resolved', answer },
    },
    ctx.now,
  );
  return updated;
}

/** Closes an open prompt without an answer (expired, superseded, or no longer relevant). */
export async function closePrompt(
  ctx: ActionContext,
  promptId: string,
  to: 'expired' | 'cancelled',
  reason: string,
): Promise<boolean> {
  const prompt = await ctx.store.getPrompt(promptId);
  if (!prompt) throw new NotFoundError('Prompt not found');
  assertCanResolvePrompt(ctx.actor, prompt);
  const updated = await ctx.store.updatePromptStatus(promptId, 'open', to, { reason }, ctx.now);
  if (!updated) return false;
  await ctx.store.writeAudit(
    {
      actor: auditActor(ctx.actor),
      action: `prompt.${to}`,
      entityType: 'pending_prompt',
      entityId: promptId,
      before: { status: 'open' },
      after: { status: to, reason },
    },
    ctx.now,
  );
  return true;
}

/** Records a late notice. No approval needed, so it goes straight to `applied`. */
export async function recordLate(
  ctx: ActionContext,
  input: {
    userId: string;
    shiftId: string | null;
    minutesLate?: number;
    text: string;
    sourceMessageId?: string;
  },
): Promise<ShiftRequest> {
  return createRequest(ctx, {
    type: 'late',
    requesterId: input.userId,
    shiftId: input.shiftId,
    details: {
      text: input.text,
      ...(input.minutesLate !== undefined ? { minutesLate: input.minutesLate } : {}),
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    },
    submitTo: 'applied',
  });
}

/** Hands something the assistant can't handle to the owner, as an `escalation` request. */
export async function escalate(
  ctx: ActionContext,
  input: {
    userId: string;
    text: string;
    reason: string;
    intent?: string;
    sourceMessageId?: string;
  },
): Promise<ShiftRequest> {
  return createRequest(ctx, {
    type: 'escalation',
    requesterId: input.userId,
    shiftId: null,
    details: {
      text: input.text,
      reason: input.reason,
      ...(input.intent ? { intent: input.intent } : {}),
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
    },
    submitTo: 'pending_manager',
  });
}

export async function setConsent(
  ctx: ActionContext,
  userId: string,
  status: ConsentStatus,
): Promise<User> {
  assertCanActFor(ctx.actor, ctx.store.tenantId, userId);
  const before = await ctx.store.getUser(userId);
  if (!before) throw new NotFoundError('User not found');
  if (before.consentStatus === status) return before;
  const after = await ctx.store.setUserConsent(userId, status, ctx.now);
  await ctx.store.writeAudit(
    {
      actor: auditActor(ctx.actor),
      action: 'user.consent',
      entityType: 'user',
      entityId: userId,
      before: { consentStatus: before.consentStatus },
      after: { consentStatus: after.consentStatus },
    },
    ctx.now,
  );
  return after;
}

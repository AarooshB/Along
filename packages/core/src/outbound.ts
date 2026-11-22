import type { AdapterRegistry } from '@along/channels';
import type { OutboundPurpose, OutboundRecord, Tenant, Urgency, User } from './domain';
import { consentAllows, evaluateOutbound } from './guard';
import type { Clock, Database, Logger, TenantStore } from './ports';

export interface EnqueueInput {
  /** A known user, or a bare address (unknown senders). */
  to: User | { address: string };
  body: string;
  purpose: OutboundPurpose;
  urgency?: Urgency;
  isDirectReply?: boolean;
  /**
   * Stable key for this logical message. Retrying whatever produced it must produce the same
   * key, so a retry can never double-send.
   */
  idempotencyKey: string;
  channelLineId: string;
  sourceMessageId?: string | null;
}

/** Builds an idempotency key from the event that caused the message. */
export const outboundKey = (...parts: string[]): string => parts.join(':');

/**
 * Applies the guard and stores the message in the outbound queue (inside the caller's
 * transaction). Nothing is sent here; the dispatcher sends after commit.
 */
export async function enqueueOutbound(
  store: TenantStore,
  tenant: Tenant,
  input: EnqueueInput,
  now: Date,
): Promise<OutboundRecord> {
  const user = 'id' in input.to ? input.to : null;
  const urgency = input.urgency ?? 'normal';
  const decision = evaluateOutbound({
    tenant,
    consent: user ? user.consentStatus : null,
    purpose: input.purpose,
    urgency,
    isDirectReply: input.isDirectReply ?? false,
    now,
  });
  const { record } = await store.enqueueOutbound(
    {
      userId: user?.id ?? null,
      channelLineId: input.channelLineId,
      toAddress: user ? user.phone : (input.to as { address: string }).address,
      body: input.body,
      purpose: input.purpose,
      urgency,
      idempotencyKey: input.idempotencyKey,
      status:
        decision.action === 'block'
          ? 'blocked'
          : decision.action === 'defer'
            ? 'scheduled'
            : 'queued',
      sendAfter: decision.action === 'block' ? now : decision.sendAfter,
      lastError: decision.action === 'block' ? decision.reason : null,
      sourceMessageId: input.sourceMessageId ?? null,
    },
    now,
  );
  return record;
}

export interface DispatchDeps {
  db: Database;
  adapters: AdapterRegistry;
  clock: Clock;
  logger: Logger;
  maxAttempts?: number;
}

export interface DispatchResult {
  sent: number;
  failed: number;
  blocked: number;
  retried: number;
}

const backoffMs = (attempt: number) => Math.min(10_000 * 2 ** (attempt - 1), 10 * 60_000);

/**
 * Sends every due outbound message once.
 *
 * Delivery is at-most-once per idempotency key: a row is claimed (queued -> sending) and
 * committed *before* the provider call, so a concurrent or repeated dispatch can't pick it
 * up again. If the process dies mid-send, the row stays `sending` for manual review rather
 * than risk a duplicate text. The idempotency key is also passed to the adapter for
 * providers that dedupe on their side.
 */
export async function dispatchDue(deps: DispatchDeps): Promise<DispatchResult> {
  const result: DispatchResult = { sent: 0, failed: 0, blocked: 0, retried: 0 };
  const now = deps.clock.now();
  const maxAttempts = deps.maxAttempts ?? 5;
  const tenantIds = await deps.db.tenantsWithDueOutbound(now);

  for (const tenantId of tenantIds) {
    const due = await deps.db.withTenant(tenantId, (s) => s.listDueOutbound(now, 100));
    for (const row of due) {
      // Claim, and re-check consent at send time (the user may have texted STOP since).
      const claim = await deps.db.withTenant(tenantId, async (s) => {
        const claimed = await s.claimOutbound(row.id, now);
        if (!claimed) return null;
        const user = claimed.userId ? await s.getUser(claimed.userId) : null;
        if (!consentAllows(user ? user.consentStatus : null, claimed.purpose)) {
          await s.markOutboundFinal(
            claimed.id,
            'blocked',
            `consent:${user?.consentStatus ?? 'unknown_recipient'}`,
          );
          return { blocked: true as const };
        }
        const line = await s.getChannelLine(claimed.channelLineId);
        if (!line) throw new Error(`Channel line ${claimed.channelLineId} missing`);
        return { blocked: false as const, claimed, line };
      });
      if (!claim) continue;
      if (claim.blocked) {
        result.blocked += 1;
        continue;
      }
      const { claimed, line } = claim;
      const adapter = deps.adapters.get(line.provider);
      const sendResult = adapter
        ? await adapter
            .send({
              from: line.address,
              to: claimed.toAddress,
              text: claimed.body,
              idempotencyKey: claimed.idempotencyKey,
            })
            .catch((err: unknown) => ({
              ok: false as const,
              error: err instanceof Error ? err.message : String(err),
              retryable: true,
            }))
        : { ok: false as const, error: `no adapter for ${line.provider}`, retryable: false };

      await deps.db.withTenant(tenantId, async (s) => {
        const at = deps.clock.now();
        if (sendResult.ok) {
          await s.markOutboundSent(claimed.id, sendResult.providerMessageId, at);
          await s.recordOutboundMessage({
            userId: claimed.userId,
            channelLineId: line.id,
            provider: line.provider,
            providerMessageId: sendResult.providerMessageId,
            from: line.address,
            to: claimed.toAddress,
            text: claimed.body,
            occurredAt: at,
          });
          result.sent += 1;
        } else if (sendResult.retryable && claimed.attempts < maxAttempts) {
          await s.markOutboundRetry(
            claimed.id,
            sendResult.error,
            new Date(at.getTime() + backoffMs(claimed.attempts)),
          );
          result.retried += 1;
        } else {
          await s.markOutboundFinal(claimed.id, 'failed', sendResult.error);
          result.failed += 1;
        }
      });
      if (!sendResult.ok) {
        deps.logger.warn('outbound send failed', {
          outboundId: claimed.id,
          error: sendResult.error,
        });
      }
    }
  }
  return result;
}

import type { ConsentStatus, OutboundPurpose, Tenant, Urgency } from './domain';
import { quietHoursEnd } from './time';

/** Purposes that may reach someone who has opted out (carrier rules require these). */
const OPTED_OUT_ALLOWED: ReadonlySet<OutboundPurpose> = new Set(['stop_confirmation', 'help']);

/** Purposes that may reach someone who has not opted in yet. */
const PENDING_ALLOWED: ReadonlySet<OutboundPurpose> = new Set([
  'opt_in_prompt',
  'opt_in_confirmation',
  'stop_confirmation',
  'help',
]);

export type GuardDecision =
  | { action: 'send'; sendAfter: Date }
  | { action: 'defer'; sendAfter: Date; reason: string }
  | { action: 'block'; reason: string };

export interface GuardInput {
  tenant: Pick<Tenant, 'timezone' | 'quietHoursStart' | 'quietHoursEnd'>;
  /** Recipient's consent status; null for an address that isn't a known user. */
  consent: ConsentStatus | null;
  purpose: OutboundPurpose;
  urgency: Urgency;
  /** A direct answer to something the recipient just texted us. */
  isDirectReply: boolean;
  now: Date;
}

export function consentAllows(consent: ConsentStatus | null, purpose: OutboundPurpose): boolean {
  if (consent === null) return purpose === 'unknown_sender';
  if (consent === 'opted_out') return OPTED_OUT_ALLOWED.has(purpose);
  if (consent === 'pending') return PENDING_ALLOWED.has(purpose);
  return true;
}

/**
 * Pure outbound policy. Consent always wins. Quiet hours defer only messages that are
 * non-urgent and not a direct reply (someone who just texted us is awake).
 */
export function evaluateOutbound(input: GuardInput): GuardDecision {
  if (!consentAllows(input.consent, input.purpose)) {
    return { action: 'block', reason: `consent:${input.consent ?? 'unknown_recipient'}` };
  }
  if (input.urgency === 'normal' && !input.isDirectReply) {
    const end = quietHoursEnd(
      input.now,
      input.tenant.timezone,
      input.tenant.quietHoursStart,
      input.tenant.quietHoursEnd,
    );
    if (end) return { action: 'defer', sendAfter: end, reason: 'quiet_hours' };
  }
  return { action: 'send', sendAfter: input.now };
}

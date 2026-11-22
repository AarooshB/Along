import type { AutonomyLevel, Tenant } from '../domain';

/** Days 1–30 of a business are suggest-only (CLAUDE.md section 9). */
export const TRUST_RAMP_DAYS = 30;

/**
 * Whether a non-exempt action may run without asking the owner. It needs an owner-approved
 * autonomy rule above `suggest`, and the business must be past its 30-day trust ramp.
 * Exempt actions (AUTONOMY_EXEMPT_ACTIONS) never call this.
 */
export function autonomyAllows(
  tenant: Pick<Tenant, 'trustRampStart' | 'createdAt'>,
  level: AutonomyLevel | null,
  now: Date,
): boolean {
  if (!level || level === 'suggest') return false;
  const start = (tenant.trustRampStart ?? tenant.createdAt).getTime();
  return now.getTime() >= start + TRUST_RAMP_DAYS * 24 * 3600_000;
}

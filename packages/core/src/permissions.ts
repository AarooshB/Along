import type { AuditActor, PendingPrompt, RequestState, ShiftRequest, User } from './domain';
import { PermissionError } from './errors';

/**
 * Who is performing an action. `system` is deterministic code acting on its own authority
 * (expiry, a coworker's accepted offer advancing a request); it never comes from user input.
 */
export type Actor = { kind: 'user'; user: User } | { kind: 'system'; reason: string };

export const isManager = (u: User): boolean => u.role === 'owner' || u.role === 'manager';

export function auditActor(actor: Actor): AuditActor {
  return actor.kind === 'user'
    ? { type: 'user', userId: actor.user.id }
    : { type: 'system', reason: actor.reason };
}

export function assertSameTenant(actor: Actor, tenantId: string): void {
  if (actor.kind === 'user' && actor.user.tenantId !== tenantId) {
    throw new PermissionError('Actor belongs to a different tenant');
  }
}

/** Employees may only act for themselves. Owners/managers may act for anyone in their tenant. */
export function assertCanActFor(actor: Actor, tenantId: string, subjectUserId: string): void {
  assertSameTenant(actor, tenantId);
  if (actor.kind === 'system') return;
  if (isManager(actor.user)) return;
  if (actor.user.id !== subjectUserId) {
    throw new PermissionError('Employees can only act on their own items');
  }
}

/** Only owners/managers (or system) may approve or reject. Employees may submit or cancel their own. */
export function assertCanTransition(actor: Actor, request: ShiftRequest, to: RequestState): void {
  assertSameTenant(actor, request.tenantId);
  if (actor.kind === 'system') return;
  if (isManager(actor.user)) return;
  if (actor.user.id !== request.requesterId) {
    throw new PermissionError("Employees cannot act on another employee's request");
  }
  const employeeAllowed: RequestState[] = [
    'pending_peer',
    'pending_manager',
    'cancelled',
    'applied',
  ];
  if (!employeeAllowed.includes(to)) {
    throw new PermissionError(`Employees cannot move a request to ${to}`);
  }
}

export function assertCanResolvePrompt(actor: Actor, prompt: PendingPrompt): void {
  assertCanActFor(actor, prompt.tenantId, prompt.userId);
}

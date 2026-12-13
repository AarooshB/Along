import type { RequestState, RequestType } from './domain';

/**
 * Allowed request transitions (CLAUDE.md section 10):
 *   draft -> pending_peer -> pending_manager -> approved | rejected; approved -> applied
 *   plus cancelled and expired from any non-terminal state.
 * draft -> pending_manager skips the peer step (no coverage search yet).
 * draft -> applied exists only for `late`, which needs no approval.
 */
const TRANSITIONS: Record<RequestState, readonly RequestState[]> = {
  draft: ['pending_peer', 'pending_manager', 'applied', 'cancelled'],
  pending_peer: ['pending_manager', 'cancelled', 'expired'],
  pending_manager: ['approved', 'rejected', 'cancelled', 'expired'],
  approved: ['applied', 'cancelled'],
  rejected: [],
  applied: [],
  cancelled: [],
  expired: [],
};

export const TERMINAL_STATES: readonly RequestState[] = [
  'rejected',
  'applied',
  'cancelled',
  'expired',
];

export function canTransition(type: RequestType, from: RequestState, to: RequestState): boolean {
  if (!TRANSITIONS[from].includes(to)) return false;
  if (from === 'draft' && to === 'applied') return type === 'late';
  return true;
}

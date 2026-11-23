import { describe, expect, it } from 'vitest';
import { REQUEST_STATES, canTransition } from '../src/index';

describe('request state machine', () => {
  it('allows the documented path', () => {
    expect(canTransition('coverage', 'draft', 'pending_peer')).toBe(true);
    expect(canTransition('coverage', 'pending_peer', 'pending_manager')).toBe(true);
    expect(canTransition('coverage', 'pending_manager', 'approved')).toBe(true);
    expect(canTransition('coverage', 'approved', 'applied')).toBe(true);
    expect(canTransition('time_off', 'pending_manager', 'rejected')).toBe(true);
  });

  it('only lets late notices skip straight to applied', () => {
    expect(canTransition('late', 'draft', 'applied')).toBe(true);
    expect(canTransition('time_off', 'draft', 'applied')).toBe(false);
  });

  it('never leaves a terminal state', () => {
    for (const from of ['rejected', 'applied', 'cancelled', 'expired'] as const) {
      for (const to of REQUEST_STATES) expect(canTransition('time_off', from, to)).toBe(false);
    }
  });

  it('cannot skip manager approval', () => {
    expect(canTransition('time_off', 'pending_peer', 'approved')).toBe(false);
    expect(canTransition('time_off', 'draft', 'approved')).toBe(false);
  });
});

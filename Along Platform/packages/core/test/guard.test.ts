import { describe, expect, it } from 'vitest';
import { evaluateOutbound, quietHoursEnd } from '../src/index';

const tz = 'America/Los_Angeles';
const tenant = { timezone: tz, quietHoursStart: '21:00', quietHoursEnd: '08:00' };
// 2026-11-24 is PST (UTC-8).
const at = (local: string) => new Date(`2026-11-24T${local}:00-08:00`);

describe('quietHoursEnd', () => {
  it('is null outside quiet hours', () => {
    expect(quietHoursEnd(at('12:00'), tz, '21:00', '08:00')).toBeNull();
    expect(quietHoursEnd(at('20:59'), tz, '21:00', '08:00')).toBeNull();
    expect(quietHoursEnd(at('08:00'), tz, '21:00', '08:00')).toBeNull();
  });
  it('ends next morning when before midnight', () => {
    expect(quietHoursEnd(at('22:30'), tz, '21:00', '08:00')).toEqual(
      new Date('2026-11-25T08:00:00-08:00'),
    );
  });
  it('ends same morning when after midnight', () => {
    expect(quietHoursEnd(at('03:00'), tz, '21:00', '08:00')).toEqual(
      new Date('2026-11-24T08:00:00-08:00'),
    );
  });
  it('handles non-wrapping windows and disabled windows', () => {
    expect(quietHoursEnd(at('13:00'), tz, '12:00', '14:00')).toEqual(at('14:00'));
    expect(quietHoursEnd(at('03:00'), tz, '00:00', '00:00')).toBeNull();
  });
});

describe('evaluateOutbound', () => {
  const base = {
    tenant,
    consent: 'opted_in' as const,
    purpose: 'owner_alert' as const,
    isDirectReply: false,
  };
  it('defers non-urgent messages during quiet hours', () => {
    expect(evaluateOutbound({ ...base, urgency: 'normal', now: at('23:00') })).toMatchObject({
      action: 'defer',
      sendAfter: new Date('2026-11-25T08:00:00-08:00'),
    });
  });
  it('sends urgent messages and direct replies during quiet hours', () => {
    expect(evaluateOutbound({ ...base, urgency: 'urgent', now: at('23:00') }).action).toBe('send');
    expect(
      evaluateOutbound({ ...base, urgency: 'normal', isDirectReply: true, now: at('23:00') })
        .action,
    ).toBe('send');
  });
  it('blocks by consent before anything else', () => {
    const now = at('12:00');
    expect(evaluateOutbound({ ...base, consent: 'opted_out', urgency: 'urgent', now }).action).toBe(
      'block',
    );
    expect(
      evaluateOutbound({
        ...base,
        consent: 'opted_out',
        purpose: 'stop_confirmation',
        urgency: 'normal',
        now,
      }).action,
    ).toBe('send');
    expect(evaluateOutbound({ ...base, consent: 'pending', urgency: 'urgent', now }).action).toBe(
      'block',
    );
    expect(
      evaluateOutbound({
        ...base,
        consent: 'pending',
        purpose: 'opt_in_prompt',
        urgency: 'normal',
        now,
      }).action,
    ).toBe('send');
    expect(evaluateOutbound({ ...base, consent: null, urgency: 'normal', now }).action).toBe(
      'block',
    );
    expect(
      evaluateOutbound({
        ...base,
        consent: null,
        purpose: 'unknown_sender',
        urgency: 'normal',
        now,
      }).action,
    ).toBe('send');
  });
});

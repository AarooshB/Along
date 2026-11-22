import { describe, expect, it } from 'vitest';
import { RuleBasedRouter } from '../src/index';

const router = new RuleBasedRouter();
// Saturday 2026-11-21, noon in LA.
const now = new Date('2026-11-21T12:00:00-08:00');
const route = (text: string) =>
  router.route({ text, senderRole: 'employee', timezone: 'America/Los_Angeles', now });

describe('RuleBasedRouter', () => {
  it('classifies call-outs with a date', async () => {
    expect(await route("can't work friday")).toMatchObject({
      intent: 'call_out',
      entities: { localDate: '2026-11-27' },
    });
    expect((await route("I'm sick, can someone cover?")).intent).toBe('call_out');
  });
  it('classifies time off', async () => {
    expect(await route('Can I take next Tuesday off?')).toMatchObject({
      intent: 'time_off',
      entities: { localDate: '2026-11-24' },
    });
  });
  it('classifies late notices and extracts minutes', async () => {
    expect(await route('Running 15 late')).toMatchObject({
      intent: 'late',
      entities: { minutesLate: 15 },
    });
    expect(await route("I'll be 10 minutes late, traffic")).toMatchObject({
      intent: 'late',
      entities: { minutesLate: 10 },
    });
    expect((await route('running late sorry')).intent).toBe('late');
  });
  it('classifies availability and questions', async () => {
    expect((await route("I'm available mondays and wednesdays")).intent).toBe('availability');
    expect(await route('what time do I start tomorrow?')).toMatchObject({
      intent: 'question',
      confidence: 0.5,
    });
  });
  it('returns unknown with zero confidence otherwise', async () => {
    expect(await route('we are almost out of cups')).toMatchObject({
      intent: 'unknown',
      confidence: 0,
    });
  });
});

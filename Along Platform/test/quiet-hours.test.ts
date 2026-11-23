import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';

const h = createHarness();
afterAll(() => h.close());

const LATE_MONDAY = new Date('2026-11-23T22:30:00-08:00');
beforeEach(() => h.reset(LATE_MONDAY));

describe('quiet hours', () => {
  it('defers non-urgent outbound until quiet hours end', async () => {
    const res = await h.text('sam', 'Can I take Friday off?');
    expect(res.outcomes).toEqual(['time_off_requested']);
    // Sam just texted us, so Sam's acknowledgement goes now; Dana's approval request waits.
    expect(h.inbox('sam')).toHaveLength(1);
    expect(h.inbox('dana')).toEqual([]);

    const queued = (await h.tenant((s) => s.listOutbound())).find(
      (o) => o.userId === h.demo.people.dana!.id,
    )!;
    expect(queued).toMatchObject({
      status: 'scheduled',
      sendAfter: new Date('2026-11-24T08:00:00-08:00'),
    });

    h.clock.set(new Date('2026-11-24T07:59:00-08:00'));
    await h.dispatch();
    expect(h.inbox('dana')).toEqual([]);

    h.clock.set(new Date('2026-11-24T08:00:00-08:00'));
    await h.dispatch();
    expect(h.inbox('dana')).toHaveLength(1);
    expect(h.inbox('dana')[0]).toMatch(/^Sam asked for Fri Nov 27 off/);
  });

  it('sends urgent messages immediately', async () => {
    await h.text('jordan', 'running 15 late');
    expect(h.inbox('dana')).toEqual(['Heads up: Jordan is running about 15 min late.']);
  });
});

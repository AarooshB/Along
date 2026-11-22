import { copy, enqueueOutbound } from '@along/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

/** Queues an arbitrary non-reply message to Maria, as a future workflow would. */
const notifyMaria = (key: string) =>
  h.tenant(async (s) => {
    const maria = (await s.getUser(h.demo.people.maria!.id))!;
    return enqueueOutbound(
      s,
      await s.getTenant(),
      {
        to: maria,
        body: `update ${key}`,
        purpose: 'request_update',
        urgency: 'urgent',
        idempotencyKey: key,
        channelLineId: h.demo.channelLineId,
      },
      h.clock.now(),
    );
  });

describe('consent', () => {
  it('STOP blocks all outbound to that user until START', async () => {
    const stop = await h.text('maria', 'STOP');
    expect(stop.outcomes).toEqual(['consent_stop']);
    expect(h.inbox('maria')).toEqual([copy.stopConfirmed('Brightside Tutoring')]);

    // A reply to her own message is dropped, a queued update is blocked.
    expect((await h.text('maria', 'yes')).outcomes).toEqual(['dropped_opted_out']);
    expect((await notifyMaria('k1')).status).toBe('blocked');
    await h.dispatch();
    // Repeated STOP doesn't send another confirmation.
    await h.text('maria', 'stop');
    expect(h.inbox('maria')).toHaveLength(1);

    const start = await h.text('maria', 'START');
    expect(start.outcomes).toEqual(['consent_start']);
    expect(h.inbox('maria').at(-1)).toBe(copy.startConfirmed('Brightside Tutoring'));

    expect((await notifyMaria('k2')).status).toBe('queued');
    await h.dispatch();
    expect(h.inbox('maria').at(-1)).toBe('update k2');
    // The earlier blocked message is not resurrected.
    expect(h.inbox('maria')).not.toContain('update k1');
  });

  it('blocks messages that were queued before STOP arrived', async () => {
    // Defer a message to Maria via quiet hours, then she opts out before it goes.
    h.clock.set(new Date('2026-11-23T22:00:00-08:00'));
    await h.tenant(async (s) => {
      const maria = (await s.getUser(h.demo.people.maria!.id))!;
      const rec = await enqueueOutbound(
        s,
        await s.getTenant(),
        {
          to: maria,
          body: 'tomorrow',
          purpose: 'request_update',
          idempotencyKey: 'later',
          channelLineId: h.demo.channelLineId,
        },
        h.clock.now(),
      );
      expect(rec.status).toBe('scheduled');
    });
    await h.text('maria', 'STOP');
    h.clock.set(new Date('2026-11-24T09:00:00-08:00'));
    const res = await h.dispatch();
    expect(res.blocked).toBe(1);
    expect(h.inbox('maria')).not.toContain('tomorrow');
  });

  it('HELP is answered even when opted out', async () => {
    await h.text('maria', 'STOP');
    await h.text('maria', 'HELP');
    expect(h.inbox('maria').at(-1)).toBe(copy.help('Brightside Tutoring', 'Dana'));
  });

  it('users without opt-in only receive the opt-in prompt', async () => {
    const res = await h.text('alex', "can't work tuesday");
    expect(res.outcomes).toEqual(['opt_in_prompt_sent']);
    expect(h.inbox('alex')).toEqual([copy.optInPrompt('Alex', 'Brightside Tutoring', 'Dana')]);
    expect(h.inbox('dana')).toEqual([]);
    expect(await h.tenant((s) => s.listRequests())).toHaveLength(1); // only the seeded one

    // Not re-sent on every message.
    expect((await h.text('alex', 'hello?')).outcomes).toEqual(['opt_in_prompt_rate_limited']);

    const yes = await h.text('alex', 'yes');
    expect(yes.outcomes).toEqual(['consent_opt_in']);
    expect(h.inbox('alex').at(-1)).toBe(copy.optInConfirmed('Brightside Tutoring'));
    expect((await h.text('alex', "can't work tuesday")).outcomes).toEqual(['call_out_requested']);
  });
});

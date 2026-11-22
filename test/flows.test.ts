import { copy } from '@along/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const requests = () => h.tenant((s) => s.listRequests());

describe('message flows', () => {
  it('late: records it and alerts the owner with the shift', async () => {
    h.clock.set(new Date('2026-11-24T14:50:00-08:00')); // Tuesday, before Jordan's 3 PM shift
    const res = await h.text('jordan', 'running 15 late, sorry!');
    expect(res.outcomes).toEqual(['late_recorded']);
    expect(h.inbox('dana')).toEqual([
      'Heads up: Jordan is running about 15 min late for the Tue Nov 24, 3 PM–7 PM shift.',
    ]);
    expect(h.inbox('jordan')).toEqual([copy.lateAck('Dana')]);
    const late = (await requests()).find((r) => r.type === 'late');
    expect(late).toMatchObject({ state: 'applied', details: { minutesLate: 15 } });
    expect(late?.shiftId).not.toBeNull();
  });

  it('call-out: creates a pending_manager request linked to the shift, owner approves', async () => {
    const res = await h.text('maria', "can't work friday");
    expect(res.outcomes).toEqual(['call_out_requested']);
    const req = (await requests()).find((r) => r.requesterId === h.demo.people.maria!.id)!;
    expect(req).toMatchObject({
      type: 'coverage',
      state: 'pending_manager',
      details: { localDate: '2026-11-27' },
    });
    expect(req.shiftId).not.toBeNull();
    expect(h.inbox('dana')).toEqual([
      "Maria can't make the Fri Nov 27, 3 PM–7 PM shift. Approve the call-out? Reply YES or NO.",
    ]);
    expect(h.inbox('maria')[0]).toMatch(
      /^Got it\. I've sent your call-out for Fri Nov 27, 3 PM–7 PM to Dana/,
    );

    const approve = await h.text('dana', 'yes');
    expect(approve.outcomes).toEqual(['request_approved']);
    expect(h.inbox('maria').at(-1)).toBe(
      'Good news: Dana approved your call-out for Fri Nov 27, 3 PM–7 PM.',
    );
    expect(h.inbox('dana').at(-1)).toBe("Done. I've let Maria know.");
  });

  it('time off: owner can decline', async () => {
    await h.text('sam', 'Can I take Thursday off?');
    const req = (await requests()).find((r) => r.type === 'time_off')!;
    expect(req.state).toBe('pending_manager');
    expect(h.inbox('dana')[0]).toContain('(scheduled: Thu Nov 26, 3 PM–7 PM)');
    await h.text('dana', 'no');
    expect((await h.tenant((s) => s.getRequest(req.id)))?.state).toBe('rejected');
    expect(h.inbox('sam').at(-1)).toMatch(/^Dana wasn't able to approve your time off/);
  });

  it('coverage end to end: Maria accepts, Dana approves, everyone is told', async () => {
    await h.text('maria', 'sure');
    await h.text('dana', 'y');
    const req = await h.tenant((s) => s.getRequest(h.demo.coverageRequestId));
    expect(req?.state).toBe('approved');
    expect(h.inbox('jordan')).toEqual([
      'Good news: Dana approved coverage for your Tue Nov 24, 3 PM–7 PM shift.',
    ]);
    expect(h.inbox('maria').at(-1)).toBe(
      "You're confirmed to cover Tue Nov 24, 3 PM–7 PM. Thanks!",
    );
    expect(h.inbox('dana').at(-1)).toBe("Done. I've let Jordan and Maria know.");
  });

  // Milestone T: "we are almost out of markers" used to be the unknown-intent example; it is
  // now a ticket (see tickets-capture.test.ts), so this uses a message nothing handles.
  it('unknown intent: escalates to the owner', async () => {
    const res = await h.text('jordan', 'my cousin wants to apply to work here');
    expect(res.outcomes).toEqual(['escalated']);
    expect(h.inbox('jordan')).toEqual([copy.escalationAck('Dana')]);
    expect(h.inbox('dana')).toEqual([
      copy.escalationToOwner('Jordan', 'my cousin wants to apply to work here'),
    ]);
    const esc = (await requests()).find((r) => r.type === 'escalation');
    expect(esc).toMatchObject({ state: 'pending_manager', details: { reason: 'low_confidence' } });
  });

  it('low-confidence questions escalate too', async () => {
    expect((await h.text('sam', 'what time do I start tomorrow?')).outcomes).toEqual(['escalated']);
  });

  it('a bare "yes" with nothing pending gets a gentle reply, not an escalation', async () => {
    expect((await h.text('sam', 'yes')).outcomes).toEqual(['fast_path_nothing_pending']);
    expect(h.inbox('dana')).toEqual([]);
  });

  it('owner free text is not escalated to the owner', async () => {
    expect((await h.text('dana', 'move Sam to Thursday')).outcomes).toEqual([
      'manager_unsupported',
    ]);
  });
});

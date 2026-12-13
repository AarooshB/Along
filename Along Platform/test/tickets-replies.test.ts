import { PermissionError, copy, transitionTicket } from '@along/core';
import { schema } from '@along/db';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';
import { ticket, tickets, WORKSHEETS } from './ticket-helpers';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const DAY = 24 * 3600_000;
const openPromptsFor = (ticketId: string) =>
  h.tenant((s) => s.tickets.listOpenPromptsForTicket(ticketId));

describe('manager replies', () => {
  it('"#14 done" closes the right ticket with no open prompt and notifies the requester', async () => {
    await h.text('maria', WORKSHEETS); // #14 → Dana
    await h.text('sam', 'the projector in room 2 is broken'); // #15 → Morgan
    // Morgan has no prompt about #14 at all.
    const morganPrompts = await h.tenant((s) =>
      s.listOpenPrompts(h.demo.people.morgan!.id, h.clock.now()),
    );
    expect(morganPrompts.some((p) => p.ticketId === null || p.summary.startsWith('#14'))).toBe(
      false,
    );

    const res = await h.text('morgan', '#14 done');
    expect(res.outcomes).toEqual(['ticket_done']);
    expect((await ticket(h, 14)).status).toBe('done');
    expect((await ticket(h, 14)).resolvedBy).toBe(h.demo.people.morgan!.id);
    expect((await ticket(h, 15)).status).toBe('open');
    expect(h.inbox('maria').at(-1)).toBe(
      'Update on #14 (print algebra 2 worksheets for the 4pm group): Morgan marked it done.',
    );
    expect(h.inbox('dana').at(-1)).toBe(
      "Morgan says #14 (print algebra 2 worksheets for the 4pm group) is taken care of. I've closed it.",
    );
    expect(h.inbox('morgan').at(-1)).toBe(copy.ticketMarkedDone(14, ['Maria', 'Dana']));
    // Its prompts are closed, so a later bare "done" from Dana has nothing to match.
    expect(await openPromptsFor((await ticket(h, 14)).id)).toEqual([]);
    expect((await h.text('dana', 'done')).outcomes).toEqual(['fast_path_nothing_pending']);
    // And naming a closed or unknown ticket says so.
    expect((await h.text('dana', '#14 done')).outcomes).toEqual(['ticket_already_closed']);
    expect((await h.text('dana', '#99 done')).outcomes).toEqual(['ticket_not_found']);
  });

  it('an ambiguous "done" with 3 open tickets triggers numbered disambiguation by ticket number', async () => {
    await h.text('maria', WORKSHEETS); // #14
    await h.text('jordan', "can someone call Ava's mom about pickup"); // #15
    await h.text('sam', 'we need more dry erase markers in room 1'); // #16
    expect((await tickets(h)).map((t) => t.assigneeId)).toEqual(
      Array(3).fill(h.demo.people.dana!.id),
    );

    const ask = await h.text('dana', 'done');
    expect(ask.outcomes).toEqual(['fast_path_disambiguation']);
    expect(h.inbox('dana').at(-1)).toBe(
      copy.ticketDisambiguate([
        '#14 print algebra 2 worksheets for the 4pm group',
        "#15 call Ava's mom about pickup",
        '#16 get more dry erase markers in room 1',
      ]),
    );
    expect((await tickets(h)).every((t) => t.status === 'open')).toBe(true);

    // A position that isn't a ticket number re-asks; the ticket number picks it.
    expect((await h.text('dana', '2')).outcomes).toEqual(['fast_path_reask']);
    const pick = await h.text('dana', '15');
    expect(pick.outcomes).toEqual(['ticket_done']);
    expect((await tickets(h)).map((t) => t.status)).toEqual(['open', 'done', 'open']);
    expect(h.inbox('jordan').at(-1)).toMatch(/^Update on #15/);

    // "#16" works as the choice too.
    await h.text('dana', 'finished');
    expect((await h.text('dana', '#16')).outcomes).toEqual(['ticket_done']);
    // One left: no question needed.
    expect((await h.text('dana', 'done')).outcomes).toEqual(['ticket_done']);
    expect((await tickets(h)).every((t) => t.status === 'done')).toBe(true);
  });

  it('on it, make it urgent, snooze: short replies to the one open ticket', async () => {
    await h.text('maria', WORKSHEETS);
    expect((await h.text('dana', 'on it')).outcomes).toEqual(['ticket_acknowledged']);
    expect((await ticket(h, 14)).status).toBe('acknowledged');
    expect((await h.text('dana', 'make it urgent')).outcomes).toEqual(['ticket_priority_changed']);
    expect((await ticket(h, 14)).priority).toBe('urgent');
    expect(h.inbox('dana').at(-1)).toBe('#14 is now urgent.');
    expect((await h.text('dana', 'snooze until tomorrow')).outcomes).toEqual(['ticket_snoozed']);
    expect(await ticket(h, 14)).toMatchObject({
      status: 'snoozed',
      snoozedUntil: new Date('2026-11-24T09:00:00-08:00'),
      snoozeResumeStatus: 'acknowledged',
    });
    expect(h.inbox('dana').at(-1)).toBe('Snoozed #14 until Tue Nov 24, 9 AM.');
  });

  it('"ok" means on it when only tickets are open, while "yes" still answers an approval', async () => {
    await h.text('maria', WORKSHEETS);
    await h.text('sam', 'Can I take Thursday off?');
    expect((await h.text('dana', 'yes')).outcomes).toEqual(['request_approved']);
    expect((await ticket(h, 14)).status).toBe('open');
    expect((await h.text('dana', 'ok')).outcomes).toEqual(['ticket_acknowledged']);
    expect((await ticket(h, 14)).status).toBe('acknowledged');
  });

  it('cancel / not needed closes it and tells the requester; bare "cancel" stays STOP', async () => {
    await h.text('maria', WORKSHEETS);
    expect((await h.text('dana', 'not needed')).outcomes).toEqual(['ticket_cancelled']);
    expect(h.inbox('maria').at(-1)).toBe(
      '#14 (print algebra 2 worksheets for the 4pm group) was closed by Dana as not needed.',
    );
    await h.text('maria', WORKSHEETS);
    expect((await h.text('dana', 'cancel')).outcomes).toEqual(['consent_stop']);
    expect((await ticket(h, 15)).status).toBe('open');
  });

  it('requesters can close their own ticket ("never mind, found some")', async () => {
    await h.text('maria', WORKSHEETS);
    // Maria also has the seeded coverage offer open; a ticket reply doesn't touch it.
    const res = await h.text('maria', 'never mind, found some');
    expect(res.outcomes).toEqual(['ticket_cancelled']);
    expect((await ticket(h, 14)).status).toBe('cancelled');
    expect(h.inbox('dana').at(-1)).toBe(
      "Maria says #14 (print algebra 2 worksheets for the 4pm group) isn't needed anymore. I've closed it.",
    );
    expect((await h.tenant((s) => s.getPrompt(h.demo.coveragePromptId)))?.status).toBe('open');
  });

  it('equipment and facilities ask for an optional one-line note on done', async () => {
    await h.text('sam', 'the projector in room 2 is broken'); // → Morgan
    expect((await h.text('morgan', 'done')).outcomes).toEqual(['ticket_done_note_asked']);
    expect(h.inbox('morgan').at(-1)).toBe(copy.ticketAskNote(14, ['Sam']));
    expect((await h.text('morgan', 'replaced the bulb')).outcomes).toEqual(['ticket_note_added']);
    expect((await ticket(h, 14)).resolutionNote).toBe('replaced the bulb');
    // A note given with "done" needs no question.
    await h.text('sam', 'the projector in room 3 is broken');
    expect((await h.text('morgan', 'done - reset the HDMI cable')).outcomes).toEqual([
      'ticket_done',
    ]);
    expect((await ticket(h, 15)).resolutionNote).toBe('reset the hdmi cable');
  });
});

describe('reassignment and permissions', () => {
  it("a tutor cannot close or reassign another person's ticket; the owner can", async () => {
    await h.text('maria', WORKSHEETS); // #14, Maria's report, Dana's ticket
    expect((await h.text('jordan', '#14 done')).outcomes).toEqual(['ticket_permission_denied']);
    expect((await h.text('jordan', 'give #14 to sam')).outcomes).toEqual([
      'ticket_permission_denied',
    ]);
    expect((await h.text('jordan', '#14 cancel')).outcomes).toEqual(['ticket_permission_denied']);
    expect(h.inbox('jordan').at(-1)).toBe(copy.ticketNotAllowed(14, 'Dana'));
    expect((await ticket(h, 14)).status).toBe('open');
    // The requester may close it but not reassign it.
    expect((await h.text('maria', 'give #14 to sam')).outcomes).toEqual([
      'ticket_permission_denied',
    ]);

    // The owner can do both, directly (no approval needed from themself).
    expect((await h.text('morgan', 'give #14 to Sam')).outcomes).toEqual(['ticket_reassigned']);
    expect((await ticket(h, 14)).assigneeId).toBe(h.demo.people.sam!.id);
    expect(h.inbox('sam').at(-1)).toBe(
      'Morgan gave you #14: print algebra 2 worksheets for the 4pm group. Reply DONE, ON IT, or SNOOZE 2H.',
    );
    // The new assignee (an employee) can now work it.
    expect((await h.text('sam', 'done')).outcomes).toEqual(['ticket_done']);
  });

  it('the action layer refuses too, and leaves no partial state or audit rows', async () => {
    await h.text('maria', WORKSHEETS);
    const before = await h.auditActions();
    await expect(
      h.tenant(async (s) =>
        transitionTicket(
          {
            store: s,
            actor: { kind: 'user', user: (await s.getUser(h.demo.people.jordan!.id))! },
            now: h.clock.now(),
            tenant: await s.getTenant(),
            wakeups: [],
          },
          (await s.tickets.getTicketByNumber(14))!.id,
          'done',
        ),
      ),
    ).rejects.toBeInstanceOf(PermissionError);
    expect(await h.auditActions()).toEqual(before);
    expect((await ticket(h, 14)).status).toBe('open');
  });

  it("a manager's reassign asks the owner first; YES moves it and tells everyone", async () => {
    await h.text('maria', WORKSHEETS);
    expect((await h.text('dana', 'give it to Sam')).outcomes).toEqual([
      'ticket_reassign_requested',
    ]);
    expect((await ticket(h, 14)).assigneeId).toBe(h.demo.people.dana!.id);
    expect(h.inbox('morgan').at(-1)).toBe(
      'Dana wants to give #14 (print algebra 2 worksheets for the 4pm group) to Sam. OK? Reply YES or NO.',
    );
    expect((await h.text('morgan', 'yes')).outcomes).toEqual(['ticket_reassign_approved']);
    expect((await ticket(h, 14)).assigneeId).toBe(h.demo.people.sam!.id);
    expect(h.inbox('sam').at(-1)).toMatch(/^Dana gave you #14/);
    expect(h.inbox('dana').at(-1)).toBe(copy.ticketReassignApproved('Morgan', 14, 'Sam'));
  });

  it('an autonomy rule lets a manager reassign without asking, but only after day 30', async () => {
    await h.admin.db.insert(schema.autonomyRules).values({
      tenantId: h.demo.tenantId,
      actionType: 'ticket_reassign',
      level: 'act_and_notify',
      approvedBy: h.demo.people.morgan!.id,
      approvedAt: h.clock.now(),
    });
    await h.text('maria', WORKSHEETS);
    expect((await h.text('dana', 'give it to Sam')).outcomes).toEqual([
      'ticket_reassign_requested',
    ]);

    await h.admin.db.execute(
      sql`update tenants set trust_ramp_start = trust_ramp_start - interval '31 days'`,
    );
    await h.text('jordan', 'we need more glue sticks');
    expect((await h.text('dana', 'give #15 to Sam')).outcomes).toEqual(['ticket_reassigned']);
    expect(h.inbox('morgan').at(-1)).toBe(copy.ticketReassignActed('Dana', 15, 'Sam'));
    expect((await ticket(h, 15)).assigneeId).toBe(h.demo.people.sam!.id);
  });

  it('merges a duplicate into the surviving ticket; its reporter follows along', async () => {
    await h.text('maria', WORKSHEETS); // #14
    h.clock.advance(3 * DAY); // past the duplicate window
    await h.text('jordan', 'out of algebra 2 worksheets'); // #15
    expect((await h.text('dana', 'merge #15 into #14')).outcomes).toEqual(['ticket_merged']);
    expect(await ticket(h, 15)).toMatchObject({ status: 'merged' });
    expect(h.inbox('jordan').at(-1)).toBe(copy.ticketMergedToRequester(15, 14));
    await h.text('dana', '#14 done');
    expect(h.inbox('jordan').at(-1)).toMatch(/^Update on #14/);
  });
});

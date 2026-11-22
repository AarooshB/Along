import { copy, processInbound } from '@along/core';
import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';
import { events, tickets, WORKSHEETS } from './ticket-helpers';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const HOUR = 3600_000;

describe('ticket capture', () => {
  it('a staff text creates exactly one ticket with one confirmation, even if the webhook arrives twice', async () => {
    const wh = h.webhook('maria', WORKSHEETS);
    const res = await h.deliver(wh, wh);
    expect(res.outcomes).toEqual(['ticket_created']);

    const all = await tickets(h);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({
      number: 14,
      title: 'print algebra 2 worksheets for the 4pm group',
      category: 'supplies',
      priority: 'high',
      status: 'open',
      assigneeId: h.demo.people.dana!.id,
      createdBy: h.demo.people.maria!.id,
      dueAt: new Date('2026-11-23T16:00:00-08:00'),
    });
    expect(h.inbox('maria')).toEqual([
      copy.ticketLogged(14, 'print algebra 2 worksheets for the 4pm group', 'Dana'),
    ]);
    expect(h.inbox('dana')).toEqual([
      'New #14 from Maria (high): print algebra 2 worksheets for the 4pm group, due 4 PM today. Reply DONE, ON IT, or SNOOZE 2H.',
    ]);

    // Re-running the processor for the same stored message does nothing either.
    const [msg] = await h.admin.db.execute(
      sql`select id from messages where direction = 'inbound'`,
    );
    const job = { tenantId: h.demo.tenantId, messageId: String(msg!.id) };
    expect(await processInbound(h.deps, job)).toBeNull();
    await h.dispatch();
    expect(await tickets(h)).toHaveLength(1);
    expect(h.inbox('maria')).toHaveLength(1);
  });

  it('routes by category: supplies to the manager, equipment to the owner, with the room', async () => {
    await h.text('sam', 'the projector in room 2 is broken');
    const [t] = await tickets(h);
    expect(t).toMatchObject({
      category: 'equipment',
      location: 'Room 2',
      assigneeId: h.demo.people.morgan!.id,
    });
    expect(h.inbox('sam')).toEqual([
      copy.ticketLogged(14, 'fix the projector in room 2', 'Morgan'),
    ]);
    expect(h.inbox('morgan')).toHaveLength(1);
    expect(h.inbox('dana')).toEqual([]);
  });

  it('owners log self-tickets with "remind me to", due on the day named', async () => {
    const res = await h.text('morgan', 'remind me to order SAT prep books friday');
    expect(res.outcomes).toEqual(['ticket_created_self']);
    const [t] = await tickets(h);
    expect(t).toMatchObject({
      title: 'order SAT prep books',
      assigneeId: h.demo.people.morgan!.id,
      priority: 'normal',
    });
    expect(h.inbox('morgan')).toEqual([
      copy.ticketLoggedSelf(14, 'order SAT prep books', 'Fri Nov 27'),
    ]);
    expect(h.inbox('dana')).toEqual([]);

    // One reminder on the due date, at opening time.
    const sent = await h.advance(4 * 24 * HOUR); // to Fri noon
    const due = sent.filter((s) => s.message.text.startsWith('Due today'));
    expect(due.map((s) => [s.message.text, s.at])).toEqual([
      [
        "Due today: #14 order SAT prep books. Reply DONE when it's handled.",
        new Date('2026-11-27T09:00:00-08:00'),
      ],
    ]);
  });

  it('managers can log tickets too (not "can\'t handle that yet")', async () => {
    expect((await h.text('dana', 'the printer in room 1 is not working')).outcomes).toEqual([
      'ticket_created',
    ]);
    expect((await tickets(h))[0]?.assigneeId).toBe(h.demo.people.morgan!.id);
  });
});

describe('duplicate detection', () => {
  it('a second similar report within 48 hours links to the open ticket', async () => {
    await h.text('maria', WORKSHEETS);
    h.clock.advance(2 * HOUR);
    const res = await h.text('sam', 'we are almost out of the algebra 2 worksheets');
    expect(res.outcomes).toEqual(['ticket_linked']);
    expect(h.inbox('sam')).toEqual([copy.ticketDuplicate(14)]);
    expect(await tickets(h)).toHaveLength(1);
    const [t] = await tickets(h);
    expect((await events(h, t!.id)).map((e) => e.type)).toEqual([
      'created',
      'notified',
      'linked_report',
    ]);

    // When it's done, the second reporter hears too.
    await h.text('dana', '#14 done');
    expect(h.inbox('sam').at(-1)).toBe(
      'Update on #14 (print algebra 2 worksheets for the 4pm group): Dana marked it done.',
    );
    expect(h.inbox('maria').at(-1)).toBe(h.inbox('sam').at(-1));
  });

  it('never links across categories, after 48 hours, or to a closed ticket', async () => {
    await h.text('maria', WORKSHEETS);
    // Same words, different category (equipment): its own ticket.
    expect(
      (await h.text('sam', 'the printer for the algebra 2 worksheets is broken')).outcomes,
    ).toEqual(['ticket_created']);
    // Same thing, more than 48 hours later: a new ticket.
    h.clock.advance(49 * HOUR);
    expect((await h.text('jordan', 'out of algebra 2 worksheets again')).outcomes).toEqual([
      'ticket_created',
    ]);
    // Closed ticket: a fresh report is a fresh ticket.
    await h.text('dana', '#16 done');
    expect((await h.text('maria', 'out of algebra 2 worksheets again')).outcomes).toEqual([
      'ticket_created',
    ]);
    expect((await tickets(h)).map((t) => t.number)).toEqual([14, 15, 16, 17]);
  });
});

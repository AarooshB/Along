import type { SentRecord } from '@along/channels';
import { fireTicketTimer } from '@along/core';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, MONDAY_NOON } from './harness';
import { outboundTo, ticket, tickets, WORKSHEETS } from './ticket-helpers';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const la = (s: string) => new Date(`${s}-08:00`);
const to = (sent: SentRecord[], who: 'dana' | 'morgan' | 'maria') =>
  sent.filter((s) => s.message.to === h.phone(who));
const timeline = (sent: SentRecord[]) => sent.map((s) => [s.at.toISOString(), s.message.text]);

describe('reminders', () => {
  it('urgent tickets re-ping at 15 and 45 minutes and escalate to the owner once', async () => {
    await h.text('maria', 'a student fell in room 3 and is hurt');
    expect(await ticket(h, 14)).toMatchObject({
      priority: 'urgent',
      assigneeId: h.demo.people.dana!.id,
    });
    expect(h.inbox('dana')).toHaveLength(1);

    const sent = await h.advance(3 * DAY);
    const dana = to(sent, 'dana').filter((s) => !s.message.text.startsWith('Morning'));
    expect(dana.map((s) => s.at)).toEqual([
      new Date(MONDAY_NOON.getTime() + 15 * MIN),
      new Date(MONDAY_NOON.getTime() + 45 * MIN),
    ]);
    expect(dana[0]!.message.text).toMatch(/^Still urgent: #14 is open/);
    const morgan = to(sent, 'morgan');
    expect(timeline(morgan)).toEqual([
      [
        new Date(MONDAY_NOON.getTime() + 60 * MIN).toISOString(),
        '#14 (urgent) has been open 60 min without an answer from Dana: a student fell in room 3 and is hurt. Reply ON IT, DONE, or GIVE IT TO <name>.',
      ],
    ]);
    // Dana still sees it each morning, and nothing else loops.
    expect(to(sent, 'dana').filter((s) => s.message.text.startsWith('Morning'))).toHaveLength(3);
    expect((await ticket(h, 14)).timerAt).toBeNull();
  });

  it('a wakeup a moment early still fires (schedulers sleep with second precision)', async () => {
    await h.text('maria', 'a student fell in room 3 and is hurt');
    const t = await ticket(h, 14);
    h.clock.set(new Date(t.timerAt!.getTime() - 400));
    const next = await fireTicketTimer(h.deps, {
      tenantId: h.demo.tenantId,
      ticketId: t.id,
      version: t.version,
    });
    expect(next).toEqual([expect.objectContaining({ version: t.version + 1 })]);
    expect((await ticket(h, 14)).reminderStep).toBe(1);
    // A stale version (superseded wakeup) changes nothing.
    expect(
      await fireTicketTimer(h.deps, {
        tenantId: h.demo.tenantId,
        ticketId: t.id,
        version: t.version,
      }),
    ).toEqual([]);
  });

  it('acknowledging an urgent ticket stops the escalation', async () => {
    await h.text('maria', 'a student fell in room 3 and is hurt');
    await h.advance(20 * MIN);
    await h.text('dana', 'on it');
    const sent = await h.advance(2 * HOUR);
    expect(to(sent, 'morgan')).toEqual([]);
    expect(to(sent, 'dana').map((s) => s.message.text)).toEqual([
      expect.stringMatching(/^Still urgent: #14/) as string,
    ]);
  });

  it('high tickets remind every 2 business hours and escalate after a business day', async () => {
    await h.text('maria', WORKSHEETS); // high, Monday 12:00; open 9–20 Mon–Sat
    const sent = await h.advance(DAY + 7 * HOUR); // to Tue 19:00
    const reminders = to(sent, 'dana').filter((s) => s.message.text.startsWith('Reminder'));
    expect(reminders.map((s) => s.at)).toEqual([
      la('2026-11-23T14:00:00'),
      la('2026-11-23T16:00:00'),
      la('2026-11-23T18:00:00'),
      la('2026-11-23T20:00:00'), // closing time still counts
      // The next 2 business hours start at Tuesday's 9 AM opening.
      la('2026-11-24T11:00:00'),
      la('2026-11-24T13:00:00'),
      la('2026-11-24T15:00:00'),
      la('2026-11-24T17:00:00'),
      la('2026-11-24T19:00:00'),
    ]);
    // 11 business hours after Monday noon is Tuesday 12:00.
    expect(to(sent, 'morgan').map((s) => [s.at, s.message.text.slice(0, 16)])).toEqual([
      [la('2026-11-24T12:00:00'), '#14 (high) has b'],
    ]);
  });

  it('low tickets never ping outside the digest', async () => {
    await h.text('maria', 'need more dry erase markers in room 1, no rush');
    expect(await ticket(h, 14)).toMatchObject({ priority: 'low', timerAt: null });
    expect(h.inbox('dana')).toEqual([]);
    const sent = await h.advance(10 * DAY);
    const dana = to(sent, 'dana');
    expect(dana.length).toBeGreaterThan(0);
    expect(dana.every((s) => s.message.text.startsWith('Morning, Dana.'))).toBe(true);
    // Daily for the first week (Tue–Sat, Mon), then weekly.
    expect(dana.map((s) => s.at)).toEqual([
      la('2026-11-24T09:00:00'),
      la('2026-11-25T09:00:00'),
      la('2026-11-26T09:00:00'),
      la('2026-11-27T09:00:00'),
      la('2026-11-28T09:00:00'),
      la('2026-11-30T09:00:00'),
    ]);
    const purposes = new Set((await outboundTo(h, h.demo.people.dana!.id)).map((o) => o.purpose));
    expect([...purposes]).toEqual(['ticket_digest']);
  });

  it('snooze suppresses reminders until the snooze time, then they resume', async () => {
    await h.text('maria', WORKSHEETS); // high: next reminder would be 14:00
    await h.text('dana', 'snooze 3h');
    expect((await ticket(h, 14)).status).toBe('snoozed');
    expect(await h.advance(3 * HOUR - MIN)).toEqual([]);
    const back = await h.advance(MIN);
    expect(timeline(back)).toEqual([
      [
        la('2026-11-23T15:00:00').toISOString(),
        'Back on your list: #14 print algebra 2 worksheets for the 4pm group. Reply DONE, ON IT, or SNOOZE 2H.',
      ],
    ]);
    expect((await ticket(h, 14)).status).toBe('open');
    const next = await h.advance(2 * HOUR);
    expect(next.map((s) => s.at)).toEqual([la('2026-11-23T17:00:00')]);
  });

  it('a snooze from "on it" resumes as acknowledged', async () => {
    await h.text('maria', WORKSHEETS);
    await h.text('dana', 'on it');
    await h.text('dana', 'snooze 1h');
    await h.advance(HOUR);
    expect((await ticket(h, 14)).status).toBe('acknowledged');
  });
});

describe('quiet hours', () => {
  it('defers non-urgent reminders that fall inside quiet hours', async () => {
    // Open late, so a 2-business-hour reminder lands inside quiet hours (21:00–08:00).
    await h.admin.db.execute(sql`update tenants set closes_at = '23:00'`);
    h.clock.set(la('2026-11-23T20:00:00'));
    await h.text('maria', WORKSHEETS);
    expect(h.inbox('dana')).toHaveLength(1); // 20:00 notice, before quiet hours
    const sent = await h.advance(16 * HOUR); // to Tue 12:00
    const dana = to(sent, 'dana');
    for (const s of dana) {
      const local = Number(
        new Intl.DateTimeFormat('en-US', {
          hour: 'numeric',
          hour12: false,
          timeZone: 'America/Los_Angeles',
        }).format(s.at),
      );
      expect(local >= 8 && local < 21, s.message.text).toBe(true);
    }
    const reminders = dana.filter((s) => s.message.text.startsWith('Reminder'));
    expect(reminders.length).toBeGreaterThan(0);
    // The 22:00 reminder waited: the clock paused at 21:00 and resumed at 08:00.
    expect(reminders[0]!.at.getTime()).toBeGreaterThanOrEqual(la('2026-11-24T08:00:00').getTime());
  });

  it('defers the first notice through the M1 guard, while the requester hears back at once', async () => {
    h.clock.set(la('2026-11-23T22:30:00'));
    await h.text('maria', 'we need more glue sticks for room 2');
    expect(h.inbox('maria')).toHaveLength(1); // a direct reply is never held
    expect(h.inbox('dana')).toEqual([]);
    const held = (await outboundTo(h, h.demo.people.dana!.id))[0];
    expect(held).toMatchObject({ status: 'scheduled', sendAfter: la('2026-11-24T08:00:00') });
    const sent = await h.advance(10 * HOUR);
    expect(to(sent, 'dana')[0]?.at).toEqual(la('2026-11-24T08:00:00'));
  });

  it('urgent tickets respect quiet hours unless the tenant allows breaking them', async () => {
    h.clock.set(la('2026-11-23T22:30:00'));
    await h.text('maria', 'a student fell in room 3 and is hurt');
    expect(h.inbox('dana')).toEqual([]);
    const sent = await h.advance(10 * HOUR + 30 * MIN); // to Tue 09:00
    expect(to(sent, 'dana').map((s) => s.at)).toEqual([
      la('2026-11-24T08:00:00'), // the held notice
      la('2026-11-24T08:15:00'), // re-pings: the clock paused for quiet hours
      la('2026-11-24T08:45:00'),
      la('2026-11-24T09:00:00'), // morning digest
    ]);

    await h.admin.db.execute(
      sql`update ticket_reminder_policies set break_quiet_hours = true where priority = 'urgent'`,
    );
    h.clock.set(la('2026-11-24T23:00:00'));
    // Facilities → Morgan, sent straight away at 11 PM.
    await h.text('jordan', 'the front door is locked and a student is alone outside');
    expect(h.inbox('morgan').at(-1)).toMatch(/^New #15 from Jordan \(urgent\)/);
  });
});

describe('daily ping cap and digests', () => {
  const ITEMS = [
    'pencils',
    'glue sticks',
    'folders',
    'tissues',
    'staples',
    'tape',
    'erasers',
    'flash cards',
  ];

  it('holds at 6 non-urgent pings a day; overflow goes first into the next digest', async () => {
    for (const [i, item] of ITEMS.entries()) {
      await h.text(i % 2 ? 'sam' : 'maria', `we need more ${item}`);
    }
    await h.text('jordan', 'a student fell in room 3 and is hurt'); // urgent: not capped
    const all = await tickets(h);
    expect(all.map((t) => t.number)).toEqual([14, 15, 16, 17, 18, 19, 20, 21, 22]);
    const notices = h.inbox('dana').filter((t) => t.startsWith('New #'));
    expect(notices.map((t) => /^New #(\d+)/.exec(t)?.[1])).toEqual([
      '14',
      '15',
      '16',
      '17',
      '18',
      '19',
      '22',
    ]);
    const held = all.filter((t) => t.heldForDigestAt).map((t) => t.number);
    expect(held).toEqual([20, 21]);

    const sent = await h.advance(DAY - 3 * HOUR); // Tue 09:00
    const digest = to(sent, 'dana').find((s) => s.message.text.startsWith('Morning'))!;
    const lines = digest.message.text.split('\n').filter((l) => l.startsWith('#'));
    expect(lines).toHaveLength(8);
    expect(digest.message.text).toContain('+1 more');
    // Sorted by priority then age; the held #20 and #21 are in, so #19 is the one left out.
    expect(lines.map((l) => /^#(\d+)/.exec(l)?.[1])).toEqual([
      '22',
      '14',
      '15',
      '16',
      '17',
      '18',
      '20',
      '21',
    ]);
    expect((await tickets(h)).every((t) => t.heldForDigestAt === null)).toBe(true);
  });

  it("tenant A's tickets never appear in tenant B's digest (RLS)", async () => {
    await h.text('maria', WORKSHEETS);
    const neighbor = h.demo.neighbor;
    await h.deliver(
      h.adapter.webhook({
        from: neighbor.people.kim!.phone,
        to: neighbor.lineAddress,
        text: 'we need more reading folders',
      }),
    );
    // Lakeside numbers its own tickets, independent of Brightside's.
    const theirs = await h.deps.db.withTenant(neighbor.tenantId, (s) => s.tickets.listTickets());
    expect(theirs.map((t) => [t.number, t.title])).toEqual([[1, 'get more reading folders']]);
    expect((await tickets(h)).map((t) => t.number)).toEqual([14]);

    const sent = await h.advance(DAY);
    const olu = sent.filter((s) => s.message.to === neighbor.people.olu!.phone);
    const oluDigest = olu.find((s) => s.message.text.startsWith('Morning, Olu'))!;
    expect(oluDigest.message.text).toContain('#1 normal · get more reading folders');
    expect(oluDigest.message.text).not.toMatch(/algebra|#14/);
    const dana = to(sent, 'dana').find((s) => s.message.text.startsWith('Morning'))!;
    expect(dana.message.text).toContain('#14');
    expect(dana.message.text).not.toContain('reading folders');
    // Raw RLS check: tenant B's context can't see tenant A's ticket rows at all.
    const visible = await h.deps.db.withTenant(neighbor.tenantId, (s) =>
      s.tickets.getTicketByNumber(14),
    );
    expect(visible).toBeNull();
  });
});

describe('audit trail', () => {
  const auditRow = z.object({
    entity_id: z.string(),
    action: z.string(),
    created_at: z.coerce.date(),
    before: z.object({ status: z.string() }).partial().nullable(),
    after: z.object({ status: z.string() }).partial().nullable(),
  });
  const eventRow = z.object({
    ticket_id: z.string(),
    type: z.string(),
    created_at: z.coerce.date(),
  });

  it('every ticket status change writes an audit_log row and a ticket_events row', async () => {
    await h.text('maria', WORKSHEETS); // #14
    await h.text('dana', 'on it');
    await h.text('dana', 'working on it');
    await h.text('dana', 'snooze 1h');
    await h.advance(HOUR); // wakes
    await h.text('dana', 'blocked');
    await h.text('morgan', 'give #14 to Sam'); // back to open
    await h.text('sam', 'done');
    await h.text('jordan', 'the projector in room 2 is broken'); // #15
    await h.text('jordan', 'never mind'); // cancelled by requester
    await h.text('maria', 'we need more glue sticks'); // #16
    h.clock.advance(3 * DAY);
    await h.text('sam', 'need more glue sticks please'); // #17
    await h.text('dana', 'merge #17 into #16');

    const audits = z
      .array(auditRow)
      .parse(
        await h.admin.db.execute(
          sql`select * from audit_log where entity_type = 'ticket' order by id`,
        ),
      );
    const evs = z
      .array(eventRow)
      .parse(await h.admin.db.execute(sql`select * from ticket_events order by id`));

    const changes = audits.filter((a) => a.before && a.after && a.before.status !== a.after.status);
    // #14: open→ack→in_progress→snoozed→in_progress→blocked→open→done; #15 cancelled; #17 merged.
    expect(changes).toHaveLength(9);
    for (const c of changes) {
      const match = evs.find(
        (e) => e.ticket_id === c.entity_id && e.created_at.getTime() === c.created_at.getTime(),
      );
      expect(match, `${c.action} ${c.before?.status}→${c.after?.status}`).toBeDefined();
    }
    // Creation too.
    for (const t of await tickets(h)) {
      expect(
        audits.find((a) => a.entity_id === t.id && a.action === 'ticket.created'),
      ).toBeDefined();
      expect(evs.find((e) => e.ticket_id === t.id && e.type === 'created')).toBeDefined();
      // The latest audited status is the current status.
      const latest = audits.filter((a) => a.entity_id === t.id).at(-1)!;
      expect(latest.after?.status, `#${t.number}`).toBe(t.status);
    }
    expect((await tickets(h)).map((t) => t.status)).toEqual([
      'done',
      'cancelled',
      'open',
      'merged',
    ]);
  });

  it('the app role cannot rewrite the ticket timeline', async () => {
    await h.text('maria', WORKSHEETS);
    const { loadConfig } = await import('@along/config');
    const postgres = (await import('postgres')).default;
    const raw = postgres(loadConfig().TEST_DATABASE_URL!, { max: 1, onnotice: () => {} });
    try {
      await expect(
        raw.begin(async (tx) => {
          await tx`select set_config('app.tenant_id', ${h.demo.tenantId}, true)`;
          await tx`delete from ticket_events`;
        }),
      ).rejects.toThrow(/permission denied/);
    } finally {
      await raw.end();
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REMINDER_POLICIES,
  KeywordOverlapDetector,
  RuleBasedTicketExtractor,
  addBusinessMinutes,
  canTransitionTicket,
  nextOpening,
  parseConsentKeyword,
  parseTicketCommand,
  planNextTimer,
  resolveSnoozeUntil,
  timerCandidates,
  type BusinessHours,
  type PlanContext,
  type Ticket,
} from '../src/index';

const TZ = 'America/Los_Angeles';
const bh: BusinessHours = {
  timezone: TZ,
  opensAt: '09:00',
  closesAt: '20:00',
  businessDays: [1, 2, 3, 4, 5, 6],
};
// Monday 2026-11-23, 3:20 PM in LA.
const MON = new Date('2026-11-23T15:20:00-08:00');
const at = (s: string) => new Date(`${s}-08:00`);

describe('parseTicketCommand', () => {
  it.each([
    ['done', { verb: 'done' }],
    ['Done!', { verb: 'done' }],
    ['finished', { verb: 'done' }],
    ['got it', { verb: 'done' }],
    ['done, printed 20 copies', { verb: 'done', note: 'printed 20 copies' }],
    ['done thanks', { verb: 'done' }],
    ['on it', { verb: 'ack' }],
    ['ok on it', { verb: 'ack' }],
    ['working on it', { verb: 'start' }],
    ['blocked', { verb: 'block' }],
    ['snooze 2h', { verb: 'snooze', until: '2h' }],
    ['snooze until tomorrow', { verb: 'snooze', until: 'tomorrow' }],
    ['snooze monday', { verb: 'snooze', until: 'monday' }],
    ['give it to Sam', { verb: 'reassign', toName: 'sam' }],
    ['assign to jordan', { verb: 'reassign', toName: 'jordan' }],
    ['not needed', { verb: 'cancel' }],
    ['never mind, found some', { verb: 'cancel' }],
    ['make it urgent', { verb: 'priority', priority: 'urgent' }],
    ['make it low priority', { verb: 'priority', priority: 'low' }],
  ])('%s', (text, command) => {
    expect(parseTicketCommand(text)).toEqual({ ref: null, command });
  });

  it('reads an explicit ticket number anywhere', () => {
    expect(parseTicketCommand('#14 done')).toEqual({ ref: 14, command: { verb: 'done' } });
    expect(parseTicketCommand('done #14')).toEqual({ ref: 14, command: { verb: 'done' } });
    expect(parseTicketCommand('give #14 to Sam')).toEqual({
      ref: 14,
      command: { verb: 'reassign', toName: 'sam' },
    });
    expect(parseTicketCommand('#14 urgent')).toEqual({
      ref: 14,
      command: { verb: 'priority', priority: 'urgent' },
    });
    expect(parseTicketCommand('#14 cancel')).toEqual({ ref: 14, command: { verb: 'cancel' } });
    expect(parseTicketCommand('merge #15 into #14')).toEqual({
      ref: 15,
      command: { verb: 'merge', intoNumber: 14 },
    });
  });

  it.each([
    'we are out of markers',
    'remind me to order books friday',
    '#14',
    'yes',
    'later today we need copies',
    "can't work friday",
    '#14 and #15 done',
  ])('%s is not a ticket command', (text) => {
    expect(parseTicketCommand(text)).toBeNull();
  });

  it('never treats a bare "cancel" as a ticket command: it is a carrier STOP keyword', () => {
    expect(parseConsentKeyword('cancel')).toBe('stop');
    expect(parseTicketCommand('cancel')).toBeNull();
  });
});

describe('resolveSnoozeUntil', () => {
  it('durations, clock times and days', () => {
    expect(resolveSnoozeUntil('2h', MON, bh)).toEqual(at('2026-11-23T17:20:00'));
    expect(resolveSnoozeUntil('30 min', MON, bh)).toEqual(at('2026-11-23T15:50:00'));
    expect(resolveSnoozeUntil('an hour', MON, bh)).toEqual(at('2026-11-23T16:20:00'));
    expect(resolveSnoozeUntil('', MON, bh)).toEqual(at('2026-11-23T17:20:00'));
    expect(resolveSnoozeUntil('5pm', MON, bh)).toEqual(at('2026-11-23T17:00:00'));
    // A day with no time means opening time that day.
    expect(resolveSnoozeUntil('tomorrow', MON, bh)).toEqual(at('2026-11-24T09:00:00'));
    expect(resolveSnoozeUntil('friday', MON, bh)).toEqual(at('2026-11-27T09:00:00'));
    expect(resolveSnoozeUntil('banana', MON, bh)).toBeNull();
  });
});

describe('business hours', () => {
  it('adds business minutes across closing time and Sunday', () => {
    expect(addBusinessMinutes(MON, 120, bh)).toEqual(at('2026-11-23T17:20:00'));
    // 7:00 PM + 2h: one hour Monday, one hour from Tuesday's opening.
    expect(addBusinessMinutes(at('2026-11-23T19:00:00'), 120, bh)).toEqual(
      at('2026-11-24T10:00:00'),
    );
    // Saturday 7 PM + 2h skips Sunday.
    expect(addBusinessMinutes(at('2026-11-28T19:00:00'), 120, bh)).toEqual(
      at('2026-11-30T10:00:00'),
    );
    // Before opening counts from opening.
    expect(addBusinessMinutes(at('2026-11-24T06:00:00'), 30, bh)).toEqual(
      at('2026-11-24T09:30:00'),
    );
  });
  it('finds the next opening', () => {
    expect(nextOpening(MON, bh)).toEqual(at('2026-11-24T09:00:00'));
    expect(nextOpening(at('2026-11-28T10:00:00'), bh)).toEqual(at('2026-11-30T09:00:00'));
  });
});

const ticket = (over: Partial<Ticket> = {}): Ticket => ({
  id: '00000000-0000-4000-8000-000000000001',
  tenantId: '00000000-0000-4000-8000-000000000002',
  number: 14,
  title: 'print worksheets',
  details: '',
  location: null,
  category: 'supplies',
  priority: 'urgent',
  status: 'open',
  createdBy: 'u1',
  assigneeId: 'u2',
  sourceMessageId: null,
  dueAt: null,
  snoozedUntil: null,
  reminderCount: 0,
  lastRemindedAt: null,
  resolvedBy: null,
  resolutionNote: null,
  mergedIntoTicketId: null,
  createdAt: MON,
  updatedAt: MON,
  version: 1,
  timerAt: null,
  reminderAnchorAt: MON,
  reminderStep: 0,
  escalatedAt: null,
  dueRemindedAt: null,
  heldForDigestAt: null,
  lastDigestMentionAt: null,
  snoozeResumeStatus: null,
  ...over,
});
const ctx = (priority: Ticket['priority'], assigneeIsOwner = false): PlanContext => ({
  policy: DEFAULT_REMINDER_POLICIES[priority],
  businessHours: bh,
  assigneeIsOwner,
});
const MIN = 60_000;

describe('timer planner', () => {
  it('urgent: re-pings at 15 and 45 minutes, escalates at 60, once per cycle', () => {
    const t = ticket();
    expect(planNextTimer(t, ctx('urgent'))).toEqual(new Date(MON.getTime() + 15 * MIN));
    const afterFirst = ticket({ reminderStep: 1 });
    expect(planNextTimer(afterFirst, ctx('urgent'))).toEqual(new Date(MON.getTime() + 45 * MIN));
    const afterSecond = ticket({ reminderStep: 2 });
    expect(timerCandidates(afterSecond, ctx('urgent'))).toEqual([
      { kind: 'escalate', at: new Date(MON.getTime() + 60 * MIN) },
    ]);
    const escalated = ticket({ reminderStep: 2, escalatedAt: new Date(MON.getTime() + 60 * MIN) });
    expect(planNextTimer(escalated, ctx('urgent'))).toBeNull();
  });
  it('acknowledging cancels escalation but not re-pings', () => {
    const acked = ticket({ status: 'acknowledged', reminderStep: 1 });
    expect(timerCandidates(acked, ctx('urgent')).map((c) => c.kind)).toEqual(['reping']);
  });
  it("never escalates an owner's own ticket", () => {
    expect(timerCandidates(ticket({ reminderStep: 2 }), ctx('urgent', true))).toEqual([]);
  });
  it('high: every 2 business hours, escalation after one business day', () => {
    const t = ticket({ priority: 'high' });
    expect(timerCandidates(t, ctx('high'))).toEqual([
      { kind: 'repeat', at: at('2026-11-23T17:20:00') },
      // 11 business hours later: 4h40m Monday, 6h20m Tuesday.
      { kind: 'escalate', at: at('2026-11-24T15:20:00') },
    ]);
  });
  it('normal: only the due-date reminder, at opening on the due date', () => {
    const t = ticket({ priority: 'normal', dueAt: at('2026-11-27T23:59:00') });
    expect(timerCandidates(t, ctx('normal'))).toEqual([
      { kind: 'due_reminder', at: at('2026-11-27T09:00:00') },
    ]);
    expect(planNextTimer(ticket({ priority: 'normal' }), ctx('normal'))).toBeNull();
  });
  it('low: never a timer', () => {
    expect(planNextTimer(ticket({ priority: 'low' }), ctx('low'))).toBeNull();
  });
  it('snoozed: only the snooze end; closed and blocked: nothing', () => {
    const until = at('2026-11-23T17:20:00');
    expect(
      timerCandidates(ticket({ status: 'snoozed', snoozedUntil: until }), ctx('urgent')),
    ).toEqual([{ kind: 'snooze_end', at: until }]);
    expect(planNextTimer(ticket({ status: 'done' }), ctx('urgent'))).toBeNull();
    expect(planNextTimer(ticket({ status: 'blocked' }), ctx('urgent'))).toBeNull();
  });
});

describe('ticket state machine', () => {
  it('allows the working flow and closes for good', () => {
    expect(canTransitionTicket('open', 'acknowledged')).toBe(true);
    expect(canTransitionTicket('acknowledged', 'in_progress')).toBe(true);
    expect(canTransitionTicket('in_progress', 'done')).toBe(true);
    expect(canTransitionTicket('snoozed', 'open')).toBe(true);
    expect(canTransitionTicket('open', 'merged')).toBe(true);
    expect(canTransitionTicket('done', 'open')).toBe(false);
    expect(canTransitionTicket('cancelled', 'done')).toBe(false);
    expect(canTransitionTicket('snoozed', 'blocked')).toBe(false);
  });
});

describe('RuleBasedTicketExtractor', () => {
  const ex = new RuleBasedTicketExtractor();
  const extract = (text: string, now = MON) =>
    ex.extract({
      text,
      senderRole: 'employee',
      timezone: TZ,
      now,
      knownLocations: ['Room 1', 'Room 2', 'Room 3', 'Front desk'],
    });

  it("the design partner's example", async () => {
    expect(
      await extract("we're out of printed algebra 2 worksheets for the 4pm group"),
    ).toMatchObject({
      title: 'print algebra 2 worksheets for the 4pm group',
      category: 'supplies',
      priority: 'high',
      dueAt: at('2026-11-23T16:00:00'),
      selfAssign: false,
    });
  });
  it('categories, locations and priorities', async () => {
    expect(await extract('the projector in room 2 is broken')).toMatchObject({
      title: 'fix the projector in room 2',
      category: 'equipment',
      location: 'Room 2',
      priority: 'normal',
    });
    expect(await extract('the toilet in the front desk bathroom is leaking')).toMatchObject({
      category: 'facilities',
      location: 'Front desk',
    });
    expect(await extract("can someone call Ava's mom about pickup")).toMatchObject({
      title: "call Ava's mom about pickup",
      category: 'student_family',
    });
    expect(await extract('need more dry erase markers in room 1, no rush')).toMatchObject({
      category: 'supplies',
      priority: 'low',
      location: 'Room 1',
    });
  });
  it('urgent: safety, unsupervised students, blockers right before a session', async () => {
    expect((await extract('a student fell in room 3 and is hurt')).priority).toBe('urgent');
    expect(
      (await extract("Leo's mom hasn't been picked up him yet and he is alone")).priority,
    ).toBe('urgent');
    expect(
      (await extract('the projector in room 1 is not working and my session starts in 10 min'))
        .priority,
    ).toBe('urgent');
    expect(
      (await extract('my session is in 45 minutes, can someone print the quiz')).priority,
    ).toBe('high');
  });
  it('"remind me to" is a self-ticket with a due day', async () => {
    expect(await extract('remind me to order SAT prep books friday')).toMatchObject({
      title: 'order SAT prep books',
      selfAssign: true,
      dueIsDateOnly: true,
      dueAt: at('2026-11-27T23:59:00'),
    });
  });
  it('low confidence falls back to normal', async () => {
    const r = await extract('hmm the thing from yesterday, out of order somehow');
    expect(r.confidence).toBeLessThan(0.9);
    expect(['normal', 'high']).toContain(r.priority);
  });
});

describe('KeywordOverlapDetector', () => {
  const d = new KeywordOverlapDetector();
  const open = [
    ticket({
      id: '00000000-0000-4000-8000-0000000000aa',
      title: 'print algebra 2 worksheets for the 4pm group',
      details: "we're out of printed algebra 2 worksheets for the 4pm group",
      category: 'supplies',
    }),
  ];
  it('matches a second report of the same thing', async () => {
    expect(
      await d.findMatch(
        {
          title: 'restock algebra 2 worksheets',
          details: 'we are almost out of the algebra 2 worksheets',
          category: 'supplies',
        },
        open,
      ),
    ).toMatchObject({ ticketId: '00000000-0000-4000-8000-0000000000aa' });
  });
  it('does not match different things or other categories', async () => {
    expect(
      await d.findMatch(
        { title: 'restock markers', details: 'out of markers', category: 'supplies' },
        open,
      ),
    ).toBeNull();
    expect(
      await d.findMatch(
        {
          title: 'fix algebra 2 worksheets printer',
          details: 'printer jammed on the algebra 2 worksheets',
          category: 'equipment',
        },
        open,
      ),
    ).toBeNull();
  });
});

import {
  addBusinessMinutes,
  businessDayMinutes,
  localDate,
  localTimeOn,
  type BusinessHours,
} from '../time';
import { BUSINESS_DAY, type ReminderPolicy, type Ticket } from './domain';
import { isTicketClosed } from './state-machine';

const MINUTE = 60_000;
const DAY = 24 * 3600_000;

export type TimerKind = 'reping' | 'repeat' | 'escalate' | 'due_reminder' | 'snooze_end';

export interface TimerCandidate {
  kind: TimerKind;
  at: Date;
}

export interface PlanContext {
  policy: ReminderPolicy;
  businessHours: BusinessHours;
  /** Escalation goes to the owner; an owner's own ticket has nowhere to escalate. */
  assigneeIsOwner: boolean;
}

type PlanTicket = Pick<
  Ticket,
  | 'status'
  | 'assigneeId'
  | 'createdAt'
  | 'dueAt'
  | 'snoozedUntil'
  | 'lastRemindedAt'
  | 'reminderAnchorAt'
  | 'reminderStep'
  | 'escalatedAt'
  | 'dueRemindedAt'
>;

const resolveBusinessMinutes = (v: number, bh: BusinessHours) =>
  v === BUSINESS_DAY ? businessDayMinutes(bh) : v;

/**
 * Every pending step of a ticket's reminder schedule, with when it's due.
 *
 * - re-ping: anchor + reping_minutes[step] (wall clock)
 * - repeat: last ping (or anchor) + N business minutes
 * - escalate: open (unacknowledged) tickets only; not twice in one anchor cycle and never within
 *   24 hours of the last escalation, so it can't loop
 * - due-date reminder: opening time on the due date, once
 * - snooze end
 *
 * Closed and blocked tickets have no timers. Pure: no I/O.
 */
export function timerCandidates(t: PlanTicket, ctx: PlanContext): TimerCandidate[] {
  if (isTicketClosed(t.status) || t.status === 'blocked' || !t.assigneeId) return [];
  if (t.status === 'snoozed') {
    return t.snoozedUntil ? [{ kind: 'snooze_end', at: t.snoozedUntil }] : [];
  }
  const { policy, businessHours: bh } = ctx;
  const anchor = t.reminderAnchorAt.getTime();
  const out: TimerCandidate[] = [];

  const reping = policy.repingMinutes[t.reminderStep];
  if (reping !== undefined) out.push({ kind: 'reping', at: new Date(anchor + reping * MINUTE) });

  if (policy.repeatBusinessMinutes) {
    const from = Math.max(anchor, t.lastRemindedAt?.getTime() ?? 0);
    out.push({
      kind: 'repeat',
      at: addBusinessMinutes(new Date(from), policy.repeatBusinessMinutes, bh),
    });
  }

  const escalatedThisCycle = t.escalatedAt !== null && t.escalatedAt.getTime() >= anchor;
  if (t.status === 'open' && !ctx.assigneeIsOwner && !escalatedThisCycle) {
    let at: number | null = null;
    if (policy.escalateAfterMinutes) at = anchor + policy.escalateAfterMinutes * MINUTE;
    else if (policy.escalateAfterBusinessMinutes) {
      at = addBusinessMinutes(
        new Date(anchor),
        resolveBusinessMinutes(policy.escalateAfterBusinessMinutes, bh),
        bh,
      ).getTime();
    }
    if (at !== null) {
      if (t.escalatedAt) at = Math.max(at, t.escalatedAt.getTime() + DAY);
      out.push({ kind: 'escalate', at: new Date(at) });
    }
  }

  if (policy.dueDateReminder && t.dueAt && !t.dueRemindedAt) {
    const at = localTimeOn(localDate(t.dueAt, bh.timezone), bh.opensAt, bh.timezone);
    // Created on the due day after opening: the creation notice already covered it.
    if (at.getTime() > t.createdAt.getTime()) out.push({ kind: 'due_reminder', at });
  }
  return out;
}

/** The next time anything is due, or null. */
export function planNextTimer(t: PlanTicket, ctx: PlanContext): Date | null {
  const times = timerCandidates(t, ctx).map((c) => c.at.getTime());
  return times.length ? new Date(Math.min(...times)) : null;
}

/** Steps that are due at `now`. */
export function dueTimerKinds(t: PlanTicket, ctx: PlanContext, now: Date): TimerKind[] {
  return timerCandidates(t, ctx)
    .filter((c) => c.at.getTime() <= now.getTime())
    .map((c) => c.kind);
}

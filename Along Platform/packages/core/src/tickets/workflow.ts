import { copy } from '../copy';
import type { ChannelLine, Tenant, User } from '../domain';
import { dispatchDue } from '../outbound';
import { enqueueOutbound, outboundKey } from '../outbound';
import type { Clock, Database, Logger, ManualClock, TenantStore } from '../ports';
import {
  isBusinessDay,
  localDate,
  localTimeOn,
  nextOpening,
  quietHoursEnd,
  quietHoursStart,
} from '../time';
import type { AdapterRegistry } from '@along/channels';
import { businessHours, planContext, saveTicket, wakeTicket, type TicketContext } from './actions';
import { PRIORITY_RANK, type Ticket } from './domain';
import {
  openTicketPrompt,
  openTicketPromptsFor,
  pingAssignee,
  ticketAge,
  ticketExtra,
  type TicketOutbox,
} from './flows';
import { dueTimerKinds, type TimerKind } from './policy';
import type { TicketPatch } from './ports';
import { latestWakeups, type TicketScheduler, type TicketWakeup } from './scheduler';

export interface TicketWorkflowDeps {
  db: Database;
  clock: Clock;
  logger: Logger;
  ticketScheduler: TicketScheduler;
}

const DAY = 24 * 3600_000;
export const DIGEST_MAX_LINES = 8;
/** A morning digest is only sent this long after opening (no 3 PM "morning" lists). */
export const DIGEST_WINDOW_MS = 3 * 3600_000;

/** Outbox for messages caused by a timer: keys come from the ticket version that fired. */
function timerOutbox(
  store: TenantStore,
  tenant: Tenant,
  line: ChannelLine,
  now: Date,
  ticket: Ticket,
): TicketOutbox {
  return {
    send: (to, body, o) =>
      enqueueOutbound(
        store,
        tenant,
        {
          to,
          body,
          purpose: o.purpose,
          urgency: o.urgency,
          idempotencyKey: outboundKey('ticket', ticket.id, o.slot, String(ticket.version), to.id),
          channelLineId: line.id,
        },
        now,
      ),
  };
}

export const EARLY_WAKE_TOLERANCE_MS = 5_000;

const RECURRING: ReadonlySet<TimerKind> = new Set(['reping', 'repeat', 'escalate', 'snooze_end']);

/**
 * Runs whatever is due on one ticket's reminder schedule, in one tenant transaction with the
 * ticket row locked. A wakeup for an older version, or one that arrives early, changes
 * nothing. Returns the wakeups to schedule next (the caller schedules them after commit).
 */
export async function fireTicketTimer(
  deps: Pick<TicketWorkflowDeps, 'db' | 'clock'>,
  wakeup: Pick<TicketWakeup, 'tenantId' | 'ticketId'> & { version?: number },
): Promise<TicketWakeup[]> {
  return deps.db.withTenant(wakeup.tenantId, async (store) => {
    const now = deps.clock.now();
    const ticket = await store.tickets.getTicket(wakeup.ticketId, { forUpdate: true });
    if (!ticket || !ticket.timerAt) return [];
    if (wakeup.version !== undefined && wakeup.version !== ticket.version) return [];
    const self: TicketWakeup = {
      tenantId: wakeup.tenantId,
      ticketId: ticket.id,
      version: ticket.version,
      at: ticket.timerAt,
    };
    // Schedulers wake with second-level precision; a timer a moment away counts as due
    // (and is run at its own time), rather than bouncing back as "not yet".
    if (ticket.timerAt.getTime() > now.getTime() + EARLY_WAKE_TOLERANCE_MS) return [self];
    const at = new Date(Math.max(now.getTime(), ticket.timerAt.getTime()));

    const tenant = await store.getTenant();
    const ctx: TicketContext = {
      store,
      actor: { kind: 'system', reason: `ticket #${ticket.number} timer` },
      now: at,
      tenant,
      wakeups: [],
    };
    await runDueSteps(ctx, ticket);
    return latestWakeups(ctx.wakeups);
  });
}

async function runDueSteps(ctx: TicketContext, start: Ticket): Promise<void> {
  const { store, tenant, now } = ctx;
  const plan = await planContext(ctx, start);
  const due = dueTimerKinds(start, plan, now);
  if (due.length === 0) {
    // Nothing due after all (policy changed since planning): just re-plan.
    await saveTicket(ctx, start, {});
    return;
  }

  // Quiet hours pause the clock for tickets that can't break them: time spent inside quiet
  // hours doesn't count, so re-pings resume after 8 AM at their usual spacing instead of
  // piling up at 8 AM.
  const qEnd = quietHoursEnd(now, tenant.timezone, tenant.quietHoursStart, tenant.quietHoursEnd);
  const qStart = quietHoursStart(
    now,
    tenant.timezone,
    tenant.quietHoursStart,
    tenant.quietHoursEnd,
  );
  const canBreak = start.priority === 'urgent' && plan.policy.breakQuietHours;
  if (qEnd && qStart && !canBreak && due.some((k) => RECURRING.has(k))) {
    const paused = (d: Date) =>
      new Date(d.getTime() + qEnd.getTime() - Math.max(d.getTime(), qStart.getTime()));
    await saveTicket(
      ctx,
      start,
      {
        reminderAnchorAt: paused(start.reminderAnchorAt),
        ...(start.lastRemindedAt ? { lastRemindedAt: paused(start.lastRemindedAt) } : {}),
        ...(start.snoozedUntil && due.includes('snooze_end') ? { snoozedUntil: qEnd } : {}),
      },
      { audit: 'ticket.timer_deferred' },
    );
    return;
  }

  const line = await store.getPrimaryChannelLine();
  const outbox = timerOutbox(store, tenant, line, now, start);
  let ticket = start;
  let woke = false;
  if (due.includes('snooze_end')) {
    ticket = await wakeTicket(ctx, ticket);
    woke = true;
  }

  const assignee = ticket.assigneeId ? await store.getUser(ticket.assigneeId) : null;
  const remind = woke || due.some((k) => k === 'reping' || k === 'repeat' || k === 'due_reminder');
  if (assignee && remind) {
    const extra = ticketExtra(ticket, tenant.timezone, now);
    const body = woke
      ? copy.ticketBack(ticket.number, ticket.title)
      : due.includes('due_reminder') && !due.includes('reping') && !due.includes('repeat')
        ? copy.ticketDueToday(ticket.number, ticket.title)
        : copy.ticketReminder(ticket.number, ticket.priority, ticket.title, extra);
    const patch: TicketPatch = {
      lastRemindedAt: now,
      reminderCount: ticket.reminderCount + 1,
      ...(due.includes('reping') ? { reminderStep: ticket.reminderStep + 1 } : {}),
      ...(due.includes('due_reminder') ? { dueRemindedAt: now } : {}),
    };
    ({ ticket } = await pingAssignee(ctx, outbox, ticket, {
      to: assignee,
      body,
      purpose: 'ticket_reminder',
      slot: 'reminder',
      event: 'reminded',
      patch,
      data: { kinds: due.filter((k) => k !== 'escalate') },
    }));
  }

  if (due.includes('escalate') && ticket.status === 'open') {
    await escalate(ctx, outbox, ticket, assignee);
  }
}

/** Tells the owner(s) once; a fresh prompt lets them answer "on it" / "give it to Sam". */
async function escalate(
  ctx: TicketContext,
  outbox: TicketOutbox,
  ticket: Ticket,
  assignee: User | null,
): Promise<Ticket> {
  const owners = (await ctx.store.listUsers(['owner'])).filter((o) => o.id !== ticket.assigneeId);
  const escalated = await saveTicket(
    ctx,
    ticket,
    { escalatedAt: ctx.now },
    {
      audit: 'ticket.escalated',
      event: { type: 'escalated', data: { to: owners.map((o) => o.id) } },
    },
  );
  const body = copy.ticketEscalation(
    ticket.number,
    ticket.priority,
    ticket.title,
    assignee?.name ?? 'anyone',
    ticketAge(ticket, ctx.now),
  );
  const policy = await ctx.store.tickets.getReminderPolicy(ticket.priority);
  for (const owner of owners) {
    // Escalations are exempt from the ping cap (they're already at most once a day).
    const out = await outbox.send(owner, body, {
      purpose: 'ticket_escalation',
      urgency: ticket.priority === 'urgent' && policy.breakQuietHours ? 'urgent' : 'normal',
      slot: 'escalation',
    });
    await openTicketPrompt(ctx, escalated, owner, 'escalation', body, out.id);
  }
  return escalated;
}

/**
 * Morning digests: on business days, in the hours after opening, each owner/manager with open tickets
 * assigned gets one list (idempotency key per person per local date). Sorted by priority then
 * age, at most 8 lines plus a count. Tickets held back by the ping cap are listed first, and
 * low tickets older than a week appear once a week. Snoozed tickets are left out.
 */
export async function runDigests(ctx: TicketContext): Promise<TicketWakeup[]> {
  const { store, tenant, now } = ctx;
  const bh = businessHours(tenant);
  const today = localDate(now, tenant.timezone);
  if (!isBusinessDay(today, bh)) return [];
  const opening = localTimeOn(today, bh.opensAt, tenant.timezone).getTime();
  if (now.getTime() < opening || now.getTime() >= opening + DIGEST_WINDOW_MS) return [];

  const line = await store.getPrimaryChannelLine();
  for (const user of await store.listUsers(['owner', 'manager'])) {
    const key = `ticket-digest:${user.id}:${today}`;
    if (await store.tickets.hasOutboundKey(key)) continue;

    const mine = (await store.tickets.listOpenTickets({ assigneeId: user.id })).filter(
      (t) => t.status !== 'snoozed',
    );
    const eligible: Ticket[] = [];
    for (const t of mine) {
      const policy = await store.tickets.getReminderPolicy(t.priority);
      const weekly = policy.digestWeeklyAfterDays;
      const old = weekly !== null && now.getTime() - t.createdAt.getTime() >= weekly * DAY;
      const mentionedThisWeek =
        t.lastDigestMentionAt !== null &&
        now.getTime() - t.lastDigestMentionAt.getTime() < 7 * DAY - 3600_000;
      if (old && mentionedThisWeek && !t.heldForDigestAt) continue;
      eligible.push(t);
    }
    if (eligible.length === 0) continue;

    const byPriorityAge = (a: Ticket, b: Ticket) =>
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      a.createdAt.getTime() - b.createdAt.getTime() ||
      a.number - b.number;
    const held = eligible.filter((t) => t.heldForDigestAt).sort(byPriorityAge);
    const rest = eligible.filter((t) => !t.heldForDigestAt).sort(byPriorityAge);
    const shown = [...held, ...rest].slice(0, DIGEST_MAX_LINES).sort(byPriorityAge);
    const lines = shown.map((t) => {
      const age = t.createdAt.getTime() > now.getTime() - DAY ? 'new' : ticketAge(t, now);
      return `#${t.number} ${t.priority} · ${t.title}${ticketExtra(t, tenant.timezone, now)} · ${age}`;
    });

    await enqueueOutbound(
      store,
      tenant,
      {
        to: user,
        body: copy.ticketDigest(
          user.name,
          eligible.length,
          lines,
          eligible.length - shown.length,
          shown[0]!.number,
        ),
        purpose: 'ticket_digest',
        idempotencyKey: key,
        channelLineId: line.id,
      },
      now,
    );
    for (const t of shown) {
      const fresh = await store.tickets.getTicket(t.id, { forUpdate: true });
      if (!fresh) continue;
      // Bookkeeping only (not a ticket state change): who was told what, and when.
      const after = await saveTicket(ctx, fresh, {
        heldForDigestAt: null,
        lastDigestMentionAt: now,
      });
      const prompts = await openTicketPromptsFor(ctx, after.id);
      if (!prompts.some((p) => p.kind === 'ticket_followup' && p.userId === user.id)) {
        await openTicketPrompt(
          ctx,
          after,
          user,
          'assignee',
          copy.ticketSummary(after.number, after.title),
          null,
        );
      }
    }
  }
  return latestWakeups(ctx.wakeups);
}

/**
 * Fires every due ticket timer and sends due digests, for every tenant with open tickets.
 * The simulator and tests call it on every clock move; the server runs it as an Inngest cron,
 * the backstop for any wakeup that was lost between commit and scheduling.
 */
export async function runTicketSweep(deps: TicketWorkflowDeps): Promise<{ fired: number }> {
  let fired = 0;
  const next: TicketWakeup[] = [];
  for (const tenantId of await deps.db.tenantsWithOpenTickets()) {
    const now = deps.clock.now();
    const due = await deps.db.withTenant(tenantId, (s) => s.tickets.listDueTicketTimers(now, 200));
    for (const t of due) {
      try {
        next.push(...(await fireTicketTimer(deps, { tenantId, ticketId: t.id })));
        fired += 1;
      } catch (err) {
        deps.logger.error('ticket timer failed', {
          ticketId: t.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    next.push(
      ...(await deps.db.withTenant(tenantId, async (store) =>
        runDigests({
          store,
          actor: { kind: 'system', reason: 'morning digest' },
          now: deps.clock.now(),
          tenant: await store.getTenant(),
          wakeups: [],
        }),
      )),
    );
  }
  const latest = latestWakeups(next);
  if (latest.length) await deps.ticketScheduler.schedule(latest);
  return { fired };
}

/** The next moment something time-driven happens (timer, deferred send, opening). */
async function nextWorkAt(db: Database, now: Date, tenantIds: string[]): Promise<Date | null> {
  let best: number | null = null;
  const consider = (d: Date | null) => {
    if (d && d.getTime() > now.getTime() && (best === null || d.getTime() < best))
      best = d.getTime();
  };
  for (const tenantId of tenantIds) {
    await db.withTenant(tenantId, async (s) => {
      consider(await s.tickets.nextTicketTimerAt());
      consider(await s.nextScheduledOutboundAt());
      consider(nextOpening(now, businessHours(await s.getTenant())));
    });
  }
  return best === null ? null : new Date(best);
}

export interface AdvanceDeps extends TicketWorkflowDeps {
  adapters: AdapterRegistry;
}

/**
 * Moves a ManualClock forward by `ms`, stopping at every intermediate due time on the way
 * (ticket timers, deferred messages, opening time) to run the sweep and the dispatcher. So
 * "advance 2h" sends the 15- and 45-minute re-pings in order, each at its own time.
 * Tenants to watch: those with open tickets, plus any passed in.
 */
export async function advanceClock(
  deps: AdvanceDeps,
  clock: ManualClock,
  ms: number,
  extraTenantIds: string[] = [],
): Promise<void> {
  const target = clock.now().getTime() + ms;
  for (let i = 0; i < 2000; i++) {
    const tenants = [...new Set([...(await deps.db.tenantsWithOpenTickets()), ...extraTenantIds])];
    const next = await nextWorkAt(deps.db, clock.now(), tenants);
    if (!next || next.getTime() > target) break;
    clock.set(next);
    await runTicketSweep(deps);
    await dispatchDue(deps);
  }
  clock.set(new Date(target));
  await runTicketSweep(deps);
  await dispatchDue(deps);
}

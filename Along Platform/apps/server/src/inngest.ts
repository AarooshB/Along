import type { AdapterRegistry } from '@along/channels';
import {
  fireTicketTimer,
  runTicketSweep,
  type Clock,
  type Database,
  type Logger,
  type TicketScheduler,
  type TicketWakeup,
} from '@along/core';
import { Inngest, cron, eventType } from 'inngest';
import { z } from 'zod';

/**
 * Durable ticket reminders on Inngest. Core never imports the SDK: it plans wakeups
 * (ticket id + version + time) and exposes fireTicketTimer / runTicketSweep; this file turns
 * wakeups into sleeping workflow runs.
 */
export const ticketTimerEvent = eventType('along/ticket.timer', {
  schema: z.object({
    tenantId: z.uuid(),
    ticketId: z.uuid(),
    version: z.number().int().positive(),
    at: z.iso.datetime(),
  }),
});

export const createInngest = (opts: { isDev: boolean }) =>
  new Inngest({ id: 'along', isDev: opts.isDev });
type Client = ReturnType<typeof createInngest>;

const toEvent = (w: TicketWakeup) =>
  ticketTimerEvent.create(
    { tenantId: w.tenantId, ticketId: w.ticketId, version: w.version, at: w.at.toISOString() },
    // Same ticket version → same event id, so a retried send is deduplicated by Inngest.
    { id: `ticket-timer:${w.ticketId}:${w.version}` },
  );

export class InngestTicketScheduler implements TicketScheduler {
  constructor(private readonly client: Client) {}
  async schedule(wakeups: TicketWakeup[]): Promise<void> {
    if (wakeups.length === 0) return;
    await this.client.send(wakeups.map(toEvent));
  }
}

export interface TicketFunctionDeps {
  db: Database;
  clock: Clock;
  logger: Logger;
  adapters: AdapterRegistry;
}

export function ticketFunctions(client: Client, deps: TicketFunctionDeps) {
  const scheduler = new InngestTicketScheduler(client);

  /** One run per planned wakeup: sleep, fire, plan the next. Older runs no-op on version. */
  const timer = client.createFunction(
    {
      id: 'ticket-timer',
      triggers: [ticketTimerEvent],
      // A newer wakeup for the same ticket supersedes one that is still sleeping.
      cancelOn: [
        {
          event: ticketTimerEvent,
          if: 'async.data.ticketId == event.data.ticketId && async.data.version > event.data.version',
        },
      ],
    },
    async ({ event, step }) => {
      let at = event.data.at;
      for (let attempt = 0; attempt < 3; attempt++) {
        await step.sleepUntil(`wait-${attempt}`, at);
        const result = await step.run(`fire-${attempt}`, async () =>
          (await fireTicketTimer(deps, event.data)).map((w) => ({ ...w, at: w.at.toISOString() })),
        );
        // Woke early for this same version: sleep again here, since re-sending an event
        // with the same id would be deduplicated away.
        const same = result.find(
          (w) => w.ticketId === event.data.ticketId && w.version === event.data.version,
        );
        if (same) {
          at = same.at;
          continue;
        }
        if (result.length) {
          await step.sendEvent(
            `schedule-next-${attempt}`,
            result.map((w) => toEvent({ ...w, at: new Date(w.at) })),
          );
        }
        return { scheduled: result.length };
      }
      return { scheduled: 0, gaveUp: true }; // the sweep will pick it up
    },
  );

  /** Backstop for lost wakeups, and the morning digests. */
  const sweep = client.createFunction(
    { id: 'ticket-sweep', triggers: [cron('*/5 * * * *')] },
    async ({ step }) =>
      step.run('sweep', () => runTicketSweep({ ...deps, ticketScheduler: scheduler })),
  );

  return [timer, sweep];
}

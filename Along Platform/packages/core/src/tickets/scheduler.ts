/** A durable wakeup for one ticket's reminder workflow. */
export interface TicketWakeup {
  tenantId: string;
  ticketId: string;
  /** The ticket version this wakeup was planned for; a newer version makes it a no-op. */
  version: number;
  at: Date;
}

/**
 * Where ticket wakeups go after the transaction that planned them commits. The Inngest
 * implementation (apps/server) turns each into a sleeping workflow run. Wakeups are hints:
 * the ticket row (timer_at, version) is the truth, and the sweep catches anything lost.
 */
export interface TicketScheduler {
  schedule(wakeups: TicketWakeup[]): Promise<void>;
}

/** No durable runner; due timers are found by runTicketSweep (tests, the simulator). */
export const pollingScheduler: TicketScheduler = { schedule: () => Promise.resolve() };

/** Keeps only the newest wakeup per ticket. */
export function latestWakeups(wakeups: TicketWakeup[]): TicketWakeup[] {
  const byTicket = new Map<string, TicketWakeup>();
  for (const w of wakeups) {
    const prev = byTicket.get(w.ticketId);
    if (!prev || w.version > prev.version) byTicket.set(w.ticketId, w);
  }
  return [...byTicket.values()];
}

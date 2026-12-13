import type { Ticket, TicketEvent } from '@along/core';
import type { Harness } from './harness';

export const WORKSHEETS = "we're out of printed algebra 2 worksheets for the 4pm group";

export const tickets = (h: Harness): Promise<Ticket[]> => h.tenant((s) => s.tickets.listTickets());

export const ticket = async (h: Harness, n: number): Promise<Ticket> => {
  const t = await h.tenant((s) => s.tickets.getTicketByNumber(n));
  if (!t) throw new Error(`no ticket #${n}`);
  return t;
};

export const events = (h: Harness, ticketId: string): Promise<TicketEvent[]> =>
  h.tenant((s) => s.tickets.listTicketEvents(ticketId));

/** Outbound rows for one person, with purposes (sent or not). */
export const outboundTo = async (h: Harness, userId: string) =>
  (await h.tenant((s) => s.listOutbound())).filter((o) => o.userId === userId);

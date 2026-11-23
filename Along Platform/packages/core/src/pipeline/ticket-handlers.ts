import { copy } from '../copy';
import type { Answer, PendingPrompt, User } from '../domain';
import { InvalidTransitionError, NotFoundError, PermissionError } from '../errors';
import { businessHours } from '../tickets/actions';
import {
  addTicketNote,
  changeTicketPriority,
  createTicket,
  mergeTicket,
  reassignTicket,
  recordTicketEvent,
  snoozeTicket,
  transitionTicket,
  type TicketContext,
} from '../tickets/actions';
import { autonomyAllows } from '../tickets/autonomy';
import { resolveSnoozeUntil, type TicketCommand } from '../tickets/commands';
import { NOTE_CATEGORIES, type Ticket } from '../tickets/domain';
import type { DuplicateDetector } from '../tickets/duplicates';
import {
  EXTRACTION_CONFIDENCE_FLOOR,
  ticketExtractionSchema,
  type TicketExtractor,
} from '../tickets/extractor';
import {
  closeTicketPrompts,
  formatDue,
  openTicketPrompt,
  pingAssignee,
  ticketExtra,
  ticketReporters,
  type TicketOutbox,
} from '../tickets/flows';
import { assertCanTicket } from '../tickets/permissions';
import { isTicketClosed } from '../tickets/state-machine';
import type { TenantStore } from '../ports';
import type { Turn } from './turn';

export interface TicketDeps {
  ticketExtractor: TicketExtractor;
  duplicateDetector: DuplicateDetector;
}

const DUPLICATE_WINDOW_MS = 48 * 3600_000;

/** Category routing rule → an on-shift manager → the owner. */
export async function resolveAssignee(
  store: TenantStore,
  category: Ticket['category'],
  now: Date,
): Promise<User | null> {
  const rule = await store.tickets.getRoutingRule(category);
  if (rule) {
    const u = await store.getUser(rule.assigneeId);
    if (u) return u;
  }
  const [onShift] = await store.tickets.listUsersOnShift(now, ['manager']);
  if (onShift) return onShift;
  const [owner] = await store.listUsers(['owner']);
  return owner ?? null;
}

/** A new report: log it (or link it to the open ticket it duplicates), route it, confirm. */
export async function handleTicketCapture(turn: Turn, deps: TicketDeps): Promise<string> {
  const { store, tenant, sender, now } = turn;
  const ex = ticketExtractionSchema.parse(
    await deps.ticketExtractor.extract({
      text: turn.message.text,
      senderRole: sender.role,
      timezone: tenant.timezone,
      now,
      knownLocations: tenant.locations,
    }),
  );
  // An unsure guess never sets the priority; the manager can change it by text.
  const priority = ex.confidence < EXTRACTION_CONFIDENCE_FLOOR ? 'normal' : ex.priority;
  const ctx = turn.ticketCtx;

  if (!ex.selfAssign) {
    const recent = await store.tickets.listOpenTickets({
      category: ex.category,
      createdSince: new Date(now.getTime() - DUPLICATE_WINDOW_MS),
    });
    const match = await deps.duplicateDetector.findMatch(
      { title: ex.title, details: ex.details, category: ex.category },
      recent,
    );
    // Defense in depth: only a ticket we offered, and never across categories.
    const dup = match ? recent.find((t) => t.id === match.ticketId) : undefined;
    if (dup && dup.category === ex.category) {
      await recordTicketEvent(
        ctx,
        dup,
        'linked_report',
        {
          reporterId: sender.id,
          messageId: turn.message.id,
          text: turn.message.text,
          score: match!.score,
        },
        'ticket.linked_report',
      );
      const body = copy.ticketDuplicate(dup.number);
      const out = await turn.reply(body);
      if (dup.createdBy !== sender.id && dup.assigneeId !== sender.id) {
        await openTicketPrompt(ctx, dup, sender, 'requester', body, out.id);
      }
      return 'ticket_linked';
    }
  }

  const assignee = ex.selfAssign ? sender : await resolveAssignee(store, ex.category, now);
  const ticket = await createTicket(ctx, {
    title: ex.title,
    details: ex.details,
    location: ex.location,
    category: ex.category,
    priority,
    createdBy: sender.id,
    assigneeId: assignee?.id ?? null,
    sourceMessageId: turn.message.id,
    dueAt: ex.dueAt,
  });

  if (!assignee || assignee.id === sender.id) {
    const body = ex.selfAssign
      ? copy.ticketLoggedSelf(
          ticket.number,
          ticket.title,
          ticket.dueAt ? formatDue(ticket.dueAt, tenant.timezone, now) : null,
        )
      : copy.ticketLoggedOwn(ticket.number, ticket.title);
    const out = await turn.reply(body);
    await openTicketPrompt(ctx, ticket, sender, 'assignee', body, out.id);
    return ex.selfAssign ? 'ticket_created_self' : 'ticket_created';
  }

  const confirmation = copy.ticketLogged(ticket.number, ticket.title, assignee.name);
  const out = await turn.reply(confirmation);
  await openTicketPrompt(ctx, ticket, sender, 'requester', confirmation, out.id);

  const notice = copy.ticketNotice(
    ticket.number,
    sender.name,
    ticket.priority,
    ticket.title,
    ticketExtra(ticket, tenant.timezone, now),
  );
  const policy = await store.tickets.getReminderPolicy(ticket.priority);
  if (policy.notifyOnCreate) {
    await pingAssignee(ctx, turn.outbox, ticket, {
      to: assignee,
      body: notice,
      purpose: 'ticket_notice',
      slot: 'notice',
      event: 'notified',
      patch: {},
    });
  } else {
    // Digest-only priority: on their list (and answerable), but no ping.
    await openTicketPrompt(ctx, ticket, assignee, 'assignee', notice, null);
  }
  return 'ticket_created';
}

/** "#14 done", "give #14 to Sam": works whether or not anything is pending. */
export async function handleTicketReference(
  turn: Turn,
  ref: number,
  command: TicketCommand,
): Promise<string> {
  const ticket = await turn.store.tickets.getTicketByNumber(ref);
  if (!ticket) {
    await turn.reply(copy.ticketNotFound(ref));
    return 'ticket_not_found';
  }
  return applyTicketCommand(turn, ticket, command);
}

/** Answers to a ticket_followup prompt. The prompt stays open until the ticket closes. */
export async function answerTicketFollowup(
  turn: Turn,
  prompt: PendingPrompt,
  answer: Answer,
): Promise<string> {
  if (answer.kind !== 'ticket' || prompt.payload.kind !== 'ticket_followup') {
    await turn.reply(copy.ticketReplyHint());
    return 'ticket_reply_hint';
  }
  const ticket = await turn.store.tickets.getTicket(prompt.payload.ticketId);
  if (!ticket) {
    await turn.reply(copy.noLongerOpen());
    return 'prompt_no_longer_open';
  }
  return applyTicketCommand(turn, ticket, answer.command);
}

/** Runs one ticket command for the sender, with permission and status checks. */
export async function applyTicketCommand(
  turn: Turn,
  ticket: Ticket,
  command: TicketCommand,
): Promise<string> {
  if (isTicketClosed(ticket.status)) {
    await turn.reply(copy.ticketAlreadyClosed(ticket.number, ticket.status));
    return 'ticket_already_closed';
  }
  try {
    switch (command.verb) {
      case 'done':
        return await onDone(turn, ticket, command.note);
      case 'cancel':
        return await onCancel(turn, ticket);
      case 'ack':
        return await onStatus(turn, ticket, 'acknowledged');
      case 'start':
        return await onStatus(turn, ticket, 'in_progress');
      case 'block':
        return await onStatus(turn, ticket, 'blocked', command.note);
      case 'snooze':
        return await onSnooze(turn, ticket, command.until);
      case 'reassign':
        return await onReassign(turn, ticket, command.toName);
      case 'priority':
        return await onPriority(turn, ticket, command.priority);
      case 'merge':
        return await onMerge(turn, ticket, command.intoNumber);
    }
  } catch (err) {
    if (err instanceof PermissionError) {
      await turn.reply(copy.ticketNotAllowed(ticket.number, await turn.approverName()));
      return 'ticket_permission_denied';
    }
    if (err instanceof InvalidTransitionError || err instanceof NotFoundError) {
      await turn.reply(copy.ticketReplyHint());
      return 'ticket_invalid';
    }
    throw err;
  }
}

/** Tells everyone involved (except the sender) that the ticket closed. */
async function tellOnClose(
  turn: Turn,
  ticket: Ticket,
  how: 'done' | 'cancelled',
): Promise<string[]> {
  const told: string[] = [];
  const ctx = turn.ticketCtx;
  for (const r of await ticketReporters(ctx, ticket)) {
    if (r.id === turn.sender.id || r.id === ticket.assigneeId) continue;
    await turn.send(
      r,
      how === 'done'
        ? copy.ticketDoneToRequester(
            ticket.number,
            ticket.title,
            turn.sender.name,
            ticket.resolutionNote,
          )
        : copy.ticketCancelledToRequester(ticket.number, ticket.title, turn.sender.name),
      { purpose: 'ticket_update' },
    );
    told.push(r.name);
  }
  if (ticket.assigneeId && ticket.assigneeId !== turn.sender.id) {
    const assignee = await turn.store.getUser(ticket.assigneeId);
    if (assignee) {
      await turn.send(
        assignee,
        copy.ticketClosedByRequester(turn.sender.name, ticket.number, ticket.title, how),
        { purpose: 'ticket_update' },
      );
      told.push(assignee.name);
    }
  }
  return told;
}

async function onDone(turn: Turn, ticket: Ticket, note: string | undefined): Promise<string> {
  const ctx = turn.ticketCtx;
  const closed = await transitionTicket(ctx, ticket.id, 'done', note ? { note } : {});
  await closeTicketPrompts(ctx, closed, 'ticket done');
  const told = await tellOnClose(turn, closed, 'done');
  if (NOTE_CATEGORIES.has(closed.category) && !note) {
    await turn.ask(turn.sender, {
      kind: 'ticket_note',
      requestId: null,
      ticketId: closed.id,
      question: copy.ticketAskNote(closed.number, told),
      summary: `Note for #${closed.number}`,
      options: [],
      payload: { kind: 'ticket_note', ticketId: closed.id },
    });
    return 'ticket_done_note_asked';
  }
  await turn.reply(copy.ticketMarkedDone(closed.number, told));
  return 'ticket_done';
}

async function onCancel(turn: Turn, ticket: Ticket): Promise<string> {
  const ctx = turn.ticketCtx;
  const closed = await transitionTicket(ctx, ticket.id, 'cancelled');
  await closeTicketPrompts(ctx, closed, 'ticket cancelled');
  const told = await tellOnClose(turn, closed, 'cancelled');
  await turn.reply(copy.ticketCancelled(closed.number, told));
  return 'ticket_cancelled';
}

async function onStatus(
  turn: Turn,
  ticket: Ticket,
  to: 'acknowledged' | 'in_progress' | 'blocked',
  note?: string,
): Promise<string> {
  if (ticket.status !== to) {
    await transitionTicket(turn.ticketCtx, ticket.id, to, note ? { note } : {});
  }
  const n = ticket.number;
  await turn.reply(
    to === 'acknowledged'
      ? copy.ticketAcked(n)
      : to === 'in_progress'
        ? copy.ticketStarted(n)
        : copy.ticketBlocked(n),
  );
  return `ticket_${to}`;
}

function formatWhen(at: Date, turn: Turn): string {
  return formatDue(at, turn.tenant.timezone, turn.now).replace(/ today$/, '');
}

async function onSnooze(turn: Turn, ticket: Ticket, untilText: string): Promise<string> {
  const until = resolveSnoozeUntil(untilText, turn.now, businessHours(turn.tenant));
  if (!until) {
    await turn.reply(copy.ticketSnoozeUnclear());
    return 'ticket_snooze_unclear';
  }
  await snoozeTicket(turn.ticketCtx, ticket.id, until);
  await turn.reply(copy.ticketSnoozed(ticket.number, formatWhen(until, turn)));
  return 'ticket_snoozed';
}

async function findUserByName(turn: Turn, name: string): Promise<User | null> {
  const wanted = name.trim().toLowerCase();
  if (['me', 'myself'].includes(wanted)) return turn.sender;
  const users = await turn.store.listUsers();
  const exact = users.filter((u) => u.name.toLowerCase() === wanted);
  if (exact.length === 1) return exact[0]!;
  const first = users.filter(
    (u) => u.name.toLowerCase().split(/\s+/)[0] === wanted.split(/\s+/)[0],
  );
  return first.length === 1 ? first[0]! : null;
}

/** Moves the ticket and notifies the new assignee (a fresh prompt and reminder cycle). */
export async function performReassign(
  ctx: TicketContext,
  outbox: TicketOutbox,
  ticket: Ticket,
  target: User,
  byName: string,
): Promise<Ticket> {
  const previous = ticket.assigneeId;
  const moved = await reassignTicket(ctx, ticket.id, target.id);
  if (previous && previous !== moved.createdBy) {
    await closeTicketPrompts(ctx, moved, 'reassigned', ['ticket_followup'], previous);
  }
  if (ctx.actor.kind === 'user' && ctx.actor.user.id === target.id) {
    await openTicketPrompt(
      ctx,
      moved,
      target,
      'assignee',
      copy.ticketSummary(moved.number, moved.title),
      null,
    );
    return moved;
  }
  const { ticket: after } = await pingAssignee(ctx, outbox, moved, {
    to: target,
    body: copy.ticketHandedTo(byName, moved.number, moved.title),
    purpose: 'ticket_notice',
    slot: 'handoff',
    event: 'notified',
    patch: {},
  });
  return after;
}

async function onReassign(turn: Turn, ticket: Ticket, toName: string): Promise<string> {
  const ctx = turn.ticketCtx;
  assertCanTicket(ctx.actor, ticket, 'reassign');
  const target = await findUserByName(turn, toName);
  if (!target) {
    await turn.reply(copy.ticketUnknownPerson(toName));
    return 'ticket_unknown_person';
  }
  if (target.id === ticket.assigneeId) {
    await turn.reply(copy.ticketAlreadyAssigned(ticket.number, target.name));
    return 'ticket_already_assigned';
  }
  const owners = await turn.owners();
  const level = await turn.store.tickets.getAutonomyLevel('ticket_reassign');
  const senderIsOwner = turn.sender.role === 'owner';
  // Handing work to another person is not exempt from suggest-only: the owner decides,
  // unless the owner sent it or an autonomy rule (honoured after day 30) allows it.
  if (senderIsOwner || owners.length === 0 || autonomyAllows(turn.tenant, level, turn.now)) {
    await performReassign(ctx, turn.outbox, ticket, target, turn.sender.name);
    if (!senderIsOwner && level === 'act_and_notify') {
      for (const o of owners) {
        await turn.send(o, copy.ticketReassignActed(turn.sender.name, ticket.number, target.name), {
          purpose: 'ticket_update',
        });
      }
    }
    await turn.reply(copy.ticketReassigned(ticket.number, target.name));
    return 'ticket_reassigned';
  }
  await recordTicketEvent(
    ctx,
    ticket,
    'reassign_requested',
    { toUserId: target.id, requestedById: turn.sender.id },
    'ticket.reassign_requested',
  );
  const owner = owners[0]!;
  await turn.ask(owner, {
    kind: 'ticket_reassign_approval',
    requestId: null,
    ticketId: ticket.id,
    question: copy.ticketReassignQuestion(
      turn.sender.name,
      ticket.number,
      ticket.title,
      target.name,
    ),
    summary: copy.ticketReassignSummary(ticket.number, target.name),
    options: [],
    payload: {
      kind: 'ticket_reassign_approval',
      ticketId: ticket.id,
      toUserId: target.id,
      requestedById: turn.sender.id,
    },
  });
  await turn.reply(copy.ticketReassignAsked(owner.name, ticket.number, target.name));
  return 'ticket_reassign_requested';
}

async function onPriority(
  turn: Turn,
  ticket: Ticket,
  priority: Ticket['priority'],
): Promise<string> {
  if (ticket.priority === priority) {
    assertCanTicket(turn.ticketCtx.actor, ticket, 'priority');
    await turn.reply(copy.ticketPriorityChanged(ticket.number, priority));
    return 'ticket_priority_unchanged';
  }
  const updated = await changeTicketPriority(turn.ticketCtx, ticket.id, priority);
  if (updated.assigneeId && updated.assigneeId !== turn.sender.id) {
    const assignee = await turn.store.getUser(updated.assigneeId);
    if (assignee) {
      await turn.send(
        assignee,
        copy.ticketPriorityToAssignee(turn.sender.name, updated.number, priority),
        {
          purpose: 'ticket_update',
        },
      );
    }
  }
  await turn.reply(copy.ticketPriorityChanged(updated.number, priority));
  return 'ticket_priority_changed';
}

async function onMerge(turn: Turn, ticket: Ticket, intoNumber: number): Promise<string> {
  const ctx = turn.ticketCtx;
  assertCanTicket(ctx.actor, ticket, 'merge');
  const into = await turn.store.tickets.getTicketByNumber(intoNumber);
  if (!into || isTicketClosed(into.status) || into.id === ticket.id) {
    await turn.reply(copy.ticketNotFound(intoNumber));
    return 'ticket_not_found';
  }
  const merged = await mergeTicket(ctx, ticket.id, into.id);
  await closeTicketPrompts(ctx, merged, 'ticket merged');
  // Reporters of the merged ticket follow the surviving one and hear when it's done.
  for (const r of await ticketReporters(ctx, merged)) {
    await recordTicketEvent(ctx, into, 'linked_report', {
      reporterId: r.id,
      mergedFrom: merged.number,
    });
    if (r.id === turn.sender.id) continue;
    await turn.send(r, copy.ticketMergedToRequester(merged.number, into.number), {
      purpose: 'ticket_update',
    });
  }
  await turn.reply(copy.ticketMerged(merged.number, into.number));
  return 'ticket_merged';
}

/** Free-text reply to "want to add a note?" */
export async function onTicketNote(turn: Turn, ticketId: string, answer: Answer): Promise<string> {
  if (answer.kind !== 'text') {
    await turn.reply(copy.ticketReplyHint());
    return 'ticket_reply_hint';
  }
  const t = await addTicketNote(turn.ticketCtx, ticketId, answer.text);
  await turn.reply(copy.ticketNoteAdded(t.number));
  return 'ticket_note_added';
}

/** Owner's YES/NO on a manager's request to hand a ticket to someone else. */
export async function onReassignApproval(
  turn: Turn,
  payload: { ticketId: string; toUserId: string; requestedById: string },
  answer: Answer,
): Promise<string> {
  const ticket = await turn.store.tickets.getTicket(payload.ticketId);
  const requester = await turn.store.getUser(payload.requestedById);
  if (!ticket || isTicketClosed(ticket.status)) {
    await turn.reply(copy.ticketAlreadyClosed(ticket?.number ?? 0, ticket?.status ?? 'closed'));
    return 'ticket_already_closed';
  }
  const target = await turn.store.getUser(payload.toUserId);
  if (answer.kind === 'yes' && target) {
    await performReassign(
      turn.ticketCtx,
      turn.outbox,
      ticket,
      target,
      requester?.name ?? turn.sender.name,
    );
    const told = [target.name];
    if (requester && requester.id !== turn.sender.id) {
      await turn.send(
        requester,
        copy.ticketReassignApproved(turn.sender.name, ticket.number, target.name),
        {
          purpose: 'ticket_update',
        },
      );
      told.push(requester.name);
    }
    await turn.reply(copy.ownerDone(told));
    return 'ticket_reassign_approved';
  }
  if (requester && requester.id !== turn.sender.id) {
    await turn.send(requester, copy.ticketReassignDeclined(turn.sender.name, ticket.number), {
      purpose: 'ticket_update',
    });
  }
  await turn.reply(copy.ownerDone(requester ? [requester.name] : []));
  return 'ticket_reassign_declined';
}

/** If a "want to add a note?" prompt is open, a plain text reply is that note. */
export async function maybeAnswerTicketNote(
  turn: Turn,
  answer: (prompt: PendingPrompt) => Promise<string>,
): Promise<string | null> {
  const open = await turn.store.listOpenPrompts(turn.sender.id, turn.now);
  const note = open.filter((p) => p.kind === 'ticket_note').at(-1);
  return note ? answer(note) : null;
}

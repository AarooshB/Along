import { createRequest, escalate, recordLate } from '../actions';
import { copy } from '../copy';
import type { RequestType, Shift } from '../domain';
import { isManager } from '../permissions';
import type { RouterResult } from '../router';
import { formatLocalDate, formatShift, localDayRange } from '../time';
import { handleTicketCapture, type TicketDeps } from './ticket-handlers';
import type { Turn } from './turn';

const HOUR = 3600_000;

async function shiftsOn(turn: Turn, localDate: string): Promise<Shift[]> {
  const { from, to } = localDayRange(localDate, turn.tenant.timezone);
  return turn.store.listShiftsForUser(turn.sender.id, from, to);
}

/** Handles a routed message. Returns an outcome label. */
export async function handleIntent(
  turn: Turn,
  routed: RouterResult,
  threshold: number,
  tickets: TicketDeps,
): Promise<string> {
  // Anyone can log a ticket, owners and managers included ("remind me to order books").
  if (routed.intent === 'ticket' && routed.confidence >= threshold) {
    return handleTicketCapture(turn, tickets);
  }

  // Managers' free-text instructions need the Milestone 2 agent. Don't escalate a manager
  // to themselves.
  if (isManager(turn.sender)) {
    await turn.reply(copy.managerUnsupported());
    return 'manager_unsupported';
  }

  if (routed.confidence < threshold) return escalateTurn(turn, routed, 'low_confidence');

  switch (routed.intent) {
    case 'late':
      return handleLate(turn, routed);
    case 'call_out':
      return handleShiftRequest(turn, routed, 'coverage');
    case 'time_off':
      return handleShiftRequest(turn, routed, 'time_off');
    case 'ticket':
      return handleTicketCapture(turn, tickets);
    case 'availability':
    case 'question':
    case 'unknown':
      // No handler yet for these in Milestone 1.
      return escalateTurn(turn, routed, `unhandled_intent:${routed.intent}`);
  }
}

async function handleLate(turn: Turn, routed: RouterResult): Promise<string> {
  const tz = turn.tenant.timezone;
  // The shift they're late for: one in progress or starting within the next 12 hours.
  const [shift] = await turn.store.listShiftsForUser(
    turn.sender.id,
    turn.now,
    new Date(turn.now.getTime() + 12 * HOUR),
  );
  await recordLate(turn.asSender, {
    userId: turn.sender.id,
    shiftId: shift?.id ?? null,
    text: turn.message.text,
    sourceMessageId: turn.message.id,
    ...(routed.entities.minutesLate !== undefined
      ? { minutesLate: routed.entities.minutesLate }
      : {}),
  });
  await turn.notifyApprovers(
    copy.lateAlert(
      turn.sender.name,
      routed.entities.minutesLate,
      shift ? `the ${formatShift(shift, tz)} shift` : null,
    ),
    'urgent',
  );
  await turn.reply(copy.lateAck(await turn.approverName()));
  return 'late_recorded';
}

async function handleShiftRequest(
  turn: Turn,
  routed: RouterResult,
  type: Extract<RequestType, 'coverage' | 'time_off'>,
): Promise<string> {
  const tz = turn.tenant.timezone;
  const date = routed.entities.localDate;
  const shifts = date ? await shiftsOn(turn, date) : [];
  // Link the shift only when it's unambiguous. Asking "which shift?" comes with the agent.
  const shift = shifts.length === 1 ? shifts[0]! : null;

  const req = await createRequest(turn.asSender, {
    type,
    requesterId: turn.sender.id,
    shiftId: shift?.id ?? null,
    details: {
      text: turn.message.text,
      intent: routed.intent,
      sourceMessageId: turn.message.id,
      ...(date ? { localDate: date } : {}),
    },
    submitTo: 'pending_manager',
  });

  // A call-out is about one shift; time off is about a day (which may hold several shifts).
  const day = date ? formatLocalDate(date, tz) : 'an unspecified day';
  const when = type === 'coverage' && shift ? formatShift(shift, tz) : day;
  const name = turn.sender.name;
  const shiftNote =
    type === 'time_off' && shifts.length > 0
      ? ` (scheduled: ${shifts.map((s) => formatShift(s, tz)).join('; ')})`
      : '';

  for (const owner of await turn.approvers()) {
    await turn.ask(
      owner,
      {
        kind: 'manager_approval',
        requestId: req.id,
        question:
          type === 'coverage'
            ? copy.callOutQuestion(name, shift ? `the ${when} shift` : when)
            : copy.timeOffQuestion(name, when, shiftNote),
        summary:
          type === 'coverage' ? copy.callOutSummary(name, when) : copy.timeOffSummary(name, when),
        options: [],
        payload: { kind: 'manager_approval', requestId: req.id },
      },
      // A call-out affects a shift that may be imminent; time off is planned ahead.
      { urgency: type === 'coverage' ? 'urgent' : 'normal' },
    );
  }
  const ownerName = await turn.approverName();
  await turn.reply(
    copy.requestAck(
      ownerName,
      type === 'coverage' ? `your call-out for ${when}` : `your time-off request for ${when}`,
    ),
  );
  return type === 'coverage' ? 'call_out_requested' : 'time_off_requested';
}

async function escalateTurn(turn: Turn, routed: RouterResult, reason: string): Promise<string> {
  await escalate(turn.asSender, {
    userId: turn.sender.id,
    text: turn.message.text,
    reason,
    intent: routed.intent,
    sourceMessageId: turn.message.id,
  });
  await turn.notifyApprovers(copy.escalationToOwner(turn.sender.name, turn.message.text));
  await turn.reply(copy.escalationAck(await turn.approverName()));
  return 'escalated';
}

import { resolvePrompt, transitionRequest } from '../actions';
import { copy } from '../copy';
import type { Answer, PendingPrompt, ShiftRequest, User } from '../domain';
import { ConflictError } from '../errors';
import { formatLocalDate, formatShift } from '../time';
import { answerTicketFollowup, onReassignApproval, onTicketNote } from './ticket-handlers';
import type { Turn } from './turn';

/** Short description of a request for texts: "your Fri Nov 27, 3 PM–7 PM shift". */
export async function describeRequest(turn: Turn, req: ShiftRequest): Promise<string> {
  const tz = turn.tenant.timezone;
  if (req.shiftId) {
    const shift = await turn.store.getShift(req.shiftId);
    if (shift) return formatShift(shift, tz);
  }
  if (req.details.localDate) return formatLocalDate(req.details.localDate, tz);
  return 'the date you mentioned';
}

function whatFor(req: ShiftRequest, when: string): string {
  switch (req.type) {
    case 'time_off':
      return `your time off for ${when}`;
    case 'coverage':
      return req.details.coverUserId
        ? `coverage for your ${when} shift`
        : `your call-out for ${when}`;
    case 'swap':
      return `your swap for ${when}`;
    case 'late':
    case 'escalation':
      return 'your request';
  }
}

/**
 * Resolves a prompt with an answer and runs its follow-up. Returns an outcome label.
 * A prompt that closed or expired between reading and resolving yields a polite reply.
 */
export async function answerPrompt(
  turn: Turn,
  prompt: PendingPrompt,
  answer: Answer,
): Promise<string> {
  // A ticket follow-up stays open while the ticket is on the person's plate; closing the
  // ticket closes it. Every other prompt is answered exactly once.
  if (prompt.payload.kind === 'ticket_followup') return answerTicketFollowup(turn, prompt, answer);
  try {
    await resolvePrompt(turn.asSender, prompt.id, answer);
  } catch (err) {
    if (err instanceof ConflictError) {
      await turn.reply(copy.noLongerOpen());
      return 'prompt_no_longer_open';
    }
    throw err;
  }

  switch (prompt.payload.kind) {
    case 'coverage_offer':
      return onCoverageOffer(turn, prompt.payload.requestId, answer);
    case 'manager_approval':
      return onManagerApproval(turn, prompt.payload.requestId, answer);
    case 'disambiguation':
      // Handled by the fast path before calling answerPrompt on the chosen target.
      return 'disambiguation_resolved';
    case 'ticket_note':
      return onTicketNote(turn, prompt.payload.ticketId, answer);
    case 'ticket_reassign_approval':
      return onReassignApproval(turn, prompt.payload, answer);
  }
}

async function onCoverageOffer(turn: Turn, requestId: string, answer: Answer): Promise<string> {
  if (answer.kind !== 'yes') {
    await turn.reply(copy.coverageDeclinedThanks());
    return 'coverage_declined';
  }
  const req = await turn.store.getRequest(requestId);
  if (!req || req.state !== 'pending_peer') {
    await turn.reply(copy.coverageAlreadyHandled());
    return 'coverage_already_handled';
  }
  // The coworker accepted an offer addressed to them; the request itself belongs to someone
  // else, so the system (not the coworker) advances it.
  const updated = await transitionRequest(
    turn.asSystem('coverage offer accepted'),
    req.id,
    'pending_manager',
    {
      detailsPatch: { coverUserId: turn.sender.id },
    },
  );
  const requester = await turn.store.getUser(updated.requesterId);
  const shift = await describeRequest(turn, updated);
  for (const owner of await turn.approvers()) {
    await turn.ask(
      owner,
      {
        kind: 'manager_approval',
        requestId: updated.id,
        question: copy.coverageApprovalQuestion(
          turn.sender.name,
          requester?.name ?? 'a coworker',
          shift,
        ),
        summary: copy.coverageApprovalSummary(
          turn.sender.name,
          requester?.name ?? 'a coworker',
          shift,
        ),
        options: [],
        payload: { kind: 'manager_approval', requestId: updated.id },
      },
      { urgency: 'urgent' },
    );
  }
  await turn.reply(copy.coverageAcceptedThanks(turn.sender.name, await turn.approverName()));
  return 'coverage_accepted';
}

async function onManagerApproval(turn: Turn, requestId: string, answer: Answer): Promise<string> {
  const req = await turn.store.getRequest(requestId);
  if (!req || req.state !== 'pending_manager') {
    await turn.reply(copy.alreadyDecided());
    return 'approval_already_decided';
  }
  const decision = answer.kind === 'yes' ? 'approved' : 'rejected';
  const updated = await transitionRequest(turn.asSender, req.id, decision);
  const when = await describeRequest(turn, updated);
  const requester = await turn.store.getUser(updated.requesterId);
  const notified: User[] = [];
  if (requester) {
    const what = whatFor(updated, when);
    await turn.send(
      requester,
      decision === 'approved'
        ? copy.approvedToRequester(turn.sender.name, what)
        : copy.rejectedToRequester(turn.sender.name, what),
    );
    notified.push(requester);
  }
  if (decision === 'approved' && updated.details.coverUserId) {
    const coverer = await turn.store.getUser(updated.details.coverUserId);
    if (coverer) {
      await turn.send(coverer, copy.coverConfirmed(when));
      notified.push(coverer);
    }
  }
  await turn.reply(copy.ownerDone(notified.map((u) => u.name)));
  return `request_${decision}`;
}

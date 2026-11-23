import { closePrompt, createPrompt, resolvePrompt } from '../actions';
import { copy } from '../copy';
import type { Answer, PendingPrompt } from '../domain';
import { ConflictError } from '../errors';
import { promptAccepts } from '../fast-path';
import { answerPrompt } from './prompt-handlers';
import { PROMPT_TTL_MS, type Turn } from './turn';

/**
 * Resolves a bare reply (yes/no/number, or a ticket command like "done") against the sender's
 * open prompts. Returns an outcome label, or null to fall through to the router.
 *
 *  - 0 open prompts: nothing to answer.
 *  - 1 matching prompt: resolve it.
 *  - 2+ matching: the provider's reply-to id picks one if present, otherwise ask which one
 *    with a numbered list (a `disambiguation` prompt). Correctness never depends on reply ids.
 */
export async function runFastPath(turn: Turn, input: Answer): Promise<string | null> {
  const { store, sender, now } = turn;
  let answer = input;

  // Lazily expire prompts whose time has passed, so they're closed (and audited) before
  // anything looks at them. listOpenPrompts already excludes them by expires_at.
  for (const lapsed of await store.listLapsedPrompts(sender.id, now)) {
    await closePrompt(turn.asSystem('prompt expired'), lapsed.id, 'expired', 'ttl');
  }

  const open = await store.listOpenPrompts(sender.id, now);
  const disambiguation = open.filter((p) => p.kind === 'disambiguation').at(-1);
  const all = open.filter((p) => p.kind !== 'disambiguation' && p.kind !== 'ticket_note');

  if (disambiguation && disambiguation.payload.kind === 'disambiguation') {
    if (answer.kind === 'number') {
      return resolveDisambiguation(turn, disambiguation, answer.value, all);
    }
    // A new answer while we were waiting for a number: start over with the new answer.
    await closePrompt(turn.asSender, disambiguation.id, 'cancelled', 'superseded');
  }

  // Ticket prompts and yes/no prompts never compete for the same answer, so open tickets
  // can't make a "yes" to an approval ambiguous. With only tickets open, "ok"/"yes" = "on it".
  const ticketTargets = all.filter((p) => p.kind === 'ticket_followup');
  const otherTargets = all.filter((p) => p.kind !== 'ticket_followup');
  let targets: PendingPrompt[];
  if (answer.kind === 'ticket') {
    targets = ticketTargets;
  } else if (answer.kind === 'yes' && otherTargets.length === 0 && ticketTargets.length > 0) {
    answer = { kind: 'ticket', command: { verb: 'ack' } };
    targets = ticketTargets;
  } else {
    targets = otherTargets;
    if (targets.length === 0 && ticketTargets.length > 0) {
      await turn.reply(copy.ticketReplyHint());
      return 'fast_path_ticket_hint';
    }
  }

  if (targets.length === 0) {
    await turn.reply(copy.nothingPending());
    return 'fast_path_nothing_pending';
  }

  const replyTo = turn.message.replyToProviderMessageId;
  const threaded = replyTo
    ? targets.find((p) => p.outboundProviderMessageId === replyTo)
    : undefined;
  if (threaded) return applyOrReask(turn, threaded, answer);

  if (targets.length === 1) return applyOrReask(turn, targets[0]!, answer);

  const ticketNumber = (p: PendingPrompt) =>
    p.payload.kind === 'ticket_followup' ? p.payload.ticketNumber : 0;
  const candidates = targets
    .filter((p) => promptAccepts(p, answer))
    // Tickets are listed in number order; other prompts keep their creation order.
    .sort((a, b) => (answer.kind === 'ticket' ? ticketNumber(a) - ticketNumber(b) : 0));
  if (candidates.length === 1) return answerPrompt(turn, candidates[0]!, answer);
  if (candidates.length === 0) {
    await turn.reply(copy.unmatchedAnswer(targets.map((p) => p.summary)));
    return 'fast_path_unmatched_answer';
  }

  // Ticket prompts are listed (and picked) by ticket number; anything else by position.
  const keyOf = (p: PendingPrompt, i: number): string =>
    answer.kind === 'ticket' && p.payload.kind === 'ticket_followup'
      ? String(p.payload.ticketNumber)
      : String(i + 1);
  const prompt = await createPrompt(turn.asSystem('disambiguate reply'), {
    userId: sender.id,
    kind: 'disambiguation',
    requestId: null,
    question:
      answer.kind === 'ticket'
        ? copy.ticketDisambiguate(candidates.map((p) => p.summary))
        : copy.disambiguate(candidates.map((p) => p.summary)),
    summary: 'Which one?',
    options: candidates.map((p, i) => ({ key: keyOf(p, i), label: p.summary })),
    payload: { kind: 'disambiguation', candidatePromptIds: candidates.map((p) => p.id), answer },
    expiresAt: new Date(now.getTime() + PROMPT_TTL_MS.disambiguation),
  });
  const outbound = await turn.reply(prompt.question, 'prompt');
  await store.linkPromptOutbound(prompt.id, outbound.id);
  return 'fast_path_disambiguation';
}

async function applyOrReask(turn: Turn, prompt: PendingPrompt, answer: Answer): Promise<string> {
  if (!promptAccepts(prompt, answer)) {
    await turn.reply(
      prompt.options.length
        ? copy.replyNumber(prompt.options.length)
        : copy.replyYesNo(prompt.question),
    );
    return 'fast_path_reask';
  }
  return answerPrompt(turn, prompt, answer);
}

async function resolveDisambiguation(
  turn: Turn,
  prompt: PendingPrompt,
  choice: number,
  targets: PendingPrompt[],
): Promise<string> {
  if (prompt.payload.kind !== 'disambiguation') throw new Error('not a disambiguation prompt');
  const ids = prompt.payload.candidatePromptIds;
  // Options are keyed "1".."n" (M1) or by ticket number; the key's position picks the id.
  const index = prompt.options.findIndex((o) => o.key === String(choice));
  const chosenId = index >= 0 ? ids[index] : undefined;
  if (!chosenId) {
    await turn.reply(
      prompt.payload.answer.kind === 'ticket'
        ? copy.ticketDisambiguate(prompt.options.map((o) => o.label))
        : copy.replyNumber(ids.length),
    );
    return 'fast_path_reask';
  }
  try {
    await resolvePrompt(turn.asSender, prompt.id, { kind: 'number', value: choice });
  } catch (err) {
    if (!(err instanceof ConflictError)) throw err;
    await turn.reply(copy.noLongerOpen());
    return 'prompt_no_longer_open';
  }
  const target = targets.find((p) => p.id === chosenId);
  if (!target) {
    await turn.reply(copy.noLongerOpen());
    return 'prompt_no_longer_open';
  }
  return answerPrompt(turn, target, prompt.payload.answer);
}

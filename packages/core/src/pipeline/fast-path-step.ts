import { closePrompt, createPrompt, resolvePrompt } from '../actions';
import { copy } from '../copy';
import type { Answer, PendingPrompt } from '../domain';
import { ConflictError } from '../errors';
import { promptAccepts } from '../fast-path';
import { answerPrompt } from './prompt-handlers';
import { PROMPT_TTL_MS, type Turn } from './turn';

/**
 * Resolves a bare reply (yes/no/number) against the sender's open prompts.
 * Returns an outcome label, or null to fall through to the router.
 *
 *  - 0 open prompts: nothing to answer.
 *  - 1 matching prompt: resolve it.
 *  - 2+ matching: the provider's reply-to id picks one if present, otherwise ask which one
 *    with a numbered list (a `disambiguation` prompt). Correctness never depends on reply ids.
 */
export async function runFastPath(turn: Turn, answer: Answer): Promise<string | null> {
  const { store, sender, now } = turn;

  // Lazily expire prompts whose time has passed, so they're closed (and audited) before
  // anything looks at them. listOpenPrompts already excludes them by expires_at.
  for (const lapsed of await store.listLapsedPrompts(sender.id, now)) {
    await closePrompt(turn.asSystem('prompt expired'), lapsed.id, 'expired', 'ttl');
  }

  const open = await store.listOpenPrompts(sender.id, now);
  const disambiguation = open.filter((p) => p.kind === 'disambiguation').at(-1);
  const targets = open.filter((p) => p.kind !== 'disambiguation');

  if (disambiguation && disambiguation.payload.kind === 'disambiguation') {
    if (answer.kind === 'number') {
      return resolveDisambiguation(turn, disambiguation, answer.value, targets);
    }
    // A new yes/no while we were waiting for a number: start over with the new answer.
    await closePrompt(turn.asSender, disambiguation.id, 'cancelled', 'superseded');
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

  const candidates = targets.filter((p) => promptAccepts(p, answer));
  if (candidates.length === 1) return answerPrompt(turn, candidates[0]!, answer);
  if (candidates.length === 0) {
    await turn.reply(copy.unmatchedAnswer(targets.map((p) => p.summary)));
    return 'fast_path_unmatched_answer';
  }

  const prompt = await createPrompt(turn.asSystem('disambiguate reply'), {
    userId: sender.id,
    kind: 'disambiguation',
    requestId: null,
    question: copy.disambiguate(candidates.map((p) => p.summary)),
    summary: 'Which one?',
    options: candidates.map((p, i) => ({ key: String(i + 1), label: p.summary })),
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
  const chosenId = ids[choice - 1];
  if (!chosenId) {
    await turn.reply(copy.replyNumber(ids.length));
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

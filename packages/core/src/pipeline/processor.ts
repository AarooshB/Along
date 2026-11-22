import type { AdapterRegistry } from '@along/channels';
import { setConsent } from '../actions';
import { copy } from '../copy';
import type { Answer, StoredInboundMessage, Tenant, User } from '../domain';
import { parseConsentKeyword, parseFastReply } from '../fast-path';
import { parseTicketCommand } from '../tickets/commands';
import type { DuplicateDetector } from '../tickets/duplicates';
import type { TicketExtractor } from '../tickets/extractor';
import { latestWakeups, type TicketScheduler, type TicketWakeup } from '../tickets/scheduler';
import { enqueueOutbound, outboundKey } from '../outbound';
import type { Clock, Database, Logger, TenantStore } from '../ports';
import { routerResultSchema, type IntentRouter } from '../router';
import { runFastPath } from './fast-path-step';
import { handleIntent } from './intent-handlers';
import { answerPrompt } from './prompt-handlers';
import { handleTicketReference, maybeAnswerTicketNote } from './ticket-handlers';
import { Turn } from './turn';

export interface PipelineDeps {
  db: Database;
  adapters: AdapterRegistry;
  router: IntentRouter;
  clock: Clock;
  logger: Logger;
  routerConfidenceThreshold: number;
  ticketExtractor: TicketExtractor;
  duplicateDetector: DuplicateDetector;
  /** Receives ticket wakeups after each transaction commits (Inngest in the server). */
  ticketScheduler: TicketScheduler;
}

export interface InboundJob {
  tenantId: string;
  messageId: string;
}

const DAY = 24 * 3600_000;
const HOUR = 3600_000;

/**
 * Processes one stored inbound message, exactly once.
 *
 * The claim (processed_at) and every effect (state changes, audit rows, queued replies) share
 * one transaction: either all of it commits, or none of it does and the message can be
 * retried. A second call for the same message finds it already claimed and does nothing.
 *
 * Milestone 2 note: when the router becomes an LLM call, route before opening this
 * transaction so we don't hold a connection during model latency.
 */
export async function processInbound(
  deps: PipelineDeps,
  job: InboundJob,
): Promise<{ outcome: string } | null> {
  const result = await deps.db.withTenant(job.tenantId, async (store) => {
    const now = deps.clock.now();
    const message = await store.claimInboundMessage(job.messageId, now);
    if (!message) return null;

    const tenant = await store.getTenant();
    const sender = await store.findUserByPhone(message.from);
    const wakeups: TicketWakeup[] = [];
    const outcome = sender
      ? await processKnownSender(deps, store, tenant, message, sender, now, wakeups)
      : await processUnknownSender(store, tenant, message, now);

    await store.annotateInboundMessage(message.id, { outcome });
    deps.logger.info('inbound processed', { messageId: message.id, outcome });
    return { outcome, wakeups };
  });
  if (!result) return null;
  // After commit: a lost wakeup is recovered by the sweep, so failure here is only logged.
  if (result.wakeups.length) {
    await deps.ticketScheduler.schedule(latestWakeups(result.wakeups)).catch((err: unknown) => {
      deps.logger.warn('ticket wakeup scheduling failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    });
  }
  return { outcome: result.outcome };
}

async function processUnknownSender(
  store: TenantStore,
  tenant: Tenant,
  message: StoredInboundMessage,
  now: Date,
): Promise<string> {
  await store.writeAudit(
    {
      actor: { type: 'system', reason: 'inbound from unknown number' },
      action: 'inbound.unknown_sender',
      entityType: 'message',
      entityId: message.id,
      before: null,
      after: { from: message.from },
    },
    now,
  );
  // One reply per unknown number per day, so a stranger can't use us to spam.
  const recent = await store.countRecentOutbound(
    message.from,
    'unknown_sender',
    new Date(now.getTime() - DAY),
  );
  if (recent > 0) return 'unknown_sender_rate_limited';
  await enqueueOutbound(
    store,
    tenant,
    {
      to: { address: message.from },
      body: copy.unknownSender(tenant.name),
      purpose: 'unknown_sender',
      isDirectReply: true,
      idempotencyKey: outboundKey(message.id, 'unknown_sender'),
      channelLineId: message.channelLineId,
      sourceMessageId: message.id,
    },
    now,
  );
  return 'unknown_sender';
}

async function processKnownSender(
  deps: PipelineDeps,
  store: TenantStore,
  tenant: Tenant,
  message: StoredInboundMessage,
  sender: User,
  now: Date,
  wakeups: TicketWakeup[],
): Promise<string> {
  const line = await store.getChannelLine(message.channelLineId);
  if (!line) throw new Error('Inbound message references a missing channel line');
  const conversationId = await store.ensureConversation(sender.id, line.id, now);
  await store.annotateInboundMessage(message.id, { userId: sender.id, conversationId });

  const turn = new Turn(store, tenant, line, message, sender, now);
  try {
    return await routeKnownSender(deps, turn);
  } finally {
    wakeups.push(...turn.wakeups);
  }
}

async function routeKnownSender(deps: PipelineDeps, turn: Turn): Promise<string> {
  const { store, tenant, message, sender, now } = turn;
  const owner = await turn.approverName();

  // 1. Consent keywords come before everything else, on every message.
  const keyword = parseConsentKeyword(message.text);
  if (keyword === 'stop') {
    if (sender.consentStatus === 'opted_out') return 'consent_stop_repeat';
    const updated = await setConsent(turn.asSender, sender.id, 'opted_out');
    await turn.send(updated, copy.stopConfirmed(tenant.name), { purpose: 'stop_confirmation' });
    return 'consent_stop';
  }
  if (keyword === 'start') {
    const updated = await setConsent(turn.asSender, sender.id, 'opted_in');
    await turn.send(updated, copy.startConfirmed(tenant.name), { purpose: 'opt_in_confirmation' });
    return 'consent_start';
  }
  if (keyword === 'help') {
    await turn.reply(copy.help(tenant.name, owner), 'help');
    return 'consent_help';
  }

  // 2. Without opt-in, the only thing anyone gets is the opt-in prompt.
  if (sender.consentStatus === 'opted_out') return 'dropped_opted_out';
  if (sender.consentStatus === 'pending') {
    if (parseFastReply(message.text)?.kind === 'yes') {
      const updated = await setConsent(turn.asSender, sender.id, 'opted_in');
      await turn.send(updated, copy.optInConfirmed(tenant.name), {
        purpose: 'opt_in_confirmation',
      });
      return 'consent_opt_in';
    }
    const recent = await store.countRecentOutbound(
      sender.phone,
      'opt_in_prompt',
      new Date(now.getTime() - HOUR),
    );
    if (recent > 0) return 'opt_in_prompt_rate_limited';
    await turn.reply(copy.optInPrompt(sender.name, tenant.name, owner), 'opt_in_prompt');
    return 'opt_in_prompt_sent';
  }

  // 3. A ticket named by number ("#14 done") works anytime, with or without a prompt.
  const ticketCommand = parseTicketCommand(message.text);
  if (ticketCommand && ticketCommand.ref !== null) {
    return handleTicketReference(turn, ticketCommand.ref, ticketCommand.command);
  }

  // 4. Fast path: bare yes/no/number answers and ticket replies ("done", "snooze 2h") to
  // pending prompts. No model.
  const answer: Answer | null =
    parseFastReply(message.text) ??
    parseLongTicketNumber(message.text) ??
    (ticketCommand ? { kind: 'ticket', command: ticketCommand.command } : null);
  if (answer) {
    const outcome = await runFastPath(turn, answer);
    if (outcome) return outcome;
  }

  // 5. Router (rule-based stub until Milestone 2). Output is validated as untrusted.
  const routed = routerResultSchema.parse(
    await deps.router.route({
      text: message.text,
      senderRole: sender.role,
      timezone: tenant.timezone,
      now,
    }),
  );
  // Free text right after "want to add a note?" is the note, unless it's clearly something else.
  if (routed.intent === 'unknown' || routed.intent === 'question') {
    const noted = await maybeAnswerTicketNote(turn, (p) =>
      answerPrompt(turn, p, { kind: 'text', text: message.text.trim() }),
    );
    if (noted) return noted;
  }
  return handleIntent(turn, routed, deps.routerConfidenceThreshold, deps);
}

/** "#123": a ticket number too long for parseFastReply's option numbers. */
function parseLongTicketNumber(text: string): Answer | null {
  const m = /^\s*#(\d{3,5})\s*$/.exec(text);
  return m ? { kind: 'number', value: Number(m[1]) } : null;
}

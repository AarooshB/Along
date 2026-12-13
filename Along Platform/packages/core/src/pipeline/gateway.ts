import {
  inboundMessageSchema,
  rawWebhookSchema,
  type AdapterRegistry,
  type RawWebhook,
} from '@along/channels';
import type { Database, Logger } from '../ports';
import type { InboundJob } from './processor';

export interface GatewayDeps {
  db: Database;
  adapters: AdapterRegistry;
  logger: Logger;
}

export interface GatewayResult {
  status: 200 | 400 | 401 | 404;
  /** Newly stored messages, to be processed. Duplicates are not included. */
  jobs: InboundJob[];
}

/**
 * Verifies, normalizes and stores inbound messages. Does no processing, so the webhook can
 * be acknowledged fast. A duplicate provider message id is dropped silently (and still
 * acknowledged, so the provider stops retrying).
 */
export async function receiveWebhook(
  deps: GatewayDeps,
  provider: string,
  webhook: RawWebhook,
): Promise<GatewayResult> {
  const adapter = deps.adapters.get(provider);
  if (!adapter) return { status: 404, jobs: [] };

  const raw = rawWebhookSchema.safeParse(webhook);
  if (!raw.success) return { status: 400, jobs: [] };
  if (!adapter.verifySignature(raw.data)) {
    deps.logger.warn('webhook signature rejected', { provider });
    return { status: 401, jobs: [] };
  }

  const jobs: InboundJob[] = [];
  for (const candidate of adapter.parseInbound(raw.data)) {
    const parsed = inboundMessageSchema.safeParse(candidate);
    if (!parsed.success) {
      deps.logger.warn('adapter produced an invalid message', { provider });
      continue;
    }
    const msg = parsed.data;
    const line = await deps.db.resolveChannelLine(msg.provider, msg.to);
    if (!line) {
      deps.logger.warn('message to unknown line', { provider, to: msg.to });
      continue;
    }
    const stored = await deps.db.withTenant(line.tenantId, (s) =>
      s.insertInboundMessage({
        channelLineId: line.channelLineId,
        provider: msg.provider,
        providerMessageId: msg.providerMessageId,
        from: msg.from,
        to: msg.to,
        text: msg.text,
        media: msg.media,
        replyToProviderMessageId: msg.replyToProviderMessageId ?? null,
        occurredAt: msg.receivedAt,
        raw: raw.data.body,
      }),
    );
    if (!stored) {
      deps.logger.info('duplicate webhook ignored', { provider, id: msg.providerMessageId });
      continue;
    }
    jobs.push({ tenantId: line.tenantId, messageId: stored.id });
  }
  return { status: 200, jobs };
}

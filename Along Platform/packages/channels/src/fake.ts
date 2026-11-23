import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { normalizePhone } from './phone';
import type {
  ChannelAdapter,
  InboundMessage,
  OutboundMessage,
  RawWebhook,
  SendResult,
} from './types';

export const FAKE_PROVIDER = 'fake';
const SIGNATURE_HEADER = 'x-fake-signature';

/** Wire format of a fake webhook body. Deliberately provider-like (snake_case, string dates). */
const fakeWebhookBodySchema = z.object({
  type: z.literal('message'),
  message_id: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  text: z.string(),
  media: z.array(z.object({ url: z.string(), content_type: z.string().optional() })).default([]),
  reply_to: z.string().min(1).optional(),
  sent_at: z.iso.datetime(),
});

export interface FakeInboundInput {
  from: string;
  to: string;
  text: string;
  messageId?: string;
  replyTo?: string;
  sentAt?: Date;
  media?: { url: string; contentType?: string }[];
}

export interface SentRecord {
  message: OutboundMessage;
  providerMessageId: string;
  at: Date;
}

/**
 * In-memory adapter for tests and the simulator.
 * - Signs webhooks with HMAC-SHA256 so the gateway's verification path is exercised.
 * - Records every send, and dedupes sends by idempotency key the way a provider with
 *   idempotency support would.
 * - Can be told to fail upcoming sends, to exercise retry paths.
 */
export class FakeAdapter implements ChannelAdapter {
  readonly provider = FAKE_PROVIDER;
  readonly sent: SentRecord[] = [];
  /** Number of send() calls that reached the "network", including deduped ones. */
  sendAttempts = 0;
  private readonly byKey = new Map<string, SentRecord>();
  private failures: { error: string; retryable: boolean }[] = [];
  private counter = 0;

  constructor(
    private readonly secret: string,
    private readonly now: () => Date = () => new Date(),
    /** Called for each message actually delivered (not for deduped retries). */
    private readonly onSend?: (record: SentRecord) => void,
  ) {}

  sign(body: string): string {
    return createHmac('sha256', this.secret).update(body).digest('hex');
  }

  verifySignature(webhook: RawWebhook): boolean {
    const given = webhook.headers[SIGNATURE_HEADER];
    if (!given) return false;
    const expected = Buffer.from(this.sign(webhook.body), 'hex');
    const actual = Buffer.from(given, 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  }

  parseInbound(webhook: RawWebhook): InboundMessage[] {
    let json: unknown;
    try {
      json = JSON.parse(webhook.body);
    } catch {
      return [];
    }
    const parsed = fakeWebhookBodySchema.safeParse(json);
    if (!parsed.success) return [];
    const b = parsed.data;
    const from = normalizePhone(b.from);
    const to = normalizePhone(b.to);
    if (!from || !to) return [];
    return [
      {
        provider: this.provider,
        providerMessageId: b.message_id,
        from,
        to,
        text: b.text,
        media: b.media.map((m) =>
          m.content_type ? { url: m.url, contentType: m.content_type } : { url: m.url },
        ),
        ...(b.reply_to ? { replyToProviderMessageId: b.reply_to } : {}),
        receivedAt: new Date(b.sent_at),
      },
    ];
  }

  send(message: OutboundMessage): Promise<SendResult> {
    return Promise.resolve(this.sendSync(message));
  }

  private sendSync(message: OutboundMessage): SendResult {
    this.sendAttempts += 1;
    const failure = this.failures.shift();
    if (failure) return { ok: false, ...failure };
    const existing = this.byKey.get(message.idempotencyKey);
    if (existing) return { ok: true, providerMessageId: existing.providerMessageId };
    this.counter += 1;
    const record: SentRecord = {
      message,
      providerMessageId: `fake-out-${this.counter}-${randomUUID().slice(0, 8)}`,
      at: this.now(),
    };
    this.sent.push(record);
    this.byKey.set(message.idempotencyKey, record);
    this.onSend?.(record);
    return { ok: true, providerMessageId: record.providerMessageId };
  }

  // ---- test / simulator helpers ----

  /** Builds a signed webhook as the provider would deliver it. */
  webhook(input: FakeInboundInput): RawWebhook {
    const body = JSON.stringify({
      type: 'message',
      message_id: input.messageId ?? `fake-in-${randomUUID()}`,
      from: input.from,
      to: input.to,
      text: input.text,
      media: (input.media ?? []).map((m) => ({ url: m.url, content_type: m.contentType })),
      ...(input.replyTo ? { reply_to: input.replyTo } : {}),
      sent_at: (input.sentAt ?? this.now()).toISOString(),
    });
    return { headers: { [SIGNATURE_HEADER]: this.sign(body) }, body };
  }

  /** Orders webhooks the way a misbehaving provider might: duplicated and/or reversed. */
  static deliveryOrder(
    webhooks: RawWebhook[],
    opts: { duplicate?: boolean; reverse?: boolean } = {},
  ): RawWebhook[] {
    let out = opts.reverse ? [...webhooks].reverse() : [...webhooks];
    if (opts.duplicate) out = out.flatMap((w) => [w, w]);
    return out;
  }

  /** The next `count` sends fail with the given error. */
  failNextSends(count: number, error = 'simulated failure', retryable = true): void {
    for (let i = 0; i < count; i++) this.failures.push({ error, retryable });
  }

  /** Messages delivered to one address, oldest first. */
  inbox(address: string): SentRecord[] {
    return this.sent.filter((r) => r.message.to === address);
  }

  /** Clears recorded sends (keeps idempotency memory, like a real provider would). */
  clearSent(): void {
    this.sent.length = 0;
  }

  /** Forgets everything, as if newly constructed. For test isolation. */
  reset(): void {
    this.sent.length = 0;
    this.byKey.clear();
    this.failures = [];
    this.sendAttempts = 0;
  }
}

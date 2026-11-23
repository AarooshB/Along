import { z } from 'zod';

/**
 * Provider identifiers. Free-form so new providers (photon, twilio, whatsapp…) can be
 * added without touching core; core only ever compares them for equality.
 */
export const providerIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9_-]{1,31}$/, 'provider id must be a lowercase slug');
export type ProviderId = z.infer<typeof providerIdSchema>;

/** A raw HTTP webhook, as received. Adapters verify and parse it. */
export const rawWebhookSchema = z.object({
  headers: z.record(z.string(), z.string()),
  body: z.string(),
  url: z.string().optional(),
});
export type RawWebhook = z.infer<typeof rawWebhookSchema>;

export const mediaSchema = z.object({
  url: z.string(),
  contentType: z.string().optional(),
});
export type Media = z.infer<typeof mediaSchema>;

/**
 * Channel-neutral inbound message. Addresses are E.164 phone numbers for SMS/iMessage and
 * provider handles otherwise; adapters are responsible for normalizing them.
 */
export const inboundMessageSchema = z.object({
  provider: providerIdSchema,
  providerMessageId: z.string().min(1),
  from: z.string().min(1),
  to: z.string().min(1),
  text: z.string(),
  media: z.array(mediaSchema),
  replyToProviderMessageId: z.string().min(1).optional(),
  receivedAt: z.date(),
});
export type InboundMessage = z.infer<typeof inboundMessageSchema>;

export const outboundMessageSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  text: z.string().min(1),
  media: z.array(mediaSchema).optional(),
  /** Stable per logical message. Adapters that support it pass it to the provider. */
  idempotencyKey: z.string().min(1),
  replyToProviderMessageId: z.string().min(1).optional(),
});
export type OutboundMessage = z.infer<typeof outboundMessageSchema>;

export type SendResult =
  { ok: true; providerMessageId: string } | { ok: false; error: string; retryable: boolean };

export interface ChannelAdapter {
  readonly provider: ProviderId;
  /** True if the webhook genuinely came from the provider. Must not throw. */
  verifySignature(webhook: RawWebhook): boolean;
  /**
   * Parses a verified webhook into zero or more normalized messages. Non-message events
   * (delivery receipts, typing indicators) yield an empty array.
   */
  parseInbound(webhook: RawWebhook): InboundMessage[];
  send(message: OutboundMessage): Promise<SendResult>;
}

/** Lookup of adapters by provider id. */
export class AdapterRegistry {
  private readonly adapters = new Map<ProviderId, ChannelAdapter>();

  constructor(adapters: ChannelAdapter[] = []) {
    for (const a of adapters) this.register(a);
  }

  register(adapter: ChannelAdapter): void {
    if (this.adapters.has(adapter.provider)) {
      throw new Error(`Adapter already registered for provider "${adapter.provider}"`);
    }
    this.adapters.set(adapter.provider, adapter);
  }

  get(provider: string): ChannelAdapter | undefined {
    return this.adapters.get(provider);
  }
}

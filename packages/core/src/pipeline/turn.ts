import type { ActionContext } from '../actions';
import { createPrompt } from '../actions';
import type {
  ChannelLine,
  OutboundPurpose,
  PendingPrompt,
  StoredInboundMessage,
  Tenant,
  Urgency,
  User,
} from '../domain';
import { enqueueOutbound, outboundKey } from '../outbound';
import type { Actor } from '../permissions';
import type { NewPrompt, TenantStore } from '../ports';

export const PROMPT_TTL_MS = {
  coverage_offer: 24 * 3600_000,
  manager_approval: 48 * 3600_000,
  disambiguation: 30 * 60_000,
} as const;

/**
 * Everything a handler needs while processing one inbound message, inside one tenant
 * transaction. Outbound helpers derive idempotency keys from the inbound message id, so
 * re-running the same turn can never produce a second copy of any text.
 */
export class Turn {
  private slots = new Map<string, number>();
  private ownersCache: User[] | null = null;

  constructor(
    readonly store: TenantStore,
    readonly tenant: Tenant,
    readonly line: ChannelLine,
    readonly message: StoredInboundMessage,
    readonly sender: User,
    readonly now: Date,
  ) {}

  /** Action context with the sender as actor. */
  get asSender(): ActionContext {
    return { store: this.store, actor: { kind: 'user', user: this.sender }, now: this.now };
  }

  /** Action context for deterministic system follow-ups triggered by this message. */
  asSystem(reason: string): ActionContext {
    const actor: Actor = { kind: 'system', reason: `${reason} (msg ${this.message.id})` };
    return { store: this.store, actor, now: this.now };
  }

  private key(purpose: string, recipientId: string): string {
    const base = outboundKey(this.message.id, purpose, recipientId);
    const n = (this.slots.get(base) ?? 0) + 1;
    this.slots.set(base, n);
    return `${base}:${n}`;
  }

  async send(to: User, body: string, opts: { purpose?: OutboundPurpose; urgency?: Urgency } = {}) {
    const purpose = opts.purpose ?? (to.id === this.sender.id ? 'reply' : 'request_update');
    return enqueueOutbound(
      this.store,
      this.tenant,
      {
        to,
        body,
        purpose,
        urgency: opts.urgency ?? 'normal',
        isDirectReply: to.id === this.sender.id,
        idempotencyKey: this.key(purpose, to.id),
        channelLineId: this.line.id,
        sourceMessageId: this.message.id,
      },
      this.now,
    );
  }

  reply(body: string, purpose: OutboundPurpose = 'reply') {
    return this.send(this.sender, body, { purpose });
  }

  async owners(): Promise<User[]> {
    this.ownersCache ??= await this.store.listUsers(['owner']);
    return this.ownersCache;
  }

  async ownerName(): Promise<string> {
    const [first] = await this.owners();
    return first?.name ?? 'the owner';
  }

  async notifyOwners(body: string, urgency: Urgency = 'normal'): Promise<void> {
    for (const owner of await this.owners()) {
      if (owner.id === this.sender.id) continue;
      await this.send(owner, body, { purpose: 'owner_alert', urgency });
    }
  }

  /** Creates a pending prompt, queues the question, and links the two. */
  async ask(
    to: User,
    prompt: Omit<NewPrompt, 'userId' | 'expiresAt'>,
    opts: { urgency?: Urgency; ctx?: ActionContext } = {},
  ): Promise<PendingPrompt> {
    const ctx = opts.ctx ?? this.asSystem(`ask ${prompt.kind}`);
    const created = await createPrompt(ctx, {
      ...prompt,
      userId: to.id,
      expiresAt: new Date(this.now.getTime() + PROMPT_TTL_MS[prompt.kind]),
    });
    const outbound = await this.send(to, prompt.question, {
      purpose: 'prompt',
      urgency: opts.urgency ?? 'normal',
    });
    await this.store.linkPromptOutbound(created.id, outbound.id);
    return created;
  }
}

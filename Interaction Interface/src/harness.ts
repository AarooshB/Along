import { setTimeout as wait } from "node:timers/promises";
import { MAX_ATTACHMENT_BYTES, type InboundFile, type NormalizedMessage, type OutboundFile } from "./messaging.ts";

/** A workspace file the harness created or was asked for, sent after the reply. */
export interface HarnessAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
}

/** A message the assistant relays to another person, delivered into their own thread. */
export interface HarnessOutbound {
  readonly toPhone: string;
  readonly text: string;
}

/** A reply that comes with files and/or messages to relay. Plain string replies have none. */
export interface HarnessReply {
  readonly text: string;
  readonly attachments: readonly HarnessAttachment[];
  readonly outbound: readonly HarnessOutbound[];
}

/** Relays one inbound text to the Agent Harness and returns the reply, or null to stay silent. */
export interface HarnessRelay {
  relay(message: NormalizedMessage, signal: AbortSignal, isCurrent?: () => boolean): Promise<string | HarnessReply | null>;
  canUploadTelegram?(message: NormalizedMessage, signal: AbortSignal): Promise<boolean>;
  uploadTelegram?(message: NormalizedMessage, file: InboundFile, signal: AbortSignal, isCurrent?: () => boolean): Promise<string | null>;
  /** Fetches an attachment's bytes from the harness, scoped to the sender who was sent them. */
  download?(attachment: HarnessAttachment, signal: AbortSignal, sender?: string): Promise<OutboundFile>;
}

/** A scheduled message or an instant relay. The id identifies a row, deliveryId survives reclaims. */
export interface OutboxMessage {
  readonly id: number;
  readonly attempt?: number;
  readonly deliveryId?: string;
  readonly text: string;
  readonly toPhone?: string;
  readonly toTelegramUserId?: string;
  readonly toConversation?: string;
  readonly scheduledAt?: string;
  readonly recurring?: true;
}

export type OutboxChannel = "imessage" | "whatsapp" | "telegram";
export type OutboxResult = "accepted" | "failed" | "uncertain" | "retry" | "paused";

export interface HarnessOutbox {
  claimOutbox(signal: AbortSignal, channel: OutboxChannel): Promise<OutboxMessage[]>;
  reportOutbox(id: number, status: OutboxResult, signal: AbortSignal, attempt?: number, deliveryId?: string, channel?: OutboxChannel): Promise<void>;
}

const MAX_ATTACHMENTS = 5;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseAttachments(value: unknown): HarnessAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const { id, name, mimeType } = (item ?? {}) as Record<string, unknown>;
    return typeof id === "string" && UUID.test(id) && typeof name === "string" && name.trim() &&
      typeof mimeType === "string" && mimeType.includes("/")
      ? [{ id, name: name.trim(), mimeType }]
      : [];
  }).slice(0, MAX_ATTACHMENTS);
}

const E164 = /^\+[1-9]\d{6,14}$/;
/** One message to the whole team is one per person. */
const MAX_OUTBOUND = 100;

function parseOutbound(value: unknown): HarnessOutbound[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const { toPhone, text } = (item ?? {}) as Record<string, unknown>;
    return typeof toPhone === "string" && E164.test(toPhone) && typeof text === "string" && text.trim()
      ? [{ toPhone, text: text.trim() }]
      : [];
  }).slice(0, MAX_OUTBOUND);
}

// The harness may run the local model several times (tools, then the reply) for one text.
const HARNESS_TIMEOUT_MS = 150_000;
const RETRY_DELAY_MS = 250;
const MAX_BUSY_DELAY_MS = 2_000;
const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504]);

type RelayMode = "harness" | "agenttest1";

class RetryableRelayError extends Error {}

async function pendingOrConflict(response: Response): Promise<null> {
  const conflict = await response.json().catch(() => null) as { code?: unknown } | null;
  const seconds = Number(response.headers.get("retry-after"));
  if (conflict?.code === "busy" || (!conflict && seconds > 0)) {
    const delay = Number.isFinite(seconds) ? Math.min(MAX_BUSY_DELAY_MS, seconds * 1000) : 0;
    throw new TurnPendingError("The conversation is busy.", delay);
  }
  return null;
}

/** The owner may still be processing a turn. Keep its receipt eligible for redelivery. */
export class TurnPendingError extends Error {
  readonly retryAfterMs: number;
  constructor(message = "The conversation is busy.", retryAfterMs = 0) {
    super(message);
    this.retryAfterMs = retryAfterMs;
  }
}
export { TurnPendingError as ManagerTurnPendingError };

export class HttpHarnessRelay implements HarnessRelay, HarnessOutbox {
  private readonly endpoint: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly businessToken: string | undefined;
  private readonly request: typeof fetch;
  private readonly timeoutMs: number;
  private readonly mode: RelayMode;

  constructor(
    baseUrl: string,
    apiKey?: string,
    request: typeof fetch = fetch,
    timeoutMs = HARNESS_TIMEOUT_MS,
    mode: RelayMode = "harness",
    businessToken?: string,
  ) {
    if (mode === "agenttest1" && !apiKey) throw new Error("The manager relay requires an API key.");
    const path = mode === "agenttest1" ? "/api/manager/messages" : "/api/channels/imessage/inbound";
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.endpoint = `${this.baseUrl}${path}`;
    this.apiKey = apiKey;
    this.businessToken = businessToken;
    this.request = request;
    this.timeoutMs = timeoutMs;
    this.mode = mode;
  }

  /** The channel key (Authorization) and, when business is enabled, the playground token header. */
  private authHeaders(): Record<string, string> {
    return {
      ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      ...(this.businessToken ? { "x-along-business-token": this.businessToken } : {}),
    };
  }

  async download(attachment: HarnessAttachment, signal: AbortSignal, sender?: string): Promise<OutboundFile> {
    if (!UUID.test(attachment.id)) throw new Error("Unexpected attachment id.");
    const url = this.mode === "agenttest1"
      ? `${this.baseUrl}/api/manager/artifacts/${attachment.id}`
      : `${this.baseUrl}/api/channels/imessage/artifacts/${attachment.id}?sender=${encodeURIComponent(sender ?? "")}`;
    const response = await this.request(url, {
      headers: this.authHeaders(),
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The harness did not return the file (HTTP ${response.status}).`);
    }
    // Bound both advertised and streamed bytes. A large chunked download should not fill the process.
    if (!response.body || Number(response.headers.get("content-length")) > MAX_ATTACHMENT_BYTES) {
      await response.body?.cancel();
      throw new Error("The file is empty or too large to send.");
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > MAX_ATTACHMENT_BYTES) throw new Error("The file is too large to send.");
      chunks.push(chunk);
    }
    if (!size) throw new Error("The file is empty.");
    return { name: attachment.name, mimeType: attachment.mimeType, bytes: Buffer.concat(chunks, size) };
  }

  async telegramTeam(command: object, signal: AbortSignal): Promise<{ reply: string; contacts: [string, string][] }> {
    const response = await this.request(this.baseUrl + "/api/channels/imessage/team", {
      method: "POST", headers: { "content-type": "application/json", ...this.authHeaders() },
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]), body: JSON.stringify(command),
    });
    if (!response.ok) throw new Error("Team connection unavailable");
    return await response.json() as { reply: string; contacts: [string, string][] };
  }

  async claimOutbox(signal: AbortSignal, channel: OutboxChannel = "whatsapp"): Promise<OutboxMessage[]> {
    const { messages } = await this.outboxCall("claim", { channel }, signal) as { messages?: unknown };
    return (Array.isArray(messages) ? messages : []).flatMap((item) => {
      const { id, text, toPhone, toTelegramUserId, toConversation, attempt, deliveryId, scheduledAt, recurring, channel: targetChannel } = (item ?? {}) as Record<string, unknown>;
      if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || typeof text !== "string" || !text.trim()) return [];
      // Older servers only had a WhatsApp outbox. Never send those unscoped claims over iMessage.
      if ((targetChannel ?? "whatsapp") !== channel) return [];
      if (attempt !== undefined && (typeof attempt !== "number" || !Number.isSafeInteger(attempt) || attempt < 1)) return [];
      if (deliveryId !== undefined && (typeof deliveryId !== "string" || !UUID.test(deliveryId))) return [];
      if ((deliveryId && !attempt) || (!deliveryId && channel !== "whatsapp")) return [];
      if ((scheduledAt !== undefined || recurring !== undefined) &&
          (channel !== "telegram" || typeof scheduledAt !== "string" || !Number.isFinite(Date.parse(scheduledAt)) ||
            (recurring !== undefined && recurring !== true))) return [];
      // Preserve an invalid or ambiguous destination as undeliverable. Never fall back to a
      // different recipient when the server supplied two addresses on one message.
      const one = [toPhone, toTelegramUserId, toConversation].filter((v) => v !== undefined).length === 1;
      return [{
        id, text, ...(attempt !== undefined ? { attempt } : {}), ...(deliveryId !== undefined ? { deliveryId } : {}),
        ...(one && channel !== "telegram" && typeof toPhone === "string" && E164.test(toPhone) ? { toPhone } : {}),
        ...(one && channel === "telegram" && typeof toTelegramUserId === "string" && /^[1-9]\d{0,15}$/.test(toTelegramUserId) ? { toTelegramUserId } : {}),
        ...(one && typeof toConversation === "string" ? { toConversation } : {}),
        ...(typeof scheduledAt === "string" ? { scheduledAt } : {}), ...(recurring === true ? { recurring } : {}),
      }];
    });
  }

  async reportOutbox(id: number, status: OutboxResult, signal: AbortSignal, attempt?: number, deliveryId?: string, channel?: OutboxChannel): Promise<void> {
    await this.outboxCall(`${id}/result`, { status, attempt, deliveryId }, signal, channel);
  }

  private async outboxCall(path: string, body: object, signal: AbortSignal, channel?: OutboxChannel): Promise<object> {
    const response = await this.request(`${this.baseUrl}/api/channels/imessage/outbox/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...this.authHeaders(), ...(channel ? { "x-along-channel": channel } : {}) },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The harness outbox is unavailable (HTTP ${response.status}).`);
    }
    return (await response.json() ?? {}) as object;
  }

  async relay(message: NormalizedMessage, signal: AbortSignal, isCurrent?: () => boolean): Promise<string | HarnessReply | null> {
    const ready = this.mode === "harness" && this.apiKey && message.provider === "telegram" && message.telegramReady;
    const body = JSON.stringify({
      conversationId: message.conversationId,
      messageId: message.messageId,
      sender: message.senderId,
      text: message.text,
      sentAt: message.timestamp,
      ...(this.mode === "harness" ? { chatType: message.chatType ?? "dm" } : {}),
      ...(message.provider === "whatsapp" || message.provider === "telegram" ? { channel: message.provider } : {}),
      ...(ready ? { telegramReady: ready.slice(0, 1000) } : {}),
    });
    return this.withRetry(deadline => this.relayOnce(body, deadline), signal, isCurrent);
  }

  private telegramUploadHeaders(message: NormalizedMessage) {
    const user = /^tg:([1-9]\d{0,15})$/.exec(message.senderId)?.[1];
    if (this.mode !== "harness" || !this.apiKey || message.provider !== "telegram" || message.chatType !== "dm" || !user) return;
    return {
      ...this.authHeaders(), "x-telegram-user-id": user,
      "x-telegram-message-id": encodeURIComponent(message.messageId),
      "x-telegram-conversation-id": encodeURIComponent(message.conversationId),
    };
  }

  async canUploadTelegram(message: NormalizedMessage, signal: AbortSignal): Promise<boolean> {
    const headers = this.telegramUploadHeaders(message);
    if (!headers) return false;
    const response = await this.request(this.baseUrl + "/api/channels/imessage/artifacts", {
      method: "HEAD", redirect: "error", headers, signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status >= 500) throw new Error("Upload access check unavailable.");
    return response.status === 204;
  }

  async uploadTelegram(message: NormalizedMessage, file: InboundFile, signal: AbortSignal, isCurrent?: () => boolean): Promise<string | null> {
    const identity = this.telegramUploadHeaders(message);
    if (!identity || !file.bytes.length || file.bytes.length > MAX_ATTACHMENT_BYTES || (file.caption?.length ?? 0) > 400) return null;
    const headers = {
      ...identity, "content-type": "application/octet-stream", "x-artifact-name": encodeURIComponent(file.name),
      ...(file.caption ? { "x-artifact-caption": encodeURIComponent(file.caption) } : {}),
    };
    const body = new Uint8Array(file.bytes);
    return this.withRetry(async deadline => {
      const response = await this.request(this.baseUrl + "/api/channels/imessage/artifacts", {
        method: "POST", redirect: "error", headers, body, signal: deadline,
      });
      if (response.status === 409) return pendingOrConflict(response);
      if (![200, 400, 413, 415].includes(response.status)) {
        await response.body?.cancel();
        if (response.status >= 500 || RETRYABLE_STATUSES.has(response.status)) throw new RetryableRelayError();
        return "I couldn't accept that file. Check that uploads are enabled for your manager account.";
      }
      const data = await response.json() as { reply?: unknown } | null;
      if (typeof data?.reply !== "string" || !data.reply.trim()) throw new Error("Missing upload confirmation.");
      return data.reply.trim();
    }, signal, isCurrent);
  }

  private async withRetry<T>(attempt: (deadline: AbortSignal) => Promise<T>, signal: AbortSignal, isCurrent?: () => boolean): Promise<T | null> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    let observedBusy = false;
    let retriedFailure = false;
    let retryDelay = RETRY_DELAY_MS;
    try {
      for (;;) {
        deadline.throwIfAborted();
        // A room or identity can be revoked during a busy turn's backoff.
        // Keep this local check outside the serialized request and receipt.
        if (isCurrent && !isCurrent()) return null;
        try {
          return await attempt(deadline);
        } catch (error) {
          if (error instanceof TurnPendingError) {
            observedBusy = true;
            retryDelay = Math.max(retryDelay, error.retryAfterMs);
          } else if (!retriedFailure && (error instanceof RetryableRelayError || error instanceof TypeError ||
            (this.mode === "harness" && error instanceof SyntaxError))) {
            // A truncated JSON reply can be the only thing lost after a successful turn.
            retriedFailure = true;
          } else {
            throw error;
          }
        }

        // Poll a busy turn within the original deadline. Every retry uses the exact same receipt.
        await wait(retryDelay, undefined, { signal: deadline });
        if (observedBusy) retryDelay = Math.min(retryDelay * 2, MAX_BUSY_DELAY_MS);
      }
    } catch (error) {
      // A busy response or an in-flight timeout can leave a live worker behind.
      // A fallback reply would consume the send receipt and hide the saved outcome.
      if (observedBusy || (this.mode === "harness" && deadline.aborted && !signal.aborted)) {
        throw new TurnPendingError("The turn has no final response yet.");
      }
      throw error;
    }
  }

  private async relayOnce(body: string, signal: AbortSignal): Promise<string | HarnessReply | null> {
    const response = await this.request(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...this.authHeaders(),
      },
      redirect: this.mode === "agenttest1" ? "manual" : "error",
      signal,
      body,
    });
    if (!response.ok) {
      if (response.status === 409) return pendingOrConflict(response);
      await response.body?.cancel();
      if (this.mode === "agenttest1" && (response.status === 401 || response.status === 403)) return null;
      if (RETRYABLE_STATUSES.has(response.status) || (this.mode === "harness" && response.status === 500)) {
        throw new RetryableRelayError(`The Agent Harness is temporarily unavailable (HTTP ${response.status}).`);
      }
      throw new Error(`The Agent Harness rejected the text (HTTP ${response.status}).`);
    }
    const data = await response.json() as {
      reply?: unknown;
      status?: unknown;
      executionId?: unknown;
      replayed?: unknown;
      attachments?: unknown;
    } | null;
    const reply = data?.reply;
    if (reply === null && this.mode === "harness") return null;
    if (this.mode === "agenttest1" && (
      (data?.status !== "completed" && data?.status !== "failed" && data?.status !== "interrupted") ||
      typeof data.executionId !== "string" || !data.executionId || typeof data.replayed !== "boolean"
    )) throw new Error("The manager endpoint returned an invalid execution result.");
    if (typeof reply !== "string" || !reply.trim()) throw new Error("The Agent Harness returned no reply.");
    const attachments = parseAttachments(data?.attachments);
    const outbound = parseOutbound((data as { outbound?: unknown })?.outbound);
    return attachments.length || outbound.length ? { text: reply.trim(), attachments, outbound } : reply.trim();
  }
}

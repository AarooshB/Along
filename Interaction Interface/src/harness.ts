import { setTimeout as wait } from "node:timers/promises";
import type { NormalizedMessage, OutboundFile } from "./messaging.ts";

/** A workspace file the harness created or was asked for, sent after the reply. */
export interface HarnessAttachment {
  readonly id: string;
  readonly name: string;
  readonly mimeType: string;
}

/** A reply that comes with files. Plain string replies have none. */
export interface HarnessReply {
  readonly text: string;
  readonly attachments: readonly HarnessAttachment[];
  /**
   * The reply as separate texts, sent in order (group chats where several personal assistants
   * speak: "Maya's assistant: …", "Priya's assistant: …"). Absent when the reply is one text.
   */
  readonly parts?: readonly string[];
}

/** Relays one inbound text to the Agent Harness and returns the reply, or null to stay silent. */
export interface HarnessRelay {
  relay(message: NormalizedMessage, signal: AbortSignal): Promise<string | HarnessReply | null>;
  /** Fetches an attachment's bytes from the harness. */
  download?(attachment: HarnessAttachment, signal: AbortSignal): Promise<OutboundFile>;
}

const MAX_ATTACHMENTS = 5;
const MAX_PARTS = 8;
const MAX_PART_CHARS = 1000;

/** Up to eight non-empty texts from the harness's `messages`; anything malformed means one reply. */
function parseParts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 2) return [];
  const parts = value.slice(0, MAX_PARTS).map((item) => (item as { text?: unknown } | null)?.text);
  return parts.every((t): t is string => typeof t === "string" && !!t.trim() && t.length <= MAX_PART_CHARS)
    ? parts.map((t) => t.trim())
    : [];
}
const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
const ATTACHMENT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function parseAttachments(value: unknown): HarnessAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const { id, name, mimeType } = (item ?? {}) as Record<string, unknown>;
    return typeof id === "string" && ATTACHMENT_ID.test(id) && typeof name === "string" && name.trim() &&
      typeof mimeType === "string" && mimeType.includes("/")
      ? [{ id, name: name.trim(), mimeType }]
      : [];
  }).slice(0, MAX_ATTACHMENTS);
}

// The harness may run the local model several times (tools, then the reply) for one text.
const HARNESS_TIMEOUT_MS = 150_000;
const MANAGER_RETRY_DELAY_MS = 250;
const MANAGER_MAX_BUSY_DELAY_MS = 2_000;
const RETRYABLE_STATUSES = new Set([408, 429, 502, 503, 504]);

type RelayMode = "harness" | "agenttest1";

class RetryableRelayError extends Error {}

/** The manager is processing a turn and the receipt must remain eligible for redelivery. */
export class ManagerTurnPendingError extends Error {}

export class HttpHarnessRelay implements HarnessRelay {
  private readonly endpoint: string;
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly request: typeof fetch;
  private readonly timeoutMs: number;
  private readonly mode: RelayMode;

  constructor(
    baseUrl: string,
    apiKey?: string,
    request: typeof fetch = fetch,
    timeoutMs = HARNESS_TIMEOUT_MS,
    mode: RelayMode = "harness",
  ) {
    if (mode === "agenttest1" && !apiKey) throw new Error("The manager relay requires an API key.");
    const path = mode === "agenttest1" ? "/api/manager/messages" : "/api/channels/imessage/inbound";
    this.baseUrl = baseUrl.replace(/\/$/, "");
    this.endpoint = `${this.baseUrl}${path}`;
    this.apiKey = apiKey;
    this.request = request;
    this.timeoutMs = timeoutMs;
    this.mode = mode;
  }

  async download(attachment: HarnessAttachment, signal: AbortSignal): Promise<OutboundFile> {
    if (this.mode !== "agenttest1" || !ATTACHMENT_ID.test(attachment.id)) throw new Error("Attachments come only from the manager API.");
    const response = await this.request(`${this.baseUrl}/api/manager/artifacts/${attachment.id}`, {
      headers: this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {},
      redirect: "manual",
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The harness did not return the file (HTTP ${response.status}).`);
    }
    const bytes = Buffer.from(await response.arrayBuffer());
    if (!bytes.length || bytes.length > MAX_ATTACHMENT_BYTES) throw new Error("The file is empty or too large to send.");
    return { name: attachment.name, mimeType: attachment.mimeType, bytes };
  }

  async relay(message: NormalizedMessage, signal: AbortSignal): Promise<string | HarnessReply | null> {
    const body = JSON.stringify({
      conversationId: message.conversationId,
      messageId: message.messageId,
      sender: message.senderId,
      text: message.text,
      sentAt: message.timestamp,
      ...(this.mode === "harness" ? { chatType: message.chatType ?? "dm" } : {}),
    });
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]);
    if (this.mode !== "agenttest1") return this.relayOnce(body, deadline);

    let observedBusy = false;
    let retriedFailure = false;
    let retryDelay = MANAGER_RETRY_DELAY_MS;
    try {
      for (;;) {
        deadline.throwIfAborted();
        try {
          return await this.relayOnce(body, deadline);
        } catch (error) {
          if (error instanceof ManagerTurnPendingError) {
            observedBusy = true;
          } else if (!retriedFailure && (error instanceof RetryableRelayError || error instanceof TypeError)) {
            retriedFailure = true;
          } else {
            throw error;
          }
        }

        // Poll a busy turn within the original deadline. Every retry uses the exact same receipt.
        await wait(retryDelay, undefined, { signal: deadline });
        if (observedBusy) retryDelay = Math.min(retryDelay * 2, MANAGER_MAX_BUSY_DELAY_MS);
      }
    } catch (error) {
      // A transport failure after a busy response must not claim the original turn's send receipt.
      if (observedBusy) throw new ManagerTurnPendingError("The manager turn has no final response yet.");
      throw error;
    }
  }

  private async relayOnce(body: string, signal: AbortSignal): Promise<string | HarnessReply | null> {
    const response = await this.request(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      redirect: this.mode === "agenttest1" ? "manual" : "error",
      signal,
      body,
    });
    if (!response.ok) {
      if (this.mode === "agenttest1" && response.status === 409) {
        const conflict = await response.json().catch(() => null) as { code?: unknown } | null;
        if (conflict?.code === "busy") throw new ManagerTurnPendingError("The manager conversation is busy.");
        return null;
      }
      await response.body?.cancel();
      if (this.mode === "agenttest1") {
        if (response.status === 401 || response.status === 403) return null;
        if (RETRYABLE_STATUSES.has(response.status)) {
          throw new RetryableRelayError(`The manager endpoint is temporarily unavailable (HTTP ${response.status}).`);
        }
      }
      throw new Error(`The Agent Harness rejected the text (HTTP ${response.status}).`);
    }
    const data = await response.json() as {
      reply?: unknown;
      status?: unknown;
      executionId?: unknown;
      replayed?: unknown;
      attachments?: unknown;
      messages?: unknown;
    } | null;
    const reply = data?.reply;
    if (reply === null && this.mode === "harness") return null;
    if (this.mode === "agenttest1" && (
      (data?.status !== "completed" && data?.status !== "failed" && data?.status !== "interrupted") ||
      typeof data.executionId !== "string" || !data.executionId || typeof data.replayed !== "boolean"
    )) throw new Error("The manager endpoint returned an invalid execution result.");
    if (typeof reply !== "string" || !reply.trim()) throw new Error("The Agent Harness returned no reply.");
    const attachments = this.mode === "agenttest1" ? parseAttachments(data?.attachments) : [];
    const parts = this.mode === "harness" ? parseParts(data?.messages) : [];
    if (parts.length) return { text: reply.trim(), attachments, parts };
    return attachments.length ? { text: reply.trim(), attachments } : reply.trim();
  }
}

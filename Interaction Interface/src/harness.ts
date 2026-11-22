import type { NormalizedMessage } from "./messaging.ts";

/** Relays one inbound text to the Agent Harness and returns the reply, or null to stay silent. */
export interface HarnessRelay {
  relay(message: NormalizedMessage, signal: AbortSignal): Promise<string | null>;
}

// The harness may run the local model several times (tools, then the reply) for one text.
const HARNESS_TIMEOUT_MS = 150_000;

export class HttpHarnessRelay implements HarnessRelay {
  private readonly endpoint: string;
  private readonly apiKey: string | undefined;
  private readonly request: typeof fetch;
  private readonly timeoutMs: number;

  constructor(baseUrl: string, apiKey?: string, request: typeof fetch = fetch, timeoutMs = HARNESS_TIMEOUT_MS) {
    this.endpoint = `${baseUrl.replace(/\/$/, "")}/api/channels/imessage/inbound`;
    this.apiKey = apiKey;
    this.request = request;
    this.timeoutMs = timeoutMs;
  }

  async relay(message: NormalizedMessage, signal: AbortSignal): Promise<string | null> {
    const response = await this.request(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
      },
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
      body: JSON.stringify({
        conversationId: message.conversationId,
        messageId: message.messageId,
        sender: message.senderId,
        text: message.text,
        sentAt: message.timestamp,
        chatType: message.chatType ?? "dm",
      }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`The Agent Harness rejected the text (HTTP ${response.status}).`);
    }
    const data = await response.json() as { reply?: unknown } | null;
    const reply = data?.reply;
    if (reply === null) return null;
    if (typeof reply !== "string" || !reply.trim()) throw new Error("The Agent Harness returned no reply.");
    return reply.trim();
  }
}

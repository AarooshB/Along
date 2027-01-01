export interface NormalizedMessage {
  readonly provider: string;
  readonly conversationId: string;
  readonly messageId: string;
  readonly senderId: string;
  readonly text: string;
  readonly timestamp: string;
  readonly direction: "inbound" | "outbound";
  /** Set for inbound texts when the provider reports it; group chats only in harness mode. */
  readonly chatType?: "dm" | "group";
  /** Transient delivery metadata for the authenticated Telegram staff endpoint only. */
  readonly telegramReady?: readonly string[];
}

/** Shutdown interrupted local pacing, before the provider request began. */
export class SendNotStartedError extends Error {}

/** A provider explicitly rejected this send before delivery. Never use for a timeout or lost response. */
export class SendRateLimitError extends Error {
  readonly retryAfterMs: number;
  constructor(retryAfterMs: number) {
    super("The provider rejected this send because of a rate limit.");
    this.retryAfterMs = Math.min(2_147_483_647, Math.max(250, retryAfterMs || 3000));
  }
}

export type SendResult =
  | { status: "accepted"; message: NormalizedMessage }
  | { status: "failed"; providerMessageId?: string }
  | { status: "uncertain"; providerMessageId?: string };

export interface IncomingMessage {
  readonly message: NormalizedMessage;
  /** Only fetch after durable receipt and identity checks. Never put file bytes in normalized messages. */
  readFile?(signal: AbortSignal): Promise<InboundFile | { error: string }>;
  /** Recheck after queueing. A revoked audience permanently invalidates this turn. */
  isCurrent?(): boolean;
  /** Transient provider feedback while the harness computes a reply. Returns its cleanup function. */
  onProcessing?(signal: AbortSignal): () => void;
  /** The provider can replay the same durable inbound receipt after a busy harness response. */
  readonly retryPending?: boolean;
  /** The provider returned an unreadable-message marker in place of the person's text. */
  readonly unreadable?: boolean;
  /** False when the connection is known closed before any send attempt. */
  canSend?(): boolean;
  send(text: string): Promise<SendResult>;
  /** Called once the text is fully dealt with. A provider that has it offers unfinished texts again after a restart. */
  done?(): void;
  /** Sends a file into the same conversation. Absent when the provider cannot send files. */
  sendFile?(file: OutboundFile): Promise<SendResult["status"]>;
  /** Sends a message to another person (their own thread), by E.164 handle. Absent when unsupported. */
  sendTo?(handle: string, text: string): Promise<SendResult["status"]>;
}

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export interface InboundFile {
  readonly name: string;
  readonly caption?: string;
  readonly bytes: Buffer;
}

export interface OutboundFile {
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Buffer;
}

export interface MessagingProvider {
  onMessage(handler: (incoming: IncomingMessage) => void): void;
  start(signal: AbortSignal): Promise<void>;
}

export type Log = (event: string) => void;

/** Put a provider-confirmed mention or reply into the wake-word form the harness already handles. */
export function addressedText(text: string, wakeWord = "along"): string {
  const trimmed = text.trim();
  const first = trimmed.split(/[\s,:;!.?-]/, 1)[0]?.replace(/^@/, "");
  return first?.toLowerCase() === wakeWord.toLowerCase() ? trimmed : `@${wakeWord} ${trimmed}`.trimEnd();
}

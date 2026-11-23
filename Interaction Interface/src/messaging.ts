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
}

export type SendResult =
  | { status: "accepted"; message: NormalizedMessage }
  | { status: "failed"; providerMessageId?: string }
  | { status: "uncertain"; providerMessageId?: string };

export interface IncomingMessage {
  readonly message: NormalizedMessage;
  /** False when the connection is known closed before any send attempt. */
  canSend?(): boolean;
  send(text: string): Promise<SendResult>;
}

export interface MessagingProvider {
  onMessage(handler: (incoming: IncomingMessage) => void): void;
  start(signal: AbortSignal): Promise<void>;
}

export type Log = (event: string) => void;

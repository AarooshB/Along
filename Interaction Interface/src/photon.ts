import { setTimeout as wait } from "node:timers/promises";
import { attachment, Spectrum, SpectrumCloudError } from "spectrum-ts";
import { imessage } from "spectrum-ts/providers/imessage";
import type { HarnessOutbox, OutboxMessage, OutboxResult } from "./harness.ts";
import { type OutboxReceipts, runOutbox } from "./outbox.ts";
import { addressedText, type IncomingMessage, type Log, type MessagingProvider, type NormalizedMessage, type OutboundFile, type SendResult } from "./messaging.ts";

const STARTUP_TIMEOUT_MS = 10_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const REJECTED_HTTP_CODES = new Set([400, 401, 403, 404]);
// Invalid argument, not found, permission denied, quota, failed precondition, and unauthenticated.
const REJECTED_GRPC_CODES = new Set([3, 5, 7, 8, 9, 16]);

interface PhotonCredentials {
  projectId: string;
  projectSecret: string;
}

interface PhotonMessage {
  id: string;
  platform: string;
  direction: "inbound" | "outbound";
  sender: { id: string } | undefined;
  content: {
    type: string;
    text?: unknown;
    content?: unknown;
    target?: { direction?: string; space?: { id: string }; content?: unknown };
  };
  mentions?: readonly { address: string; start: number; length: number }[];
  isAutoReply?: boolean;
  isServiceMessage?: boolean;
  isSystemMessage?: boolean;
  isSpam?: boolean;
  isCorrupt?: boolean;
  timestamp: Date;
}

interface PhotonSentMessage {
  id: string;
  timestamp: Date;
  isSent?: boolean;
  sendErrorCode?: number;
}

interface PhotonSpace {
  id: string;
  type: "dm" | "group";
  phone?: string;
  send(text: string): Promise<PhotonSentMessage | undefined>;
  sendFile?(file: OutboundFile): Promise<PhotonSentMessage | undefined>;
}

export type PhotonEvent = readonly [space: PhotonSpace, message: PhotonMessage];

interface PhotonConnection {
  messages: AsyncIterable<PhotonEvent>;
  stop(): Promise<void>;
  /** Resolve a direct chat by E.164 handle, opening a 1:1 if needed. */
  direct?(handle: string): Promise<PhotonSpace>;
  /** Resolve an existing group on its original line after reconnecting. Never create a new group. */
  group?(id: string, line: string): Promise<PhotonSpace>;
}

type Connect = (credentials: PhotonCredentials, signal: AbortSignal) => Promise<PhotonConnection>;

export class PhotonConnectionError extends Error {}

async function connectSpectrum({ projectId, projectSecret }: PhotonCredentials, signal: AbortSignal): Promise<PhotonConnection> {
  const app = await Spectrum({
    projectId,
    projectSecret,
    providers: [imessage.config()],
    signal,
    telemetry: false,
    options: { logLevel: "silent" },
  });

  const client = imessage(app);
  const bind = (space: Awaited<ReturnType<typeof client.space.create>>): PhotonSpace => ({
    id: space.id, type: space.type, phone: space.phone,
    async send(text) {
      const sent = await space.send(text);
      return sent ? imessage(sent) : undefined;
    },
    async sendFile({ bytes, name, mimeType }) {
      const sent = await space.send(attachment(bytes, { name, mimeType }));
      return sent ? imessage(sent) : undefined;
    },
  });
  async function* messages(): AsyncIterable<PhotonEvent> {
    for await (const [space, message] of app.messages) {
      if (message.platform === "imessage") yield [bind(imessage(space)), imessage(message)];
    }
  }
  return {
    messages: messages(),
    stop: () => app.stop(),
    direct: async (handle) => bind(await client.space.create(handle)),
    group: async (id, line) => bind(await client.space.get(id, line ? { phone: line } : undefined)),
  };
}

interface PhotonOptions {
  allowGroups?: boolean;
  wakeWord?: string;
  outbox?: { harness: HarnessOutbox; receipts: OutboxReceipts; everyMs?: number };
}

function messageText({ content, mentions }: PhotonMessage, space: PhotonSpace, wakeWord?: string): string | undefined {
  // A threaded reply wraps the *new* message in content.content. Its target might be another person's
  // instructions or a sensitive previous reply. Never forward that quotation as the sender's own text.
  const inner = content.type === "reply" ? content.content : content;
  if (!inner || typeof inner !== "object" || !("type" in inner) || inner.type !== "text" ||
      !("text" in inner) || typeof inner.text !== "string" || !inner.text.trim()) return;
  let text = inner.text;
  if (space.type === "dm") return text;
  let addressed = content.type === "reply" && content.target?.direction === "outbound" && content.target.space?.id === space.id;
  // Spectrum reports UTF-16 ranges and the handle behind the displayed contact name.
  if (space.phone && /^\+[1-9]\d{6,14}$/.test(space.phone)) {
    for (const { address, start, length } of [...(mentions ?? [])].sort((a, b) => b.start - a.start)) {
      if (address !== space.phone || start < 0 || length <= 0 || start + length > text.length) continue;
      text = [text.slice(0, start).trimEnd(), text.slice(start + length).trimStart()].filter(Boolean).join(" ");
      addressed = true;
    }
  }
  return addressed ? addressedText(text, wakeWord) : text;
}

export function normalizePhotonMessage(
  [space, message]: PhotonEvent,
  allowedPhoneNumbers: ReadonlySet<string>,
  options: PhotonOptions = {},
): NormalizedMessage | undefined {
  if (message.platform !== "imessage" || message.direction !== "inbound") return;
  if (message.isAutoReply || message.isServiceMessage || message.isSystemMessage || message.isSpam || message.isCorrupt) return;
  if (space.type !== "dm" && !(options.allowGroups && space.type === "group")) return;

  const senderId = message.sender?.id;
  if (!senderId || senderId === space.phone || !allowedPhoneNumbers.has(senderId)) return;

  const text = messageText(message, space, options.wakeWord);
  if (!text) return;
  if (!space.id.trim() || !message.id.trim() || !(message.timestamp instanceof Date) || !Number.isFinite(message.timestamp.getTime())) return;

  return {
    provider: "imessage",
    conversationId: space.id,
    messageId: message.id,
    senderId,
    text,
    timestamp: message.timestamp.toISOString(),
    direction: "inbound",
    ...(options.allowGroups ? { chatType: space.type } : {}),
  };
}

function sendStatus(sent: PhotonSentMessage | undefined): SendResult["status"] {
  if (sent?.sendErrorCode) return "failed";
  return sent?.id && sent.isSent !== false && sent.timestamp instanceof Date && Number.isFinite(sent.timestamp.getTime()) ? "accepted" : "uncertain";
}

function sendError(error: unknown): "failed" | "uncertain" {
  return error && typeof error === "object" && "grpcCode" in error &&
    typeof error.grpcCode === "number" && REJECTED_GRPC_CODES.has(error.grpcCode) &&
    !("source" in error && error.source === "intermediary") ? "failed" : "uncertain";
}

async function sendReply(space: PhotonSpace, message: NormalizedMessage, text: string): Promise<SendResult> {
  let sent: PhotonSentMessage | undefined;
  try {
    sent = await space.send(text);
  } catch (error) {
    return { status: sendError(error) };
  }

  if (!sent) return { status: "uncertain" };
  const status = sendStatus(sent);
  if (status !== "accepted") return { status, providerMessageId: sent.id };

  return {
    status: "accepted",
    message: {
      provider: message.provider,
      conversationId: message.conversationId,
      messageId: sent.id,
      senderId: "assistant",
      text,
      timestamp: sent.timestamp.toISOString(),
      direction: "outbound",
    },
  };
}

async function sendFileReply(space: PhotonSpace, file: OutboundFile): Promise<SendResult["status"]> {
  try {
    return sendStatus(await space.sendFile?.(file));
  } catch (error) {
    return sendError(error);
  }
}

export class PhotonMessagingProvider implements MessagingProvider {
  private readonly credentials: PhotonCredentials;
  private readonly allowedPhoneNumbers: ReadonlySet<string>;
  private readonly log: Log;
  private readonly connect: Connect;
  private readonly options: PhotonOptions;
  private handler?: (incoming: IncomingMessage) => void;

  constructor(
    credentials: PhotonCredentials,
    allowedPhoneNumbers: ReadonlySet<string>,
    log: Log,
    connect: Connect = connectSpectrum,
    options: PhotonOptions = {},
  ) {
    this.options = options;
    this.credentials = credentials;
    this.allowedPhoneNumbers = allowedPhoneNumbers;
    this.log = log;
    this.connect = connect;
  }

  onMessage(handler: (incoming: IncomingMessage) => void): void {
    this.handler = handler;
  }

  async start(signal: AbortSignal): Promise<void> {
    if (!this.handler) throw new PhotonConnectionError("Register a message handler before starting Photon.");

    let retryMs = INITIAL_RETRY_MS;
    while (!signal.aborted) {
      const startedAt = Date.now();
      try {
        const connection = await this.connect(
          this.credentials,
          AbortSignal.any([signal, AbortSignal.timeout(STARTUP_TIMEOUT_MS)]),
        );
        if (!signal.aborted) this.log(`Spectrum project authenticated. Listening for direct texts${this.options.allowGroups ? " and groups" : ""}.`);
        await this.listen(connection, signal);
      } catch (error) {
        if (error instanceof PhotonConnectionError) throw error;
        if (error instanceof Error && error.name === "SpectrumStartupCleanupError") {
          throw new PhotonConnectionError("Spectrum could not clean up after startup. Restart the service.");
        }
        if (error instanceof SpectrumCloudError && REJECTED_HTTP_CODES.has(error.status)) {
          throw new PhotonConnectionError("Spectrum rejected the connection. Check your Stable project credentials and iMessage setup.");
        }
      }

      if (signal.aborted) return;
      if (Date.now() - startedAt >= MAX_RETRY_MS) retryMs = INITIAL_RETRY_MS;
      this.log(`Spectrum connection interrupted. Retrying in ${retryMs / 1_000}s.`);
      try {
        await wait(retryMs, undefined, { signal });
      } catch (error) {
        if (signal.aborted) return;
        throw error;
      }
      retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
    }
  }

  private async listen(connection: PhotonConnection, signal: AbortSignal): Promise<void> {
    let connected = true;
    const { outbox, allowGroups } = this.options;
    // Relays are private. Only a normalized direct text can select the recipient's live space.
    const liveDMs = new Map<string, PhotonSpace>();
    const liveGroups = new Map<string, PhotonSpace>();
    const deliver = async ({ toPhone, toConversation, text }: Pick<OutboxMessage, "toPhone" | "toConversation" | "text">,
      signal: AbortSignal): Promise<Exclude<OutboxResult, "paused">> => {
      let space: PhotonSpace | undefined;
      try {
        if (toPhone && this.allowedPhoneNumbers.has(toPhone)) {
          space = liveDMs.get(toPhone) ?? await connection.direct?.(toPhone);
          if (space?.type !== "dm") return "failed";
        } else if (toConversation && outbox && allowGroups) {
          const line = outbox.receipts.groupLine(toConversation);
          if (line === undefined) return "failed";
          space = liveGroups.get(toConversation) ?? await connection.group?.(toConversation, line);
          if (space?.type !== "group" || space.id !== toConversation || (space.phone ?? "") !== line) return "failed";
        } else return "failed";
      } catch (error) {
        // Only resolving the destination failed. No message has been sent yet.
        return sendError(error) === "failed" ? "failed" : "retry";
      }
      if (!connected || signal.aborted) return "retry";
      try {
        return sendStatus(await space.send(text));
      } catch (error) {
        return sendError(error);
      }
    };
    const sendTo = async (toPhone: string, text: string): Promise<SendResult["status"]> => {
      const status = await deliver({ toPhone, text }, signal);
      return status === "retry" ? "failed" : status;
    };
    let closing: Promise<void> | undefined;
    const close = () => {
      connected = false;
      return closing ??= connection.stop();
    };
    const onAbort = () => { void close().catch(() => {}); };
    signal.addEventListener("abort", onAbort, { once: true });
    let stopOutbox: (() => Promise<void>) | undefined;
    try {
      if (signal.aborted) return;
      if (outbox && allowGroups) {
        stopOutbox = runOutbox({
          outbox: outbox.harness, receipts: outbox.receipts, everyMs: outbox.everyMs,
          ready: () => connected, send: deliver,
        }, signal, this.log);
      }
      for await (const event of connection.messages) {
        if (signal.aborted) break;
        const message = normalizePhotonMessage(event, this.allowedPhoneNumbers, this.options);
        if (message) {
          const space = event[0];
          if (space.type === "dm") liveDMs.set(message.senderId, space);
          else if (outbox) {
            outbox.receipts.rememberGroup(space.id, space.phone ?? "");
            liveGroups.set(space.id, space);
          }
          this.handler?.({
            message,
            // Staff receipts are replayable even if Spectrum never redelivers the event.
            retryPending: allowGroups,
            isCurrent: () => this.allowedPhoneNumbers.has(message.senderId),
            canSend: () => connected,
            send: (text) => sendReply(space, message, text),
            ...(space.sendFile ? { sendFile: (file: OutboundFile) => sendFileReply(space, file) } : {}),
            sendTo,
          });
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        await Promise.all([close(), stopOutbox?.()]);
      } catch {
        throw new PhotonConnectionError("Spectrum could not close the connection cleanly. Restart the service.");
      }
    }
  }
}

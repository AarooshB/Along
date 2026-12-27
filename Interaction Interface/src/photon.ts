import { setTimeout as wait } from "node:timers/promises";
import { attachment, Spectrum, SpectrumCloudError } from "spectrum-ts";
import { imessage } from "spectrum-ts/providers/imessage";
import type { IncomingMessage, Log, MessagingProvider, NormalizedMessage, OutboundFile, SendResult } from "./messaging.ts";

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
  content: { type: string; text?: unknown };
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
  send(text: string): Promise<PhotonSentMessage | undefined>;
  sendFile?(file: OutboundFile): Promise<PhotonSentMessage | undefined>;
}

export type PhotonEvent = readonly [space: PhotonSpace, message: PhotonMessage];

interface PhotonConnection {
  messages: AsyncIterable<PhotonEvent>;
  stop(): Promise<void>;
  /** Send a message to another person by E.164 handle, opening a 1:1 if needed. */
  sendTo?(handle: string, text: string): Promise<SendResult["status"]>;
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

  // The live space object a person last texted from. Sending through it (the same object replies use)
  // is reliable; a space fabricated by space.create/get is the fallback for someone not seen this session.
  const liveSpaces = new Map<string, { send(text: string): Promise<unknown> }>();

  async function* messages(): AsyncIterable<PhotonEvent> {
    for await (const [space, message] of app.messages) {
      if (message.platform !== "imessage") continue;
      if (message.direction === "inbound" && message.sender?.id) liveSpaces.set(message.sender.id, space);
      yield [{
        id: space.id,
        type: imessage(space).type,
        send: async (text) => {
          const sent = await space.send(text);
          return sent ? imessage(sent) : undefined;
        },
        sendFile: async ({ bytes, name, mimeType }) => {
          const sent = await space.send(attachment(bytes, { name, mimeType }));
          return sent ? imessage(sent) : undefined;
        },
      }, message];
    }
  }

  const sendTo = async (handle: string, text: string): Promise<SendResult["status"]> => {
    // Prefer the live space from this person's own thread; fall back to resolving one by handle.
    const space = liveSpaces.get(handle) ?? (await imessage(app).space.create(handle));
    const sent = (await space.send(text)) as { id?: string; isSent?: boolean; sendErrorCode?: number } | undefined;
    if (sent?.sendErrorCode) return "failed";
    return sent?.id && sent.isSent !== false ? "accepted" : "uncertain";
  };

  return { messages: messages(), stop: () => app.stop(), sendTo };
}

export function normalizePhotonMessage(
  [space, message]: PhotonEvent,
  allowedPhoneNumbers: ReadonlySet<string>,
  options: { allowGroups?: boolean } = {},
): NormalizedMessage | undefined {
  if (message.platform !== "imessage" || message.direction !== "inbound") return;
  if (space.type !== "dm" && !(options.allowGroups && space.type === "group")) return;

  const senderId = message.sender?.id;
  if (!senderId || !allowedPhoneNumbers.has(senderId)) return;

  const { text } = message.content;
  if (message.content.type !== "text" || typeof text !== "string" || !text.trim()) return;
  if (!space.id || !message.id || !Number.isFinite(message.timestamp.getTime())) return;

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

async function sendReply(space: PhotonSpace, message: NormalizedMessage, text: string): Promise<SendResult> {
  let sent: PhotonSentMessage | undefined;
  try {
    sent = await space.send(text);
  } catch (error) {
    if (error && typeof error === "object" && "grpcCode" in error &&
      typeof error.grpcCode === "number" && REJECTED_GRPC_CODES.has(error.grpcCode) &&
      !("source" in error && error.source === "intermediary")) {
      return { status: "failed" };
    }
    return { status: "uncertain" };
  }

  if (sent?.sendErrorCode) return { status: "failed", providerMessageId: sent.id };
  if (!sent?.id || sent.isSent === false || !Number.isFinite(sent.timestamp.getTime())) {
    return { status: "uncertain", providerMessageId: sent?.id };
  }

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
    const sent = await space.sendFile?.(file);
    if (sent?.sendErrorCode) return "failed";
    return sent?.id && sent.isSent !== false ? "accepted" : "uncertain";
  } catch {
    return "failed";
  }
}

export class PhotonMessagingProvider implements MessagingProvider {
  private readonly credentials: PhotonCredentials;
  private readonly allowedPhoneNumbers: ReadonlySet<string>;
  private readonly log: Log;
  private readonly connect: Connect;
  private readonly allowGroups: boolean;
  private handler?: (incoming: IncomingMessage) => void;

  constructor(
    credentials: PhotonCredentials,
    allowedPhoneNumbers: ReadonlySet<string>,
    log: Log,
    connect: Connect = connectSpectrum,
    options: { allowGroups?: boolean } = {},
  ) {
    this.allowGroups = options.allowGroups ?? false;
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
        if (!signal.aborted) this.log("Spectrum project authenticated. Listening for direct texts.");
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
    let closing: Promise<void> | undefined;
    const close = () => {
      connected = false;
      return closing ??= connection.stop();
    };
    const onAbort = () => { void close().catch(() => {}); };
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      if (signal.aborted) return;
      for await (const event of connection.messages) {
        if (signal.aborted) break;
        const message = normalizePhotonMessage(event, this.allowedPhoneNumbers, { allowGroups: this.allowGroups });
        if (message) {
          const space = event[0];
          this.handler?.({
            message,
            canSend: () => connected,
            send: (text) => sendReply(space, message, text),
            ...(space.sendFile ? { sendFile: (file: OutboundFile) => sendFileReply(space, file) } : {}),
            ...(connection.sendTo ? { sendTo: (handle: string, text: string) => connection.sendTo!(handle, text) } : {}),
          });
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        await close();
      } catch {
        throw new PhotonConnectionError("Spectrum could not close the connection cleanly. Restart the service.");
      }
    }
  }
}

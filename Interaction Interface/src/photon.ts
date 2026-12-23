import { setTimeout as wait } from "node:timers/promises";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { ApiError, ApiVersionError, EventStreamError } from "@photon-ai/api";
import { API_VERSION, Photon, type Event, type SendMessageInput } from "@photon-ai/api/2026-07-01";
import type { IncomingMessage, Log, MessagingProvider, NormalizedMessage, OutboundFile, SendResult } from "./messaging.ts";

const STARTUP_TIMEOUT_MS = 10_000;
const INITIAL_RETRY_MS = 1_000;
const MAX_RETRY_MS = 30_000;
const REJECTED_HTTP_CODES = new Set([400, 401, 403, 404, 405, 413, 422]);
const REPLAY_WINDOW_MS = 7 * 24 * 60 * 60 * 1_000;

interface PhotonCredentials {
  projectId: string;
  apiKey: string;
  agentHandle: string;
  databasePath: string;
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
  lineType?: "shared" | "dedicated";
  send(text: string): Promise<PhotonSentMessage | undefined>;
  sendFile?(file: OutboundFile): Promise<PhotonSentMessage | undefined>;
}

export type PhotonEvent = readonly [space: PhotonSpace, message: PhotonMessage];

interface PhotonConnection {
  messages: AsyncIterable<PhotonEvent>;
  stop(): Promise<void>;
}

type Connect = (credentials: PhotonCredentials, signal: AbortSignal, log: Log) => Promise<PhotonConnection>;

export class PhotonConnectionError extends Error {}

interface Cursor {
  seq: number;
  savedAt: number;
}

function loadCursor(path: string, log: Log): number {
  let cursor: Cursor;
  try {
    cursor = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new PhotonConnectionError("Could not read the Photon event checkpoint. Check the local data directory.");
    }
    log("Photon has no saved event checkpoint. Only new messages will arrive on first subscription.");
    return 0;
  }
  if (!Number.isSafeInteger(cursor.seq) || cursor.seq < 0 || !Number.isFinite(cursor.savedAt)) {
    throw new PhotonConnectionError("Invalid Photon event checkpoint. Check the local data directory.");
  }
  if (Date.now() - cursor.savedAt > REPLAY_WINDOW_MS) {
    log("Photon's event checkpoint is over seven days old. Older messages may need to be recovered separately.");
  }
  return cursor.seq;
}

function saveCursor(path: string, seq: number): void {
  writeFileSync(`${path}.tmp`, JSON.stringify({ seq, savedAt: Date.now() }), { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** The SDK validates the versioned event envelope before this channel and identity check. */
export function mapPhotonEvent(
  event: Event, projectId: string, agentHandle: string,
  makeSpace: (message: Extract<Event, { type: "message.received"; source: "imessage.photon" }>["data"]["object"]) => PhotonSpace,
): PhotonEvent | undefined {
  if (event.unknown || event.type !== "message.received" || event.source !== "imessage.photon" ||
      event.data.projectId !== projectId) return;
  const message = event.data.object;
  const { sentBy, receivedBy, space, content } = message;
  if (message.status !== "received" || message.projectId !== projectId || message.platform !== "imessage" ||
      sentBy.projectId !== projectId || sentBy.platform !== "imessage" || sentBy.kind !== "human" || typeof sentBy.handle !== "string" ||
      !receivedBy || receivedBy.projectId !== projectId || receivedBy.platform !== "imessage" ||
      receivedBy.kind !== "agent" || receivedBy.handle !== agentHandle || receivedBy.id === sentBy.id ||
      space.projectId !== projectId || space.platform !== "imessage" ||
      (space.kind !== "direct" && space.kind !== "group") ||
      (space.kind === "group" && receivedBy.details.type !== "dedicated") ||
      content.type !== "text" || content.format !== "plain" || typeof content.text !== "string") return;
  return [makeSpace(message), {
    id: message.id, platform: "imessage", direction: "inbound", sender: { id: sentBy.handle },
    content: { type: "text", text: content.text }, timestamp: new Date(message.timestamps.receivedAt),
  }];
}

async function connectPhoton(credentials: PhotonCredentials, signal: AbortSignal, log: Log): Promise<PhotonConnection> {
  const { projectId, apiKey, agentHandle, databasePath } = credentials;
  const path = `${databasePath}.photon-cursor.json`;
  let cursor = loadCursor(path, log);
  const client = new Photon({ headers: { Authorization: `Bearer ${apiKey}` }, telemetry: false });
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener("abort", abort, { once: true });
  if (signal.aborted) abort();
  const stream = client.events.subscribe({ projectId, startSeq: cursor, queueLimit: 128, signal: controller.signal })[Symbol.asyncIterator]();
  try {
    const first = await stream.next();
    if (first.done || first.value.kind !== "started") throw new Error("No Photon subscription acknowledgement.");
  } catch (error) {
    controller.abort();
    await stream.return?.();
    throw error;
  } finally {
    // The startup timeout only applies until the SDK validates the subscription acknowledgement.
    signal.removeEventListener("abort", abort);
  }

  async function* messages(): AsyncIterable<PhotonEvent> {
    for (;;) {
      const next = await stream.next();
      if (next.done) return;
      const item = next.value;
      if (item.kind === "started" || item.seq <= cursor) continue;
      if (item.kind === "undecodable") {
        if (item.error.kind === "versionMismatch") throw new PhotonConnectionError("Photon event API version does not match the subscription.");
        log("Ignoring an undecodable Photon event.");
      } else {
        const event = mapPhotonEvent(item.event, projectId, agentHandle, (message) => {
          // Several group assistants may reply to one message. Each distinct send gets its own stable key.
          let part = 0;
          const recipient = message.receivedBy;
          const lineType = recipient?.platform === "imessage" ? recipient.details.type : undefined;
          const send = async (content: SendMessageInput["body"]["content"], key: string) => {
            const response = await client.raw.projects.sendMessage({
              path: { projectId }, headers: { idempotencyKey: key },
              body: { spaceId: message.space.id, senderId: message.receivedBy!.id, parentMessageId: message.id, content },
            });
            const sent = response.data;
            log(`Photon reply ${sent.status} (request ${response.requestId ?? "unknown"}).`);
            if (!("id" in sent) || typeof sent.id !== "string" || !("createdAt" in sent) || typeof sent.createdAt !== "string") return;
            const accepted = ["accepted", "dispatched", "delivered"].includes(sent.status);
            return { id: sent.id, timestamp: new Date(sent.createdAt), isSent: accepted, ...(sent.status === "failed" ? { sendErrorCode: 1 } : {}) };
          };
          return {
            id: message.space.id,
            type: message.space.kind === "group" ? "group" : "dm",
            lineType: lineType === "shared" || lineType === "dedicated" ? lineType : undefined,
            async send(text) {
              const key = part++ === 0 ? `reply:${message.id}` : `reply:${message.id}:part:${part}`;
              return send({ type: "text", format: "plain", text }, key);
            },
            async sendFile(file) {
              const key = `reply:${message.id}:file:${++part}`;
              const uploaded = await client.projects.uploadAttachment({
                path: { projectId }, headers: { idempotencyKey: `${key}:upload` },
                body: new File([new Uint8Array(file.bytes)], file.name, { type: file.mimeType }),
              });
              return send({ type: "attachment", attachmentId: uploaded.id }, key);
            },
          };
        });
        if (event) yield event;
      }
      if (controller.signal.aborted) return;
      saveCursor(path, item.seq);
      cursor = item.seq;
    }
  }

  return { messages: messages(), stop: async () => { controller.abort(); await stream.return?.(); } };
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
    if (error instanceof ApiError && REJECTED_HTTP_CODES.has(error.status)) {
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
  } catch (error) {
    return error instanceof ApiError && REJECTED_HTTP_CODES.has(error.status) ? "failed" : "uncertain";
  }
}

export class PhotonMessagingProvider implements MessagingProvider {
  private readonly credentials: PhotonCredentials;
  private readonly allowedPhoneNumbers: ReadonlySet<string>;
  private readonly log: Log;
  private readonly connect: Connect;
  private readonly allowGroups: boolean;
  private handler?: (incoming: IncomingMessage) => void | Promise<void>;

  constructor(
    credentials: PhotonCredentials,
    allowedPhoneNumbers: ReadonlySet<string>,
    log: Log,
    connect: Connect = connectPhoton,
    options: { allowGroups?: boolean } = {},
  ) {
    this.allowGroups = options.allowGroups ?? false;
    this.credentials = credentials;
    this.allowedPhoneNumbers = allowedPhoneNumbers;
    this.log = log;
    this.connect = connect;
  }

  onMessage(handler: (incoming: IncomingMessage) => void | Promise<void>): void {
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
          this.log,
        );
        if (!signal.aborted) this.log(`Photon project authenticated. Event subscription acknowledged (${API_VERSION}).`);
        await this.listen(connection, signal);
      } catch (error) {
        if (error instanceof PhotonConnectionError) throw error;
        if (error instanceof ApiVersionError || (error instanceof EventStreamError &&
          (error.kind === "protocol" || error.kind === "connectFailed" || (error.kind === "rejected" && !error.retryable)))) {
          throw new PhotonConnectionError("Photon rejected the event subscription. Check the project key, iMessage setup and API version.");
        }
        if (error instanceof ApiError && REJECTED_HTTP_CODES.has(error.status)) {
          throw new PhotonConnectionError("Photon rejected the connection. Check your Photon 2.0 project credentials and iMessage setup.");
        }
      }

      if (signal.aborted) return;
      if (Date.now() - startedAt >= MAX_RETRY_MS) retryMs = INITIAL_RETRY_MS;
      this.log(`Photon connection interrupted. Retrying in ${retryMs / 1_000}s.`);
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
          await this.handler?.({
            message,
            canSend: () => connected,
            send: (text) => sendReply(space, message, text),
            ...(space.sendFile ? { sendFile: (file: OutboundFile) => sendFileReply(space, file) } : {}),
          });
          this.log(`Handled inbound Photon message ${message.messageId} (${space.lineType ?? "unknown"} line).`);
        }
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      try {
        await close();
      } catch {
        throw new PhotonConnectionError("Photon could not close the connection cleanly. Restart the service.");
      }
    }
  }
}

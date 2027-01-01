import { setTimeout as wait } from "node:timers/promises";
import { type GreenAccount, type GreenApiClient, GreenApiError, phoneFromWhatsAppId } from "./greenApi.ts";
import type { HarnessOutbox, OutboxMessage, OutboxResult } from "./harness.ts";
import { runOutbox } from "./outbox.ts";
import { addressedText, type IncomingMessage, type Log, type MessagingProvider, type NormalizedMessage, type SendResult } from "./messaging.ts";
import type { StoredInbound, WhatsAppStore } from "./whatsappStore.ts";

const POLL_SECONDS = 20;
const MAX_RETRY_MS = 30_000;
const SEND_RETRIES = 3;
const GROUP = /^\d+(?:-\d+)?@g\.us$/;
const PERSON = /^(?:[1-9]\d{6,14}@c\.us|\d+@lid)$/;

export class WhatsAppConnectionError extends Error {}

export interface WhatsAppOptions {
  /** The only numbers that are listened to and the only ones ever messaged. */
  readonly allowedPhoneNumbers: ReadonlySet<string>;
  /** Hand-written @lid → phone pairs, for someone GREEN-API can't match. */
  readonly lids?: ReadonlyMap<string, string>;
  /** What "@<Along's own number>" is read as, so tagging it in a group works like saying its name. */
  readonly wakeWord?: string;
  /** Reminders and other messages that aren't replies. */
  readonly outbox?: HarnessOutbox;
  readonly outboxEveryMs?: number;
  /** First wait after a failure; doubles up to 30 seconds. */
  readonly retryMs?: number;
}

/**
 * Chats are named after the person's number, not WhatsApp's id for the chat: the same person can show up as
 * …@c.us today and …@lid tomorrow, and their history must stay one conversation.
 */
export const directConversation = (phone: string) => `whatsapp:${phone}`;
export const groupConversation = (chatId: string) => `whatsapp:${chatId}`;

const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" ? value as Record<string, unknown> : {});

interface RawText { chatId: string; sender: string; messageId: string; text: string; timestamp: string; group: boolean; replyTo?: string }

/** The text messages people send. Everything else (own messages, statuses, media, calls) is undefined. */
export function readTextNotification(body: Record<string, unknown>): RawText | undefined {
  if (body.typeWebhook !== "incomingMessageReceived") return;
  const { chatId, sender } = record(body.senderData);
  const data = record(body.messageData);
  const extended = record(data.extendedTextMessageData);
  const text = data.typeMessage === "textMessage" ? record(data.textMessageData).textMessage
    : data.typeMessage === "extendedTextMessage" || data.typeMessage === "quotedMessage" ? extended.text : undefined;
  if (typeof chatId !== "string" || typeof sender !== "string" || typeof text !== "string" || !text.trim()) return;
  if (typeof body.idMessage !== "string" || !body.idMessage.trim() || typeof body.timestamp !== "number") return;
  const timestamp = new Date(body.timestamp * 1000);
  if (!Number.isFinite(timestamp.getTime())) return;
  const group = GROUP.test(chatId);
  if (!PERSON.test(sender) || (!group && !PERSON.test(chatId))) return;
  if (sender === record(body.instanceData).wid) return;
  const replyTo = data.typeMessage === "quotedMessage" && extended.stanzaId && typeof extended.participant === "string" ? extended.participant : undefined;
  return { chatId, sender, messageId: body.idMessage, text, timestamp: timestamp.toISOString(), group, replyTo };
}

export class WhatsAppMessagingProvider implements MessagingProvider {
  private readonly api: GreenApiClient;
  private readonly store: WhatsAppStore;
  private readonly options: WhatsAppOptions;
  private readonly log: Log;
  private handler?: (incoming: IncomingMessage) => void;
  private account: GreenAccount = { state: "" };
  private askedForNotifications = false;
  private readonly groupChecked = new Map<string, number>();

  constructor(api: GreenApiClient, store: WhatsAppStore, options: WhatsAppOptions, log: Log) {
    this.api = api;
    this.store = store;
    this.options = options;
    this.log = log;
  }

  onMessage(handler: (incoming: IncomingMessage) => void): void {
    this.handler = handler;
  }

  async start(signal: AbortSignal): Promise<void> {
    if (!this.handler) throw new WhatsAppConnectionError("Register a message handler before starting WhatsApp.");
    const first = this.options.retryMs ?? 1_000;
    let retryMs = first;
    let resumed = false;
    let stopOutbox: (() => Promise<void>) | undefined;
    try {
      while (!signal.aborted) {
        try {
          if (this.account.state !== "authorized") {
            if (!await this.connect(signal)) {
              await pause(Math.max(first, Math.min(first * 10, 10_000)), signal);
              continue;
            }
            // Texts taken in before a crash or restart are answered now.
            if (!resumed) for (const stored of this.store.unfinished()) this.deliver(stored);
            resumed = true;
            if (this.options.outbox) {
              stopOutbox ??= runOutbox({
                outbox: this.options.outbox, receipts: this.store.receipts, everyMs: this.options.outboxEveryMs,
                ready: () => this.account.state === "authorized",
                send: (message, signal) => this.sendOutbox(message, signal),
              }, signal, this.log);
            }
          }
          const started = Date.now();
          const notification = await this.api.receive(POLL_SECONDS, signal);
          if (!notification) {
            retryMs = first;
            // An empty answer that came straight back must not turn into a tight loop.
            if (Date.now() - started < 1_000) await pause(first, signal);
            continue;
          }
          await this.take(notification.body, signal);
          // Only now: until the text is stored here, GREEN-API keeps it and offers it again.
          await this.api.remove(notification.receiptId, signal);
          retryMs = first;
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof WhatsAppConnectionError) throw error;
          if (error instanceof GreenApiError && error.kind === "credentials") {
            throw new WhatsAppConnectionError("GREEN-API rejected the credentials. Check GREEN_API_URL, GREEN_API_INSTANCE_ID and GREEN_API_TOKEN.");
          }
          const silent = !this.account.state && error instanceof GreenApiError && (error.kind === "unclear" || error.kind === "unreachable");
          this.log(`${silent ? "GREEN-API didn't answer. Check that GREEN_API_URL is the apiUrl shown in the console, and that this Wi-Fi allows it."
            : error instanceof GreenApiError ? error.message : "Could not process a WhatsApp notification."} Retrying in ${retryMs / 1000}s.`);
          // A refused call often means the phone was unlinked: look at the account again before polling.
          if (error instanceof GreenApiError && error.kind === "refused") this.account = { state: "" };
          await pause(retryMs, signal);
          retryMs = Math.min(retryMs * 2, MAX_RETRY_MS);
        }
      }
    } finally {
      await stopOutbox?.();
    }
  }

  /** Checks the account is linked and set up for polling. False: not yet, look again shortly. */
  private async connect(signal: AbortSignal): Promise<boolean> {
    const account = await this.api.account(signal);
    if (account.state !== "authorized") {
      this.log(account.state === "notAuthorized"
        ? "WhatsApp isn't linked yet. In console.green-api.com open the instance and scan the QR code with Along's phone."
        : `WhatsApp isn't ready (state: ${/^\w+$/.test(account.state) ? account.state : "unknown"}). Checking again shortly.`);
      return false;
    }
    if (account.phone && this.options.allowedPhoneNumbers.has(account.phone)) {
      throw new WhatsAppConnectionError("The linked WhatsApp number belongs to one of the testers. Along needs its own number: WhatsApp doesn't report a person's texts to themselves as incoming.");
    }
    const settings = await this.api.settings(signal);
    if (settings.webhookUrl) {
      throw new WhatsAppConnectionError("This GREEN-API instance sends its messages to a webhook. Clear the webhook URL in console.green-api.com, wait a minute, and start again.");
    }
    // Asked for once: every change restarts the instance, and it takes minutes to show up.
    if ((!settings.incoming || !settings.state) && !this.askedForNotifications) {
      await this.api.enableNotifications(signal);
      this.askedForNotifications = true;
      this.log("Turned on incoming messages for this GREEN-API instance. It can take up to 5 minutes to apply.");
    }
    this.account = account;
    this.log("WhatsApp connected. Listening for texts.");
    await this.learnContacts(signal);
    return true;
  }

  /** Finds each known person's @lid up front, once, so their first text is recognised. Nobody is messaged. */
  private async learnContacts(signal: AbortSignal): Promise<void> {
    const manual = new Set(this.options.lids?.values());
    for (const phone of this.options.allowedPhoneNumbers) {
      if (manual.has(phone) || this.store.hasLidFor(phone)) continue;
      try {
        const { lid } = await this.api.lookUp(`${phone.slice(1)}@c.us`, signal);
        if (lid) this.store.learn(lid, phone);
      } catch (error) {
        if (signal.aborted) return;
        this.log(`Couldn't look up …${phone.slice(-4)} on WhatsApp yet. ${error instanceof GreenApiError ? error.message : ""}`.trim());
        if (error instanceof GreenApiError && error.kind === "quota") return;
      }
    }
  }

  private async take(body: Record<string, unknown>, signal: AbortSignal): Promise<void> {
    if (body.typeWebhook === "stateInstanceChanged") {
      const state = typeof body.stateInstance === "string" && /^\w+$/.test(body.stateInstance) ? body.stateInstance : "unknown";
      if (state !== this.account.state) {
        this.log(`WhatsApp state changed to ${state}.`);
        this.account = { ...this.account, state: "" };
      }
      return;
    }
    const raw = readTextNotification(body);
    const ownNumber = phoneFromWhatsAppId(record(body.instanceData).wid);
    if (ownNumber && this.account.phone && ownNumber !== this.account.phone) return;
    if (!raw || raw.sender === this.account.lid || (this.account.phone && phoneFromWhatsAppId(raw.sender) === this.account.phone)) return;
    const phone = await this.phoneOf(raw, signal);
    if (!phone || !this.options.allowedPhoneNumbers.has(phone)) return;
    // A sender is an identity, a chatId is a destination. A DM must agree on both before we act.
    if (!raw.group && raw.chatId !== raw.sender && this.knownPhone(raw.chatId) !== phone) return;
    const stored: StoredInbound = {
      chatId: raw.chatId,
      message: {
        provider: "whatsapp",
        conversationId: raw.group ? groupConversation(raw.chatId) : directConversation(phone),
        messageId: raw.messageId,
        senderId: phone,
        text: raw.group ? this.readOwnTag(raw) : raw.text,
        timestamp: raw.timestamp,
        direction: "inbound",
        chatType: raw.group ? "group" : "dm",
      },
    };
    if (this.store.accept(stored)) this.deliver(stored);
  }

  private knownPhone(id: string): string | null | undefined {
    return phoneFromWhatsAppId(id) ?? this.options.lids?.get(id) ?? this.store.phoneOf(id);
  }

  private async phoneOf(raw: RawText, signal: AbortSignal): Promise<string | undefined> {
    const known = this.knownPhone(raw.sender);
    if (known) return known;
    // A number hidden in DMs can still be visible to other members of this group.
    if (raw.group && (this.groupChecked.get(raw.chatId) ?? 0) < Date.now() - 10 * 60_000) {
      const members = await this.lookup(() => this.api.groupMembers(raw.chatId, signal));
      this.groupChecked.set(raw.chatId, Date.now());
      for (const { lid, phone } of members ?? []) {
        if (this.options.allowedPhoneNumbers.has(phone)) this.store.learn(lid, phone);
      }
      const found = this.store.phoneOf(raw.sender);
      if (found) return found;
    }
    if (known === null) return;
    const phone = (await this.lookup(() => this.api.lookUp(raw.sender, signal)))?.phone;
    this.store.learn(raw.sender, phone && this.options.allowedPhoneNumbers.has(phone) ? phone : null);
    if (!phone) this.log(`Ignored a text from WhatsApp id ${raw.sender}, which has no visible number. If it's a tester, add it to WHATSAPP_LIDS.`);
    return phone;
  }

  /** A lookup that is refused gives no answer. One that didn't get through is tried again with the message. */
  private async lookup<T>(find: () => Promise<T>): Promise<T | undefined> {
    try {
      return await find();
    } catch (error) {
      if (error instanceof GreenApiError && (error.kind === "refused" || error.kind === "quota")) return undefined;
      throw error;
    }
  }

  private readOwnTag({ text, replyTo }: RawText): string {
    const own = [this.account.phone?.slice(1), this.account.lid?.replace(/@.*/, "")].filter(Boolean);
    const stripped = own.length ? text.replace(new RegExp(`(?<![\\w@])@(?:${own.join("|")})(?!\\w)`, "g"), "") : text;
    const replying = !!replyTo && (replyTo === this.account.lid || (!!this.account.phone && phoneFromWhatsAppId(replyTo) === this.account.phone));
    return stripped !== text || replying ? addressedText(stripped, this.options.wakeWord) : text;
  }

  private deliver({ chatId, message }: StoredInbound): void {
    // Re-check after restart as well. A contact may have left the team or an alias been corrected.
    const isCurrent = () => this.options.allowedPhoneNumbers.has(message.senderId) && (message.chatType === "group"
      ? GROUP.test(chatId) && message.conversationId === groupConversation(chatId)
      : this.knownPhone(chatId) === message.senderId && message.conversationId === directConversation(message.senderId));
    if (!isCurrent()) {
      this.store.finished(chatId, message.messageId);
      return;
    }
    if (message.chatType === "group") this.store.receipts.rememberGroup(message.conversationId, this.account.phone ?? this.account.lid ?? "");
    this.handler?.({
      message,
      isCurrent,
      retryPending: true,
      unreadable: /^\{\{SWE\d{3}\}\}$/.test(message.text),
      done: () => this.store.finished(chatId, message.messageId),
      send: (text) => this.reply(chatId, message, text),
      sendFile: async (file) => (await this.attempt(() => this.api.sendFile(chatId, file))).status,
      sendTo: (phone, text) => this.sendTo(phone, text),
    });
  }

  private async reply(chatId: string, inbound: NormalizedMessage, text: string): Promise<SendResult> {
    const sent = await this.attempt(() => this.api.sendText(chatId, text));
    if (sent.status !== "accepted") return { status: sent.status };
    const { provider, conversationId } = inbound;
    return {
      status: "accepted",
      message: { provider, conversationId, messageId: sent.id, senderId: "assistant", text, timestamp: new Date().toISOString(), direction: "outbound" },
    };
  }

  /** Texts someone first. Only ever a configured number. */
  private async sendTo(phone: string, text: string): Promise<SendResult["status"]> {
    if (!this.options.allowedPhoneNumbers.has(phone)) {
      this.log("Blocked a message to a number that isn't on the contact list.");
      return "failed";
    }
    return (await this.attempt(() => this.api.sendText(`${phone.slice(1)}@c.us`, text))).status;
  }

  /** Repeats only what certainly wasn't sent. */
  private async attempt(send: () => Promise<string>, signal?: AbortSignal): Promise<{ status: "accepted"; id: string } | { status: "failed" | "uncertain"; later?: boolean }> {
    for (let tries = 1; ; tries++) {
      if (signal && (signal.aborted || this.account.state !== "authorized")) return { status: "failed", later: true };
      try {
        return { status: "accepted", id: await send() };
      } catch (error) {
        const kind = error instanceof GreenApiError ? error.kind : "unclear";
        const later = kind === "limited" || kind === "unreachable";
        if (later && tries < SEND_RETRIES) {
          await wait((this.options.retryMs ?? 1_000) * 2 ** (tries - 1), undefined, { signal }).catch(() => {});
          continue;
        }
        this.log(kind === "quota" ? "GREEN-API's plan limit is used up (the free plan allows 3 chats a month). The message was not sent."
          : error instanceof GreenApiError ? error.message : "A WhatsApp send failed.");
        return kind === "unclear" ? { status: "uncertain" } : { status: "failed", later };
      }
    }
  }

  private async sendOutbox(message: OutboxMessage, signal: AbortSignal): Promise<OutboxResult> {
    let chatId: string;
    if (message.toConversation) {
      const line = this.store.receipts.groupLine(message.toConversation);
      chatId = message.toConversation.replace(/^whatsapp:/, "");
      if (line === undefined || (line && line !== (this.account.phone ?? this.account.lid)) ||
          !GROUP.test(chatId) || groupConversation(chatId) !== message.toConversation) return "failed";
      if (!line) this.store.receipts.rememberGroup(message.toConversation, this.account.phone ?? this.account.lid ?? "");
    } else {
      if (!message.toPhone || !this.options.allowedPhoneNumbers.has(message.toPhone)) return "failed";
      chatId = `${message.toPhone.slice(1)}@c.us`;
    }
    const sent = await this.attempt(() => this.api.sendText(chatId, message.text, signal), signal);
    return sent.status === "failed" && sent.later ? "retry" : sent.status;
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await wait(ms, undefined, { signal });
  } catch {
    // Stopping: the caller checks the signal.
  }
}

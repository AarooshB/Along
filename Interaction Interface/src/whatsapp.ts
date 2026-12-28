import { setTimeout as wait } from "node:timers/promises";
import { type GreenAccount, type GreenApiClient, GreenApiError, phoneFromWhatsAppId } from "./greenApi.ts";
import type { HarnessOutbox, OutboxMessage } from "./harness.ts";
import type { IncomingMessage, Log, MessagingProvider, NormalizedMessage, SendResult } from "./messaging.ts";
import type { StoredInbound, WhatsAppStore } from "./whatsappStore.ts";

const POLL_SECONDS = 20;
const MAX_RETRY_MS = 30_000;
const SEND_RETRIES = 3;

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

interface RawText { chatId: string; sender: string; messageId: string; text: string; timestamp: string; group: boolean }

/** The text messages people send. Everything else (own messages, statuses, media, calls) is undefined. */
export function readTextNotification(body: Record<string, unknown>): RawText | undefined {
  if (body.typeWebhook !== "incomingMessageReceived") return;
  const { chatId, sender } = record(body.senderData);
  const data = record(body.messageData);
  const text = data.typeMessage === "textMessage" ? record(data.textMessageData).textMessage
    : data.typeMessage === "extendedTextMessage" || data.typeMessage === "quotedMessage" ? record(data.extendedTextMessageData).text : undefined;
  if (typeof chatId !== "string" || typeof sender !== "string" || typeof text !== "string" || !text.trim()) return;
  if (typeof body.idMessage !== "string" || !body.idMessage || typeof body.timestamp !== "number" || !Number.isFinite(body.timestamp)) return;
  const group = chatId.endsWith("@g.us");
  if (!group && !/@(?:c\.us|lid)$/.test(chatId)) return;
  if (sender === record(body.instanceData).wid) return;
  return { chatId, sender, messageId: body.idMessage, text, timestamp: new Date(body.timestamp * 1000).toISOString(), group };
}

export class WhatsAppMessagingProvider implements MessagingProvider {
  private readonly api: GreenApiClient;
  private readonly store: WhatsAppStore;
  private readonly options: WhatsAppOptions;
  private readonly log: Log;
  private handler?: (incoming: IncomingMessage) => void;
  private account: GreenAccount = { state: "" };
  private askedForNotifications = false;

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
            stopOutbox ??= this.runOutbox(signal);
          }
          const started = Date.now();
          const notification = await this.api.receive(POLL_SECONDS, signal);
          retryMs = first;
          if (!notification) {
            // An empty answer that came straight back must not turn into a tight loop.
            if (Date.now() - started < 1_000) await pause(first, signal);
            continue;
          }
          await this.take(notification.body, signal);
          // Only now: until the text is stored here, GREEN-API keeps it and offers it again.
          await this.api.remove(notification.receiptId, signal);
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
      this.askedForNotifications = true;
      await this.api.enableNotifications(signal);
      this.log("Turned on incoming messages for this GREEN-API instance. It can take up to 5 minutes to apply.");
    }
    this.account = account;
    this.log("WhatsApp connected. Listening for texts.");
    await this.learnContacts(signal);
    return true;
  }

  /** Finds each known person's @lid up front, once, so their first text is recognised. Nobody is messaged. */
  private async learnContacts(signal: AbortSignal): Promise<void> {
    for (const phone of this.options.allowedPhoneNumbers) {
      if (this.store.hasLidFor(phone)) continue;
      try {
        const { lid } = await this.api.lookUp(`${phone.slice(1)}@c.us`, signal);
        if (lid) this.store.learn(lid, phone);
      } catch (error) {
        if (signal.aborted) return;
        this.log(`Couldn't look up …${phone.slice(-4)} on WhatsApp yet. ${error instanceof GreenApiError ? error.message : ""}`.trim());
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
    if (!raw || raw.sender === this.account.lid || phoneFromWhatsAppId(raw.sender) === this.account.phone && this.account.phone) return;
    const phone = await this.phoneOf(raw, signal);
    if (!phone || !this.options.allowedPhoneNumbers.has(phone)) return;
    const stored: StoredInbound = {
      chatId: raw.chatId,
      message: {
        provider: "whatsapp",
        conversationId: raw.group ? groupConversation(raw.chatId) : directConversation(phone),
        messageId: raw.messageId,
        senderId: phone,
        text: this.readOwnTag(raw.text),
        timestamp: raw.timestamp,
        direction: "inbound",
        chatType: raw.group ? "group" : "dm",
      },
    };
    if (this.store.accept(stored)) this.deliver(stored);
  }

  private async phoneOf(raw: RawText, signal: AbortSignal): Promise<string | undefined> {
    const direct = phoneFromWhatsAppId(raw.sender);
    if (direct) return direct;
    if (!/^\d+@lid$/.test(raw.sender)) return undefined;
    const known = this.options.lids?.get(raw.sender) ?? this.store.phoneOf(raw.sender);
    if (known !== undefined) return known ?? undefined;
    if (raw.group) {
      const members = await this.lookup(() => this.api.groupMembers(raw.chatId, signal));
      for (const { lid, phone } of members ?? []) this.store.learn(lid, phone);
      const found = this.store.phoneOf(raw.sender);
      if (found) return found;
    }
    const phone = (await this.lookup(() => this.api.lookUp(raw.sender, signal)))?.phone;
    this.store.learn(raw.sender, phone ?? null);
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

  private readOwnTag(text: string): string {
    const own = [this.account.phone?.slice(1), this.account.lid?.replace(/@.*/, "")].filter(Boolean);
    return own.length ? text.replace(new RegExp(`@(?:${own.join("|")})(?!\\d)`, "g"), `@${this.options.wakeWord ?? "along"}`) : text;
  }

  private deliver({ chatId, message }: StoredInbound): void {
    this.handler?.({
      message,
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
  private async attempt(send: () => Promise<string>): Promise<{ status: "accepted"; id: string } | { status: "failed" | "uncertain"; later?: boolean }> {
    for (let tries = 1; ; tries++) {
      try {
        return { status: "accepted", id: await send() };
      } catch (error) {
        const kind = error instanceof GreenApiError ? error.kind : "unclear";
        const later = kind === "limited" || kind === "unreachable";
        if (later && tries < SEND_RETRIES) {
          await wait((this.options.retryMs ?? 1_000) * 2 ** (tries - 1));
          continue;
        }
        this.log(kind === "quota" ? "GREEN-API's plan limit is used up (the free plan allows 3 chats a month). The message was not sent."
          : error instanceof GreenApiError ? error.message : "A WhatsApp send failed.");
        return kind === "unclear" ? { status: "uncertain" } : { status: "failed", later };
      }
    }
  }

  private runOutbox(listening: AbortSignal): () => Promise<void> {
    const { outbox } = this.options;
    const stopped = new AbortController();
    const signal = AbortSignal.any([listening, stopped.signal]);
    if (!outbox) return async () => {};
    let quiet = false;
    const run = (async () => {
      while (!signal.aborted) {
        // While WhatsApp is unlinked nothing is claimed, so nothing is lost or late without saying so.
        if (this.account.state === "authorized") {
          try {
            for (const message of await outbox.claimOutbox(signal)) await this.sendOutbox(outbox, message, signal);
            quiet = false;
          } catch {
            if (!quiet && !signal.aborted) this.log("Couldn't check for reminders. Is the Agent Harness running?");
            quiet = true;
          }
        }
        await pause(this.options.outboxEveryMs ?? 5_000, signal);
      }
    })();
    return () => {
      stopped.abort();
      return run;
    };
  }

  private async sendOutbox(outbox: HarnessOutbox, message: OutboxMessage, signal: AbortSignal): Promise<void> {
    if (!this.store.beginOutbox(message.id)) {
      await outbox.reportOutbox(message.id, this.store.outboxResult(message.id), signal);
      return;
    }
    const group = message.toConversation && /^whatsapp:([\d-]+@g\.us)$/.exec(message.toConversation)?.[1];
    const phone = message.toPhone && this.options.allowedPhoneNumbers.has(message.toPhone) ? message.toPhone : undefined;
    const chatId = group || (phone && `${phone.slice(1)}@c.us`);
    const sent = chatId ? await this.attempt(() => this.api.sendText(chatId, message.text)) : { status: "failed" as const };
    const again = sent.status === "failed" && "later" in sent && sent.later;
    this.store.finishOutbox(message.id, again ? undefined : sent.status);
    this.log(`Reminder ${message.id} ${again ? "will be tried again" : sent.status}.`);
    await outbox.reportOutbox(message.id, again ? "retry" : sent.status, signal);
  }
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await wait(ms, undefined, { signal });
  } catch {
    // Stopping: the caller checks the signal.
  }
}

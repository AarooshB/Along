import { setTimeout as wait } from "node:timers/promises";
import type { HarnessOutbox, OutboxMessage, OutboxResult } from "./harness.ts";
import { addressedText, MAX_ATTACHMENT_BYTES, SendNotStartedError, SendRateLimitError, type IncomingMessage, type Log, type MessagingProvider, type SendResult } from "./messaging.ts";
import { runOutbox } from "./outbox.ts";
import { TELEGRAM_BATCH_SIZE, TelegramError, type TelegramAccount, type TelegramTarget, type TelegramTransport } from "./telegramApi.ts";
import type { TelegramInbound, TelegramMembership, TelegramStore } from "./telegramStore.ts";

import { Onboarding } from "./onboarding.ts";
import type { AiProvider, ChatTurn } from "./ollama.ts";

interface TelegramOptions {
  guest?: AiProvider;
  team?: Pick<import("./harness.ts").HttpHarnessRelay, "telegramTeam">;
  contacts: ReadonlyMap<string, string>;
  groupIds: ReadonlySet<string>;
  wakeWord: string;
  outbox?: HarnessOutbox;
  outboxEveryMs?: number;
}

const object = (v: unknown): Record<string, unknown> => v && typeof v === "object" ? v as Record<string, unknown> : {};
const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0;

function memberState(member: Record<string, unknown>): boolean | undefined {
  switch (member.status) {
    case "left": case "kicked": return false;
    case "creator": case "administrator": case "member": return true;
    case "restricted": return typeof member.is_member === "boolean" ? member.is_member : undefined;
  }
}

/** Only changes to this bot's membership can revoke the bot's own access. */
function membership(raw: unknown, bot: TelegramAccount, opts: TelegramOptions): TelegramMembership {
  if (!raw) return {};
  const change = object(raw), chat = object(change.chat), member = object(change.new_chat_member);
  const user = object(member.user);
  const active = memberState(member);
  if (user.is_bot !== true || String(user.id) !== bot.id || active === undefined) return {};
  const chatId = String(chat.id);
  if (chat.type === "private" && positive(chat.id) && !active) {
    const account = opts.contacts.get(chatId);
    if (!account) return {};
    return { blocked: { userId: chatId, account, date: positive(change.date) ? change.date * 1000 : undefined } };
  }
  if ((chat.type === "group" || chat.type === "supergroup") && !chat.is_direct_messages &&
      opts.groupIds.has(chatId) && positive(change.date)) {
    return { group: { chatId, member: active, wasMember: memberState(object(change.old_chat_member)), date: change.date * 1000 } };
  }
  return {};
}

const COMMAND = /^\/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/i;
const botNames = (bot: TelegramAccount) => [bot.username, ...(bot.aliases ?? [])];
const forBot = (name: string | undefined, bot: TelegramAccount) =>
  !name || botNames(bot).some(alias => name.toLowerCase() === alias.toLowerCase());

function commandOrText(raw: string, bot: TelegramAccount, wake: string, group: boolean, reply: boolean) {
  const command = COMMAND.exec(raw);
  if (command) {
    if (!forBot(command[2], bot)) return;
    const args = command[3] ?? "";
    switch (command[1].toLowerCase()) {
      case "start": return group ? addressedText("/help", wake) : "/start";
      case "stop": return group ? undefined : "/stop";
      case "help": return group ? addressedText("/help", wake) : "/help";
      case "along": case "ask": return group ? addressedText(args || "/help", wake) : args || "/help";
      case "remind": return group ? addressedText("remind " + args, wake) : "remind " + args;
      case "tasks": return group ? addressedText("show my tasks", wake) : "show my tasks";
      default: return;
    }
  }
  if (!group) return raw;
  // Telegram usernames consist of ASCII letters, digits and underscores. Match the full name.
  const mention = new RegExp("(?<![\\p{L}\\p{N}_@.])@(?:" + botNames(bot).join("|") + ")(?![\\p{L}\\p{N}_])", "giu");
  const text = raw.replace(mention, () => "@" + wake);
  return reply ? addressedText(text, wake) : text;
}

/** Apply the same sender and chat checks to onboarding commands and staff traffic. */
function telegramSource(raw: unknown, bot: TelegramAccount, allowFile = false) {
  const m = object(raw), from = object(m.from), chat = object(m.chat);
  if (!positive(from.id) || from.is_bot !== false || String(from.id) === bot.id || !positive(m.message_id) ||
      !positive(m.date) || m.sender_chat || m.forward_origin || m.is_automatic_forward || m.via_bot ||
      m.guest_query_id || m.sender_business_bot || m.is_from_offline || m.ephemeral_message_id ||
      m.edit_date || m.business_connection_id) return;
  const media = !!m.document || (Array.isArray(m.photo) && m.photo.length > 0);
  const text = typeof m.text === "string" ? m.text.trim() : "";
  if (media ? !allowFile || text : !text) return;
  const userId = String(from.id);
  if (!Number.isSafeInteger(chat.id)) return;
  const chatId = String(chat.id);
  const group = chat.type === "group" || chat.type === "supergroup";
  if (chat.is_direct_messages || m.direct_messages_topic) return;
  if (group ? Number(chat.id) >= 0 : chat.type !== "private" || chatId !== userId) return;
  const topicId = m.is_topic_message ? m.message_thread_id : undefined;
  if (m.is_topic_message && !positive(topicId)) return;
  const date = new Date(m.date * 1000);
  if (!Number.isFinite(date.getTime())) return;
  return { m, group, chatId, userId, topicId, date, text, media };
}

const uploadSizeError = "Please send a nonempty file up to 5 MiB.";
function attachment(m: Record<string, unknown>): NonNullable<TelegramInbound["attachment"]> {
  const caption = typeof m.caption === "string" ? m.caption.trim() : "";
  if (caption.length > 400) return { error: "Please resend the file with a caption of 400 characters or fewer." };
  const photos = !m.document && Array.isArray(m.photo) ? m.photo : undefined;
  const area = (p: Record<string, unknown>) => Number(p.width) * Number(p.height);
  // Prefer the highest-resolution rendition within the upload budget.
  const file = photos ? photos.map(object)
    .filter(p => !(Number(p.file_size) > MAX_ATTACHMENT_BYTES))
    .sort((a, b) => area(b) - area(a))[0] : object(m.document);
  if (!file || (file.file_size !== undefined && (!positive(file.file_size) || file.file_size > MAX_ATTACHMENT_BYTES))) {
    return { error: uploadSizeError };
  }
  const name = photos ? `photo-${m.message_id}.jpg` : typeof file.file_name === "string" ? file.file_name.trim() : "";
  if (!name || name.length > 180 || /[\p{Cc}\p{Cf}\\/:]/u.test(name) ||
      !/\.(?:pdf|jpe?g|png|docx|pptx|csv|xlsx|md|txt|json|markdown)$/i.test(name)) {
    return { error: "Send a named PDF, JPG, PNG, DOCX, PPTX, CSV, XLSX, Markdown, TXT or JSON file." };
  }
  if (typeof file.file_id !== "string" || !/^[\w=-]{1,1024}$/.test(file.file_id)) {
    return { error: "I couldn't identify this file. Please send it again." };
  }
  return { name, fileId: file.file_id, ...(caption ? { caption } : {}) };
}

/** Operator lookup only. Never links an account or grants group access. */
export function readTelegramSetupId(raw: unknown, bot: TelegramAccount) {
  const src = telegramSource(raw, bot);
  if (!src) return;
  const text = src.text.toLowerCase();
  if (text !== "/id" && !botNames(bot).some(name => text === "/id@" + name.toLowerCase())) return;
  return { userId: src.userId, groupId: src.group ? src.chatId : undefined };
}

/** Attachments use a separate manager-only route. Captions never become staff commands. */
export function readTelegramMessage(raw: unknown, bot: TelegramAccount, opts: TelegramOptions): TelegramInbound | undefined {
  const src = telegramSource(raw, bot, true);
  if (!src) return;
  const { m, group, chatId, userId, topicId, date } = src;
  const account = opts.contacts.get(userId);
  if (!account || (group && !opts.groupIds.has(chatId))) return;
  if (src.media && group) return;
  const reply = String(object(object(m.reply_to_message).from).id) === bot.id;
  const text = src.media ? "[Telegram file]" : commandOrText(src.text, bot, opts.wakeWord, group, reply);
  if (!text || text.length > 4096) return;
  const topic = positive(topicId) ? topicId : undefined;
  const conversationId = `telegram:${bot.id}:${chatId}${topic ? ":topic:" + topic : ""}`;
  return {
    chatId, userId, account, ...(topic ? { topicId: topic } : {}),
    ...(src.media ? { attachment: attachment(m) } : {}),
    message: {
      provider: "telegram", senderId: "tg:" + userId, text, conversationId, messageId: chatId + ":" + m.message_id,
      timestamp: date.toISOString(), direction: "inbound", chatType: group ? "group" : "dm",
    },
  };
}

function failure(error: unknown): Exclude<OutboxResult, "accepted"> {
  if (error instanceof TelegramError) {
    if (error.code === 429) return "retry";
    if (error.code >= 400 && error.code < 500 && error.code !== 408) return "failed";
  }
  // A lost HTTP response can mean the message reached Telegram. Do not blindly send it again.
  return "uncertain";
}

export class TelegramMessagingProvider implements MessagingProvider {
  private readonly api: TelegramTransport;
  private readonly store: TelegramStore;
  private readonly options: TelegramOptions;
  private readonly log: Log;
  private guestHistory = new Map<string, ChatTurn[]>();
  private guestQueue = Promise.resolve();
  private waiting = 0;
  private readonly activeTyping = new Map<string, AbortController>();

  // Guests never enter staff routing, subscriptions, memory or the business tool registry.
  private guestReply(raw: unknown, bot: TelegramAccount, signal: AbortSignal) {
    const ai = this.options.guest;
    if (!ai || this.waiting >= 12) return;
    const src = telegramSource(raw, bot);
    if (!src || +src.date < (bot.connectedAt ?? Date.now()) - 1000) return;
    const { m, group, userId, chatId, topicId } = src;
    if (this.options.contacts.has(userId) && (!group || this.options.groupIds.has(chatId))) return;
    const wake = this.options.wakeWord;
    const reply = String(object(object(m.reply_to_message).from).id) === bot.id;
    const text = !group && readTelegramSetupId(raw, bot) ? "/id" : commandOrText(src.text, bot, wake, group, reply);
    if (!text) return;
    const words = text.toLowerCase().split(/[ ,:;!?.]+/);
    if (group && !words.includes("@" + wake.toLowerCase()) && words[0] !== wake.toLowerCase()) return;
    const prompt = text.replace("@" + wake, "").trim().slice(0, 2000);
    const target = { chatId, topicId: positive(topicId) ? topicId : undefined };
    const key = JSON.stringify([chatId, target.topicId, userId]);
    this.waiting++;
    this.guestQueue = this.guestQueue.then(async () => {
      if (signal.aborted) return;
      const turns = this.guestHistory.get(key) ?? [];
      const question: ChatTurn = { role: "user", content: prompt };
      let answer: string;
      if (prompt === "/id") {
        answer = "Your Telegram user ID is " + userId + ".";
      } else if (prompt === "/stop") {
        this.guestHistory.delete(key);
        answer = "Cleared your demo history here.";
      } else if (!prompt || ["/start", "/help"].includes(prompt)) {
        answer = "Hi! I’m Along. Ask me a question or tag me in a group. Public demo chats have no access to staff records or actions." + (this.options.team && !group ? " Work at Crunch Tutor? Send /onboard." : "");
      } else {
        try {
          answer = (await ai.generate([...turns, question], signal)).slice(0, 4000);
        } catch {
          answer = "The local demo is offline. Please try again later.";
        }
      }
      if (signal.aborted) return;
      await this.api.send(target, answer, signal);
      if (prompt && !prompt.startsWith("/")) {
        if (this.guestHistory.size >= 100) this.guestHistory.delete(this.guestHistory.keys().next().value!);
        this.guestHistory.set(key, [...turns, question, { role: "assistant" as const, content: answer }].slice(-6));
      }
    }).catch(() => this.log("Telegram demo reply failed.")).finally(() => { this.waiting--; });
  }

  private onboarding = new Onboarding();
  private dynamic = new Set<string>();

  private async teamRequest(command: object, signal: AbortSignal) {
    const result = await this.options.team!.telegramTeam(command, signal);
    const contacts = new Map(this.options.contacts);
    for (const id of this.dynamic) contacts.delete(id);
    this.dynamic.clear();
    for (const [id, account] of result.contacts) {
      if (contacts.has(id)) continue;
      contacts.set(id, account);
      this.dynamic.add(id);
    }
    for (const [id, action] of this.activeTyping) {
      if (contacts.get(id) !== this.options.contacts.get(id)) action.abort();
    }
    this.options.contacts = contacts;
    return result.reply;
  }

  private readonly configuredGroups: ReadonlySet<string>;

  private loadGroups(bot: TelegramAccount) {
    const ids = new Set(this.configuredGroups);
    for (const [user, account] of this.options.contacts) {
      if (account === "crunch-manager") {
        for (const chat of this.store.staffGroups(bot.id, user)) ids.add(chat);
      }
    }
    this.options.groupIds = ids;
  }

  private async groupSetup(src: NonNullable<ReturnType<typeof telegramSource>>, bot: TelegramAccount, signal: AbortSignal) {
    const cmd = /^\/(setup|disconnect)(?:@(\w+))?$/i.exec(src.text);
    if (!forBot(cmd?.[2], bot)) return false;
    const manager = this.options.contacts.get(src.userId) === "crunch-manager";
    if (!cmd && (!manager || this.options.groupIds.has(src.chatId))) return false;
    if (!cmd) {
      const text = commandOrText(src.text, bot, this.options.wakeWord, true,
        String(object(object(src.m.reply_to_message).from).id) === bot.id);
      if (!text || !(text.toLowerCase().includes("@" + this.options.wakeWord.toLowerCase()) ||
        /^(?:along\b|remind (?:us|me|everyone)\b|set a reminder\b)/i.test(text))) return false;
    }
    if (+src.date < Date.now() - 900000) return true;
    let answer = "Only the linked manager can change staff group access.";
    if (manager && !cmd) {
      answer = "Staff actions are off here. In a staff-only group, send /setup@" + bot.username +
        " to enable them and share group history with staff. Then repeat your request.";
    } else if (manager && this.configuredGroups.has(src.chatId)) {
      answer = "Staff access is enabled in server settings. Remove this group there to disconnect.";
    } else if (manager) {
      const enable = cmd![1].toLowerCase() === "setup";
      this.store.setStaffGroup(bot.id, src.userId, src.chatId, enable);
      this.loadGroups(bot);
      this.store.bindContacts(this.options.contacts, +src.date, { botId: bot.id, groupIds: this.options.groupIds });
      answer = enable ? "Staff group enabled. Group history is shared with staff. Try /remind@" + bot.username +
        " us in 5 minutes to check in. Turn off with /disconnect@" + bot.username : "Staff group disconnected.";
    }
    try {
      await this.api.send({ chatId: src.chatId, topicId: positive(src.topicId) ? src.topicId : undefined }, answer, signal);
    } catch { this.log("Could not confirm Telegram group setup."); }
    return true;
  }

  private async teamUpdate(raw: unknown, bot: TelegramAccount, signal: AbortSignal): Promise<boolean> {
    if (!this.options.team) return false;
    const src = telegramSource(raw, bot);
    if (!src) return false;
    if (src.group) return this.groupSetup(src, bot, signal);
    const command = COMMAND.exec(src.text);
    if (!forBot(command?.[2], bot)) return false;
    const verb = command?.[1].toLowerCase(), arg = command?.[3] ?? "", sender = src.userId;
    const op = verb && /^(onboard|join|add|remove|team|id)$/.test(verb) && /^[a-z0-9_-]{0,32}$/i.test(arg) ? verb : undefined;
    if (+src.date < Date.now() - 900000) return !!op;
    const from = object(src.m.from);
    const name = [from.first_name, from.last_name].filter(v => typeof v === "string").join(" ").trim();
    // Let /stop and /start (including bot-addressed forms) end the draft and
    // continue to the ordinary subscription path, even with an invite payload.
    const formCommand = op ?? (verb === "start" || verb === "stop" || verb === "cancel" ? verb : undefined);
    const step = this.onboarding.read(sender, formCommand ? "/" + formCommand : src.text, name, this.options.contacts.get(sender) === "crunch-manager");
    if (!step && !op) return false;
    let answer: string;
    try {
      if (step && "reply" in step) answer = step.reply;
      else if (op === "id") answer = "Your Telegram user ID is " + sender + ".";
      else {
        answer = await this.teamRequest(step ? { op: "join", sender, ...step.details } : { op, sender, arg }, signal);
        this.store.bindContacts(this.options.contacts, Math.ceil(Date.now() / 1000) * 1000);
      }
    } catch {
      answer = "I couldn’t check team access. Please retry or ask the manager to check /team.";
    }
    const target = { chatId: sender, topicId: positive(src.topicId) ? src.topicId : undefined };
    try { await this.api.send(target, answer.slice(0, 4096), signal); }
    catch { this.log("Could not confirm Telegram team command."); }
    return true;
  }

  private handler?: (incoming: IncomingMessage) => void;

  constructor(api: TelegramTransport, store: TelegramStore, options: TelegramOptions, log: Log) {
    this.api = api;
    this.store = store;
    this.options = { ...options };
    this.configuredGroups = options.groupIds;
    this.log = log;
  }

  onMessage(handler: (incoming: IncomingMessage) => void): void {
    this.handler = handler;
  }

  async start(signal: AbortSignal) {
    if (!this.handler) throw new Error("Register a handler before starting Telegram.");
    let bot: TelegramAccount | undefined;
    let retryMs = 1000;
    let caughtUp = false, started = false;
    const available = () => caughtUp && !signal.aborted;
    const pending = this.store.unfinished();
    // Only newly received staff DMs may show feedback. A recovered turn never acquires a fresh opt-in.
    const live = new WeakMap<TelegramInbound, () => boolean>();
    let stopOutbox: (() => Promise<void>) | undefined;
    try {
      while (!signal.aborted) {
        try {
          if (!bot) {
            const connected = await this.api.connect(signal);
            if (this.options.team) {
              await this.teamRequest({ op: "sync" }, signal);
              this.loadGroups(connected);
            }
            this.store.bindContacts(this.options.contacts, connected.connectedAt, {
              botId: connected.id, groupIds: this.options.groupIds,
            });
            bot = connected;
          }
          const start = Date.now();
          const updates = await this.api.updates(this.store.offset(), signal, !caughtUp);
          // Apply subscriptions for the whole backlog before replaying pending DMs
          // or sending proactive messages. The user could have stopped while offline.
          for (const update of updates.sort((a, b) => a.update_id - b.update_id)) {
            if (signal.aborted) return;
            const fresh = update.update_id >= (this.store.offset() ?? 0);
            if (fresh && this.options.team && await this.teamUpdate(update.message, bot, signal)) {
              this.store.accept(bot.id, update.update_id);
              continue;
            }
            const item = this.store.inCurrentRoom(readTelegramMessage(update.message, bot, this.options));
            const change = membership(update.my_chat_member, bot, this.options);
            if (this.store.accept(bot.id, update.update_id, item, change) && item) {
              pending.push(item);
              const permitted = this.typingConsent(item, bot, available);
              if (permitted) live.set(item, permitted);
            } else if (fresh && !item && this.options.guest) this.guestReply(update.message, bot, signal);
            if (fresh && change.blocked) this.activeTyping.get(change.blocked.userId)?.abort();
          }
          retryMs = 1000;
          caughtUp = updates.length < TELEGRAM_BATCH_SIZE;
          if (!caughtUp) continue;
          if (signal.aborted) return;
          if (pending.length) {
            const ready = this.store.readyUsers(this.options.contacts);
            for (const item of pending) this.deliver(item, bot, signal, ready, live.get(item));
            pending.length = 0;
          }
          if (!started) {
            started = true;
            this.log(this.options.guest ? "Telegram connected. Public demo enabled." : "Telegram connected. Listening for staff texts.");
            if (this.options.groupIds.size && !bot.seesGroups) {
              this.log("Group privacy is enabled. Use /along@" + bot.username + " or reply to the bot. Passive questions may be hidden.");
            }
            if (this.options.groupIds.size && bot.canJoinGroups === false) {
              this.log("Telegram group joins are disabled. Enable groups in BotFather before adding the bot to staff chats.");
            }
            if (bot.privateTopics) {
              this.log("Private topic replies stay in their thread. /stop covers all private topics for this bot.");
            }
            if (this.options.outbox) {
              const connected = bot;
              stopOutbox = runOutbox({
                outbox: this.options.outbox, receipts: this.store.receipts, everyMs: this.options.outboxEveryMs,
                ready: available, send: (m, s) => this.sendOutbox(m, connected, s, available),
              }, signal, this.log);
            }
          }
          if (!updates.length && Date.now() - start < 1000) await wait(1000, undefined, { signal });
        } catch (error) {
          caughtUp = false;
          if (signal.aborted) return;
          if (error instanceof TelegramError && [401, 404, 409].includes(error.code)) throw error;
          const delay = Math.max(retryMs, error instanceof TelegramError ? error.retryAfterMs : 0);
          this.log("Telegram polling interrupted. Retrying in " + Math.ceil(delay / 1000) + " seconds.");
          await wait(delay, undefined, { signal }).catch(() => {});
          retryMs = Math.min(30_000, retryMs * 2);
        }
      }
    } finally {
      caughtUp = false;
      for (const action of this.activeTyping.values()) action.abort();
      await stopOutbox?.();
    }
  }

  private typingConsent(item: TelegramInbound, bot: TelegramAccount, available: () => boolean) {
    const { message, userId, account, attachment } = item;
    if (message.chatType !== "dm" || !this.api.typing) return;
    if (message.text === "/stop") this.activeTyping.get(userId)?.abort();
    if (message.text.startsWith("/") || (attachment && "error" in attachment) ||
        Date.parse(message.timestamp) < (bot.connectedAt ?? 0) - 1000) return;
    // Capture before queueing. A /stop followed by /start is a different subscription.
    try {
      const version = this.store.subscription(userId, account);
      if (version !== undefined) return () => available() && this.store.subscription(userId, account) === version;
    } catch { /* Missing consent suppresses the indicator, never the reply. */ }
  }

  private showTyping(target: TelegramTarget, permitted: () => boolean, listener: AbortSignal, turn: AbortSignal) {
    const control = new AbortController();
    const signal = AbortSignal.any([listener, turn, control.signal]);
    // Telegram clears typing after at most five seconds. Refresh serially for about a minute at most.
    let remaining = 15;
    let timer: NodeJS.Timeout;
    const refresh = async () => {
      try {
        if (signal.aborted || !permitted()) return control.abort();
        // The engine serializes by topic, while Telegram's chat limits span all topics.
        const active = this.activeTyping.get(target.chatId);
        if (!active || active === control) {
          this.activeTyping.set(target.chatId, control);
          await this.api.typing!(target, signal);
        }
        if (!signal.aborted && --remaining > 0) timer = setTimeout(refresh, 4000);
        else control.abort();
      } catch {
        // Feedback is optional. A rejected hint must not retry, revoke access, or affect delivery.
        control.abort();
      }
    };
    if (!signal.aborted) {
      timer = setTimeout(refresh, 1300);
      signal.addEventListener("abort", () => {
        clearTimeout(timer);
        if (this.activeTyping.get(target.chatId) === control) this.activeTyping.delete(target.chatId);
      }, { once: true });
    }
    return () => control.abort();
  }

  private deliver(item: TelegramInbound, bot: TelegramAccount, signal: AbortSignal, ready: readonly string[], live?: () => boolean) {
    const { message, account, userId, chatId, topicId, attachment } = item;
    const group = message.chatType === "group";
    const inRoom = () => this.options.groupIds.has(chatId) && this.store.receipts.groupLine(message.conversationId) === bot.id;
    const isCurrent = () => this.store.currentBinding(item) && account === this.options.contacts.get(userId) &&
      message.conversationId.startsWith("telegram:" + bot.id + ":") && (group ? inRoom() : chatId === userId);
    if (!isCurrent() || (attachment && group)) {
      this.store.finished(message);
      return;
    }
    const target = { chatId, topicId };
    const noteBlock = (error: unknown, subscription: string | undefined) => {
      // A delayed failure from the old subscription cannot revoke a later /start.
      if (subscription !== undefined && error instanceof TelegramError && error.code === 403 &&
          isCurrent() && this.store.subscription(userId, account) === subscription) this.store.revoke(userId);
    };
    this.handler!({
      message: { ...message, telegramReady: ready },
      isCurrent,
      onProcessing: live && ((turn) => this.showTyping(target, () => live() && isCurrent(), signal, turn)),
      retryPending: true,
      canSend: () => !signal.aborted,
      done: () => { if (!signal.aborted) this.store.finished(message); },
      ...(attachment ? { readFile: async (turn: AbortSignal) => {
        if ("error" in attachment) return attachment;
        const { name, fileId, caption } = attachment;
        const deadline = AbortSignal.any([signal, turn]);
        try {
          if (!this.api.downloadFile) throw new TelegramError(0);
          const bytes = await this.api.downloadFile(fileId, deadline);
          return { name, caption, bytes };
        } catch (error) {
          deadline.throwIfAborted();
          return { error: error instanceof TelegramError && error.code === 413
            ? uploadSizeError : "I couldn't download that file from Telegram. Please send it again." };
        }
      } } : {}),
      send: async (text): Promise<SendResult> => {
        const subscription = group ? undefined : this.store.subscription(userId, account);
        try {
          // One reply receipt covers one Bot API send. Use a file for long private answers.
          const long = text.length > 4096;
          const content = !long ? text : group ? text.slice(0, 3950) + "\n… Ask in a DM for the full answer."
            : { name: "along-reply.txt", mimeType: "text/plain", bytes: Buffer.from(text) };
          if (!isCurrent()) return { status: "failed" };
          const sent = await this.api.send(target, content, signal, isCurrent);
          return { status: "accepted", message: {
            ...message, direction: "outbound", senderId: "tg:" + bot.id, text,
            timestamp: sent.date, messageId: chatId + ":" + sent.id,
          } };
        } catch (error) {
          if (error instanceof SendNotStartedError) throw error;
          if (error instanceof TelegramError && error.code === 429) throw new SendRateLimitError(error.retryAfterMs);
          noteBlock(error, subscription);
          return { status: failure(error) === "uncertain" ? "uncertain" : "failed" };
        }
      },
      ...(!group ? { sendFile: async (file) => {
        const subscription = this.store.subscription(userId, account);
        try {
          await this.api.send(target, file, signal, () => !signal.aborted && isCurrent());
          return "accepted";
        } catch (error) {
          noteBlock(error, subscription);
          return failure(error) === "uncertain" ? "uncertain" : "failed";
        }
      } } : {}),
    });
  }

  private async sendOutbox(m: OutboxMessage, bot: TelegramAccount, signal: AbortSignal, available: () => boolean): Promise<OutboxResult> {
    let target: TelegramTarget;
    let unavailable: () => "failed" | "paused" | undefined;
    if (m.toTelegramUserId) {
      const id = m.toTelegramUserId;
      const account = this.options.contacts.get(id);
      if (!account) return "failed";
      const skipped = m.recurring ? "paused" : "failed";
      const consent = this.store.outboxConsent(id, account, m.scheduledAt);
      if (typeof consent === "string") return consent === "paused" ? skipped : "failed";
      unavailable = () => {
        if (account !== this.options.contacts.get(id)) return "failed";
        const current = this.store.outboxConsent(id, account, m.scheduledAt);
        if (typeof current === "string") return current === "paused" ? skipped : "failed";
        if (consent.version !== current.version) return skipped;
      };
      target = { chatId: id };
    } else {
      const room = m.toConversation ?? "";
      const dest = /^telegram:(\d+):(-[1-9]\d*)(?::membership:\d+)?(?::topic:([1-9]\d*))?$/.exec(room);
      if (!dest || dest[1] !== bot.id || !this.options.groupIds.has(dest[2]) || this.store.receipts.groupLine(room) !== bot.id) return "failed";
      unavailable = () => this.options.groupIds.has(dest[2]) && this.store.receipts.groupLine(room) === bot.id ? undefined : "failed";
      target = { chatId: dest[2], ...(dest[3] ? { topicId: Number(dest[3]) } : {}) };
    }
    let withheld: "retry" | "failed" | "paused" | undefined;
    try {
      await this.api.send(target, m.text, signal, () => {
        // A connection loss while waiting for a rate limit may hide a new /stop.
        withheld = available() ? unavailable() : "retry";
        return !withheld;
      });
      return "accepted";
    } catch (error) {
      if (withheld) return withheld;
      if (error instanceof SendNotStartedError) return "retry";
      if (m.toTelegramUserId && error instanceof TelegramError && error.code === 403) {
        const denied = unavailable();
        if (denied) return denied;
        this.store.revoke(m.toTelegramUserId);
      }
      return failure(error);
    }
  }
}

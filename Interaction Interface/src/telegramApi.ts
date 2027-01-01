import { setTimeout as wait } from "node:timers/promises";
import { MAX_ATTACHMENT_BYTES, SendNotStartedError, type OutboundFile } from "./messaging.ts";

export type TelegramAccount = {
  id: string; username: string; aliases?: readonly string[];
  seesGroups: boolean; privateTopics?: boolean; canJoinGroups?: boolean;
  /** First whole second after Telegram confirmed the connection, as Unix milliseconds. */
  connectedAt?: number;
};
export type TelegramTarget = { chatId: string; topicId?: number };
export type TelegramUpdate = { update_id: number; message?: unknown; my_chat_member?: unknown };
export type TelegramSent = { id: string; date: string };
export const TELEGRAM_BATCH_SIZE = 50;

export class TelegramError extends Error {
  readonly code: number;
  readonly retryAfterMs: number;
  constructor(code: number, retryAfterMs = 0) {
    // The bot token is embedded in every request URL. Never surface a fetch error, URL or response body.
    super(code === 401 || code === 404 ? "Telegram rejected the bot token."
      : code === 409 ? "Telegram already has a webhook or another poller for this bot. Use a dedicated bot."
      : code === 429 ? "Telegram asked Along to slow down." : "Telegram did not confirm the request.");
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}

export interface TelegramTransport {
  connect(signal: AbortSignal): Promise<TelegramAccount>;
  updates(offset: number | undefined, signal: AbortSignal, catchingUp?: boolean): Promise<TelegramUpdate[]>;
  typing?(target: TelegramTarget, signal: AbortSignal): Promise<void>;
  downloadFile?(fileId: string, signal: AbortSignal): Promise<Buffer>;
  send(target: TelegramTarget, content: string | OutboundFile, signal: AbortSignal, permitted?: () => boolean): Promise<TelegramSent>;
}

const asRecord = (v: unknown): Record<string, unknown> => v && typeof v === "object" ? v as Record<string, unknown> : {};
const username = (v: unknown): v is string => typeof v === "string" && /^\w{1,64}$/.test(v);
const addressOf = (target: TelegramTarget) => ({ chat_id: target.chatId, ...(target.topicId ? { message_thread_id: target.topicId } : {}) });

/** Fixed-origin Bot API client. No web server, webhook, paid broadcasting or model-supplied URL. */
export class TelegramApi implements TelegramTransport {
  readonly #token: string;
  private readonly request: typeof fetch;
  private readonly nextChat = new Map<string, number>();
  private nextBot = 0;
  private nextTyping = 0;
  constructor(token: string, request: typeof fetch = fetch) {
    this.#token = token;
    this.request = request;
  }

  private async post(method: string, payload: object, signal: AbortSignal, timeout = 20_000) {
    try {
      const form = payload instanceof FormData;
      const response = await this.request("https://api.telegram.org/bot" + this.#token + "/" + method, {
        method: "POST", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
        ...(form ? { body: payload } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) }),
      });
      const envelope = asRecord(await response.json().catch(() => null));
      if (!response.ok || envelope.ok !== true) {
        const code = typeof envelope.error_code === "number" ? envelope.error_code : response.ok ? 0 : response.status;
        const retry = asRecord(envelope.parameters).retry_after;
        throw new TelegramError(code, typeof retry === "number" && retry > 0 ? retry * 1000 : 0);
      }
      return { result: envelope.result, date: response.headers.get("date") };
    } catch (error) {
      if (error instanceof TelegramError) throw error;
      throw new TelegramError(0);
    }
  }

  async displayName(id: string, signal: AbortSignal): Promise<string> {
    const chat = asRecord((await this.post("getChat", { chat_id: id }, signal)).result);
    if (chat.type !== "private" || String(chat.id) !== id) throw new TelegramError(0);
    const name = [chat.first_name, chat.last_name].filter(v => typeof v === "string").join(" ")
      .normalize("NFKC").replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/g, " ").trim();
    if (!name || name.length > 100 || /[<>{}]/.test(name)) throw new TelegramError(0);
    return name;
  }

  async downloadFile(fileId: string, signal: AbortSignal): Promise<Buffer> {
    const file = asRecord((await this.post("getFile", { file_id: fileId }, signal)).result);
    const path = file.file_path;
    if (typeof path !== "string" || !/^(?:[\w-]+\/)+[\w-]+(?:\.[\w-]+)*$/.test(path)) throw new TelegramError(0);
    if (Number(file.file_size) > MAX_ATTACHMENT_BYTES) throw new TelegramError(413);
    try {
      const response = await this.request("https://api.telegram.org/file/bot" + this.#token + "/" + path, {
        method: "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      });
      if (!response.ok || !response.body || Number(response.headers.get("content-length")) > MAX_ATTACHMENT_BYTES) {
        await response.body?.cancel();
        throw new TelegramError(response.ok ? 413 : response.status);
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_ATTACHMENT_BYTES) throw new TelegramError(413);
        chunks.push(chunk);
      }
      if (!size || (file.file_size !== undefined && size !== file.file_size)) throw new TelegramError(0);
      return Buffer.concat(chunks, size);
    } catch (error) {
      // Fetch and stream exceptions may contain the private file URL.
      if (error instanceof TelegramError) throw error;
      throw new TelegramError(0);
    }
  }

  async connect(signal: AbortSignal): Promise<TelegramAccount> {
    const me = asRecord((await this.post("getMe", {}, signal)).result);
    if (me.is_bot !== true || !Number.isSafeInteger(me.id) || String(me.id) !== this.#token.split(":")[0] || !username(me.username)) {
      throw new TelegramError(401);
    }
    const info = await this.post("getWebhookInfo", {}, signal);
    if (asRecord(info.result).url !== "") throw new TelegramError(409);
    // Match the provider's second-resolution message dates, even if the local clock differs.
    const date = Date.parse(info.date ?? "");
    return {
      id: String(me.id), username: me.username, seesGroups: me.can_read_all_group_messages === true,
      connectedAt: Number.isFinite(date) ? date + 1000 : Date.now(),
      aliases: Array.isArray(me.active_usernames) ? me.active_usernames.filter(username).filter(name => name !== me.username) : [],
      privateTopics: me.has_topics_enabled === true, canJoinGroups: me.can_join_groups !== false,
    };
  }

  async updates(offset: number | undefined, signal: AbortSignal, catchingUp = false): Promise<TelegramUpdate[]> {
    const { result } = await this.post("getUpdates", {
      offset, timeout: catchingUp ? 1 : 25, limit: TELEGRAM_BATCH_SIZE, allowed_updates: ["message", "my_chat_member"],
    }, signal, 35_000);
    if (!Array.isArray(result) || result.some((u) => !Number.isSafeInteger(u?.update_id) || u.update_id < 0)) throw new TelegramError(0);
    return result;
  }

  private async pace(chatId: string, signal: AbortSignal) {
    // Check the shared cooldown again after every wait. A different send may have
    // met a rate limit while this one was waiting for its chat's turn.
    for (;;) {
      const now = Date.now();
      const delay = Math.max(this.nextBot, this.nextChat.get(chatId) ?? 0) - now;
      if (delay > 15_000) throw new TelegramError(429, delay);
      if (delay > 0) {
        await wait(delay, undefined, { signal });
        continue;
      }
      this.nextChat.set(chatId, now + (chatId.startsWith("-") ? 3100 : 1050));
      this.nextBot = now + 40;
      return;
    }
  }

  /** Skip feedback during a cooldown. Never queue it behind messages or reserve a send slot. */
  async typing(target: TelegramTarget, signal: AbortSignal): Promise<void> {
    const now = Date.now();
    if (signal.aborted || now < Math.max(this.nextTyping, this.nextBot, this.nextChat.get(target.chatId) ?? 0)) return;
    this.nextTyping = now + 100;
    try {
      const { result } = await this.post("sendChatAction", { ...addressOf(target), action: "typing" }, signal, 2000);
      if (result !== true) throw new TelegramError(0);
    } catch (error) {
      if (error instanceof TelegramError && error.code === 429) {
        this.nextTyping = Math.max(this.nextTyping, Date.now() + (error.retryAfterMs || 3000));
      }
      throw error;
    }
  }

  async send(target: TelegramTarget, content: string | OutboundFile, signal: AbortSignal, permitted?: () => boolean): Promise<TelegramSent> {
    const address = addressOf(target);
    let payload: object, method: string;
    if (typeof content === "string") {
      if (!content.trim() || content.length > 4096) throw new TelegramError(400);
      payload = { ...address, text: content, link_preview_options: { is_disabled: true } };
      method = "sendMessage";
    } else {
      const form = new FormData();
      for (const [key, value] of Object.entries(address)) form.set(key, String(value));
      form.set("document", new Blob([new Uint8Array(content.bytes)], { type: content.mimeType }), content.name);
      method = "sendDocument";
      payload = form;
    }
    // Only Telegram's explicit rate-limit rejection is safe to repeat automatically.
    for (let attempt = 1; ; attempt++) {
      // Only an interruption before the POST can safely release a receipt.
      // An abort inside post() still has an unknown delivery outcome.
      try {
        await this.pace(target.chatId, signal);
        signal.throwIfAborted();
      } catch (error) {
        if (signal.aborted) throw new SendNotStartedError();
        throw error;
      }
      // /stop can arrive during rate limiting or after a rejected first attempt.
      if (permitted && !permitted()) throw new TelegramError(403);
      try {
        const result = asRecord((await this.post(method, payload, signal)).result);
        if (!Number.isSafeInteger(result.message_id) || String(asRecord(result.chat).id) !== target.chatId ||
            (target.topicId && result.message_thread_id !== target.topicId)) throw new TelegramError(0);
        const sent = Number(result.date) * 1000;
        return { id: String(result.message_id), date: new Date(Number.isFinite(sent) ? sent : Date.now()).toISOString() };
      } catch (error) {
        if (!(error instanceof TelegramError) || error.code !== 429) throw error;
        const ms = error.retryAfterMs || 3000;
        this.nextBot = Math.max(this.nextBot, Date.now() + ms);
        // The engine can release a rejected reply receipt while it waits. Outbox
        // messages get one short retry here before the server reschedules them.
        if (!permitted || attempt >= 2 || ms > 15_000) throw error;
      }
    }
  }
}

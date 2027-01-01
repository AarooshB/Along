import type { OutboundFile } from "./messaging.ts";

/**
 * GREEN-API's HTTP calls (https://green-api.com/en/docs/api/). The token is part of every URL, so nothing here
 * ever logs or throws a URL, a response body or the original network error.
 */
export interface GreenApiCredentials {
  readonly apiUrl: string;
  readonly mediaUrl: string;
  readonly instanceId: string;
  readonly token: string;
}

/** refused = the request was rejected; limited = try later, not done; unreachable = never got there; unclear = may have worked. */
export type GreenApiFailure = "credentials" | "refused" | "quota" | "limited" | "unreachable" | "unclear";

export class GreenApiError extends Error {
  readonly kind: GreenApiFailure;
  readonly status: number | undefined;
  constructor(kind: GreenApiFailure, method: string, status?: number) {
    super(`GREEN-API ${method} failed: ${kind}${status ? ` (HTTP ${status})` : ""}.`);
    this.kind = kind;
    this.status = status;
  }
}

export interface GreenNotification { readonly receiptId: number; readonly body: Record<string, unknown> }
export interface GreenAccount { readonly state: string; readonly phone?: string; readonly lid?: string }
export interface GreenSettings { readonly webhookUrl: string; readonly incoming: boolean; readonly state: boolean }

const NEVER_CONNECTED = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);
const LID = /^\d+@lid$/;
const record = (value: unknown): Record<string, unknown> => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {});
const string = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** "79001234567@c.us", 79001234567 or "+7900…" → "+79001234567". Anything else (an @lid, a group) is undefined. */
export function phoneFromWhatsAppId(id: unknown): string | undefined {
  const digits = /^\+?([1-9]\d{6,14})(?:@c\.us)?$/.exec(string(id).trim())?.[1];
  return digits ? `+${digits}` : undefined;
}

export class GreenApiClient {
  private readonly credentials: GreenApiCredentials;
  private readonly request: typeof fetch;

  constructor(credentials: GreenApiCredentials, request: typeof fetch = fetch) {
    this.credentials = credentials;
    this.request = request;
  }

  /** Waits up to `seconds` for the next notification. Undefined when the queue stayed empty. */
  async receive(seconds: number, signal: AbortSignal): Promise<GreenNotification | undefined> {
    const data = record(await this.call("GET", "receiveNotification", { query: `?receiveTimeout=${seconds}`, signal, timeoutMs: (seconds + 15) * 1000 }));
    if (typeof data.receiptId !== "number" || !Number.isSafeInteger(data.receiptId)) return;
    const body = record(data.body);
    const instance = string(record(body.instanceData).idInstance);
    return { receiptId: data.receiptId, body: instance && instance !== this.credentials.instanceId ? {} : body };
  }

  async remove(receiptId: number, signal: AbortSignal): Promise<void> {
    const result = record(await this.call("DELETE", "deleteNotification", { suffix: `/${receiptId}`, signal }));
    if (result.result === false) throw new GreenApiError("unclear", "deleteNotification");
  }

  async account(signal: AbortSignal): Promise<GreenAccount> {
    const data = record(await this.call("GET", "getWaSettings", { signal }));
    const lid = string(data.chatId);
    return { state: string(data.stateInstance), phone: phoneFromWhatsAppId(data.phone), ...(LID.test(lid) ? { lid } : {}) };
  }

  async settings(signal: AbortSignal): Promise<GreenSettings> {
    const data = record(await this.call("GET", "getSettings", { signal }));
    return { webhookUrl: string(data.webhookUrl).trim(), incoming: data.incomingWebhook === "yes", state: data.stateWebhook === "yes" };
  }

  /** Turns on the notifications the listener reads. The instance restarts to apply it. */
  async enableNotifications(signal: AbortSignal): Promise<void> {
    const result = record(await this.call("POST", "setSettings", { body: { incomingWebhook: "yes", stateWebhook: "yes" }, signal }));
    if (result.saveSettings === false) throw new GreenApiError("refused", "setSettings");
  }

  /** Looks a person up by phone or @lid. Sends them nothing. */
  async lookUp(chatId: string, signal: AbortSignal): Promise<{ lid?: string; phone?: string }> {
    const data = record(await this.call("POST", "checkWhatsapp", { body: { chatId }, signal }));
    if (data.existsWhatsapp === false) return {};
    const lid = string(data.chatId);
    // CheckWhatsapp examples also use a single bracketed address. Never pick from a list.
    const phone = phoneFromWhatsAppId(string(data.phoneNumber).replace(/^\[(\d+@c\.us)\]$/, "$1"));
    if (LID.test(chatId) ? lid && lid !== chatId : phone && phone !== phoneFromWhatsAppId(chatId)) return {};
    return { ...(LID.test(lid) ? { lid } : {}), ...(phone ? { phone } : {}) };
  }

  /** The @lid → phone pairs WhatsApp shows for a group's members. */
  async groupMembers(groupId: string, signal: AbortSignal): Promise<{ lid: string; phone: string }[]> {
    const { participants } = record(await this.call("POST", "getGroupData", { body: { groupId }, signal }));
    return (Array.isArray(participants) ? participants : []).flatMap((entry) => {
      const { id, lid, phoneNumber } = record(entry);
      const known = [lid, id].map(string).find((value) => LID.test(value));
      const phone = phoneFromWhatsAppId(phoneNumber) ?? phoneFromWhatsAppId(id);
      return known && phone ? [{ lid: known, phone }] : [];
    });
  }

  async sendText(chatId: string, message: string, signal?: AbortSignal): Promise<string> {
    return this.sentId("sendMessage", await this.call("POST", "sendMessage", { body: { chatId, message }, signal }));
  }

  async sendFile(chatId: string, file: OutboundFile, signal?: AbortSignal): Promise<string> {
    const form = new FormData();
    form.set("chatId", chatId);
    form.set("fileName", file.name);
    form.set("file", new Blob([new Uint8Array(file.bytes)], { type: file.mimeType }), file.name);
    return this.sentId("sendFileByUpload", await this.call("POST", "sendFileByUpload", { form, signal, media: true, timeoutMs: 60_000 }));
  }

  private sentId(method: string, data: unknown): string {
    const id = string(record(data).idMessage);
    if (!id) throw new GreenApiError("unclear", method);
    return id;
  }

  private async call(verb: string, method: string, options: {
    body?: object; form?: FormData; query?: string; suffix?: string; signal?: AbortSignal; timeoutMs?: number; media?: boolean;
  } = {}): Promise<unknown> {
    const { apiUrl, mediaUrl, instanceId, token } = this.credentials;
    const url = `${options.media ? mediaUrl : apiUrl}/waInstance${instanceId}/${method}/${token}${options.suffix ?? ""}${options.query ?? ""}`;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? 20_000);
    let response: Response;
    let text: string;
    try {
      response = await this.request(url, {
        method: verb,
        redirect: "error",
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        ...(options.body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(options.body) } : {}),
        ...(options.form ? { body: options.form } : {}),
      });
      text = await response.text();
    } catch (error) {
      const code = string(record(record(error).cause).code) || string(record(error).code);
      throw new GreenApiError(NEVER_CONNECTED.has(code) ? "unreachable" : "unclear", method);
    }
    if (!response.ok) {
      const { status } = response;
      throw new GreenApiError(
        status === 401 || status === 403 ? "credentials" : status === 466 ? "quota" : status === 429 ? "limited"
          : status < 500 && status !== 408 && status !== 499 ? "refused" : "unclear",
        method, status,
      );
    }
    if (!text.trim()) return undefined;
    try {
      return JSON.parse(text);
    } catch {
      throw new GreenApiError("unclear", method, response.status);
    }
  }
}

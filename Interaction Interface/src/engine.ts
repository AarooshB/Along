import { setTimeout as wait } from "node:timers/promises";
import { SendNotStartedError, SendRateLimitError, type IncomingMessage, type Log, type SendResult } from "./messaging.ts";
import type { AiProvider, ChatTurn } from "./ollama.ts";
import { TurnPendingError, type HarnessAttachment, type HarnessOutbound, type HarnessRelay, type HarnessReply } from "./harness.ts";
import type { ConversationStore } from "./store.ts";

type ReplyMode =
  | { mode: "echo" }
  | { mode: "ai"; ai: AiProvider }
  | { mode: "harness" | "agenttest1"; harness: HarnessRelay };

const MODEL_FAILURE_REPLY = "I couldn't generate a reply just now. Please try again.";
const HARNESS_FAILURE_REPLY = "I couldn't reach the team assistant just now. Please try again in a minute.";
const MANAGER_FAILURE_REPLY = "I couldn't verify the outcome of that request. If it asked for a change, check the current state before repeating it.";

export class InteractionEngine {
  private readonly store: ConversationStore;
  private readonly replyMode: ReplyMode;
  private readonly log: Log;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly shutdown = new AbortController();
  private readonly stopRetries = new AbortController();
  private accepting = true;

  constructor(store: ConversationStore, replyMode: ReplyMode, log: Log) {
    this.store = store;
    this.replyMode = replyMode;
    this.log = log;
  }

  receive(incoming: IncomingMessage): void {
    if (!this.accepting || incoming.message.direction !== "inbound") return;
    if (this.replyMode.mode === "agenttest1" && incoming.message.chatType === "group") return;

    const key = JSON.stringify([incoming.message.provider, incoming.message.conversationId]);
    const previous = this.pending.get(key) ?? Promise.resolve();
    const turn = previous.then(() => this.respond(incoming)).then((state) => {
      if (state !== "pending" && !this.shutdown.signal.aborted) incoming.done?.();
    }).catch(() => {
      this.log("Could not process a conversation turn. Check that the SQLite database is writable.");
    });
    this.pending.set(key, turn);
    void turn.then(() => {
      if (this.pending.get(key) === turn) this.pending.delete(key);
    });
  }

  recentContext(provider: string, conversationId: string) {
    return this.store.recentContext(provider, conversationId);
  }

  stopAccepting(): void {
    this.accepting = false;
    this.stopRetries.abort();
  }

  abortPending(): void {
    this.shutdown.abort();
  }

  async drain(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  /** One final lookup of the same receipt within this conversation's queue.
   * No provider send has been attempted. If the lookup also fails, preserve
   * the pending receipt instead of replacing its eventual result with an error. */
  private async relay(harness: HarnessRelay, incoming: IncomingMessage, signal: AbortSignal) {
    const { message } = incoming;
    const isCurrent = incoming.isCurrent?.bind(incoming);
    // The account name says nothing about its current company role. Ask before fetching any bytes.
    if (incoming.readFile && (!harness.uploadTelegram || !isCurrent ||
        !await harness.canUploadTelegram?.(message, signal) || !isCurrent())) return null;
    const file = incoming.readFile && await incoming.readFile(signal);
    if (file && "error" in file) return file.error;
    const call = (s: AbortSignal) => file
      ? harness.uploadTelegram!(message, file, s, isCurrent)
      : harness.relay(message, s, isCurrent);
    try {
      if (file && !isCurrent?.()) return null;
      return await call(signal);
    } catch (error) {
      if (!(error instanceof TurnPendingError) || !incoming.retryPending || !isCurrent || !this.accepting) throw error;
      const retry = AbortSignal.any([signal, this.stopRetries.signal, AbortSignal.timeout(15_000)]);
      try {
        await wait(Math.min(2000, Math.max(250, error.retryAfterMs || 250)), undefined, { signal: retry });
        if (retry.aborted || incoming.canSend?.() === false) throw error;
        if (!isCurrent()) return null;
        return await call(retry);
      } catch {
        throw error;
      }
    }
  }

  private async respond(incoming: IncomingMessage): Promise<"pending" | void> {
    const { message } = incoming;
    if (incoming.readFile && (this.replyMode.mode !== "harness" || message.provider !== "telegram" || message.chatType !== "dm")) return;
    const { signal } = this.shutdown;
    const managerMode = this.replyMode.mode === "agenttest1";
    const recoverable = managerMode || this.replyMode.mode === "harness" || !!incoming.done;
    // Membership can end while another turn is ahead in this conversation.
    // Check before invoking the harness, which may itself queue side effects.
    if (signal.aborted || (incoming.isCurrent && !incoming.isCurrent()) || !this.store.recordInbound(message, recoverable)) return;

    let text = `Echo: ${message.text}`;
    let attachments: readonly HarnessAttachment[] = [];
    let outbound: readonly HarnessOutbound[] = [];
    if (incoming.unreadable) {
      if (message.chatType === "group") {
        this.store.finishSilent(message);
        return;
      }
      text = "I couldn't read that message. Could you send the text again?";
    } else if (this.replyMode.mode === "harness" || managerMode) {
      let reply: string | HarnessReply | null;
      let stopFeedback: (() => void) | undefined;
      try {
        stopFeedback = incoming.onProcessing?.(AbortSignal.any([signal, this.stopRetries.signal]));
      } catch { /* Optional feedback must never prevent a turn. */ }
      try {
        reply = await this.relay(this.replyMode.harness, incoming, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof TurnPendingError) {
          this.log("The conversation is still busy. The message can be redelivered.");
          return "pending";
        }
        this.log("The Agent Harness did not answer. Check that it is running at HARNESS_URL.");
        // An outage cannot establish that a provider space belongs to the manager conversation.
        if (managerMode && !this.store.hasAcceptedReply(message)) return;
        if (message.chatType === "group") return;
        reply = managerMode ? MANAGER_FAILURE_REPLY : HARNESS_FAILURE_REPLY;
      } finally {
        try { stopFeedback?.(); } catch { /* Preserve the harness result. */ }
      }
      if (reply === null) {
        this.store.finishSilent(message);
        this.log(managerMode
          ? "The manager endpoint did not accept the text. Check the manager, conversation and key configuration."
          : "Inbound text handled without a reply.");
        return;
      }
      if (typeof reply === "string") {
        text = reply;
      } else {
        text = reply.text;
        // A workspace file is private even when a buggy harness includes it on a group response.
        attachments = message.chatType === "group" ? [] : reply.attachments;
        outbound = reply.outbound;
      }
    } else if (this.replyMode.mode === "ai") {
      const history = this.recentContext(message.provider, message.conversationId).map<ChatTurn>(
        ({ direction, text }) => ({ role: direction === "inbound" ? "user" : "assistant", content: text }),
      );
      try {
        text = await this.replyMode.ai.generate(history, signal);
      } catch {
        if (signal.aborted) return;
        this.log("Ollama generation failed. Check that Ollama is running and the configured model is installed.");
        text = MODEL_FAILURE_REPLY;
      }
    }
    let result: SendResult;
    for (;;) {
      if (incoming.isCurrent && !incoming.isCurrent()) return;
      if (signal.aborted || incoming.canSend?.() === false) return "pending";
      if (!this.store.beginSend(message)) return;
      try {
        result = await incoming.send(text);
      } catch (err) {
        if (err instanceof SendRateLimitError || err instanceof SendNotStartedError) {
          // No provider send occurred. Keep the original message recoverable while
          // waiting and reuse the computed response without running the agent again.
          this.store.releaseRejectedSend(message);
          if (err instanceof SendNotStartedError) return "pending";
          await wait(err.retryAfterMs, undefined, { signal }).catch(() => {});
          continue;
        }
        result = { status: "uncertain" };
      }
      break;
    }
    this.store.finishSend(message, result);
    this.log(`Outbound reply ${result.status}.`);
    if (result.status === "accepted" && attachments.length) await this.sendAttachments(incoming, attachments, signal);
    if (result.status === "accepted" && outbound.length) await this.sendRelays(incoming, outbound, signal);
  }

  /** Delivers each relayed message to its recipient's own thread, after the reply. Best effort. */
  private async sendRelays(incoming: IncomingMessage, outbound: readonly HarnessOutbound[], signal: AbortSignal): Promise<void> {
    const seen = new Set<string>();
    let unconfirmed = 0;
    for (const relay of outbound) {
      if (signal.aborted || incoming.canSend?.() === false) return;
      const key = JSON.stringify([relay.toPhone, relay.text.trim()]);
      if (seen.has(key)) continue;
      seen.add(key);
      let status: SendResult["status"] = "failed";
      try {
        if (incoming.sendTo) status = await incoming.sendTo(relay.toPhone, relay.text);
      } catch {
        status = "uncertain";
      }
      this.log(`Outbound relay ${status}.`);
      if (status !== "accepted") unconfirmed++;
    }
    if (!unconfirmed || signal.aborted || incoming.canSend?.() === false || incoming.message.chatType === "group") return;
    // One note per request. Repeating the whole broadcast could text people who already got it.
    const which = seen.size === 1 ? "that message" : `${unconfirmed} of ${seen.size} messages`;
    try {
      await incoming.send(`I couldn't confirm delivery of ${which}. Check before sending again.`);
    } catch {
      // The note is best effort; the reply itself was already delivered.
    }
  }

  /** Sends each file after the reply. A file that cannot be sent gets a short note instead of silence. */
  private async sendAttachments(incoming: IncomingMessage, attachments: readonly HarnessAttachment[], signal: AbortSignal): Promise<void> {
    const harness = this.replyMode.mode === "harness" || this.replyMode.mode === "agenttest1" ? this.replyMode.harness : undefined;
    const seen = new Set<string>();
    for (const attachment of attachments) {
      if (signal.aborted || incoming.canSend?.() === false) return;
      const key = attachment.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      let status: SendResult["status"] = "failed";
      try {
        if (!harness?.download || !incoming.sendFile) throw new Error("File sending is unavailable.");
        const file = await harness.download(attachment, signal, incoming.message.senderId);
        if (signal.aborted || incoming.canSend?.() === false) return;
        status = await incoming.sendFile(file).catch(() => "uncertain" as const);
      } catch {
        status = "failed";
      }
      this.log(`Outbound attachment ${status}.`);
      if (status !== "accepted" && !signal.aborted && incoming.canSend?.() !== false) {
        try {
          await incoming.send(status === "failed"
            ? `I couldn't attach ${attachment.name} just now. Ask me to send it again.`
            : `I couldn't confirm delivery of ${attachment.name}. Check before asking me to send it again.`);
        } catch {
          // The note is best effort; the reply itself was already delivered.
        }
      }
    }
  }
}

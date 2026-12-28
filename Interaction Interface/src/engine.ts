import type { IncomingMessage, Log, SendResult } from "./messaging.ts";
import type { AiProvider, ChatTurn } from "./ollama.ts";
import { ManagerTurnPendingError, type HarnessAttachment, type HarnessOutbound, type HarnessRelay, type HarnessReply } from "./harness.ts";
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
    const turn = previous.then(() => this.respond(incoming)).then(() => {
      if (!this.shutdown.signal.aborted) incoming.done?.();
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
  }

  abortPending(): void {
    this.shutdown.abort();
  }

  async drain(): Promise<void> {
    await Promise.all(this.pending.values());
  }

  private async respond(incoming: IncomingMessage): Promise<void> {
    const { message } = incoming;
    const { signal } = this.shutdown;
    const managerMode = this.replyMode.mode === "agenttest1";
    if (signal.aborted || !this.store.recordInbound(message, managerMode || !!incoming.done)) return;

    let text = `Echo: ${message.text}`;
    let attachments: readonly HarnessAttachment[] = [];
    let outbound: readonly HarnessOutbound[] = [];
    if (this.replyMode.mode === "harness" || managerMode) {
      let reply: string | HarnessReply | null;
      try {
        reply = await this.replyMode.harness.relay(message, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (managerMode && error instanceof ManagerTurnPendingError) {
          this.log("The manager conversation is still busy. The message can be redelivered.");
          return;
        }
        this.log("The Agent Harness did not answer. Check that it is running at HARNESS_URL.");
        // An outage cannot establish that a provider space belongs to the manager conversation.
        if (managerMode && !this.store.hasAcceptedReply(message)) return;
        reply = managerMode ? MANAGER_FAILURE_REPLY : message.chatType === "group" ? null : HARNESS_FAILURE_REPLY;
      }
      if (reply === null) {
        this.log(managerMode
          ? "The manager endpoint did not accept the text. Check the manager, conversation and key configuration."
          : "Inbound text handled without a reply.");
        return;
      }
      if (typeof reply === "string") {
        text = reply;
      } else {
        text = reply.text;
        attachments = reply.attachments;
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
    if (signal.aborted || (managerMode && incoming.canSend?.() === false) || !this.store.beginSend(message)) return;
    let result: SendResult;
    try {
      result = await incoming.send(text);
    } catch {
      result = { status: "uncertain" };
    }
    this.store.finishSend(message, result);
    this.log(`Outbound reply ${result.status}.`);
    if (result.status === "accepted" && attachments.length) await this.sendAttachments(incoming, attachments, signal);
    if (result.status === "accepted" && outbound.length) await this.sendRelays(incoming, outbound, signal);
  }

  /** Delivers each relayed message to its recipient's own thread, after the reply. Best effort. */
  private async sendRelays(incoming: IncomingMessage, outbound: readonly HarnessOutbound[], signal: AbortSignal): Promise<void> {
    for (const relay of outbound) {
      if (signal.aborted) return;
      let status: SendResult["status"] = "failed";
      try {
        if (!incoming.sendTo) throw new Error("Relaying is unavailable on this provider.");
        status = await incoming.sendTo(relay.toPhone, relay.text);
      } catch (error) {
        status = "failed";
        this.log(`Outbound relay error: ${error instanceof Error ? error.message : String(error)}`);
      }
      this.log(`Outbound relay ${status}.`);
      if (status === "failed" && !signal.aborted) {
        try {
          await incoming.send("I couldn't pass that message along just now. Please try again in a minute.");
        } catch {
          // The note is best effort; the reply itself was already delivered.
        }
      }
    }
  }

  /** Sends each file after the reply. A file that cannot be sent gets a short note instead of silence. */
  private async sendAttachments(incoming: IncomingMessage, attachments: readonly HarnessAttachment[], signal: AbortSignal): Promise<void> {
    const harness = this.replyMode.mode === "harness" || this.replyMode.mode === "agenttest1" ? this.replyMode.harness : undefined;
    for (const attachment of attachments) {
      if (signal.aborted) return;
      let status: SendResult["status"] = "failed";
      try {
        if (!harness?.download || !incoming.sendFile) throw new Error("File sending is unavailable.");
        status = await incoming.sendFile(await harness.download(attachment, signal, incoming.message.senderId));
      } catch {
        status = "failed";
      }
      this.log(`Outbound attachment ${status}.`);
      if (status === "failed" && !signal.aborted) {
        try {
          await incoming.send(`I couldn't attach ${attachment.name} just now. Ask me to send it again.`);
        } catch {
          // The note is best effort; the reply itself was already delivered.
        }
      }
    }
  }
}

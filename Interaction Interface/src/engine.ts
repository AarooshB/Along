import type { IncomingMessage, Log, SendResult } from "./messaging.ts";
import type { AiProvider, ChatTurn } from "./ollama.ts";
import { ManagerTurnPendingError, type HarnessAttachment, type HarnessRelay } from "./harness.ts";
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
    void this.receiveAndWait(incoming).catch(() => {});
  }

  async receiveAndWait(incoming: IncomingMessage): Promise<void> {
    if (!this.accepting || incoming.message.direction !== "inbound") return;
    if (this.replyMode.mode === "agenttest1" && incoming.message.chatType === "group") return;

    const key = JSON.stringify([incoming.message.provider, incoming.message.conversationId]);
    const previous = this.pending.get(key) ?? Promise.resolve();
    const turn = previous.then(() => this.respond(incoming));
    const settled = turn.catch(() => {
      this.log("Could not process a conversation turn. Check that the SQLite database is writable.");
    });
    this.pending.set(key, settled);
    void settled.then(() => {
      if (this.pending.get(key) === settled) this.pending.delete(key);
    });
    await turn;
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
    if (signal.aborted || !this.store.recordInbound(message, managerMode)) return;

    let text = `Echo: ${message.text}`;
    let attachments: readonly HarnessAttachment[] = [];
    let parts: readonly string[] = [];
    if (this.replyMode.mode === "harness" || managerMode) {
      let reply: string | { text: string; attachments: readonly HarnessAttachment[]; parts?: readonly string[] } | null;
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
        parts = reply.parts ?? [];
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
    // Several personal assistants answering one text: one bubble each, in order. The receipt covers
    // the whole reply (at most once); a part that isn't accepted stops the rest.
    const [first, ...rest] = parts.length ? parts : [text];
    let result: SendResult;
    try {
      result = await incoming.send(first);
    } catch {
      result = { status: "uncertain" };
    }
    this.store.finishSend(message, result);
    this.log(`Outbound reply ${result.status}.`);
    for (const part of rest) {
      if (result.status !== "accepted" || signal.aborted) break;
      try {
        result = await incoming.send(part);
      } catch {
        result = { status: "uncertain" };
      }
      if (result.status === "accepted") this.store.appendSent(result.message);
      this.log(`Outbound reply part ${result.status}.`);
    }
    if (result.status === "accepted" && attachments.length) await this.sendAttachments(incoming, attachments, signal);
  }

  /** Sends each file after the reply. A file that cannot be sent gets a short note instead of silence. */
  private async sendAttachments(incoming: IncomingMessage, attachments: readonly HarnessAttachment[], signal: AbortSignal): Promise<void> {
    const harness = this.replyMode.mode === "harness" || this.replyMode.mode === "agenttest1" ? this.replyMode.harness : undefined;
    for (const attachment of attachments) {
      if (signal.aborted) return;
      let status: SendResult["status"] = "failed";
      try {
        if (!harness?.download || !incoming.sendFile) throw new Error("File sending is unavailable.");
        status = await incoming.sendFile(await harness.download(attachment, signal));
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

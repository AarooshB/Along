import type { IncomingMessage, Log, SendResult } from "./messaging.ts";
import type { AiProvider, ChatTurn } from "./ollama.ts";
import type { ConversationStore } from "./store.ts";

type ReplyMode = { mode: "echo" } | { mode: "ai"; ai: AiProvider };

const MODEL_FAILURE_REPLY = "I couldn't generate a reply just now. Please try again.";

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

    const key = JSON.stringify([incoming.message.provider, incoming.message.conversationId]);
    const previous = this.pending.get(key) ?? Promise.resolve();
    const turn = previous.then(() => this.respond(incoming)).catch(() => {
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
    if (signal.aborted || !this.store.recordInbound(message)) return;

    let text = `Echo: ${message.text}`;
    if (this.replyMode.mode === "ai") {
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
    if (signal.aborted) return;

    this.store.beginSend(message);
    let result: SendResult;
    try {
      result = await incoming.send(text);
    } catch {
      result = { status: "uncertain" };
    }
    this.store.finishSend(message, result);
    this.log(`Outbound reply ${result.status}.`);
  }
}

import type { AgentTurnResult, ChatMessage, SessionKey } from "./types";

/**
 * Short-term conversational context: the last N messages per
 * (company, user, session). Long-term memory belongs to the Memory Engine.
 *
 * Keying by company + user means a session id reused after switching company or
 * identity starts with an EMPTY history: nothing can leak across tenants.
 */
export interface SessionStore {
  get(key: SessionKey): ChatMessage[];
  append(key: SessionKey, messages: ChatMessage[]): void;
  reset(key: SessionKey): void;
}

/** Idempotency cache for inbound messages (Photon may redeliver the same message). */
export interface ProcessedMessageStore {
  getProcessed(key: SessionKey, messageId: string): AgentTurnResult | null;
  putProcessed(key: SessionKey, messageId: string, result: AgentTurnResult): void;
}

export const keyString = (k: SessionKey) => `${k.companyId}\u0000${k.userId}\u0000${k.sessionId}`;

export class InMemorySessionStore implements SessionStore, ProcessedMessageStore {
  private readonly sessions = new Map<string, ChatMessage[]>();
  private readonly processed = new Map<string, AgentTurnResult>();

  constructor(private readonly maxMessages = 240) {}

  get(key: SessionKey): ChatMessage[] {
    return [...(this.sessions.get(keyString(key)) ?? [])];
  }

  append(key: SessionKey, messages: ChatMessage[]): void {
    const history = [...(this.sessions.get(keyString(key)) ?? []), ...messages];
    this.sessions.set(keyString(key), trimHistory(history, this.maxMessages));
  }

  reset(key: SessionKey): void {
    this.sessions.delete(keyString(key));
  }

  getProcessed(key: SessionKey, messageId: string): AgentTurnResult | null {
    return this.processed.get(`${keyString(key)}\u0000${messageId}`) ?? null;
  }

  putProcessed(key: SessionKey, messageId: string, result: AgentTurnResult): void {
    this.processed.set(`${keyString(key)}\u0000${messageId}`, result);
  }
}

/**
 * Keep at most `max` messages, always cutting at a user message so we never
 * start the context with an orphaned tool result or assistant tool call.
 */
export function trimHistory(history: ChatMessage[], max: number): ChatMessage[] {
  if (history.length <= max) return history;
  let start = history.length - max;
  while (start < history.length && history[start].role !== "user") start++;
  return history.slice(start);
}

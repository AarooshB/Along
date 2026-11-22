import type { ProcessedMessageStore, SessionStore } from "../harness/sessionStore";
import { trimHistory } from "../harness/sessionStore";
import type { AgentTurnResult, ChatMessage, SessionKey } from "../harness/types";
import type { DB } from "./db";

/**
 * Conversation history + processed-message cache in SQLite, so context and
 * idempotency survive a server restart. Every query is keyed by
 * (company_id, user_id, session_id).
 */
export class SqliteSessionStore implements SessionStore, ProcessedMessageStore {
  constructor(
    private readonly db: DB,
    private readonly maxMessages = 40,
    private readonly clock: () => Date = () => new Date(),
  ) {}

  get(key: SessionKey): ChatMessage[] {
    // Read a little more than max so trimming can cut cleanly at a user message.
    const rows = this.db
      .prepare(
        `SELECT message_json FROM (
           SELECT id, message_json FROM conversation_messages
           WHERE company_id = ? AND user_id = ? AND session_id = ?
           ORDER BY id DESC LIMIT ?
         ) ORDER BY id ASC`,
      )
      .all(key.companyId, key.userId, key.sessionId, this.maxMessages * 2) as { message_json: string }[];
    return trimHistory(
      rows.map((r) => JSON.parse(r.message_json) as ChatMessage),
      this.maxMessages,
    );
  }

  append(key: SessionKey, messages: ChatMessage[]): void {
    const insert = this.db.prepare(
      `INSERT INTO conversation_messages (company_id, user_id, session_id, message_json, created_at) VALUES (?, ?, ?, ?, ?)`,
    );
    const now = this.clock().toISOString();
    this.db.transaction(() => {
      for (const m of messages) insert.run(key.companyId, key.userId, key.sessionId, JSON.stringify(m), now);
    })();
  }

  reset(key: SessionKey): void {
    this.db
      .prepare(`DELETE FROM conversation_messages WHERE company_id = ? AND user_id = ? AND session_id = ?`)
      .run(key.companyId, key.userId, key.sessionId);
  }

  getProcessed(key: SessionKey, messageId: string): AgentTurnResult | null {
    const row = this.db
      .prepare(
        `SELECT result_json FROM processed_messages WHERE company_id = ? AND user_id = ? AND session_id = ? AND message_id = ?`,
      )
      .get(key.companyId, key.userId, key.sessionId, messageId) as { result_json: string } | undefined;
    return row ? (JSON.parse(row.result_json) as AgentTurnResult) : null;
  }

  putProcessed(key: SessionKey, messageId: string, result: AgentTurnResult): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO processed_messages (company_id, user_id, session_id, message_id, result_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(key.companyId, key.userId, key.sessionId, messageId, JSON.stringify(result), this.clock().toISOString());
  }
}

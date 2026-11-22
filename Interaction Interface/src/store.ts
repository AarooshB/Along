import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { NormalizedMessage, SendResult } from "./messaging.ts";

const HISTORY_LIMIT = 16;

export class ConversationStore {
  private readonly database: DatabaseSync;
  private readonly insertReceipt: StatementSync;
  private readonly updateReceipt: StatementSync;
  private readonly insertMessage: StatementSync;
  private readonly selectMessages: StatementSync;
  private readonly pruneMessages: StatementSync;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
    }

    this.database = new DatabaseSync(path);
    try {
      this.database.exec(`
        PRAGMA busy_timeout = 5000;
        PRAGMA secure_delete = ON;

        CREATE TABLE IF NOT EXISTS inbound_receipts (
          provider TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('received', 'accepted', 'failed', 'uncertain')),
          outbound_message_id TEXT,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (provider, conversation_id, message_id)
        ) STRICT;

        CREATE TABLE IF NOT EXISTS conversation_messages (
          sequence INTEGER PRIMARY KEY,
          provider TEXT NOT NULL,
          conversation_id TEXT NOT NULL,
          message_id TEXT NOT NULL,
          sender_id TEXT NOT NULL,
          text TEXT NOT NULL,
          timestamp TEXT NOT NULL,
          direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound'))
        ) STRICT;

        CREATE INDEX IF NOT EXISTS conversation_order
          ON conversation_messages (provider, conversation_id, sequence);
      `);

      this.insertReceipt = this.database.prepare(`
        INSERT INTO inbound_receipts (provider, conversation_id, message_id, status, updated_at)
        VALUES (?, ?, ?, 'received', ?)
        ON CONFLICT (provider, conversation_id, message_id) DO NOTHING
      `);
      this.updateReceipt = this.database.prepare(`
        UPDATE inbound_receipts SET status = ?, outbound_message_id = ?, updated_at = ?
        WHERE provider = ? AND conversation_id = ? AND message_id = ?
      `);
      this.insertMessage = this.database.prepare(`
        INSERT INTO conversation_messages
          (provider, conversation_id, message_id, sender_id, text, timestamp, direction)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);
      this.selectMessages = this.database.prepare(`
        SELECT provider, conversation_id AS conversationId, message_id AS messageId,
          sender_id AS senderId, text, timestamp, direction
        FROM conversation_messages WHERE provider = ? AND conversation_id = ?
        ORDER BY sequence DESC LIMIT ?
      `);
      this.pruneMessages = this.database.prepare(`
        DELETE FROM conversation_messages WHERE provider = ? AND conversation_id = ?
        AND sequence <= (
          SELECT sequence FROM conversation_messages WHERE provider = ? AND conversation_id = ?
          ORDER BY sequence DESC LIMIT 1 OFFSET ?
        )
      `);
    } catch (error) {
      this.database.close();
      throw error;
    }
  }

  recordInbound(message: NormalizedMessage): boolean {
    return this.transaction(() => {
      const receipt = this.insertReceipt.run(
        message.provider, message.conversationId, message.messageId, new Date().toISOString(),
      );
      if (!receipt.changes) return false;

      this.append(message);
      return true;
    });
  }

  beginSend(inbound: NormalizedMessage): void {
    // A crash before the provider acknowledges the send leaves an uncertain outcome.
    this.recordOutcome(inbound, { status: "uncertain" });
  }

  finishSend(inbound: NormalizedMessage, result: SendResult): void {
    this.transaction(() => {
      this.recordOutcome(inbound, result);
      if (result.status === "accepted") this.append(result.message);
    });
  }

  recentContext(provider: string, conversationId: string): NormalizedMessage[] {
    const rows = this.selectMessages.all(provider, conversationId, HISTORY_LIMIT);
    return rows.reverse().map((row) => ({ ...row }) as unknown as NormalizedMessage);
  }

  close(): void {
    this.database.close();
  }

  private recordOutcome(inbound: NormalizedMessage, result: SendResult): void {
    const outboundId = result.status === "accepted" ? result.message.messageId : result.providerMessageId;
    this.updateReceipt.run(
      result.status, outboundId ?? null, new Date().toISOString(),
      inbound.provider, inbound.conversationId, inbound.messageId,
    );
  }

  private append(message: NormalizedMessage): void {
    const { provider, conversationId, messageId, senderId, text, timestamp, direction } = message;
    this.insertMessage.run(provider, conversationId, messageId, senderId, text, timestamp, direction);
    this.pruneMessages.run(provider, conversationId, provider, conversationId, HISTORY_LIMIT);
  }

  private transaction<T>(operation: () => T): T {
    this.database.exec("BEGIN IMMEDIATE");
    try {
      const result = operation();
      this.database.exec("COMMIT");
      return result;
    } catch (error) {
      if (this.database.isTransaction) this.database.exec("ROLLBACK");
      throw error;
    }
  }
}

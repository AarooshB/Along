import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { NormalizedMessage, SendResult } from "./messaging.ts";
import { OutboxReceipts } from "./outbox.ts";
import { TelegramStore } from "./telegramStore.ts";

const HISTORY_LIMIT = 16;

export class ConversationStore {
  private readonly database: DatabaseSync;
  private readonly insertReceipt: StatementSync;
  private readonly selectReceipt: StatementSync;
  private readonly updateReceipt: StatementSync;
  private readonly selectAcceptedReply: StatementSync;
  private readonly insertMessage: StatementSync;
  private readonly selectMessages: StatementSync;
  private readonly pruneMessages: StatementSync;

  private readonly keepContext: boolean;

  constructor(path: string, options: { keepContext?: boolean } = {}) {
    this.keepContext = options.keepContext ?? true;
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
          message_fingerprint TEXT,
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

      // Existing receipt databases have the same statuses but no request fingerprint.
      this.transaction(() => {
        const columns = this.database.prepare("PRAGMA table_info(inbound_receipts)").all();
        if (!columns.some(({ name }) => name === "message_fingerprint")) {
          this.database.exec("ALTER TABLE inbound_receipts ADD COLUMN message_fingerprint TEXT");
        }
      });

      this.insertReceipt = this.database.prepare(`
        INSERT INTO inbound_receipts (provider, conversation_id, message_id, status, updated_at, message_fingerprint)
        VALUES (?, ?, ?, 'received', ?, ?)
        ON CONFLICT (provider, conversation_id, message_id) DO NOTHING
      `);
      this.selectReceipt = this.database.prepare(`
        SELECT status, message_fingerprint FROM inbound_receipts
        WHERE provider = ? AND conversation_id = ? AND message_id = ?
      `);
      this.updateReceipt = this.database.prepare(`
        UPDATE inbound_receipts SET status = ?, outbound_message_id = ?, updated_at = ?
        WHERE provider = ? AND conversation_id = ? AND message_id = ? AND status = ?
      `);
      this.selectAcceptedReply = this.database.prepare(`
        SELECT 1 FROM inbound_receipts
        WHERE provider = ? AND conversation_id = ? AND status = 'accepted'
        LIMIT 1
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

  /** Called only for Spectrum staff mode with proactive delivery explicitly enabled. */
  photonOutbox(): OutboxReceipts {
    return new OutboxReceipts(this.database, "imessage");
  }

  telegramInbox(): TelegramStore {
    return new TelegramStore(this.database);
  }

  recordInbound(message: NormalizedMessage, recoverReceived = false): boolean {
    // WhatsApp conversation IDs already encode chat type. Preserve their pre-upgrade fingerprints.
    const fields = [message.senderId, message.text, message.timestamp];
    if (message.chatType === "group" && message.provider !== "whatsapp") fields.push("group");
    const fingerprint = recoverReceived
      ? createHash("sha256").update(JSON.stringify(fields)).digest("hex")
      : null;
    return this.transaction(() => {
      const receipt = this.insertReceipt.run(
        message.provider, message.conversationId, message.messageId, new Date().toISOString(), fingerprint,
      );
      if (!receipt.changes) {
        if (!fingerprint) return false;
        // Redeliver only the original request, even if its message body has rolled out of local history.
        const previous = this.selectReceipt.get(message.provider, message.conversationId, message.messageId);
        return previous?.status === "received" && previous.message_fingerprint === fingerprint;
      }

      this.append(message);
      return true;
    });
  }

  /** A silent observation is complete. A null fingerprint makes it ineligible for recovery, like echo mode. */
  finishSilent(message: NormalizedMessage): void {
    this.database.prepare(`UPDATE inbound_receipts SET message_fingerprint = NULL, updated_at = ?
      WHERE provider = ? AND conversation_id = ? AND message_id = ? AND status = 'received'`)
      .run(new Date().toISOString(), message.provider, message.conversationId, message.messageId);
  }

  beginSend(inbound: NormalizedMessage): boolean {
    // A crash before the provider acknowledges the send leaves an uncertain outcome.
    return this.recordOutcome(inbound, { status: "uncertain" }, "received");
  }

  /** Release a reserved reply only after a definite rejection. A restart can recover it. */
  releaseRejectedSend(inbound: NormalizedMessage): void {
    this.updateReceipt.run("received", null, new Date().toISOString(),
      inbound.provider, inbound.conversationId, inbound.messageId, "uncertain");
  }

  hasAcceptedReply(inbound: NormalizedMessage): boolean {
    return !!this.selectAcceptedReply.get(inbound.provider, inbound.conversationId);
  }

  finishSend(inbound: NormalizedMessage, result: SendResult): void {
    this.transaction(() => {
      const updated = this.recordOutcome(inbound, result, "uncertain");
      if (updated && result.status === "accepted") this.append(result.message);
    });
  }

  recentContext(provider: string, conversationId: string): NormalizedMessage[] {
    const rows = this.selectMessages.all(provider, conversationId, HISTORY_LIMIT);
    return rows.reverse().map((row) => ({ ...row }) as unknown as NormalizedMessage);
  }

  close(): void {
    this.database.close();
  }

  private recordOutcome(inbound: NormalizedMessage, result: SendResult, expectedStatus: "received" | "uncertain"): boolean {
    const outboundId = result.status === "accepted" ? result.message.messageId : result.providerMessageId;
    const update = this.updateReceipt.run(
      result.status, outboundId ?? null, new Date().toISOString(),
      inbound.provider, inbound.conversationId, inbound.messageId, expectedStatus,
    );
    return !!update.changes;
  }

  private append(message: NormalizedMessage): void {
    // Staff history and booking details belong to the harness. A receipt needs only a fingerprint.
    if (!this.keepContext) return;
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

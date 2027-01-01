import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NormalizedMessage } from "./messaging.ts";
import { OutboxReceipts } from "./outbox.ts";

const KEEP_DAYS = 7;
/** How long an @lid nobody could match stays unknown before it is looked up again (lookups are limited per month). */
const UNKNOWN_HOURS = 24;

export interface StoredInbound { readonly chatId: string; readonly message: NormalizedMessage }

/** What the WhatsApp listener must not forget over a restart: texts being answered, who an @lid is, what was sent. */
export class WhatsAppStore {
  private readonly database: DatabaseSync;
  readonly receipts: OutboxReceipts;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      closeSync(openSync(path, "a", 0o600));
    }
    this.database = new DatabaseSync(path);
    this.database.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA secure_delete = ON;
      CREATE TABLE IF NOT EXISTS whatsapp_inbox (
        chat_id TEXT NOT NULL, message_id TEXT NOT NULL, payload TEXT, received_at TEXT NOT NULL,
        PRIMARY KEY (chat_id, message_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS whatsapp_ids (lid TEXT PRIMARY KEY, phone TEXT, checked_at TEXT NOT NULL) STRICT;
    `);
    this.receipts = new OutboxReceipts(this.database, "whatsapp");
    // Earlier listeners saved group ids in the inbox only, for seven days. Recover those destinations
    // before pruning completed entries. The first verified text binds the current linked number.
    this.database.exec(`INSERT OR IGNORE INTO outbox_groups (channel, conversation_id, line)
      SELECT DISTINCT 'whatsapp', 'whatsapp:' || chat_id, '' FROM whatsapp_inbox WHERE chat_id LIKE '%@g.us'`);
    // Older processed groups may have aged out of the inbox but still have conversation receipts.
    if (this.database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'inbound_receipts'").get()) {
      this.database.exec(`INSERT OR IGNORE INTO outbox_groups (channel, conversation_id, line)
        SELECT DISTINCT provider, conversation_id, '' FROM inbound_receipts
        WHERE provider = 'whatsapp' AND conversation_id LIKE 'whatsapp:%@g.us'`);
    }
    const old = new Date(Date.now() - KEEP_DAYS * 86_400_000).toISOString();
    this.database.prepare("DELETE FROM whatsapp_inbox WHERE payload IS NULL AND received_at < ?").run(old);
  }

  /** Keeps a text until it is answered. False when this exact message was already taken in. */
  accept({ chatId, message }: StoredInbound): boolean {
    return this.database.prepare("INSERT INTO whatsapp_inbox (chat_id, message_id, payload, received_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING")
      .run(chatId, message.messageId, JSON.stringify(message), new Date().toISOString()).changes > 0;
  }

  /** The id stays, so a late copy is still recognised. The words don't. */
  finished(chatId: string, messageId: string): void {
    this.database.prepare("UPDATE whatsapp_inbox SET payload = NULL WHERE chat_id = ? AND message_id = ?").run(chatId, messageId);
  }

  unfinished(): StoredInbound[] {
    return this.database.prepare("SELECT chat_id, payload FROM whatsapp_inbox WHERE payload IS NOT NULL ORDER BY rowid").all()
      .map((row) => ({ chatId: String(row.chat_id), message: JSON.parse(String(row.payload)) as NormalizedMessage }));
  }

  /** The phone behind an @lid: a number, null when recently found to be nobody we know, undefined when never checked. */
  phoneOf(lid: string): string | null | undefined {
    const row = this.database.prepare("SELECT phone, checked_at FROM whatsapp_ids WHERE lid = ?").get(lid);
    if (!row) return undefined;
    if (typeof row.phone === "string") return row.phone;
    return Date.parse(String(row.checked_at)) > Date.now() - UNKNOWN_HOURS * 3_600_000 ? null : undefined;
  }

  hasLidFor(phone: string): boolean {
    return !!this.database.prepare("SELECT 1 FROM whatsapp_ids WHERE phone = ?").get(phone);
  }

  learn(lid: string, phone: string | null): void {
    this.database.prepare("INSERT INTO whatsapp_ids (lid, phone, checked_at) VALUES (?, ?, ?) ON CONFLICT (lid) DO UPDATE SET phone = excluded.phone, checked_at = excluded.checked_at")
      .run(lid, phone, new Date().toISOString());
  }

  close(): void {
    this.database.close();
  }
}

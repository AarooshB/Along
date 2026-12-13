/**
 * Staff texts with scheduling content ("I can't work Saturday", "can I leave at 2 on Friday?"),
 * collected from the text-message channel so a manager can later build a schedule from them.
 *
 * Every read and write is scoped by the trusted companyId (from the sender's resolved identity
 * or the manager's actor), never by anything in a message.
 */
import type { DB } from "../local/db";

export type ChatType = "dm" | "group";

export interface StaffTextInput {
  channel: string;
  conversationId: string;
  messageId: string;
  employeeId: string;
  /** Roster name of the sender; the intake pipeline attributes first-person statements to it. */
  speaker: string;
  text: string;
  /** ISO timestamp from the provider. */
  sentAt: string;
  chatType: ChatType;
}

export interface StaffText extends StaffTextInput {
  id: number;
  companyId: string;
  receivedAt: string;
}

export interface StaffTextStore {
  /** Idempotent per (company, channel, messageId): a redelivered text is not stored twice. */
  record(companyId: string, text: StaffTextInput): { text: StaffText; duplicate: boolean };
  /** Texts sent in [from, to) (ISO instants), oldest first. */
  list(companyId: string, range?: { from?: string; to?: string; limit?: number }): StaffText[];
}

interface Row {
  id: number;
  company_id: string;
  channel: string;
  conversation_id: string;
  message_id: string;
  employee_id: string;
  speaker: string;
  text: string;
  sent_at: string;
  received_at: string;
  chat_type: ChatType;
}

const toStaffText = (r: Row): StaffText => ({
  id: r.id,
  companyId: r.company_id,
  channel: r.channel,
  conversationId: r.conversation_id,
  messageId: r.message_id,
  employeeId: r.employee_id,
  speaker: r.speaker,
  text: r.text,
  sentAt: r.sent_at,
  receivedAt: r.received_at,
  chatType: r.chat_type,
});

export class SqliteStaffTextStore implements StaffTextStore {
  constructor(
    private readonly db: DB,
    private readonly clock: () => Date,
  ) {}

  record(companyId: string, t: StaffTextInput): { text: StaffText; duplicate: boolean } {
    const inserted = this.db
      .prepare(
        `INSERT INTO staff_texts (company_id, channel, conversation_id, message_id, employee_id, speaker, text, sent_at, received_at, chat_type)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (company_id, channel, message_id) DO NOTHING`,
      )
      .run(companyId, t.channel, t.conversationId, t.messageId, t.employeeId, t.speaker, t.text,
        new Date(t.sentAt).toISOString(), this.clock().toISOString(), t.chatType);
    const row = this.db
      .prepare(`SELECT * FROM staff_texts WHERE company_id = ? AND channel = ? AND message_id = ?`)
      .get(companyId, t.channel, t.messageId) as Row;
    return { text: toStaffText(row), duplicate: inserted.changes === 0 };
  }

  list(companyId: string, range: { from?: string; to?: string; limit?: number } = {}): StaffText[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM staff_texts
           WHERE company_id = ? AND sent_at >= ? AND sent_at < ?
           ORDER BY sent_at DESC, id DESC LIMIT ?
         ) ORDER BY sent_at, id`,
      )
      .all(companyId, range.from ?? "0000", range.to ?? "9999", Math.min(range.limit ?? 200, 200)) as Row[];
    return rows.map(toStaffText);
  }
}

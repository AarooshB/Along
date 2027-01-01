/**
 * Staff availability texts. Trusted company and employee IDs come from the channel's resolved
 * sender. Provider message IDs may be unique only within one chat.
 */
import type { DB } from "../local/db";

export type ChatType = "dm" | "group";

export interface StaffTextInput {
  channel: string;
  conversationId: string;
  messageId: string;
  employeeId: string;
  /** Roster display name at the time of receipt. */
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
  /** Idempotent per company, provider, conversation and message ID. */
  record(companyId: string, text: StaffTextInput): { text: StaffText; duplicate: boolean };
  /** Dashboard window of texts sent in [from, to) (ISO instants), oldest first. */
  list(companyId: string, range?: { from?: string; to?: string; limit?: number }): StaffText[];
  /** Chronological stream for scheduling. Filter by trusted identity before any size limits. */
  history(companyId: string, through: string, employeeId?: string): Iterable<StaffText>;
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

/** Called in the database migration transaction. SQLite requires a table rebuild to widen UNIQUE. */
export function migrateStaffTexts(db: DB) {
  const oldKey = db.prepare(`
    SELECT 1 FROM pragma_index_list('staff_texts') AS i WHERE i."unique" = 1 AND
      (SELECT group_concat(name, ',') FROM pragma_index_info(i.name)) = 'company_id,channel,message_id'
  `).get();
  if (oldKey) db.exec("ALTER TABLE staff_texts RENAME TO staff_texts_prior_key");
  db.exec(`
    CREATE TABLE IF NOT EXISTS staff_texts (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      company_id      TEXT NOT NULL,
      channel         TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      message_id      TEXT NOT NULL,
      employee_id     TEXT NOT NULL,
      speaker         TEXT NOT NULL,
      text            TEXT NOT NULL,
      sent_at         TEXT NOT NULL,
      received_at     TEXT NOT NULL,
      chat_type       TEXT NOT NULL CHECK (chat_type IN ('dm', 'group')),
      UNIQUE (company_id, channel, conversation_id, message_id)
    );
  `);
  if (oldKey) db.exec(`
    INSERT INTO staff_texts (id, company_id, channel, conversation_id, message_id, employee_id, speaker, text, sent_at, received_at, chat_type)
      SELECT id, company_id, channel, conversation_id, message_id, employee_id, speaker, text,
        COALESCE(strftime('%Y-%m-%dT%H:%M:%fZ', sent_at), sent_at), received_at, chat_type
      FROM staff_texts_prior_key ORDER BY id;
    DROP TABLE staff_texts_prior_key;
  `);
  db.exec(`
    CREATE INDEX IF NOT EXISTS staff_texts_company ON staff_texts (company_id, sent_at);
    CREATE INDEX IF NOT EXISTS staff_texts_employee ON staff_texts (company_id, employee_id, sent_at);
  `);
}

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
         ON CONFLICT (company_id, channel, conversation_id, message_id) DO NOTHING`,
      )
      .run(companyId, t.channel, t.conversationId, t.messageId, t.employeeId, t.speaker, t.text,
        new Date(t.sentAt).toISOString(), this.clock().toISOString(), t.chatType);
    const row = this.db
      .prepare(`SELECT * FROM staff_texts WHERE company_id = ? AND channel = ? AND conversation_id = ? AND message_id = ?`)
      .get(companyId, t.channel, t.conversationId, t.messageId) as Row;
    return { text: toStaffText(row), duplicate: inserted.changes === 0 };
  }

  *history(companyId: string, through: string, employeeId?: string): Iterable<StaffText> {
    const rows = this.db.prepare(`
      SELECT * FROM staff_texts WHERE company_id = ? AND sent_at <= ?
      ${employeeId === undefined ? "" : "AND employee_id = ?"}
      ORDER BY sent_at, id
    `).iterate(companyId, new Date(through).toISOString(), ...(employeeId === undefined ? [] : [employeeId]));
    for (const row of rows) yield toStaffText(row as Row);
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
      .all(companyId, range.from ? new Date(range.from).toISOString() : "0000", range.to ? new Date(range.to).toISOString() : "9999",
        Math.max(0, Math.min(Math.trunc(range.limit ?? 200), 200))) as Row[];
    return rows.map(toStaffText);
  }
}

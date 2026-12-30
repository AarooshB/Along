/**
 * Layer 1 of memory: the verbatim transcript of every text conversation, per company.
 * Idempotent per (company, channel, conversation, messageId), so a redelivered text is stored once.
 */
import type { DB } from "../local/db";
import type { Audience, ChatType, TranscriptInput, TranscriptMessage } from "./types";
import { audienceRule, type Viewer } from "./visibility";

interface Row {
  seq: number;
  company_id: string;
  channel: string;
  conversation_id: string;
  chat_type: ChatType;
  message_id: string;
  sender_kind: "person" | "assistant";
  sender_user_id: string | null;
  sender_role: "manager" | "employee" | null;
  employee_id: string | null;
  sender_name: string;
  text: string;
  sent_at: string;
  audience: Audience;
}

const toMessage = (r: Row): TranscriptMessage => ({
  seq: r.seq,
  companyId: r.company_id,
  channel: r.channel,
  conversationId: r.conversation_id,
  chatType: r.chat_type,
  messageId: r.message_id,
  senderKind: r.sender_kind,
  ...(r.sender_user_id ? { senderUserId: r.sender_user_id } : {}),
  ...(r.sender_role ? { senderRole: r.sender_role } : {}),
  ...(r.employee_id ? { employeeId: r.employee_id } : {}),
  senderName: r.sender_name,
  text: r.text,
  sentAt: r.sent_at,
  audience: r.audience,
});

export interface ConversationSummary {
  conversationId: string;
  chatType: ChatType;
  audience: Audience;
  messages: number;
  lastSeq: number;
  lastAt: string;
}

export class TranscriptStore {
  constructor(private readonly db: DB) {}

  record(companyId: string, m: TranscriptInput): { message: TranscriptMessage; duplicate: boolean } {
    const inserted = this.db
      .prepare(
        `INSERT INTO channel_messages (company_id, channel, conversation_id, chat_type, message_id, sender_kind,
           sender_user_id, sender_role, employee_id, sender_name, text, sent_at, audience)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (company_id, channel, conversation_id, message_id) DO NOTHING`,
      )
      .run(companyId, m.channel, m.conversationId, m.chatType, m.messageId, m.senderKind, m.senderUserId ?? null,
        m.senderRole ?? null, m.employeeId ?? null, m.senderName, m.text, new Date(m.sentAt).toISOString(), m.audience);
    const row = this.db
      .prepare(`SELECT * FROM channel_messages WHERE company_id = ? AND channel = ? AND conversation_id = ? AND message_id = ?`)
      .get(companyId, m.channel, m.conversationId, m.messageId) as Row;
    return { message: toMessage(row), duplicate: inserted.changes === 0 };
  }

  sentAt(companyId: string, channel: string, conversationId: string, messageId: string): string | undefined {
    const row = this.db.prepare(
      `SELECT sent_at FROM channel_messages
       WHERE company_id = ? AND channel = ? AND conversation_id = ? AND message_id = ?`,
    ).get(companyId, channel, conversationId, messageId) as { sent_at: string } | undefined;
    return row?.sent_at;
  }

  /** Newest window for display, or the first batch after an explicit consolidation cursor. */
  list(companyId: string, conversationId: string, opts: {
    afterSeq?: number;
    throughSeq?: number;
    limit?: number;
    viewer?: Viewer;
  } = {}): TranscriptMessage[] {
    const audience = audienceFilter(opts.viewer);
    const order = opts.afterSeq === undefined ? "DESC" : "ASC";
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM channel_messages
           WHERE company_id = ? AND conversation_id = ? AND seq > ? AND seq <= ?${audience.clause}
           ORDER BY seq ${order} LIMIT ?
         ) ORDER BY seq`,
      )
      .all(companyId, conversationId, opts.afterSeq ?? 0, opts.throughSeq ?? Number.MAX_SAFE_INTEGER,
        ...audience.values, opts.limit ?? 1000) as Row[];
    return rows.map(toMessage);
  }

  conversations(companyId: string): ConversationSummary[] {
    const rows = this.db
      .prepare(
        `SELECT conversation_id, MAX(chat_type) AS chat_type,
                CASE WHEN MIN(audience) = MAX(audience) THEN MIN(audience) WHEN SUM(audience = 'owners') > 0 THEN 'owners' ELSE 'managers' END AS audience,
                COUNT(*) AS n,
                MAX(seq) AS last_seq, MAX(sent_at) AS last_at
         FROM channel_messages WHERE company_id = ? GROUP BY conversation_id ORDER BY last_seq DESC`,
      )
      .all(companyId) as { conversation_id: string; chat_type: ChatType; audience: Audience; n: number; last_seq: number; last_at: string }[];
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      chatType: r.chat_type,
      audience: r.audience,
      messages: r.n,
      lastSeq: r.last_seq,
      lastAt: r.last_at,
    }));
  }

  /** Keyword search over the raw transcript (grep-style, like Instinct). Newest first. */
  search(companyId: string, viewer: Viewer, terms: string[], limit = 200): TranscriptMessage[] {
    if (!terms.length) return [];
    const where = terms.map(() => `LOWER(text) LIKE ?`).join(" OR ");
    const audience = audienceFilter(viewer);
    const rows = this.db
      .prepare(`SELECT * FROM channel_messages WHERE company_id = ?${audience.clause} AND (${where}) ORDER BY seq DESC LIMIT ?`)
      .all(companyId, ...audience.values, ...terms.map((t) => `%${t.replace(/[%_]/g, "")}%`), limit) as Row[];
    return rows.map(toMessage);
  }
}

function audienceFilter(viewer: Viewer | undefined): { clause: string; values: Audience[] } {
  const { only, not } = viewer ? audienceRule(viewer) : {};
  const list = only ?? not;
  return list ? { clause: ` AND audience ${only ? "IN" : "NOT IN"} (${list.map(() => "?").join(", ")})`, values: list } : { clause: "", values: [] };
}

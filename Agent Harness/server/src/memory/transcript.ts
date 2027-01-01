/**
 * Layer 1 of memory: the verbatim transcript of every text conversation, per company.
 * Idempotent per (company, channel, conversation, messageId), so a redelivered text is stored once.
 */
import type { DB } from "../local/db";
import type { Audience, ChatType, TranscriptInput, TranscriptMessage } from "./types";
import { audienceRule, excludeTelegramGroups, type TelegramGroupMemory, type Viewer } from "./visibility";
import { hasTranscriptSearch } from "./transcriptSearch";
import { searchSpellings } from "./extract";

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
  private readonly indexed: boolean;
  private readonly insert;

  constructor(private readonly db: DB, private readonly telegramGroupMemory: TelegramGroupMemory = "room") {
    this.indexed = hasTranscriptSearch(db);
    this.insert = db.prepare(`INSERT INTO channel_messages (company_id, channel, conversation_id, chat_type, message_id, sender_kind,
        sender_user_id, sender_role, employee_id, sender_name, text, sent_at, audience)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (company_id, channel, conversation_id, message_id) DO NOTHING RETURNING *`);
  }

  record(companyId: string, m: TranscriptInput): { message: TranscriptMessage; duplicate: boolean } {
    const inserted = this.insert.get(companyId, m.channel, m.conversationId, m.chatType, m.messageId, m.senderKind,
      m.senderUserId ?? null, m.senderRole ?? null, m.employeeId ?? null, m.senderName, m.text,
      new Date(m.sentAt).toISOString(), m.audience) as Row | undefined;
    if (inserted) return { message: toMessage(inserted), duplicate: false };
    const row = this.db
      .prepare(`SELECT * FROM channel_messages WHERE company_id = ? AND channel = ? AND conversation_id = ? AND message_id = ?`)
      .get(companyId, m.channel, m.conversationId, m.messageId) as Row;
    return { message: toMessage(row), duplicate: true };
  }

  sentAt(companyId: string, channel: string, conversationId: string, messageId: string): string | undefined {
    const row = this.db.prepare(
      `SELECT sent_at FROM channel_messages
       WHERE company_id = ? AND channel = ? AND conversation_id = ? AND message_id = ?`,
    ).get(companyId, channel, conversationId, messageId) as { sent_at: string } | undefined;
    return row?.sent_at;
  }

  previousStatement(m: TranscriptMessage): number | undefined {
    const row = this.db.prepare(
      `SELECT seq FROM channel_messages WHERE company_id = ? AND channel = ? AND conversation_id = ?
       AND sender_kind = 'person' AND sender_user_id = ? AND seq < ? ORDER BY seq DESC LIMIT 1`,
    ).get(m.companyId, m.channel, m.conversationId, m.senderUserId ?? null, m.seq) as { seq: number } | undefined;
    return row?.seq;
  }

  /** Historical session IDs lack a channel. Return null if there is no unique group to resume. */
  groupOf(companyId: string, conversationId: string) {
    const rows = this.db.prepare(`
      SELECT DISTINCT channel FROM channel_messages
      WHERE company_id = ? AND conversation_id = ? AND chat_type = 'group' LIMIT 2
    `).all(companyId, conversationId) as { channel: string }[];
    if (rows.length > 1) return null;
    return rows.length ? { channel: rows[0].channel, conversationId } : undefined;
  }

  /** Newest window for display, or the first batch after an explicit consolidation cursor. */
  list(companyId: string, conversationId: string, opts: {
    afterSeq?: number;
    throughSeq?: number;
    limit?: number;
    viewer?: Viewer;
    from?: string;
    before?: string;
    channel?: string;
    chatType?: ChatType;
  } = {}): TranscriptMessage[] {
    const audience = audienceFilter(opts.viewer, this.telegramGroupMemory);
    const order = opts.afterSeq === undefined ? "DESC" : "ASC";
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM channel_messages
           WHERE company_id = ? AND conversation_id = ? AND seq > ? AND seq <= ?${audience.clause}
             ${opts.from ? "AND sent_at >= ?" : ""} ${opts.before ? "AND sent_at < ?" : ""}
             ${opts.channel ? "AND channel = ?" : ""} ${opts.chatType ? "AND chat_type = ?" : ""}
           ORDER BY seq ${order} LIMIT ?
         ) ORDER BY seq`,
      )
      .all(companyId, conversationId, opts.afterSeq ?? 0, opts.throughSeq ?? Number.MAX_SAFE_INTEGER,
        ...audience.values, ...(opts.from ? [opts.from] : []), ...(opts.before ? [opts.before] : []),
        ...(opts.channel ? [opts.channel] : []), ...(opts.chatType ? [opts.chatType] : []), opts.limit ?? 1000) as Row[];
    return rows.map(toMessage);
  }

  conversations(companyId: string, viewer?: Viewer): ConversationSummary[] {
    const audience = audienceFilter(viewer, this.telegramGroupMemory);
    const rows = this.db
      .prepare(
        `SELECT conversation_id, MAX(chat_type) AS chat_type,
                CASE WHEN MIN(audience) = MAX(audience) THEN MIN(audience) WHEN SUM(audience = 'owners') > 0 THEN 'owners' ELSE 'managers' END AS audience,
                COUNT(*) AS n,
                MAX(seq) AS last_seq, MAX(sent_at) AS last_at
         FROM channel_messages WHERE company_id = ?${audience.clause} GROUP BY conversation_id ORDER BY last_seq DESC`,
      )
      .all(companyId, ...audience.values) as { conversation_id: string; chat_type: ChatType; audience: Audience; n: number; last_seq: number; last_at: string }[];
    return rows.map((r) => ({
      conversationId: r.conversation_id,
      chatType: r.chat_type,
      audience: r.audience,
      messages: r.n,
      lastSeq: r.last_seq,
      lastAt: r.last_at,
    }));
  }

  /** Filter tenant, audience and calendar range *before* applying the retrieval budget. */
  search(companyId: string, viewer: Viewer, terms: string[], limit = 200, opts: {
    from?: string; before?: string; peopleOnly?: boolean;
  } = {}): TranscriptMessage[] {
    if (!terms.length && !opts.from) return [];
    const audience = audienceFilter(viewer, this.telegramGroupMemory);
    const scope = `company_id = ?${audience.clause} ${opts.from ? "AND sent_at >= ?" : ""}
      ${opts.before ? "AND sent_at < ?" : ""} ${opts.peopleOnly ? "AND sender_kind = 'person'" : ""}`;
    const args = [companyId, ...audience.values, ...(opts.from ? [opts.from] : []), ...(opts.before ? [opts.before] : [])];
    if (!terms.length) {
      const rows = this.db.prepare(`SELECT * FROM channel_messages WHERE ${scope} ORDER BY sent_at DESC, seq DESC LIMIT ?`)
        .all(...args, limit) as Row[];
      return rows.map(toMessage);
    }
    const words = terms.slice(0, 12).map(searchSpellings);
    if (!this.indexed) {
      // Custom SQLite builds without FTS5. Prefer all-term matches over recent partial matches.
      const tests = words.flat().map(() => "(LOWER(text) LIKE ? OR LOWER(sender_name) LIKE ?)");
      const values = words.flatMap((variants) => variants.flatMap((t) => {
        const like = `%${t.replace(/[%_]/g, "")}%`;
        return [like, like];
      }));
      const numbers = terms.slice(0, 12).filter(t => /\d/.test(t));
      const required = numbers.map(() => "AND (LOWER(text) LIKE ? OR LOWER(sender_name) LIKE ?)").join(" ");
      const rows = this.db.prepare(`SELECT * FROM channel_messages WHERE ${scope} ${required} AND (${tests.join(" OR ")})
        ORDER BY ${tests.join(" + ")} DESC, sent_at DESC, seq DESC LIMIT ?`)
        .all(...args, ...numbers.flatMap(t => [`%${t}%`, `%${t}%`]), ...values, ...values, limit) as Row[];
      return rows.map(toMessage);
    }
    // Quote each literal before passing it to MATCH. The query language never sees user syntax.
    // A small amount of prefix expansion covers suffixes and common typos. The final ranker checks
    // actual words, so a partial index hit alone can never count as evidence.
    const quote = (word: string) => `"${word.replaceAll('"', '""')}"`;
    const match = (word: string) => word.length < 4 || /\d/.test(word)
      ? quote(word) : quote(word.slice(0, Math.max(4, word.length - 1))) + "*";
    const clauses = words.map((variants) => `(${variants.map(match).join(" OR ")})`);
    const query = this.db.prepare(`SELECT c.* FROM message_search CROSS JOIN channel_messages c
      WHERE c.seq = message_search.rowid AND message_search MATCH ? AND ${scope}
      ORDER BY message_search.rank, c.sent_at DESC, c.seq DESC LIMIT ?`);
    // The ranker requires every identifier. Apply that condition before LIMIT
    // so popular words cannot crowd out a specific older receipt. Keep the
    // other words in MATCH to rank documents sharing the same number.
    const required = clauses.filter((_, i) => /\d/.test(terms[i]));
    const optional = clauses.join(" OR ");
    const expression = !required.length ? optional : required.length === clauses.length
      ? required.join(" AND ") : `(${optional}) AND ${required.join(" AND ")}`;
    const rows = query.all(expression, ...args, limit) as Row[];
    if (words.length === 1 && terms[0].length >= 5 && !/\d/.test(terms[0]) && rows.length === 0) {
      // Start narrow. Jumping straight to "pr*" for "projectro" would bury the rare text
      // under a year's worth of messages from people whose name starts with those letters.
      const term = terms[0];
      for (const length of new Set([term.length - 2, Math.floor(term.length / 2), 2])) {
        const fuzzy = query.all(quote(term.slice(0, length)) + "*", ...args, limit) as Row[];
        if (fuzzy.length) return fuzzy.map(toMessage);
      }
    }
    return rows.map(toMessage);
  }
}

function audienceFilter(viewer: Viewer | undefined, policy: TelegramGroupMemory): { clause: string; values: string[] } {
  const { only, not } = viewer ? audienceRule(viewer) : {};
  const list = only ?? not;
  const clause = list ? ` AND audience ${only ? "IN" : "NOT IN"} (${list.map(() => "?").join(", ")})` : "";
  return viewer?.group ? {
    clause: clause + " AND chat_type = 'group' AND channel = ? AND conversation_id = ?",
    values: [...(list ?? []), viewer.group.channel, viewer.group.conversationId],
  } : {
    clause: clause + (excludeTelegramGroups(viewer, policy) ? " AND NOT (channel = 'telegram' AND chat_type = 'group')" : ""),
    values: list ?? [],
  };
}

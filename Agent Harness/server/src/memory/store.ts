/** Layers 2–3 of memory: consolidated records and per-day digests, plus consolidation cursors. */
import type { DB } from "../local/db";
import { factSequence, type Audience, type Digest, type MemoryFact, type MemoryRecord } from "./types";
import { audienceRule, canSeeFact, excludeTelegramGroups, type TelegramGroupMemory, type Viewer } from "./visibility";

export class MemoryStore {
  private readonly legacyGroupSource;

  constructor(private readonly db: DB, private readonly telegramGroupMemory: TelegramGroupMemory = "room") {
    // A pre-channel fact can still be served privately if its exact original row proves
    // a non-Telegram source. Raw conversation and provider message IDs alone can collide.
    this.legacyGroupSource = db.prepare(`SELECT channel FROM channel_messages
      WHERE seq = ? AND company_id = ? AND conversation_id = ? AND message_id = ?
        AND chat_type = 'group' AND audience = 'company'`).pluck();
  }

  factVisible(companyId: string, viewer: Viewer, fact: MemoryFact): boolean {
    return canSeeFact(viewer, fact, this.telegramGroupMemory, () => this.legacyGroupSource.get(
      factSequence(fact), companyId, fact.source.conversationId, fact.source.messageId,
    ) as string | undefined);
  }

  listRecords(companyId: string): MemoryRecord[] {
    const rows = this.db
      .prepare(`SELECT record_json FROM memory_records WHERE company_id = ? ORDER BY updated_at DESC, id`)
      .all(companyId) as { record_json: string }[];
    return rows.map((r) => JSON.parse(r.record_json) as MemoryRecord);
  }

  getRecord(companyId: string, id: string): MemoryRecord | null {
    const row = this.db
      .prepare(`SELECT record_json FROM memory_records WHERE company_id = ? AND id = ?`)
      .get(companyId, id) as { record_json: string } | undefined;
    return row ? (JSON.parse(row.record_json) as MemoryRecord) : null;
  }

  putRecord(record: MemoryRecord): void {
    this.db
      .prepare(
        `INSERT INTO memory_records (company_id, id, record_json, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (company_id, id) DO UPDATE SET record_json = excluded.record_json, updated_at = excluded.updated_at`,
      )
      .run(record.companyId, record.id, JSON.stringify(record), record.updatedAt);
  }

  putDigest(d: Digest): void {
    this.db
      .prepare(
        `INSERT INTO memory_digests (company_id, conversation_id, date, audience, summary, message_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (company_id, conversation_id, date) DO UPDATE SET
           audience = excluded.audience, summary = excluded.summary,
           message_count = excluded.message_count, updated_at = excluded.updated_at`,
      )
      .run(d.companyId, d.conversationId, d.date, d.audience, d.summary, d.messageCount, d.updatedAt);
  }

  /** Digests of a conversation (or of all conversations), newest day first. */
  listDigests(companyId: string, opts: {
    conversationId?: string; channel?: string; before?: string; limit?: number; viewer?: Viewer;
  } = {}): Digest[] {
    // Legacy digests have no channel key. Resolve the safest audience once per conversation,
    // including messages received since the last consolidation, then apply the result limit.
    const group = opts.viewer?.group;
    const id = group?.conversationId ?? opts.conversationId;
    const channel = group?.channel ?? opts.channel;
    const { only, not } = opts.viewer ? audienceRule(opts.viewer) : {};
    const audiences = only ?? not;
    const filter = audiences ? `AND effective_audience ${only ? "IN" : "NOT IN"} (${audiences.map(() => "?").join(", ")})` : "";
    const params = id === undefined ? [companyId] : [companyId, id];
    const rows = this.db
      .prepare(
        `WITH participants AS (
           SELECT DISTINCT conversation_id, audience, channel, chat_type
           FROM channel_messages WHERE company_id = ? ${id === undefined ? "" : "AND conversation_id = ?"}
         ), scope AS (
           SELECT conversation_id, MIN(audience) AS lo, MAX(audience) AS hi, MAX(audience = 'owners') AS owner,
                  MIN(channel) AS first_channel, MAX(channel) AS last_channel, MIN(chat_type) AS first_type,
                  MAX(channel = 'telegram' AND chat_type = 'group') AS telegram_group
           FROM participants
           GROUP BY conversation_id
         ), visible AS (
           SELECT d.*, CASE
             WHEN s.lo <> d.audience OR s.hi <> d.audience THEN
               CASE WHEN d.audience = 'owners' OR s.owner THEN 'owners' ELSE 'managers' END
             ELSE d.audience END AS effective_audience
           FROM memory_digests d LEFT JOIN scope s ON s.conversation_id = d.conversation_id
           WHERE d.company_id = ? ${id === undefined ? "" : "AND d.conversation_id = ?"} AND d.date < ?
             ${channel === undefined ? "" : "AND s.first_channel = ? AND s.last_channel = ?"}
             ${group ? "AND s.first_type = 'group'" : ""}
             ${excludeTelegramGroups(opts.viewer, this.telegramGroupMemory) ? "AND s.telegram_group = 0" : ""}
         )
         SELECT * FROM visible WHERE 1 ${filter} ORDER BY date DESC, conversation_id LIMIT ?`,
      )
      .all(...params, ...params, opts.before ?? "9999", ...(channel === undefined ? [] : [channel, channel]),
        ...(audiences ?? []), opts.limit ?? 50) as {
        company_id: string; conversation_id: string; date: string; effective_audience: Audience; summary: string; message_count: number; updated_at: string;
      }[];
    return rows.map((r) => ({
      companyId: r.company_id,
      conversationId: r.conversation_id,
      date: r.date,
      audience: r.effective_audience,
      summary: r.summary,
      messageCount: r.message_count,
      updatedAt: r.updated_at,
    }));
  }

  cursor(companyId: string, conversationId: string): number {
    const row = this.db
      .prepare(`SELECT last_seq FROM memory_cursors WHERE company_id = ? AND conversation_id = ?`)
      .get(companyId, conversationId) as { last_seq: number } | undefined;
    return row?.last_seq ?? 0;
  }

  setCursor(companyId: string, conversationId: string, lastSeq: number): void {
    this.db
      .prepare(
        `INSERT INTO memory_cursors (company_id, conversation_id, last_seq) VALUES (?, ?, ?)
         ON CONFLICT (company_id, conversation_id) DO UPDATE SET last_seq = excluded.last_seq`,
      )
      .run(companyId, conversationId, lastSeq);
  }

  /** Drop derived memory (records, digests, cursors) for a rebuild. The transcript is kept. */
  reset(companyId: string): void {
    this.transaction(() => {
      for (const table of ["memory_records", "memory_digests", "memory_cursors"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE company_id = ?`).run(companyId);
      }
    });
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }
}

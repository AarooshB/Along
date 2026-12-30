/** Layers 2–3 of memory: consolidated records and per-day digests, plus consolidation cursors. */
import type { DB } from "../local/db";
import type { Audience, Digest, MemoryRecord } from "./types";

export class MemoryStore {
  constructor(private readonly db: DB) {}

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
  listDigests(companyId: string, opts: { conversationId?: string; channel?: string; before?: string; limit?: number } = {}): Digest[] {
    // Older digests are keyed by conversation ID. If an ID crosses channels, its
    // summary cannot safely be attributed to one channel.
    const channel = opts.channel === undefined ? "" : `
      AND EXISTS (
        SELECT 1 FROM channel_messages m
        WHERE m.company_id = d.company_id AND m.conversation_id = d.conversation_id
        GROUP BY m.conversation_id HAVING MIN(m.channel) = ? AND MAX(m.channel) = ?
      )`;
    const channelArgs = opts.channel === undefined ? [] : [opts.channel, opts.channel];
    const rows = this.db
      .prepare(
        `SELECT d.*,
                CASE WHEN EXISTS (
                  SELECT 1 FROM channel_messages m
                  WHERE m.company_id = d.company_id AND m.conversation_id = d.conversation_id AND m.audience <> d.audience
                ) THEN CASE WHEN d.audience = 'owners' OR EXISTS (
                  SELECT 1 FROM channel_messages o
                  WHERE o.company_id = d.company_id AND o.conversation_id = d.conversation_id AND o.audience = 'owners'
                ) THEN 'owners' ELSE 'managers' END ELSE d.audience END AS effective_audience
         FROM memory_digests d WHERE d.company_id = ? AND (? IS NULL OR d.conversation_id = ?) AND d.date < ?${channel}
         ORDER BY d.date DESC, d.conversation_id LIMIT ?`,
      )
      .all(companyId, opts.conversationId ?? null, opts.conversationId ?? null, opts.before ?? "9999", ...channelArgs, opts.limit ?? 50) as {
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

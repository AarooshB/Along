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
           summary = excluded.summary, message_count = excluded.message_count, updated_at = excluded.updated_at`,
      )
      .run(d.companyId, d.conversationId, d.date, d.audience, d.summary, d.messageCount, d.updatedAt);
  }

  /** Digests of a conversation (or of all conversations), newest day first. */
  listDigests(companyId: string, opts: { conversationId?: string; before?: string; limit?: number } = {}): Digest[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM memory_digests WHERE company_id = ? AND (? IS NULL OR conversation_id = ?) AND date < ?
         ORDER BY date DESC, conversation_id LIMIT ?`,
      )
      .all(companyId, opts.conversationId ?? null, opts.conversationId ?? null, opts.before ?? "9999", opts.limit ?? 50) as {
        company_id: string; conversation_id: string; date: string; audience: Audience; summary: string; message_count: number; updated_at: string;
      }[];
    return rows.map((r) => ({
      companyId: r.company_id,
      conversationId: r.conversation_id,
      date: r.date,
      audience: r.audience,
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

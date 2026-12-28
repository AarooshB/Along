/**
 * Messages the assistant sends on its own: reminders now, and anything else that isn't a reply. The channel
 * listener claims what is due, sends it, and reports back. Kept in SQLite, so a restart loses nothing.
 * The listener keeps its own record of sends by id, so a message claimed twice still goes out once.
 */
import type { DB } from "../local/db";

export type OutboxStatus = "scheduled" | "sending" | "sent" | "failed" | "uncertain" | "cancelled";
/** retry = certainly not sent (offline, rate limited). uncertain = may have been sent, so never repeated. */
export type SendReport = "accepted" | "failed" | "uncertain" | "retry";

export interface OutboxTarget {
  /** One person, by roster id. Their number is looked up when it is sent, never stored here. */
  employeeId?: string;
  /** Or a group conversation. */
  conversationId?: string;
}

export interface OutboxItem extends OutboxTarget {
  id: number;
  companyId: string;
  toName: string;
  text: string;
  sendAt: string;
  status: OutboxStatus;
  attempts: number;
  createdByUserId: string;
  createdByEmployeeId?: string;
  createdByName: string;
}

export type NewOutboxItem = OutboxTarget & Pick<OutboxItem, "companyId" | "toName" | "text" | "createdByUserId" | "createdByEmployeeId" | "createdByName"> & {
  sendAt: Date;
  /** The same request delivered twice is stored once. */
  sourceKey: string;
};

const MAX_ATTEMPTS = 12;
/** A claim with no report after this long means the listener stopped in between. */
const LEASE_MS = 3 * 60_000;

interface Row {
  id: number; company_id: string; to_employee_id: string | null; to_conversation_id: string | null; to_name: string; text: string;
  send_at: string; status: OutboxStatus; attempts: number; created_by_user_id: string; created_by_employee_id: string | null; created_by_name: string;
}

const toItem = (r: Row): OutboxItem => ({
  id: r.id, companyId: r.company_id, toName: r.to_name, text: r.text, sendAt: r.send_at, status: r.status, attempts: r.attempts,
  createdByUserId: r.created_by_user_id, createdByName: r.created_by_name,
  ...(r.to_employee_id ? { employeeId: r.to_employee_id } : {}), ...(r.to_conversation_id ? { conversationId: r.to_conversation_id } : {}),
  ...(r.created_by_employee_id ? { createdByEmployeeId: r.created_by_employee_id } : {}),
});

export class OutboxStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  add(item: NewOutboxItem): OutboxItem {
    this.db.prepare(`INSERT INTO outbox (company_id, to_employee_id, to_conversation_id, to_name, text, send_at, created_by_user_id, created_by_employee_id, created_by_name, source_key, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (company_id, source_key) DO NOTHING`)
      .run(item.companyId, item.employeeId ?? null, item.conversationId ?? null, item.toName, item.text, item.sendAt.toISOString(),
        item.createdByUserId, item.createdByEmployeeId ?? null, item.createdByName, item.sourceKey, this.clock().toISOString());
    return toItem(this.db.prepare(`SELECT * FROM outbox WHERE company_id = ? AND source_key = ?`).get(item.companyId, item.sourceKey) as Row);
  }

  /** What is due now, oldest first, marked as being sent. */
  claim(limit = 10): OutboxItem[] {
    const now = this.clock();
    const rows = this.db.prepare(`UPDATE outbox SET status = 'sending', claimed_at = ?, attempts = attempts + 1 WHERE id IN (
        SELECT id FROM outbox WHERE (status = 'scheduled' AND send_at <= ? AND (retry_at IS NULL OR retry_at <= ?)) OR (status = 'sending' AND claimed_at <= ?)
        ORDER BY send_at, id LIMIT ?) RETURNING *`)
      .all(now.toISOString(), now.toISOString(), now.toISOString(), new Date(now.getTime() - LEASE_MS).toISOString(), limit) as Row[];
    return rows.sort((a, b) => a.send_at.localeCompare(b.send_at) || a.id - b.id).map(toItem);
  }

  /** Returns the item when this report settled it (not for a repeat of the report, or a retry). */
  report(id: number, result: SendReport): OutboxItem | undefined {
    const row = this.db.prepare(`SELECT * FROM outbox WHERE id = ? AND status = 'sending'`).get(id) as Row | undefined;
    if (!row) return undefined;
    const now = this.clock();
    if (result === "retry" && row.attempts < MAX_ATTEMPTS) {
      const wait = Math.min(2 ** (row.attempts - 1), 30) * 60_000;
      this.db.prepare(`UPDATE outbox SET status = 'scheduled', retry_at = ? WHERE id = ?`).run(new Date(now.getTime() + wait).toISOString(), id);
      return undefined;
    }
    const status: OutboxStatus = result === "accepted" ? "sent" : result === "uncertain" ? "uncertain" : "failed";
    this.db.prepare(`UPDATE outbox SET status = ?, settled_at = ? WHERE id = ?`).run(status, now.toISOString(), id);
    return { ...toItem(row), status };
  }

  /** Still to come, for one company. */
  upcoming(companyId: string): OutboxItem[] {
    return (this.db.prepare(`SELECT * FROM outbox WHERE company_id = ? AND status = 'scheduled' ORDER BY send_at, id`).all(companyId) as Row[]).map(toItem);
  }

  cancel(companyId: string, id: number): boolean {
    return this.db.prepare(`UPDATE outbox SET status = 'cancelled', settled_at = ? WHERE company_id = ? AND id = ? AND status = 'scheduled'`)
      .run(this.clock().toISOString(), companyId, id).changes > 0;
  }
}

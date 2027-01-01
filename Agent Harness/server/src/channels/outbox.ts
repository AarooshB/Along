/**
 * Messages the assistant sends on its own: reminders now, and anything else that isn't a reply. The channel
 * listener claims what is due, sends it, and reports back. Kept in SQLite, so a restart loses nothing.
 * The listener keeps its own record of sends by id, so a message claimed twice still goes out once.
 */
import { randomUUID } from "node:crypto";
import { ServiceError } from "../contracts/errors";
import type { DB } from "../local/db";
import { nextOccurrence, type ReminderRepeat } from "../reminders/repeat";

export type Channel = "imessage" | "whatsapp" | "telegram";
export type OutboxKind = "reminder" | "relay" | "question" | "answer" | "notice" | "manager_review" | "task_alert";
export interface ClaimReceipt {
  attempt?: number;
  deliveryId?: string;
  channel?: Channel;
  /** HTTP reports must identify their claim. Trusted in-process callers can still settle by ID. */
  fromListener?: true;
}
type FocusKey = { actor: { companyId: string; userId: string }; channel: Channel; conversationId: string };

export type OutboxStatus = "scheduled" | "sending" | "sent" | "failed" | "uncertain" | "cancelled";
/** A paused Telegram DM occurrence is skipped. An uncertain send may already have reached the recipient. */
export type SendReport = "accepted" | "failed" | "uncertain" | "retry" | "paused";

export interface OutboxTarget {
  /** One person, by roster id. Their number is looked up when it is sent, never stored here. */
  employeeId?: string;
  /** Or a group conversation. */
  conversationId?: string;
}

export interface OutboxItem extends OutboxTarget {
  id: number;
  deliveryId?: string;
  channel: Channel;
  kind: OutboxKind;
  requestId?: number;
  bookingReviewId?: number;
  /** Stable public number of a repeating reminder. Each occurrence has a separate delivery ID. */
  seriesId?: number;
  repeat?: ReminderRepeat;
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
  channel: Channel;
  kind?: OutboxKind;
  requestId?: number;
  bookingReviewId?: number;
  seriesId?: number;
  repeat?: ReminderRepeat;
  sendAt: Date;
  /** The same request delivered twice is stored once. */
  sourceKey: string;
};

const MAX_ATTEMPTS = 12;
/** A claim with no report after this long means the listener stopped in between. */
const LEASE_MS = 3 * 60_000;

interface Row {
  recurrence: string | null; series_id: number | null;
  kind: OutboxKind; channel: Channel; request_id: number | null; delivery_id: string | null; claimed_at: string | null;
  booking_review_id: number | null;
  id: number; company_id: string; to_employee_id: string | null; to_conversation_id: string | null; to_name: string; text: string;
  send_at: string; status: OutboxStatus; attempts: number; created_by_user_id: string; created_by_employee_id: string | null; created_by_name: string;
}

const toItem = (r: Row): OutboxItem => ({
  ...(r.recurrence ? { repeat: JSON.parse(r.recurrence) as ReminderRepeat, seriesId: r.series_id ?? r.id } : {}),
  channel: r.channel, kind: r.kind, ...(r.delivery_id ? { deliveryId: r.delivery_id } : {}),
  ...(r.request_id ? { requestId: r.request_id } : {}),
  ...(r.booking_review_id ? { bookingReviewId: r.booking_review_id } : {}),
  id: r.id, companyId: r.company_id, toName: r.to_name, text: r.text, sendAt: r.send_at, status: r.status, attempts: r.attempts,
  createdByUserId: r.created_by_user_id, createdByName: r.created_by_name,
  ...(r.to_employee_id ? { employeeId: r.to_employee_id } : {}), ...(r.to_conversation_id ? { conversationId: r.to_conversation_id } : {}),
  ...(r.created_by_employee_id ? { createdByEmployeeId: r.created_by_employee_id } : {}),
});

export class OutboxStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  add(item: NewOutboxItem): OutboxItem {
    if (!!item.employeeId === !!item.conversationId) throw new Error("A send needs exactly one recipient or group.");
    this.db.prepare(`INSERT INTO outbox (company_id, to_employee_id, to_conversation_id, to_name, text, send_at,
      created_by_user_id, created_by_employee_id, created_by_name, source_key, created_at, delivery_id, channel, kind, request_id,
      recurrence, series_id, booking_review_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (company_id, source_key) DO NOTHING`)
      .run(item.companyId, item.employeeId ?? null, item.conversationId ?? null, item.toName, item.text, item.sendAt.toISOString(),
        item.createdByUserId, item.createdByEmployeeId ?? null, item.createdByName, item.sourceKey, this.clock().toISOString(),
        randomUUID(), item.channel, item.kind ?? "reminder", item.requestId ?? null,
        item.repeat ? JSON.stringify(item.repeat) : null, item.seriesId ?? null, item.bookingReviewId ?? null);
    return toItem(this.db.prepare(`SELECT * FROM outbox WHERE company_id = ? AND source_key = ?`).get(item.companyId, item.sourceKey) as Row);
  }

  /** A scoped status lookup returns no message contents or provider address. */
  relayStatus(actor: { companyId: string; userId: string; employeeId: string }, channel: Channel, recipientId: string, id: number): OutboxStatus | undefined {
    const row = this.db.prepare(`SELECT status FROM outbox WHERE id = ? AND company_id = ? AND channel = ?
      AND to_employee_id = ? AND to_conversation_id IS NULL AND kind = 'relay'
      AND created_by_user_id = ? AND created_by_employee_id = ?`)
      .get(id, actor.companyId, channel, recipientId, actor.userId, actor.employeeId) as { status: OutboxStatus } | undefined;
    return row?.status;
  }

  /** What is due now, oldest first, marked as being sent. */
  claim(channel: Channel, limit = 10, legacyWhatsapp = false): OutboxItem[] {
    if (legacyWhatsapp && channel !== "whatsapp") return [];
    const now = this.clock();
    // Older WhatsApp listeners persist only the numeric ID. Choose that identity
    // atomically on their first claim, never switching keys after a possible send.
    // Reclaims require an upgraded listener that reports its attempt number.
    const rows = this.db.prepare(`UPDATE outbox SET status = 'sending', claimed_at = ?, attempts = attempts + 1
      ${legacyWhatsapp ? ", delivery_id = NULL" : ""} WHERE id IN (
        SELECT id FROM outbox WHERE channel = ? ${legacyWhatsapp ? "AND attempts = 0 AND kind <> 'task_alert'" : ""}
        AND ((status = 'scheduled' AND send_at <= ? AND (retry_at IS NULL OR retry_at <= ?)) OR (status = 'sending' AND claimed_at <= ?))
        ORDER BY send_at, id LIMIT ?) RETURNING *`)
      .all(now.toISOString(), channel, now.toISOString(), now.toISOString(), new Date(now.getTime() - LEASE_MS).toISOString(), limit) as Row[];
    return rows.sort((a, b) => a.send_at.localeCompare(b.send_at) || a.id - b.id).map(toItem);
  }

  /** Returns the item when this report settled it (not for a repeat of the report, or a retry). */
  report(id: number, result: SendReport, receipt: ClaimReceipt = {}): OutboxItem | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as Row | undefined;
      const stale = () => {
        if (receipt.fromListener) throw new ServiceError("conflict", "This outbox claim is no longer current.");
        return undefined;
      };
      if (!row || !row.attempts || (receipt.channel !== undefined && receipt.channel !== row.channel) ||
          (receipt.attempt !== undefined && receipt.attempt !== row.attempts) ||
          (receipt.deliveryId !== undefined && receipt.deliveryId !== row.delivery_id)) return stale();
      if (receipt.fromListener) {
        // A legacy WhatsApp row predates UUIDs. Its numeric ID alone only identifies
        // the first claim. A late worker cannot settle the next worker's lease.
        const legacy = row.channel === "whatsapp" && !row.delivery_id;
        if ((!legacy && !receipt.deliveryId) || (!receipt.attempt && !(legacy && row.attempts === 1))) return stale();
      }
      const paused = result === "paused";
      if (paused && (row.channel !== "telegram" || row.kind !== "reminder" || !row.recurrence || !row.to_employee_id || row.to_conversation_id)) {
        throw new ServiceError("invalid_input", "A pause applies only to recurring Telegram DMs.");
      }
      const retry = result === "retry" && row.attempts < MAX_ATTEMPTS;
      const status = result === "accepted" ? "sent" : result === "uncertain" ? "uncertain" : paused ? "cancelled" : "failed";
      if (row.status !== "sending") return row.status === (retry ? "scheduled" : status) ? undefined : stale();
      const now = this.clock();
      if (retry) {
        const wait = Math.min(2 ** (row.attempts - 1), 30) * 60_000;
        this.db.prepare("UPDATE outbox SET status = 'scheduled', retry_at = ? WHERE id = ?").run(new Date(now.getTime() + wait).toISOString(), id);
        return undefined;
      }
      this.db.prepare("UPDATE outbox SET status = ?, settled_at = ? WHERE id = ?").run(status, now.toISOString(), id);
      const item: OutboxItem = { ...toItem(row), status };
      if (status === "sent" || status === "uncertain" || paused) this.advance(item, now, row.claimed_at);
      return item;
    }).immediate();
  }

  /** Called inside the settlement transaction. Replayed receipts cannot create another occurrence. */
  private advance(item: OutboxItem, now: Date, checkedAt: string | null): void {
    if (item.kind !== "reminder" || !item.repeat || !item.seriesId) return;
    const sendAt = nextOccurrence(item.repeat, new Date(Math.max(Date.parse(item.sendAt), +now)));
    if (!sendAt) return;
    // Do not miss uploads that arrived between checking and settlement.
    const repeat = item.status === "sent" && item.repeat.check?.kind === "uploads" && checkedAt
      ? { ...item.repeat, since: checkedAt } : item.repeat;
    this.add({ ...item, repeat, sendAt, sourceKey: "series:" + item.seriesId + ":" + sendAt.toISOString() });
  }

  /** Lists and cancellations must never expose or drop someone else's relay. */
  upcoming(companyId: string, channel: Channel): OutboxItem[] {
    return (this.db.prepare(`SELECT * FROM outbox WHERE company_id = ? AND channel = ? AND kind = 'reminder' AND status = 'scheduled'
      ORDER BY send_at, id`).all(companyId, channel) as Row[]).map(toItem);
  }

  /** A private read only sees scheduled reminders addressed to the current roster identity. */
  personalReminders(actor: { companyId: string; userId: string; employeeId: string }, channel: Channel, opts: {
    limit: number; offset?: number; id?: number; recent?: boolean;
  }): OutboxItem[] {
    if (opts.id !== undefined && (!Number.isSafeInteger(opts.id) || opts.id < 1)) return [];
    return (this.db.prepare(`SELECT * FROM outbox WHERE company_id = @companyId AND channel = @channel
      AND status = 'scheduled' AND kind = 'reminder' AND to_employee_id = @employeeId AND to_conversation_id IS NULL
      AND (created_by_employee_id IS NOT to_employee_id OR created_by_user_id = @userId)
      ${opts.id === undefined ? "" : "AND COALESCE(series_id, id) = @id"}
      ORDER BY ${opts.recent ? "COALESCE(series_id, id) DESC" : "send_at, id"} LIMIT @limit OFFSET @offset`)
      .all({ ...actor, channel, id: opts.id ?? null, limit: opts.limit, offset: opts.offset ?? 0 }) as Row[]).map(toItem);
  }

  /** Resolve any private checks outside the transaction that consumes a reply. */
  dueForReply(companyId: string, channel: Channel, target: OutboxTarget): OutboxItem[] {
    if (!target.employeeId && !target.conversationId) return [];
    return (this.db.prepare(`SELECT * FROM outbox WHERE company_id = ? AND channel = ? AND kind = 'reminder' AND status = 'scheduled'
        AND send_at <= ? AND to_employee_id IS ? AND to_conversation_id IS ? ORDER BY send_at, id LIMIT 5`)
      .all(companyId, channel, this.clock().toISOString(), target.employeeId ?? null, target.conversationId ?? null) as Row[]).map(toItem);
  }

  /** Called inside the reply receipt transaction. Respect cancellations and edits during the read. */
  consumeForReply(item: OutboxItem, checkedAt: string, allowed: boolean): boolean {
    const now = this.clock();
    const result = this.db.prepare(`UPDATE outbox SET status = ?, settled_at = ? WHERE id = ? AND company_id = ? AND channel = ?
      AND kind = 'reminder' AND status = 'scheduled' AND send_at = ? AND text = ? AND to_employee_id IS ? AND to_conversation_id IS ?`)
      .run(allowed ? "sent" : "failed", now.toISOString(), item.id, item.companyId, item.channel, item.sendAt, item.text,
        item.employeeId ?? null, item.conversationId ?? null);
    if (!result.changes || !allowed) return false;
    this.advance({ ...item, status: "sent" }, now, checkedAt);
    return true;
  }

  focus({ actor, channel, conversationId }: FocusKey, id: number): void {
    this.db.prepare("INSERT OR REPLACE INTO reminder_focus VALUES (?, ?, ?, ?, ?, ?)")
      .run(actor.companyId, channel, conversationId, actor.userId, id, new Date(this.clock().getTime() + 15 * 60_000).toISOString());
  }

  consumeFocus({ actor, channel, conversationId }: FocusKey): number | undefined {
    const row = this.db.prepare(`DELETE FROM reminder_focus WHERE company_id = ? AND channel = ? AND conversation_id = ? AND user_id = ?
      RETURNING reminder_id, expires_at`).get(actor.companyId, channel, conversationId, actor.userId) as { reminder_id: number; expires_at: string } | undefined;
    return row && row.expires_at > this.clock().toISOString() ? row.reminder_id : undefined;
  }

  /** A concurrent claim, cancellation or edit invalidates the proposed change. Never modify a delivery in flight. */
  editReminder(old: OutboxItem, text: string, sendAt: string, repeat = old.repeat): boolean {
    return !!this.db.prepare(`UPDATE outbox SET text = ?, send_at = ?, recurrence = ?
      WHERE company_id = ? AND channel = ? AND id = ? AND kind = 'reminder' AND status = 'scheduled'
        AND attempts = 0 AND created_by_user_id = ? AND text = ? AND send_at = ? AND recurrence IS ?`)
      .run(text, sendAt, repeat ? JSON.stringify(repeat) : null, old.companyId, old.channel, old.id,
        old.createdByUserId, old.text, old.sendAt, old.repeat ? JSON.stringify(old.repeat) : null).changes;
  }

  cancel(companyId: string, id: number): boolean {
    return this.db.prepare(`UPDATE outbox SET status = 'cancelled', settled_at = ? WHERE company_id = ? AND id = ? AND kind = 'reminder' AND status = 'scheduled'`)
      .run(this.clock().toISOString(), companyId, id).changes > 0;
  }

  /** A derived notification lost its subject before this claim could return to the listener. */
  cancelClaim(item: OutboxItem): boolean {
    return !!this.db.prepare(`UPDATE outbox SET status = 'cancelled', settled_at = ?
      WHERE company_id = ? AND id = ? AND status = 'sending' AND attempts = ?`)
      .run(this.clock().toISOString(), item.companyId, item.id, item.attempts).changes;
  }
}

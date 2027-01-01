/**
 * Messages held for a recipient until the next time they text the assistant. Used when the channel cannot
 * message someone proactively (e.g. Photon plans that only allow replies): the message is delivered inside
 * the recipient's own thread on their next inbound. Scoped by the trusted companyId.
 */
import type { DB } from "../local/db";

/** Fetch one extra to tell the user there is another page without counting a large inbox. */
export const RELAY_PAGE = 5;

/** said = "tell Maya …", asked = a question that expects an answer, answered = the answer coming back. */
export type RelayKind = "said" | "asked" | "answered" | "manager_review";

export interface PendingRelay {
  fromName: string;
  text: string;
  kind: RelayKind;
  requestId?: number;
  bookingReviewId?: number;
}

export interface QueuedRelay extends PendingRelay {
  id: number;
}

export interface HeldRelay extends PendingRelay {
  toEmployeeId: string;
  toName?: string;
}

export interface PendingRelayStore {
  /** Hold a message for a person (by employee id) in their company. */
  record(companyId: string, relay: HeldRelay): number;
  status(companyId: string, employeeId: string, id: number): "held" | "included" | undefined;
  /** Read without draining the inbox. A crash before saving the reply must not lose these. */
  pending(companyId: string, employeeId: string, manager?: boolean): QueuedRelay[];
  acknowledge(companyId: string, employeeId: string, ids: number[]): void;
  /** Drops an answer nobody has seen yet, because it changed. Returns how many were dropped. */
  withdrawAnswer(companyId: string, requestId: number): number;
}

/** In-memory fallback (tests, or a caller that wires no database). */
export class InMemoryPendingRelayStore implements PendingRelayStore {
  private rows: (HeldRelay & { companyId: string; id: number })[] = [];
  private nextId = 1;
  record(companyId: string, relay: HeldRelay): number {
    const id = this.nextId++;
    this.rows.push({ companyId, ...relay, id });
    return id;
  }
  status(companyId: string, employeeId: string, id: number): "held" | "included" | undefined {
    // This fallback discards acknowledged messages. It cannot verify status afterward.
    if (this.rows.some((r) => r.companyId === companyId && r.toEmployeeId === employeeId && r.id === id && r.kind === "said")) {
      return "held";
    }
  }
  pending(companyId: string, employeeId: string, manager = false): QueuedRelay[] {
    const hits = this.rows.filter((r) => r.companyId === companyId && r.toEmployeeId === employeeId &&
      (manager || r.kind !== "manager_review")).slice(0, RELAY_PAGE + 1);
    return hits.map(({ id, fromName, text, kind, requestId, bookingReviewId }) =>
      ({ id, fromName, text, kind, ...(requestId ? { requestId } : {}), ...(bookingReviewId ? { bookingReviewId } : {}) }));
  }
  acknowledge(companyId: string, employeeId: string, ids: number[]): void {
    this.rows = this.rows.filter((r) => r.companyId !== companyId || r.toEmployeeId !== employeeId || !ids.includes(r.id));
  }
  withdrawAnswer(companyId: string, requestId: number): number {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.companyId === companyId && r.requestId === requestId && r.kind === "answered"));
    return before - this.rows.length;
  }
}

export class SqlitePendingRelayStore implements PendingRelayStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  record(companyId: string, relay: HeldRelay): number {
    const result = this.db
      .prepare(`INSERT INTO pending_relays (company_id, to_employee_id, from_name, text, kind, request_id, booking_review_id, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(companyId, relay.toEmployeeId, relay.fromName, relay.text, relay.kind, relay.requestId ?? null,
        relay.bookingReviewId ?? null, this.clock().toISOString());
    return Number(result.lastInsertRowid);
  }

  status(companyId: string, employeeId: string, id: number): "held" | "included" | undefined {
    const row = this.db.prepare(`SELECT delivered_at FROM pending_relays
      WHERE company_id = ? AND to_employee_id = ? AND id = ? AND kind = 'said'`)
      .get(companyId, employeeId, id) as { delivered_at: string | null } | undefined;
    if (row) return row.delivered_at ? "included" : "held";
  }

  withdrawAnswer(companyId: string, requestId: number): number {
    return this.db.prepare(`DELETE FROM pending_relays WHERE company_id = ? AND request_id = ? AND kind = 'answered' AND delivered_at IS NULL`)
      .run(companyId, requestId).changes;
  }

  pending(companyId: string, employeeId: string, manager = false): QueuedRelay[] {
    const rows = this.db
      .prepare(`SELECT id, from_name, text, kind, request_id, booking_review_id FROM pending_relays
                WHERE company_id = ? AND to_employee_id = ? AND delivered_at IS NULL
                AND (kind <> 'manager_review' OR (? AND EXISTS (
                  SELECT 1 FROM staff_bookings b WHERE b.company_id = pending_relays.company_id
                  AND b.id = booking_review_id AND b.status = 'pending' AND b.starts_at > ?
                ))) ORDER BY id LIMIT ?`)
      .all(companyId, employeeId, Number(manager), this.clock().getTime(), RELAY_PAGE + 1) as
      { id: number; from_name: string; text: string; kind: RelayKind; request_id: number | null; booking_review_id: number | null }[];
    return rows.map((r) => ({ id: r.id, fromName: r.from_name, text: r.text, kind: r.kind,
      ...(r.request_id ? { requestId: r.request_id } : {}), ...(r.booking_review_id ? { bookingReviewId: r.booking_review_id } : {}) }));
  }

  acknowledge(companyId: string, employeeId: string, ids: number[]): void {
    const ack = this.db.prepare(`UPDATE pending_relays SET delivered_at = ?
      WHERE company_id = ? AND to_employee_id = ? AND id = ? AND delivered_at IS NULL`);
    for (const id of ids) ack.run(this.clock().toISOString(), companyId, employeeId, id);
  }
}

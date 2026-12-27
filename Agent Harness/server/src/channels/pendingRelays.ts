/**
 * Messages held for a recipient until the next time they text the assistant. Used when the channel cannot
 * message someone proactively (e.g. Photon plans that only allow replies): the message is delivered inside
 * the recipient's own thread on their next inbound. Scoped by the trusted companyId.
 */
import type { DB } from "../local/db";

/** said = "tell Maya …", asked = a question that expects an answer, answered = the answer coming back. */
export type RelayKind = "said" | "asked" | "answered";

export interface PendingRelay {
  fromName: string;
  text: string;
  kind: RelayKind;
  requestId?: number;
}

export interface HeldRelay extends PendingRelay {
  toEmployeeId: string;
}

export interface PendingRelayStore {
  /** Hold a message for a person (by employee id) in their company. */
  record(companyId: string, relay: HeldRelay): void;
  /** Undelivered messages held for this person, oldest first; marks them delivered so they go out once. */
  takeFor(companyId: string, employeeId: string): PendingRelay[];
  /** Drops an answer nobody has seen yet, because it changed. Returns how many were dropped. */
  withdrawAnswer(companyId: string, requestId: number): number;
}

/** In-memory fallback (tests, or a caller that wires no database). */
export class InMemoryPendingRelayStore implements PendingRelayStore {
  private rows: (HeldRelay & { companyId: string })[] = [];
  record(companyId: string, relay: HeldRelay): void {
    this.rows.push({ companyId, ...relay });
  }
  takeFor(companyId: string, employeeId: string): PendingRelay[] {
    const mine = (r: HeldRelay & { companyId: string }) => r.companyId === companyId && r.toEmployeeId === employeeId;
    const hits = this.rows.filter(mine);
    this.rows = this.rows.filter((r) => !mine(r));
    return hits.map(({ fromName, text, kind, requestId }) => ({ fromName, text, kind, ...(requestId ? { requestId } : {}) }));
  }
  withdrawAnswer(companyId: string, requestId: number): number {
    const before = this.rows.length;
    this.rows = this.rows.filter((r) => !(r.companyId === companyId && r.requestId === requestId && r.kind === "answered"));
    return before - this.rows.length;
  }
}

export class SqlitePendingRelayStore implements PendingRelayStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  record(companyId: string, relay: HeldRelay): void {
    this.db
      .prepare(`INSERT INTO pending_relays (company_id, to_employee_id, from_name, text, kind, request_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(companyId, relay.toEmployeeId, relay.fromName, relay.text, relay.kind, relay.requestId ?? null, this.clock().toISOString());
  }

  withdrawAnswer(companyId: string, requestId: number): number {
    return this.db.prepare(`DELETE FROM pending_relays WHERE company_id = ? AND request_id = ? AND kind = 'answered' AND delivered_at IS NULL`)
      .run(companyId, requestId).changes;
  }

  takeFor(companyId: string, employeeId: string): PendingRelay[] {
    const rows = this.db
      .prepare(`UPDATE pending_relays SET delivered_at = ? WHERE company_id = ? AND to_employee_id = ? AND delivered_at IS NULL
                RETURNING id, from_name, text, kind, request_id`)
      .all(this.clock().toISOString(), companyId, employeeId) as
      { id: number; from_name: string; text: string; kind: RelayKind; request_id: number | null }[];
    return rows.sort((a, b) => a.id - b.id)
      .map((r) => ({ fromName: r.from_name, text: r.text, kind: r.kind, ...(r.request_id ? { requestId: r.request_id } : {}) }));
  }
}

/**
 * Relayed messages held for a recipient until the next time they text the assistant. Used when the
 * channel cannot message someone proactively (e.g. Photon plans that only allow replies): the message
 * is delivered inside the recipient's own thread on their next inbound. Scoped by the trusted companyId.
 */
import type { DB } from "../local/db";

export interface PendingRelay {
  fromName: string;
  text: string;
}

export interface PendingRelayStore {
  /** Hold a message for a person (by employee id) in their company. */
  record(companyId: string, relay: { toEmployeeId: string; fromName: string; text: string }): void;
  /** Undelivered messages held for this person, oldest first; marks them delivered so they go out once. */
  takeFor(companyId: string, employeeId: string): PendingRelay[];
}

/** In-memory fallback (tests, or a caller that wires no database). */
export class InMemoryPendingRelayStore implements PendingRelayStore {
  private readonly rows: { companyId: string; toEmployeeId: string; fromName: string; text: string; delivered: boolean }[] = [];
  record(companyId: string, relay: { toEmployeeId: string; fromName: string; text: string }): void {
    this.rows.push({ companyId, ...relay, delivered: false });
  }
  takeFor(companyId: string, employeeId: string): PendingRelay[] {
    const hits = this.rows.filter((r) => r.companyId === companyId && r.toEmployeeId === employeeId && !r.delivered);
    for (const r of hits) r.delivered = true;
    return hits.map((r) => ({ fromName: r.fromName, text: r.text }));
  }
}

export class SqlitePendingRelayStore implements PendingRelayStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  record(companyId: string, relay: { toEmployeeId: string; fromName: string; text: string }): void {
    this.db
      .prepare(`INSERT INTO pending_relays (company_id, to_employee_id, from_name, text, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run(companyId, relay.toEmployeeId, relay.fromName, relay.text, this.clock().toISOString());
  }

  takeFor(companyId: string, employeeId: string): PendingRelay[] {
    const rows = this.db
      .prepare(`SELECT id, from_name, text FROM pending_relays WHERE company_id = ? AND to_employee_id = ? AND delivered_at IS NULL ORDER BY id`)
      .all(companyId, employeeId) as { id: number; from_name: string; text: string }[];
    if (rows.length) {
      this.db
        .prepare(`UPDATE pending_relays SET delivered_at = ? WHERE company_id = ? AND to_employee_id = ? AND delivered_at IS NULL`)
        .run(this.clock().toISOString(), companyId, employeeId);
    }
    return rows.map((r) => ({ fromName: r.from_name, text: r.text }));
  }
}

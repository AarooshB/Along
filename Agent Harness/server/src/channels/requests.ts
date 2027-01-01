/**
 * Questions one person asked another through the assistant, and what came of them. This is the shared
 * to-do list between people: it lets a bare "yes" find its question, lets "did he reply?" be answered from
 * a record instead of a guess, and keeps an approval tied to exactly what was asked.
 * Scoped by the trusted companyId; `forPerson` returns only requests that person sent or received.
 */
import type { DB } from "../local/db";

export type RequestKind = "question" | "time_off";
export type Decision = "yes" | "no" | "other";

export interface PersonRequest {
  id: number;
  companyId: string;
  fromEmployeeId: string;
  fromName: string;
  toEmployeeId: string;
  toName: string;
  kind: RequestKind;
  text: string;
  /** Full days asked off (YYYY-MM-DD), resolved when the question was asked. */
  dates: string[];
  createdAt: string;
  /** When the recipient was shown it. An answer only counts after this. */
  seenAt: string | null;
  answeredAt: string | null;
  decision: Decision | null;
  answer: string | null;
  /** Set when a yes should hand this task to someone. */
  handoff?: Handoff;
}

export interface Handoff { taskId: number; toEmployeeId: string }
export type NewRequest = Pick<PersonRequest, "fromEmployeeId" | "fromName" | "toEmployeeId" | "toName" | "kind" | "text" | "dates" | "handoff">;

interface Row {
  id: number; company_id: string; from_employee_id: string; from_name: string; to_employee_id: string; to_name: string;
  kind: RequestKind; text: string; dates: string; created_at: string; seen_at: string | null; answered_at: string | null;
  decision: Decision | null; answer: string | null; task_id: number | null; task_to: string | null;
}

const toRequest = (r: Row): PersonRequest => ({
  id: r.id, companyId: r.company_id, fromEmployeeId: r.from_employee_id, fromName: r.from_name,
  toEmployeeId: r.to_employee_id, toName: r.to_name, kind: r.kind, text: r.text, dates: JSON.parse(r.dates) as string[],
  createdAt: r.created_at, seenAt: r.seen_at, answeredAt: r.answered_at, decision: r.decision, answer: r.answer,
  ...(r.task_id && r.task_to ? { handoff: { taskId: r.task_id, toEmployeeId: r.task_to } } : {}),
});

export class RequestStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  /** Asking the same thing again while it is still open returns the open request instead of a second one. */
  open(companyId: string, r: NewRequest): { request: PersonRequest; duplicate: boolean } {
    return this.db.transaction(() => {
      const same = this.db.prepare(
        `SELECT * FROM person_requests WHERE company_id = ? AND from_employee_id = ? AND to_employee_id = ? AND answered_at IS NULL
           AND kind = ? AND ((kind = 'time_off' AND dates = ?) OR (kind = 'question' AND LOWER(text) = LOWER(?)))
           ORDER BY id DESC LIMIT 1`,
      ).get(companyId, r.fromEmployeeId, r.toEmployeeId, r.kind, JSON.stringify(r.dates), r.text) as Row | undefined;
      if (same) return { request: toRequest(same), duplicate: true };
      const row = this.db.prepare(
        `INSERT INTO person_requests (company_id, from_employee_id, from_name, to_employee_id, to_name, kind, text, dates, created_at, task_id, task_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
      ).get(companyId, r.fromEmployeeId, r.fromName, r.toEmployeeId, r.toName, r.kind, r.text, JSON.stringify(r.dates),
        this.clock().toISOString(), r.handoff?.taskId ?? null, r.handoff?.toEmployeeId ?? null) as Row;
      return { request: toRequest(row), duplicate: false };
    }).immediate();
  }

  markSeen(companyId: string, ids: number[]): void {
    const stmt = this.db.prepare(`UPDATE person_requests SET seen_at = ? WHERE company_id = ? AND id = ? AND seen_at IS NULL`);
    for (const id of ids) stmt.run(this.clock().toISOString(), companyId, id);
  }

  /** A confirmed non-delivery must not block the sender from asking again. The outbox keeps the failed receipt. */
  withdrawUnsent(companyId: string, id: number): void {
    this.db.prepare("DELETE FROM person_requests WHERE company_id = ? AND id = ? AND seen_at IS NULL AND answered_at IS NULL")
      .run(companyId, id);
  }

  cancelQueuedAnswer(companyId: string, id: number): number {
    return this.db.prepare(`UPDATE outbox SET status = 'cancelled', settled_at = ? WHERE company_id = ?
      AND kind = 'answer' AND request_id = ? AND status = 'scheduled'`)
      .run(this.clock().toISOString(), companyId, id).changes;
  }

  /** Records the answer once. Only the person who was asked can answer; false when it was already answered. */
  answer(companyId: string, id: number, by: string, decision: Decision, answer: string): boolean {
    return this.db.prepare(
      `UPDATE person_requests SET answered_at = ?, decision = ?, answer = ?
       WHERE company_id = ? AND id = ? AND to_employee_id = ? AND seen_at IS NOT NULL AND answered_at IS NULL`,
    ).run(this.clock().toISOString(), decision, answer, companyId, id, by).changes === 1;
  }

  /** The person who answered changed their mind. */
  revise(companyId: string, id: number, by: string, decision: Decision, answer: string): boolean {
    return this.db.prepare(
      `UPDATE person_requests SET answered_at = ?, decision = ?, answer = ?
       WHERE company_id = ? AND id = ? AND to_employee_id = ? AND answered_at IS NOT NULL AND decision <> ?`,
    ).run(this.clock().toISOString(), decision, answer, companyId, id, by, decision).changes === 1;
  }

  getFor(companyId: string, employeeId: string, id: number): PersonRequest | undefined {
    const row = this.db.prepare(`SELECT * FROM person_requests WHERE company_id = ? AND id = ?
      AND (from_employee_id = ? OR (to_employee_id = ? AND seen_at IS NOT NULL))`)
      .get(companyId, id, employeeId, employeeId) as Row | undefined;
    return row ? toRequest(row) : undefined;
  }

  /** Bounded private previews, with no question text or reason for time off. */
  inbox(companyId: string, employeeId: string, limit: number) {
    type Entry = { id: number; seen_at: string | null };
    const received = this.db.prepare(`SELECT id, seen_at FROM person_requests
      WHERE company_id = ? AND to_employee_id = ? AND seen_at IS NOT NULL AND answered_at IS NULL
      ORDER BY id LIMIT ?`).all(companyId, employeeId, limit) as Entry[];
    const sent = this.db.prepare(`SELECT id, seen_at FROM person_requests
      WHERE company_id = ? AND from_employee_id = ? AND to_employee_id <> ? AND answered_at IS NULL
      ORDER BY id LIMIT ?`).all(companyId, employeeId, employeeId, limit) as Entry[];
    return { received, sent };
  }

  /** Open requests remain actionable until settled. Bound only the history of past decisions. */
  forPerson(companyId: string, employeeId: string, days = 21): PersonRequest[] {
    const since = new Date(this.clock().getTime() - days * 86_400_000).toISOString();
    // Keep each side indexable by person and answer time. Count self-requests only once.
    return (this.db.prepare(
      `WITH mine AS (
          SELECT * FROM person_requests WHERE company_id = @companyId AND from_employee_id = @employeeId
          UNION ALL
          SELECT * FROM person_requests WHERE company_id = @companyId AND to_employee_id = @employeeId
            AND from_employee_id <> @employeeId
        )
        SELECT * FROM mine WHERE answered_at IS NULL UNION ALL
        SELECT * FROM (SELECT * FROM mine WHERE answered_at >= @since ORDER BY answered_at DESC, id DESC LIMIT 40)
        ORDER BY id`,
    ).all({ companyId, employeeId, since }) as Row[]).map(toRequest);
  }
}

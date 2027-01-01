import type { Actor } from "../contracts";
import type { RelayReceipt } from "../channels/messenger";
import type { DB } from "../local/db";

export type TaskFocus = { kind: "task_focus"; ticketId: number; assigneeId: string; stamp: string };
export type RelayFocus = { kind: "relay_status"; recipientId: string; receipt: RelayReceipt; until: number };

export type Clarification =
  | { kind: "relay_recipient"; body: string }
  | { kind: "relay_body"; recipientId: string }
  | { kind: "relay_confirm"; recipientId: string; body: string }
  | { kind: "task_rename"; ticketId: number }
  | { kind: "task_deadline"; ticketId: number; date?: string }
  | TaskFocus
  | RelayFocus;

export interface ClarificationTurn {
  previous?: Clarification;
  next?: Clarification;
}

type Thread = { actor: Actor; channel: string; conversationId: string };
const LIFETIME_MS = 15 * 60_000;

/** A clarification belongs to one person, provider, and DM. It is valid for the next turn only. */
export class Clarifications {
  constructor(private readonly db: DB) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS channel_clarifications (
        company_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        channel TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        clarification_json TEXT NOT NULL,
        prompted_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        PRIMARY KEY (company_id, user_id, channel, conversation_id)
      );
      CREATE INDEX IF NOT EXISTS channel_clarifications_expiry ON channel_clarifications (expires_at);
    `);
  }

  get({ actor, channel, conversationId }: Thread, now: number, sentAt?: string): Clarification | undefined {
    const row = this.db.prepare(`
      SELECT clarification_json, prompted_at FROM channel_clarifications
      WHERE company_id = ? AND user_id = ? AND channel = ? AND conversation_id = ?
        AND employee_id = ? AND expires_at > ?
    `).get(actor.companyId, actor.userId, channel, conversationId, actor.employeeId ?? "", now) as
      { clarification_json: string; prompted_at: number } | undefined;
    // Some providers timestamp messages at second precision.
    if (!row || (sentAt && Date.parse(sentAt) < Math.floor(row.prompted_at / 1000) * 1000)) return undefined;
    return JSON.parse(row.clarification_json) as Clarification;
  }

  /** End a short-lived follow-up without loading its task, recipient or text. */
  discard({ actor, channel, conversationId }: Thread, sentAt?: string): void {
    const through = sentAt ? Math.floor(Date.parse(sentAt) / 1000) : Number.MAX_SAFE_INTEGER;
    this.db.prepare(`
      DELETE FROM channel_clarifications
      WHERE company_id = ? AND user_id = ? AND channel = ? AND conversation_id = ?
        AND employee_id = ? AND prompted_at / 1000 <= ?
    `).run(actor.companyId, actor.userId, channel, conversationId, actor.employeeId ?? "", through);
  }

  finish({ actor, channel, conversationId }: Thread, turn: ClarificationTurn, now: number): void {
    const scope = [actor.companyId, actor.userId, channel, conversationId];
    if (!turn.next) {
      if (turn.previous) this.discard({ actor, channel, conversationId });
      return;
    }
    this.db.prepare("DELETE FROM channel_clarifications WHERE expires_at <= ?").run(now);
    this.db.prepare(`
      INSERT INTO channel_clarifications
        (company_id, user_id, channel, conversation_id, employee_id, clarification_json, prompted_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (company_id, user_id, channel, conversation_id) DO UPDATE SET
        employee_id = excluded.employee_id, clarification_json = excluded.clarification_json,
        prompted_at = excluded.prompted_at, expires_at = excluded.expires_at
    `).run(...scope, actor.employeeId ?? "", JSON.stringify(turn.next), now, now + LIFETIME_MS);
  }
}

import { randomUUID } from "node:crypto";
import type { DB } from "../local/db";
import type { Attachment } from "../business/attachments";
import type { ToolContext, ToolExecutionResult } from "../harness/types";

export interface ManagerConnection {
  apiKey: string;
  companyId: string;
  userId: string;
  phone: string;
  dataMode: "fixture" | "customer";
}

export interface ManagerMessage {
  conversationId: string;
  messageId: string;
  sender: string;
  text: string;
  sentAt: string;
}

export type TurnStatus = "completed" | "failed" | "interrupted";

export interface Receipt {
  executionId: string;
  payload: string;
  status: TurnStatus | "processing";
  reply: string | null;
  ownerPid: number;
  /** Files to deliver with the reply (JSON of ManagerAttachment[]), or null. */
  attachments: string | null;
}

/** A workspace file the listener downloads and sends with the reply. */
export type ManagerAttachment = Attachment;

export interface Proposal {
  token: string;
  tool: string;
  args: unknown;
  now: string;
  conversation: NonNullable<ToolContext["conversation"]>;
  ticketTitle?: string;
}

// The database fixes one actor and one provider conversation. The receipt and
// proposals are private to that binding, even in a copied or reopened database.
export class ManagerStore {
  constructor(private readonly db: DB, connection: ManagerConnection) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS photon_manager (
        id              INTEGER PRIMARY KEY CHECK (id = 1),
        company_id      TEXT NOT NULL,
        user_id         TEXT NOT NULL,
        phone           TEXT NOT NULL,
        data_mode       TEXT NOT NULL,
        conversation_id TEXT
      );
      CREATE TABLE IF NOT EXISTS photon_manager_turns (
        execution_id TEXT PRIMARY KEY,
        message_id   TEXT NOT NULL UNIQUE,
        payload      TEXT NOT NULL,
        owner_pid    INTEGER NOT NULL,
        status       TEXT NOT NULL CHECK (status IN ('processing', 'completed', 'failed', 'interrupted')),
        reply        TEXT,
        tool_result  TEXT
      );
      CREATE TABLE IF NOT EXISTS photon_manager_team (
        id         INTEGER PRIMARY KEY CHECK (id = 1),
        names      TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS photon_manager_covered_drafts (
        draft_id INTEGER PRIMARY KEY
      );
      CREATE UNIQUE INDEX IF NOT EXISTS photon_manager_processing ON photon_manager_turns (status)
        WHERE status = 'processing';
      CREATE TABLE IF NOT EXISTS photon_manager_proposals (
        token       TEXT PRIMARY KEY,
        proposal    TEXT NOT NULL,
        state       TEXT NOT NULL CHECK (state IN ('pending', 'claimed', 'cancelled', 'superseded')),
        proposed_by TEXT NOT NULL,
        claimed_by  TEXT
      );
    `);
    // Databases created before reply attachments existed get the column added in place.
    const turnColumns = db.prepare("PRAGMA table_info(photon_manager_turns)").all() as { name: string }[];
    if (!turnColumns.some((column) => column.name === "attachments")) {
      db.exec("ALTER TABLE photon_manager_turns ADD COLUMN attachments TEXT");
    }
    db.transaction(() => {
      db.prepare(`
        INSERT OR IGNORE INTO photon_manager (id, company_id, user_id, phone, data_mode) VALUES (1, ?, ?, ?, ?)
      `).run(connection.companyId, connection.userId, connection.phone, connection.dataMode);
      if (!db.prepare(`
        SELECT 1 FROM photon_manager WHERE id = 1 AND company_id = ? AND user_id = ? AND phone = ? AND data_mode = ?
      `).get(connection.companyId, connection.userId, connection.phone, connection.dataMode)) {
        throw new Error("This database is already linked to a different Photon manager configuration.");
      }
    }).immediate();
  }

  /** The team the manager last described in a text ("I got 3 employees A, B and C"). */
  team(): string[] | undefined {
    const row = this.db.prepare("SELECT names FROM photon_manager_team WHERE id = 1").get() as { names: string } | undefined;
    return row ? JSON.parse(row.names) as string[] : undefined;
  }

  saveTeam(names: string[]): void {
    this.db.prepare(`
      INSERT INTO photon_manager_team (id, names, updated_at) VALUES (1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET names = excluded.names, updated_at = excluded.updated_at
    `).run(JSON.stringify(names), new Date().toISOString());
  }

  /** Team drafts where the manager said they'd cover the days people are off. */
  markCovered(draftId: number): void {
    this.db.prepare("INSERT OR IGNORE INTO photon_manager_covered_drafts (draft_id) VALUES (?)").run(draftId);
  }

  covers(draftId: number): boolean {
    return !!this.db.prepare("SELECT 1 FROM photon_manager_covered_drafts WHERE draft_id = ?").get(draftId);
  }

  conversationId(): string | null {
    const row = this.db.prepare("SELECT conversation_id FROM photon_manager WHERE id = 1")
      .get() as { conversation_id: string | null };
    return row.conversation_id;
  }

  bind(conversationId: string): void {
    this.db.prepare("UPDATE photon_manager SET conversation_id = ? WHERE id = 1 AND conversation_id IS NULL")
      .run(conversationId);
  }

  receipt(messageId: string): Receipt | undefined {
    return this.db.prepare(`${SELECT_RECEIPT} WHERE message_id = ?`).get(messageId) as Receipt | undefined;
  }

  processing(): Receipt | undefined {
    return this.db.prepare(`${SELECT_RECEIPT} WHERE status = 'processing'`).get() as Receipt | undefined;
  }

  start(message: ManagerMessage): string {
    const id = randomUUID();
    this.db.prepare(`
      INSERT INTO photon_manager_turns (execution_id, message_id, payload, owner_pid, status)
      VALUES (?, ?, ?, ?, 'processing')
    `).run(id, message.messageId, JSON.stringify(message), process.pid);
    return id;
  }

  finish(id: string, status: TurnStatus, reply: string, toolResult?: ToolExecutionResult, attachments: ManagerAttachment[] = []): void {
    const update = this.db.prepare(`
      UPDATE photon_manager_turns SET status = ?, reply = ?, tool_result = ?, attachments = ?
      WHERE execution_id = ? AND status = 'processing'
    `).run(
      status,
      reply,
      toolResult ? JSON.stringify({ invocationId: `${id}:1`, ...toolResult }) : null,
      attachments.length ? JSON.stringify(attachments) : null,
      id,
    );
    if (update.changes !== 1) throw new Error("The manager turn could not be finalized.");
  }

  propose(id: string, proposal: Proposal): void {
    this.db.prepare("UPDATE photon_manager_proposals SET state = 'superseded' WHERE state = 'pending'").run();
    this.db.prepare(`
      INSERT INTO photon_manager_proposals (token, proposal, state, proposed_by) VALUES (?, ?, 'pending', ?)
    `).run(proposal.token, JSON.stringify(proposal), id);
  }

  claim(id: string, token: string, action: "confirm" | "cancel", now: Date): Proposal | undefined {
    return this.db.transaction(() => {
      const row = this.db.prepare("SELECT proposal FROM photon_manager_proposals WHERE token = ? AND state = 'pending'")
        .get(token) as { proposal: string } | undefined;
      if (!row) return undefined;
      const proposal = JSON.parse(row.proposal) as Proposal;
      if (now.getTime() - Date.parse(proposal.now) > 15 * 60_000) return undefined;
      this.db.prepare(`
        UPDATE photon_manager_proposals SET state = ?, claimed_by = ? WHERE token = ? AND state = 'pending'
      `).run(action === "confirm" ? "claimed" : "cancelled", id, token);
      return proposal;
    }).immediate();
  }
}

const SELECT_RECEIPT = `SELECT execution_id AS executionId, payload, status, reply, owner_pid AS ownerPid, attachments
  FROM photon_manager_turns`;

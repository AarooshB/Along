import { createHash, randomUUID } from "node:crypto";
import type { Actor } from "../contracts";
import { ServiceError } from "../contracts/errors";
import type { DB } from "../local/db";
import type { ImessageOutcome } from "./imessageGateway";

type Envelope = {
  channel: string; conversationId: string; messageId: string; chatType: "dm" | "group"; text: string;
};

const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const DAY = 86_400_000;
const LEASE_MS = 120_000;
const conflict = () => new ServiceError("conflict", "This message ID already belongs to a different delivery.");

export class ChannelBusyError extends Error {
  constructor() { super("A turn in this conversation is still running."); }
}

interface ActiveTurn { message_key: string; owner_pid: number; expires_at: number }
function running(turn: ActiveTurn, now: number): boolean {
  if (turn.expires_at <= now) return false;
  if (turn.owner_pid === process.pid) return true;
  try {
    // Signal zero checks liveness without interrupting another local worker.
    process.kill(turn.owner_pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The provider ID identifies the request. Its content is compared separately, never used as a new ID. */
export function receiptKey(msg: Envelope) {
  return digest([msg.channel, msg.conversationId, msg.messageId]);
}

/**
 * Serialize turns for one recipient (including multiple DMs draining the same inbox) or one group.
 * SQLite arbitrates duplicate receipts across restarts and other processes. No transaction spans a
 * model call. An interrupted write is never blindly retried.
 */
export class ChannelReceipts {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly worker = randomUUID();
  private nextCleanup = 0;
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  async run(actor: Actor, handle: string, msg: Envelope, perform: (key: string) => Promise<ImessageOutcome>): Promise<ImessageOutcome> {
    const scope = digest([actor.companyId, msg.chatType, ...(msg.chatType === "group"
      ? [msg.channel, msg.conversationId] : [actor.employeeId ?? actor.userId])]);
    const previous = this.tails.get(scope) ?? Promise.resolve();
    const turn = previous.then(async () => {
      const key = receiptKey(msg);
      const prior = this.begin(actor, handle, msg, key, scope);
      if (prior) return prior;
      const owner = [actor.companyId, key, this.worker];
      const condition = "company_id = ? AND message_key = ? AND worker_id = ?";
      // A slow model may run beyond the normal HTTP timeout. Refresh only our own
      // lease. A stalled worker that loses its lease cannot finalize the receipt.
      const heartbeat = setInterval(() => {
        try {
          this.db.prepare("UPDATE channel_active_turns SET expires_at = ? WHERE " + condition)
            .run(this.clock().getTime() + LEASE_MS, ...owner);
        } catch {
          // A temporary busy database gets another heartbeat. The expiry bounds failures.
        }
      }, LEASE_MS / 4).unref();
      try {
        return await perform(key);
      } finally {
        clearInterval(heartbeat);
        if (this.db.open) this.db.prepare("DELETE FROM channel_active_turns WHERE " + condition).run(...owner);
      }
    });
    const tail = turn.then(() => {}, () => {});
    this.tails.set(scope, tail);
    try {
      return await turn;
    } finally {
      if (this.tails.get(scope) === tail) this.tails.delete(scope);
    }
  }

  /** Commit in the same transaction as consuming pending messages, before returning to the listener. */
  finish(companyId: string, key: string, outcome: ImessageOutcome): void {
    const { turn: _trace, ...kept } = outcome;
    const changed = this.db.prepare(`UPDATE channel_outcomes SET outcome_json = ?
      WHERE company_id = ? AND message_key = ? AND outcome_json = 'null'
        AND EXISTS (SELECT 1 FROM channel_active_turns
          WHERE company_id = ? AND message_key = ? AND worker_id = ?)`)
      .run(JSON.stringify(kept), companyId, key, companyId, key, this.worker);
    if (!changed.changes) throw new ServiceError("conflict", "This turn no longer owns the receipt.");
  }

  private begin(actor: Actor, handle: string, msg: Envelope, key: string, scope: string): ImessageOutcome | undefined {
    const company = actor.companyId;
    const hash = digest([actor.userId, actor.role, actor.level, actor.employeeId, handle, msg.chatType, msg.text]);
    const now = this.clock();
    return this.db.transaction(() => {
      if (now.getTime() >= this.nextCleanup) {
        this.db.prepare("DELETE FROM channel_active_turns WHERE expires_at <= ?").run(now.getTime());
        // Retain replayable responses for a week, then just a compact duplicate marker for late retries.
        this.db.prepare("DELETE FROM channel_outcomes WHERE created_at < ? OR (request_hash IS NULL AND created_at < ?)")
          .run(new Date(now.getTime() - 90 * DAY).toISOString(), new Date(now.getTime() - 7 * DAY).toISOString());
        this.db.prepare("UPDATE channel_outcomes SET outcome_json = 'null' WHERE created_at < ? AND outcome_json <> 'null'")
          .run(new Date(now.getTime() - 7 * DAY).toISOString());
        this.nextCleanup = now.getTime() + 3_600_000;
      }
      const row = this.db.prepare("SELECT request_hash, outcome_json FROM channel_outcomes WHERE company_id = ? AND message_key = ?")
        .get(company, key) as { request_hash: string; outcome_json: string } | undefined;
      if (row && row.request_hash !== hash) throw conflict();
      if (row && row.outcome_json !== "null") {
        const result = JSON.parse(row.outcome_json) as ImessageOutcome;
        if (result.staffText) result.staffText.duplicate = true;
        return result;
      }

      const active = this.db.prepare(`SELECT message_key, owner_pid, expires_at FROM channel_active_turns
        WHERE company_id = ? AND scope_key = ?`).get(company, scope) as ActiveTurn | undefined;
      if (active && (!row || active.message_key === key)) {
        if (running(active, now.getTime())) throw new ChannelBusyError();
        this.db.prepare("DELETE FROM channel_active_turns WHERE company_id = ? AND scope_key = ?").run(company, scope);
      }
      if (row) return this.interrupted(actor, handle, msg);

      // Pre-upgrade keys included the entire text and omitted the channel and audience. Do not
      // replay their potentially private reply into a group, or re-run actions already taken.
      const legacy = this.db.prepare("SELECT 1 FROM channel_outcomes WHERE company_id = ? AND message_key = ? AND request_hash IS NULL")
        .get(company, JSON.stringify([actor.userId, msg.conversationId, msg.messageId, msg.text]));
      if (legacy) return this.interrupted(actor, handle, msg);
      this.db.prepare("INSERT INTO channel_outcomes (company_id, message_key, request_hash, outcome_json, created_at) VALUES (?, ?, ?, 'null', ?)")
        .run(company, key, hash, now.toISOString());
      this.db.prepare(`INSERT INTO channel_active_turns (company_id, scope_key, message_key, worker_id, owner_pid, expires_at)
        VALUES (?, ?, ?, ?, ?, ?)`).run(company, scope, key, this.worker, process.pid, now.getTime() + LEASE_MS);
      return undefined;
    }).immediate();
  }

  private interrupted(actor: Actor, handle: string, msg: Envelope): ImessageOutcome {
    return {
      sender: { known: true, actor, handle }, route: "understood",
      reply: msg.chatType === "group" ? null : "I received that earlier but can't verify the outcome. Please check what changed before repeating it.",
    };
  }
}

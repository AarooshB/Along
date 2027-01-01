import type { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import type { HarnessOutbox, OutboxChannel, OutboxMessage, OutboxResult } from "./harness.ts";
import type { Log } from "./messaging.ts";

// One WhatsApp text takes up to 3 × 20 s plus backoff. A second process seeing the claim during
// that period must not settle a live send as uncertain. The harness re-offers abandoned leases.
const ACTIVE_SEND_MS = 90_000;

/** The harness owns scheduling. This listener owns the receipt for the actual provider send. */
export class OutboxReceipts {
  private readonly database: DatabaseSync;
  readonly channel: OutboxChannel;

  constructor(database: DatabaseSync, channel: OutboxChannel) {
    this.database = database;
    this.channel = channel;
    database.exec(`
      CREATE TABLE IF NOT EXISTS outbox_receipts (
        channel TEXT NOT NULL, delivery_id TEXT NOT NULL, result TEXT, started_at TEXT NOT NULL,
        PRIMARY KEY (channel, delivery_id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS outbox_groups (
        channel TEXT NOT NULL, conversation_id TEXT NOT NULL, line TEXT NOT NULL,
        PRIMARY KEY (channel, conversation_id)
      ) STRICT;
    `);
    if (channel === "whatsapp" && database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'whatsapp_outbox'").get()) {
      // Legacy sends used only the server's row id. Keep receipts, including interrupted sends, even
      // if the provider was offline for more than a week. New UUIDs don't collide with reused row ids.
      database.exec(`INSERT OR IGNORE INTO outbox_receipts (channel, delivery_id, result, started_at)
        SELECT 'whatsapp', 'legacy:' || id, result, started_at FROM whatsapp_outbox`);
    }
  }

  /** Only an observed, allowed inbound group text can establish a destination for later sends. */
  rememberGroup(conversationId: string, line: string): void {
    this.database.prepare(`INSERT INTO outbox_groups (channel, conversation_id, line) VALUES (?, ?, ?)
      ON CONFLICT (channel, conversation_id) DO UPDATE SET line = excluded.line WHERE outbox_groups.line = ''`)
      .run(this.channel, conversationId, line);
  }

  groupLine(conversationId: string): string | undefined {
    return this.database.prepare("SELECT line FROM outbox_groups WHERE channel = ? AND conversation_id = ?")
      .get(this.channel, conversationId)?.line as string | undefined;
  }

  /** An interrupted send could have reached the provider. Only an explicit 'retry' releases a receipt. */
  async deliver(message: OutboxMessage, send: () => Promise<OutboxResult>): Promise<OutboxResult | undefined> {
    const key = message.deliveryId?.toLowerCase() ?? `legacy:${message.id}`;
    const claim = this.database.prepare(`INSERT INTO outbox_receipts (channel, delivery_id, started_at)
      VALUES (?, ?, ?) ON CONFLICT DO NOTHING`).run(this.channel, key, new Date().toISOString());
    if (!claim.changes) {
      const row = this.database.prepare("SELECT result, started_at FROM outbox_receipts WHERE channel = ? AND delivery_id = ?").get(this.channel, key);
      if (row?.result === null && Date.parse(String(row.started_at)) > Date.now() - ACTIVE_SEND_MS) return;
      return row?.result === "accepted" || row?.result === "failed" || row?.result === "paused" ? row.result : "uncertain";
    }
    let result: OutboxResult;
    try {
      const targets = [message.toPhone, message.toTelegramUserId, message.toConversation].filter(Boolean);
      const compatible = this.channel === "telegram" ? !message.toPhone : !message.toTelegramUserId;
      result = compatible && targets.length === 1 ? await send() : "failed";
    } catch {
      result = "uncertain";
    }
    if (result === "retry") {
      this.database.prepare("DELETE FROM outbox_receipts WHERE channel = ? AND delivery_id = ?").run(this.channel, key);
    } else {
      this.database.prepare("UPDATE outbox_receipts SET result = ? WHERE channel = ? AND delivery_id = ?").run(result, this.channel, key);
    }
    return result;
  }
}

interface OutboxOptions {
  outbox: HarnessOutbox;
  receipts: OutboxReceipts;
  everyMs?: number;
  ready(): boolean;
  send(message: OutboxMessage, signal: AbortSignal): Promise<OutboxResult>;
}

/** One poller per active connection. Stop taking work immediately on sign-out or disconnect. */
export function runOutbox(options: OutboxOptions, listening: AbortSignal, log: Log): () => Promise<void> {
  const { outbox, receipts } = options;
  const stopped = new AbortController();
  const signal = AbortSignal.any([listening, stopped.signal]);
  let quiet = false;
  const run = (async () => {
    while (!signal.aborted) {
      if (options.ready()) {
        try {
          const messages = await outbox.claimOutbox(signal, receipts.channel);
          for (const message of messages) {
            if (signal.aborted || !options.ready()) break;
            const result = await receipts.deliver(message, () => options.send(message, signal));
            if (!result) continue;
            log(`Outbox message ${message.id} ${result}.`);
            try {
              await outbox.reportOutbox(message.id, result, signal, message.attempt, message.deliveryId, receipts.channel);
            } catch {
              // A later lease will report this receipt without resending. Finish the rest of the batch.
              if (!signal.aborted) log(`Couldn't report the result for outbox message ${message.id}.`);
            }
          }
          quiet = false;
        } catch {
          if (!quiet && !signal.aborted) log("Couldn't process the outbox. Check the Agent Harness and local SQLite storage.");
          quiet = true;
        }
      }
      await wait(options.everyMs ?? 5_000, undefined, { signal }).catch(() => {});
    }
  })();
  return () => {
    stopped.abort();
    return run;
  };
}

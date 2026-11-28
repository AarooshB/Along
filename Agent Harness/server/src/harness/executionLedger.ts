import { createHash } from "node:crypto";
import type { DB } from "../local/db";
import type { ToolExecutionResult } from "./types";

export type Reservation =
  | { state: "new" | "pending" | "conflict" }
  | { state: "replay"; result: ToolExecutionResult };

export interface ExecutionLedger {
  reserve(key: string, payloadDigest: string): Reservation;
  finish(key: string, result: ToolExecutionResult): void;
}

export class MemoryExecutionLedger implements ExecutionLedger {
  private readonly entries = new Map<string, { digest: string; result?: ToolExecutionResult }>();

  reserve(key: string, digest: string): Reservation {
    const entry = this.entries.get(key);
    if (!entry) {
      this.entries.set(key, { digest });
      return { state: "new" };
    }
    if (entry.digest !== digest) return { state: "conflict" };
    return entry.result ? { state: "replay", result: structuredClone(entry.result) } : { state: "pending" };
  }

  finish(key: string, result: ToolExecutionResult): void {
    const entry = this.entries.get(key);
    if (entry && (!entry.result || entry.result.status === "uncertain")) entry.result = structuredClone(result);
  }
}

export class SqliteExecutionLedger implements ExecutionLedger {
  constructor(private readonly db: DB) {
    db.exec(`CREATE TABLE IF NOT EXISTS tool_executions (
      operation_key TEXT PRIMARY KEY,
      payload_digest TEXT NOT NULL,
      result TEXT,
      recorded_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )`);
  }

  reserve(key: string, digest: string): Reservation {
    return this.db.transaction((): Reservation => {
      const added = this.db.prepare("INSERT OR IGNORE INTO tool_executions (operation_key, payload_digest) VALUES (?, ?)").run(key, digest);
      if (added.changes) return { state: "new" };
      const row = this.db.prepare("SELECT payload_digest, result FROM tool_executions WHERE operation_key = ?").get(key) as {
        payload_digest: string; result: string | null;
      };
      if (row.payload_digest !== digest) return { state: "conflict" };
      return row.result ? { state: "replay", result: JSON.parse(row.result) as ToolExecutionResult } : { state: "pending" };
    }).immediate();
  }

  finish(key: string, result: ToolExecutionResult): void {
    this.db.prepare("UPDATE tool_executions SET result = ? WHERE operation_key = ? AND (result IS NULL OR json_extract(result, '$.status') = 'uncertain')")
      .run(JSON.stringify(result), key);
  }
}

/** Canonical exact values. Object key order is irrelevant, while case and whitespace in values remain significant. */
export function canonicalJson(value: unknown): string {
  function ordered(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(ordered);
    if (!input || typeof input !== "object") return input;
    return Object.fromEntries(Object.entries(input).sort(([left], [right]) => left.localeCompare(right))
      .map(([key, item]) => [key, ordered(item)]));
  }
  return JSON.stringify(ordered(value)) ?? "null";
}

export function operationDigest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

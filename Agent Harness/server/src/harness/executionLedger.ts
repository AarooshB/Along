import { createHash } from "node:crypto";
import type { DB } from "../local/db";
import type { ToolExecutionResult } from "./types";

export type Reservation =
  | { state: "new" | "pending" | "conflict" }
  | { state: "replay"; result: ToolExecutionResult };

/** How far back an unresolved identical write blocks a new one until it is reconciled. */
export const RECONCILE_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface ExecutionLedger {
  /** `scope` groups writes of one tool by one caller so later turns can find an unresolved earlier attempt. */
  reserve(key: string, payloadDigest: string, scope?: string): Reservation;
  finish(key: string, result: ToolExecutionResult): void;
  /**
   * Earlier writes with the same scope and payload whose outcome is unknown: recorded as `uncertain`,
   * or still pending after `staleAfterMs` (a crash or lost process). Newest first, excluding `exceptKey`.
   */
  /** `payloadDigest` undefined matches every payload in the scope (the scope already holds a coarse key). */
  unresolved(scope: string, payloadDigest: string | undefined, exceptKey: string, staleAfterMs: number): string[];
}

interface Entry { digest: string; scope?: string; reservedMs: number; result?: ToolExecutionResult }

export class MemoryExecutionLedger implements ExecutionLedger {
  private readonly entries = new Map<string, Entry>();

  reserve(key: string, digest: string, scope?: string): Reservation {
    const entry = this.entries.get(key);
    if (!entry) {
      this.entries.set(key, { digest, scope, reservedMs: Date.now() });
      return { state: "new" };
    }
    if (entry.digest !== digest) return { state: "conflict" };
    return entry.result ? { state: "replay", result: structuredClone(entry.result) } : { state: "pending" };
  }

  finish(key: string, result: ToolExecutionResult): void {
    const entry = this.entries.get(key);
    if (entry && (!entry.result || entry.result.status === "uncertain")) entry.result = structuredClone(result);
  }

  unresolved(scope: string, digest: string | undefined, exceptKey: string, staleAfterMs: number): string[] {
    const now = Date.now();
    return [...this.entries.entries()]
      .filter(([key, e]) => key !== exceptKey && e.scope === scope && (digest === undefined || e.digest === digest) && now - e.reservedMs <= RECONCILE_WINDOW_MS &&
        (e.result ? e.result.status === "uncertain" : now - e.reservedMs > staleAfterMs))
      .sort(([, a], [, b]) => b.reservedMs - a.reservedMs)
      .map(([key]) => key);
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
    // Added for cross-turn reconciliation; older databases gain the columns in place.
    const columns = new Set((db.prepare("PRAGMA table_info(tool_executions)").all() as { name: string }[]).map((c) => c.name));
    if (!columns.has("scope")) db.exec("ALTER TABLE tool_executions ADD COLUMN scope TEXT");
    if (!columns.has("reserved_ms")) db.exec("ALTER TABLE tool_executions ADD COLUMN reserved_ms INTEGER");
    db.exec("CREATE INDEX IF NOT EXISTS tool_executions_scope ON tool_executions (scope, payload_digest)");
  }

  reserve(key: string, digest: string, scope?: string): Reservation {
    return this.db.transaction((): Reservation => {
      const added = this.db.prepare("INSERT OR IGNORE INTO tool_executions (operation_key, payload_digest, scope, reserved_ms) VALUES (?, ?, ?, ?)")
        .run(key, digest, scope ?? null, Date.now());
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

  unresolved(scope: string, digest: string | undefined, exceptKey: string, staleAfterMs: number): string[] {
    const now = Date.now();
    const rows = this.db.prepare(`SELECT operation_key AS key FROM tool_executions
      WHERE scope = ? AND (? IS NULL OR payload_digest = ?) AND operation_key <> ? AND reserved_ms >= ?
        AND ((result IS NULL AND reserved_ms < ?) OR json_extract(result, '$.status') = 'uncertain')
      ORDER BY reserved_ms DESC LIMIT 5`)
      .all(scope, digest ?? null, digest ?? null, exceptKey, now - RECONCILE_WINDOW_MS, now - staleAfterMs) as { key: string }[];
    return rows.map((row) => row.key);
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

/** A provider can give a write the same identity across turns scoped to its company. */
export function providerOperationKey(companyId: string, name: string, identity: string): string {
  return operationDigest([companyId, null, name, ["provider", identity]]);
}

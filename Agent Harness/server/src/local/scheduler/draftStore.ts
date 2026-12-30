import { createHash } from "node:crypto";
import type { SolverProblem } from "../../adapters/scheduling";
import type { ScheduleDraft, ScheduleRequest, ScheduleResult, ServiceContext, ShiftSwapRequest } from "../../contracts";
import { ServiceError } from "../../contracts/errors";
import type { SolverAssignment } from "../../contracts/schedulingSchemas";
import type { DB } from "../db";

export interface DraftSource {
  request: ScheduleRequest;
  problem: SolverProblem;
  assignments: SolverAssignment[];
  swap?: { parentDraftId: number; requestedBy: string };
}

interface Row {
  id: number;
  company_id: string;
  week_start: string | null;
  created_at: string;
  result_json: string;
  request_json: string;
  request_hash: string | null;
}

interface DraftKey { key: string; hash: string }

export function draftKey(ctx: ServiceContext, request: ScheduleRequest | { swap: ShiftSwapRequest; requestedBy: string }): DraftKey | undefined {
  const hash = createHash("sha256").update(JSON.stringify(request)).digest("hex");
  if (ctx.idempotencyKey) return { key: `explicit:${ctx.idempotencyKey}`, hash };
  if (ctx.requestId) return { key: `request:${ctx.requestId}:${hash}`, hash };
}

function fromRow(row: Row): ScheduleDraft {
  return {
    id: row.id,
    companyId: row.company_id,
    status: "draft",
    weekStart: row.week_start,
    createdAt: row.created_at,
    result: { ...(JSON.parse(row.result_json) as ScheduleResult), draftId: row.id, companyId: row.company_id },
  };
}

export class DraftStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  list(companyId: string, limit: number): ScheduleDraft[] {
    const rows = this.db.prepare(
      "SELECT * FROM schedule_drafts WHERE company_id = ? ORDER BY id DESC LIMIT ?",
    ).all(companyId, limit) as Row[];
    return rows.map(fromRow);
  }

  get(companyId: string, id?: number): { draft: ScheduleDraft; source: DraftSource | null } | null {
    const row = (id === undefined
      ? this.db.prepare("SELECT * FROM schedule_drafts WHERE company_id = ? ORDER BY id DESC LIMIT 1").get(companyId)
      : this.db.prepare("SELECT * FROM schedule_drafts WHERE company_id = ? AND id = ?").get(companyId, id)) as Row | undefined;
    if (!row) return null;
    const source = JSON.parse(row.request_json) as DraftSource;
    return { draft: fromRow(row), source: source.problem && source.assignments ? source : null };
  }

  replay(companyId: string, key: DraftKey | undefined): ScheduleResult | undefined {
    if (!key) return;
    const row = this.db.prepare(
      "SELECT * FROM schedule_drafts WHERE company_id = ? AND idempotency_key = ?",
    ).get(companyId, key.key) as Row | undefined;
    if (!row) return;
    if (row.request_hash !== key.hash) {
      throw new ServiceError("conflict", "This idempotency key was already used for a different scheduling request.");
    }
    return fromRow(row).result;
  }

  save(companyId: string, source: DraftSource, result: ScheduleResult, key?: DraftKey): ScheduleResult {
    return this.db.transaction(() => {
      const existing = this.replay(companyId, key);
      if (existing) return existing;
      const inserted = this.db.prepare(
        `INSERT INTO schedule_drafts
           (company_id, status, week_start, created_at, request_json, result_json, idempotency_key, request_hash)
         VALUES (?, 'draft', ?, ?, ?, ?, ?, ?)`,
      ).run(
        companyId, result.weekStart, this.clock().toISOString(), JSON.stringify(source), JSON.stringify(result),
        key?.key ?? null, key?.hash ?? null,
      );
      return { ...result, draftId: Number(inserted.lastInsertRowid) };
    }).immediate();
  }
}

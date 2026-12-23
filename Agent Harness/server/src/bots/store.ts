/**
 * Storage for personal assistants in group chats. Every query is scoped by the trusted
 * companyId of the sender (from the phone lookup), never by anything in a message.
 */
import type { Actor } from "../contracts";
import type { DB } from "../local/db";
import type { BotLine, CoverageShift } from "./protocol";

export interface GroupMember {
  userId: string;
  employeeId?: string;
  displayName: string;
  role: string;
  botEnabled: boolean;
  joinedAt: string;
}

export type CoverageStatus =
  | "asking" | "awaiting_person" | "awaiting_manager" | "applied" | "rejected" | "declined_all" | "cancelled" | "expired";

export const OPEN_COVERAGE: CoverageStatus[] = ["asking", "awaiting_person", "awaiting_manager"];

export interface CoverageRequest {
  id: number;
  companyId: string;
  conversationId: string;
  sourceMessageId: string;
  requesterUserId: string;
  requesterEmployeeId: string;
  shift: CoverageShift;
  status: CoverageStatus;
  candidateEmployeeId?: string;
  /** Ordered employee ids still to ask (eligible first, then "maybe"). */
  candidates: string[];
  botMessageCount: number;
  version: number;
}

export type PromptKind = "confirm" | "approve" | "choose_shift" | "choose_prompt";

export interface GroupPrompt {
  id: number;
  conversationId: string;
  coverageId?: number;
  /** Null: any of the company's managers may answer. */
  userId: string | null;
  kind: PromptKind;
  options: Record<string, unknown>;
  status: "open" | "answered" | "cancelled" | "expired";
  /** Company-local wall clock "YYYY-MM-DDTHH:MM" after which the prompt no longer counts. */
  expiresLocal: string;
}

interface CoverageRow {
  id: number; company_id: string; conversation_id: string; source_message_id: string;
  requester_user_id: string; requester_employee_id: string; draft_id: number; shift_id: string;
  date: string; start: string; end: string; label: string | null; status: CoverageStatus;
  candidate_employee_id: string | null; candidates_json: string; bot_message_count: number; version: number;
}

interface PromptRow {
  id: number; conversation_id: string; coverage_id: number | null; user_id: string | null; kind: PromptKind;
  options_json: string; status: GroupPrompt["status"]; expires_local: string;
}

const toCoverage = (r: CoverageRow): CoverageRequest => ({
  id: r.id,
  companyId: r.company_id,
  conversationId: r.conversation_id,
  sourceMessageId: r.source_message_id,
  requesterUserId: r.requester_user_id,
  requesterEmployeeId: r.requester_employee_id,
  shift: { draftId: r.draft_id, shiftId: r.shift_id, date: r.date, start: r.start, end: r.end, ...(r.label ? { label: r.label } : {}) },
  status: r.status,
  ...(r.candidate_employee_id ? { candidateEmployeeId: r.candidate_employee_id } : {}),
  candidates: JSON.parse(r.candidates_json) as string[],
  botMessageCount: r.bot_message_count,
  version: r.version,
});

const toPrompt = (r: PromptRow): GroupPrompt => ({
  id: r.id,
  conversationId: r.conversation_id,
  ...(r.coverage_id !== null ? { coverageId: r.coverage_id } : {}),
  userId: r.user_id,
  kind: r.kind,
  options: JSON.parse(r.options_json) as Record<string, unknown>,
  status: r.status,
  expiresLocal: r.expires_local,
});

export class ConflictError extends Error {}

export class GroupBotStore {
  constructor(readonly db: DB, private readonly clock: () => Date) {}

  private now() {
    return this.clock().toISOString();
  }

  // ── members ──

  upsertMember(companyId: string, conversationId: string, actor: Actor): void {
    this.db.prepare(
      `INSERT INTO group_members (company_id, conversation_id, user_id, employee_id, display_name, role, joined_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (company_id, conversation_id, user_id) DO UPDATE SET
         employee_id = excluded.employee_id, display_name = excluded.display_name, role = excluded.role`,
    ).run(companyId, conversationId, actor.userId, actor.employeeId ?? null, actor.displayName, actor.role, this.now());
  }

  members(companyId: string, conversationId: string): GroupMember[] {
    const rows = this.db.prepare(
      `SELECT * FROM group_members WHERE company_id = ? AND conversation_id = ? ORDER BY joined_at, user_id`,
    ).all(companyId, conversationId) as { user_id: string; employee_id: string | null; display_name: string; role: string; bot_enabled: number; joined_at: string }[];
    return rows.map((r) => ({
      userId: r.user_id,
      ...(r.employee_id ? { employeeId: r.employee_id } : {}),
      displayName: r.display_name,
      role: r.role,
      botEnabled: r.bot_enabled === 1,
      joinedAt: r.joined_at,
    }));
  }

  setBotEnabled(companyId: string, conversationId: string, userId: string, enabled: boolean): void {
    this.db.prepare(
      `UPDATE group_members SET bot_enabled = ? WHERE company_id = ? AND conversation_id = ? AND user_id = ?`,
    ).run(enabled ? 1 : 0, companyId, conversationId, userId);
  }

  // ── coverage requests ──

  createCoverage(companyId: string, input: {
    conversationId: string; sourceMessageId: string; requesterUserId: string; requesterEmployeeId: string;
    shift: CoverageShift; status: CoverageStatus; candidates: string[]; candidateEmployeeId?: string;
  }): CoverageRequest {
    const now = this.now();
    const { shift } = input;
    const info = this.db.prepare(
      `INSERT INTO coverage_requests (company_id, conversation_id, source_message_id, requester_user_id, requester_employee_id,
         draft_id, shift_id, date, start, end, label, status, candidate_employee_id, candidates_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(companyId, input.conversationId, input.sourceMessageId, input.requesterUserId, input.requesterEmployeeId,
      shift.draftId, shift.shiftId, shift.date, shift.start, shift.end, shift.label ?? null, input.status,
      input.candidateEmployeeId ?? null, JSON.stringify(input.candidates), now, now);
    return this.coverage(companyId, Number(info.lastInsertRowid))!;
  }

  coverage(companyId: string, id: number): CoverageRequest | undefined {
    const row = this.db.prepare(`SELECT * FROM coverage_requests WHERE company_id = ? AND id = ?`).get(companyId, id) as CoverageRow | undefined;
    return row ? toCoverage(row) : undefined;
  }

  coverages(companyId: string, conversationId: string, statuses?: CoverageStatus[]): CoverageRequest[] {
    const filter = statuses?.length ? ` AND status IN (${statuses.map(() => "?").join(", ")})` : "";
    const rows = this.db.prepare(
      `SELECT * FROM coverage_requests WHERE company_id = ? AND conversation_id = ?${filter} ORDER BY id`,
    ).all(companyId, conversationId, ...(statuses ?? [])) as CoverageRow[];
    return rows.map(toCoverage);
  }

  /** Compare-and-set on version: a stale writer gets ConflictError and changes nothing. */
  updateCoverage(companyId: string, current: CoverageRequest, patch: {
    status?: CoverageStatus; candidateEmployeeId?: string | null; candidates?: string[]; addBotMessages?: number;
  }): CoverageRequest {
    const next = {
      status: patch.status ?? current.status,
      candidate: patch.candidateEmployeeId === undefined ? current.candidateEmployeeId ?? null : patch.candidateEmployeeId,
      candidates: patch.candidates ?? current.candidates,
    };
    const info = this.db.prepare(
      `UPDATE coverage_requests SET status = ?, candidate_employee_id = ?, candidates_json = ?,
         bot_message_count = bot_message_count + ?, version = version + 1, updated_at = ?
       WHERE company_id = ? AND id = ? AND version = ?`,
    ).run(next.status, next.candidate, JSON.stringify(next.candidates), patch.addBotMessages ?? 0, this.now(),
      companyId, current.id, current.version);
    if (info.changes !== 1) throw new ConflictError(`Coverage request ${current.id} changed while it was being handled.`);
    return this.coverage(companyId, current.id)!;
  }

  // ── prompts ──

  openPrompt(companyId: string, input: {
    conversationId: string; coverageId?: number; userId: string | null; kind: PromptKind;
    options?: Record<string, unknown>; expiresLocal: string;
  }): GroupPrompt {
    const info = this.db.prepare(
      `INSERT INTO group_prompts (company_id, conversation_id, coverage_id, user_id, kind, options_json, status, expires_local, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    ).run(companyId, input.conversationId, input.coverageId ?? null, input.userId, input.kind,
      JSON.stringify(input.options ?? {}), input.expiresLocal, this.now());
    return this.prompt(companyId, Number(info.lastInsertRowid))!;
  }

  prompt(companyId: string, id: number): GroupPrompt | undefined {
    const row = this.db.prepare(`SELECT * FROM group_prompts WHERE company_id = ? AND id = ?`).get(companyId, id) as PromptRow | undefined;
    return row ? toPrompt(row) : undefined;
  }

  /** Open prompts in this group that this person may answer, oldest first. */
  promptsFor(companyId: string, conversationId: string, actor: Pick<Actor, "userId" | "role">): GroupPrompt[] {
    const rows = this.db.prepare(
      `SELECT * FROM group_prompts WHERE company_id = ? AND conversation_id = ? AND status = 'open'
         AND (user_id = ? OR (user_id IS NULL AND ? = 'manager')) ORDER BY id`,
    ).all(companyId, conversationId, actor.userId, actor.role) as PromptRow[];
    return rows.map(toPrompt);
  }

  openPrompts(companyId: string, conversationId: string): GroupPrompt[] {
    const rows = this.db.prepare(
      `SELECT * FROM group_prompts WHERE company_id = ? AND conversation_id = ? AND status = 'open' ORDER BY id`,
    ).all(companyId, conversationId) as PromptRow[];
    return rows.map(toPrompt);
  }

  closePrompt(companyId: string, id: number, status: "answered" | "cancelled" | "expired"): boolean {
    return this.db.prepare(`UPDATE group_prompts SET status = ? WHERE company_id = ? AND id = ? AND status = 'open'`)
      .run(status, companyId, id).changes === 1;
  }

  closeCoveragePrompts(companyId: string, coverageId: number, status: "answered" | "cancelled" | "expired"): void {
    this.db.prepare(`UPDATE group_prompts SET status = ? WHERE company_id = ? AND coverage_id = ? AND status = 'open'`)
      .run(status, companyId, coverageId);
  }

  // ── protocol log and replay ──

  logLines(companyId: string, conversationId: string, sourceMessageId: string, coverageId: number | undefined, lines: BotLine[], toBot?: string): void {
    const insert = this.db.prepare(
      `INSERT INTO bot_messages (company_id, conversation_id, coverage_id, source_message_id, from_bot, to_bot, kind, payload_json, text, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const now = this.now();
    for (const l of lines) {
      insert.run(companyId, conversationId, coverageId ?? null, sourceMessageId, l.botId, toBot ?? null, l.message.kind,
        JSON.stringify(l.message), l.text, now);
    }
  }

  botMessages(companyId: string, conversationId: string, limit = 200): { seq: number; coverageId?: number; fromBot: string; kind: string; text: string; createdAt: string }[] {
    const rows = this.db.prepare(
      `SELECT * FROM (SELECT * FROM bot_messages WHERE company_id = ? AND conversation_id = ? ORDER BY seq DESC LIMIT ?) ORDER BY seq`,
    ).all(companyId, conversationId, limit) as { seq: number; coverage_id: number | null; from_bot: string; kind: string; text: string; created_at: string }[];
    return rows.map((r) => ({
      seq: r.seq, ...(r.coverage_id !== null ? { coverageId: r.coverage_id } : {}), fromBot: r.from_bot, kind: r.kind, text: r.text, createdAt: r.created_at,
    }));
  }

  replay(companyId: string, conversationId: string, messageId: string): BotLine[] | undefined {
    const row = this.db.prepare(
      `SELECT lines_json FROM group_turns WHERE company_id = ? AND conversation_id = ? AND message_id = ?`,
    ).get(companyId, conversationId, messageId) as { lines_json: string } | undefined;
    return row ? JSON.parse(row.lines_json) as BotLine[] : undefined;
  }

  saveTurn(companyId: string, conversationId: string, messageId: string, lines: BotLine[]): void {
    this.db.prepare(
      `INSERT INTO group_turns (company_id, conversation_id, message_id, lines_json, created_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (company_id, conversation_id, message_id) DO NOTHING`,
    ).run(companyId, conversationId, messageId, JSON.stringify(lines), this.now());
  }
}

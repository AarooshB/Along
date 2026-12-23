/**
 * Approved shift changes (a coworker covering a shift) laid over a saved draft at read time.
 *
 * Drafts are immutable solver output. An override swaps one person for another on one shift of
 * one draft, so every schedule read ("when is Jordan working", get_schedule, the group
 * assistants) sees the change, and a newly generated draft starts clean. Company-scoped.
 */
import type { ScheduleDraft } from "../../contracts";
import type { DB } from "../db";

export interface ScheduleOverride {
  coverageId: number;
  draftId: number;
  shiftId: string;
  fromEmployeeId: string;
  toEmployeeId: string;
}

interface Row {
  coverage_id: number;
  draft_id: number;
  shift_id: string;
  from_employee_id: string;
  to_employee_id: string;
}

export class ScheduleOverrideStore {
  constructor(private readonly db: DB, private readonly clock: () => Date) {}

  /** Idempotent per coverage request. */
  add(companyId: string, o: ScheduleOverride): void {
    this.db.prepare(
      `INSERT INTO schedule_overrides (company_id, coverage_id, draft_id, shift_id, from_employee_id, to_employee_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (company_id, coverage_id) DO NOTHING`,
    ).run(companyId, o.coverageId, o.draftId, o.shiftId, o.fromEmployeeId, o.toEmployeeId, this.clock().toISOString());
  }

  forDraft(companyId: string, draftId: number): ScheduleOverride[] {
    const rows = this.db.prepare(
      `SELECT * FROM schedule_overrides WHERE company_id = ? AND draft_id = ? ORDER BY created_at, coverage_id`,
    ).all(companyId, draftId) as Row[];
    return rows.map((r) => ({
      coverageId: r.coverage_id, draftId: r.draft_id, shiftId: r.shift_id,
      fromEmployeeId: r.from_employee_id, toEmployeeId: r.to_employee_id,
    }));
  }
}

/**
 * The draft as it stands after its overrides. Assignments and hours change; the solver's own
 * validation and diagnostics describe the original draft and are left as they were.
 */
export function applyOverrides(
  draft: ScheduleDraft,
  overrides: ScheduleOverride[],
  nameOf: (employeeId: string) => string | undefined,
): ScheduleDraft {
  const mine = overrides.filter((o) => o.draftId === draft.id);
  if (!mine.length) return draft;
  const assignments = draft.result.assignments.map((a) => ({ ...a, employeeIds: [...a.employeeIds], employeeNames: [...a.employeeNames] }));
  const hours = draft.result.hoursByEmployee.map((h) => ({ ...h }));
  const notes = [...(draft.result.notes ?? [])];
  for (const o of mine) {
    const shift = assignments.find((a) => a.shiftId === o.shiftId);
    if (!shift) continue;
    const i = shift.employeeIds.indexOf(o.fromEmployeeId);
    if (i < 0 || shift.employeeIds.includes(o.toEmployeeId)) continue;
    const toName = nameOf(o.toEmployeeId) ?? o.toEmployeeId;
    const fromName = shift.employeeNames[i];
    shift.employeeIds[i] = o.toEmployeeId;
    shift.employeeNames[i] = toName;
    const from = hours.find((h) => h.employeeId === o.fromEmployeeId);
    if (from) from.hours -= shift.hours;
    const to = hours.find((h) => h.employeeId === o.toEmployeeId);
    if (to) to.hours += shift.hours;
    else hours.push({ employeeId: o.toEmployeeId, name: toName, hours: shift.hours, maxHours: 0 });
    notes.push(`${toName} covers ${fromName} on ${shift.date} ${shift.start}–${shift.end} (approved coverage).`);
  }
  return { ...draft, result: { ...draft.result, assignments, hoursByEmployee: hours, notes } };
}

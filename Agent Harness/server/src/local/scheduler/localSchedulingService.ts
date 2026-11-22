import type {
  AvailabilityWindow,
  DateUnavailability,
  Employee,
  ScheduleDraft,
  ScheduleRequest,
  ScheduleResult,
  SchedulingService,
  ServiceContext,
} from "../../contracts";
import { ServiceError } from "../../contracts/errors";
import type { DB } from "../db";
import { addDays, dateInTimezone, fromMinutes, nextMonday, toMinutes, weekdayOf } from "../../util/dates";
import { buildWeekShifts } from "../seeds";
import { matchEmployee, type LocalDirectory } from "../localDirectory";
import { ScheduleInputError, solveSchedule, type SchedulerLimits } from "./solver";

export interface LocalSchedulingServiceOptions {
  db: DB;
  directory: LocalDirectory;
  /** Company timezone lookup, used to decide what "next week" means. */
  timezoneOf: (companyId: string) => Promise<string>;
  clock?: () => Date;
  limits?: Partial<SchedulerLimits>;
}

/**
 * MOCK Action Engine scheduling API: deterministic backtracking solver over the
 * CURRENT company's roster and shift templates, with drafts in SQLite.
 */
export class LocalSchedulingService implements SchedulingService {
  private readonly clock: () => Date;

  constructor(private readonly opts: LocalSchedulingServiceOptions) {
    this.clock = opts.clock ?? (() => new Date());
  }

  async generateSchedule(ctx: ServiceContext, request: ScheduleRequest): Promise<ScheduleResult> {
    const roster = this.opts.directory.roster(ctx.companyId);
    const explicitShifts = request.shifts && request.shifts.length > 0;
    if (!roster && (!request.employees || !explicitShifts)) {
      throw new ServiceError(
        "not_found",
        "No employee roster or shift templates are on file for this company, so a schedule cannot be generated. " +
          "Ask the user to add their staff and shifts first.",
      );
    }
    const today = dateInTimezone(this.clock(), await this.opts.timezoneOf(ctx.companyId));
    const weekStart =
      request.weekStart ??
      (explicitShifts ? [...request.shifts!].map((s) => s.date).sort()[0] : nextMonday(today));

    let employees = request.employees ?? roster!.employees;
    const shifts = explicitShifts ? request.shifts! : buildWeekShifts(roster!.shiftTemplates, weekStart);

    const notes: string[] = [];
    if (request.unavailability?.length) {
      employees = applyUnavailability(employees, request.unavailability, weekStart, notes);
    }

    let solved;
    try {
      solved = solveSchedule({ employees, shifts }, this.opts.limits);
    } catch (err) {
      if (err instanceof ScheduleInputError) throw new ServiceError("invalid_input", err.message);
      throw err;
    }
    const result: ScheduleResult = {
      ...solved,
      companyId: ctx.companyId,
      weekStart,
      ...(notes.length ? { notes } : {}),
    };

    if (result.feasible && request.saveDraft !== false) {
      const info = this.opts.db
        .prepare(
          `INSERT INTO schedule_drafts (company_id, status, week_start, created_at, request_json, result_json)
           VALUES (?, 'draft', ?, ?, ?, '{}')`,
        )
        .run(
          ctx.companyId,
          weekStart,
          this.clock().toISOString(),
          JSON.stringify({ weekStart, employees, shifts, unavailability: request.unavailability ?? [] }),
        );
      result.draftId = Number(info.lastInsertRowid);
      this.opts.db
        .prepare(`UPDATE schedule_drafts SET result_json = ? WHERE id = ? AND company_id = ?`)
        .run(JSON.stringify(result), result.draftId, ctx.companyId);
    }
    return result;
  }

  async listDrafts(ctx: ServiceContext, limit = 10): Promise<ScheduleDraft[]> {
    const rows = this.opts.db
      .prepare(
        `SELECT id, company_id, week_start, created_at, result_json FROM schedule_drafts
         WHERE company_id = ? ORDER BY id DESC LIMIT ?`,
      )
      .all(ctx.companyId, limit) as {
      id: number;
      company_id: string;
      week_start: string | null;
      created_at: string;
      result_json: string;
    }[];
    return rows.map((r) => ({
      id: r.id,
      companyId: r.company_id,
      status: "draft",
      weekStart: r.week_start,
      createdAt: r.created_at,
      result: JSON.parse(r.result_json) as ScheduleResult,
    }));
  }
}

/**
 * Turn one-off absences into reduced weekly availability for the scheduled week.
 * Names are resolved against THIS company's roster only; unknown or ambiguous
 * names are rejected (the model must ask the user, not guess).
 */
export function applyUnavailability(
  employees: Employee[],
  items: DateUnavailability[],
  weekStart: string,
  notes: string[],
): Employee[] {
  const weekEnd = addDays(weekStart, 6);
  const out = employees.map((e) => ({ ...e, availability: [...e.availability] }));
  for (const u of items) {
    const match = matchEmployee(out, u.employee);
    if (match.status === "ambiguous") {
      throw new ServiceError(
        "invalid_input",
        `"${u.employee}" matches several employees (${match.candidates.map((c) => c.name).join(", ")}). Ask the user which one.`,
      );
    }
    if (match.status !== "matched") {
      throw new ServiceError(
        "invalid_input",
        `No employee named "${u.employee}" at this company. Employees: ${out.map((e) => e.name).join(", ")}.`,
      );
    }
    if (u.date < weekStart || u.date > weekEnd) {
      throw new ServiceError(
        "invalid_input",
        `Unavailability date ${u.date} for ${match.employee.name} is outside the scheduled week ${weekStart} to ${weekEnd}.`,
      );
    }
    const emp = out.find((e) => e.id === match.employee.id)!;
    const day = weekdayOf(u.date);
    const from = u.start ? toMinutes(u.start) : 0;
    const to = u.end ? toMinutes(u.end) : 24 * 60;
    const next: AvailabilityWindow[] = [];
    for (const w of emp.availability) {
      if (w.day !== day) {
        next.push(w);
        continue;
      }
      const ws = toMinutes(w.start);
      const we = toMinutes(w.end);
      if (from > ws) next.push({ day, start: w.start, end: fromMinutes(Math.min(we, from)) });
      if (to < we) next.push({ day, start: fromMinutes(Math.max(ws, to)), end: w.end });
    }
    emp.availability = next.filter((w) => toMinutes(w.end) > toMinutes(w.start));
    notes.push(
      `${emp.name} unavailable on ${u.date}${u.start || u.end ? ` ${u.start ?? "00:00"}-${u.end ?? "24:00"}` : " (all day)"}.`,
    );
  }
  return out;
}

import type { SchedulingApi, SolverProblem } from "../../adapters/scheduling";
import type {
  AvailabilityWindow, CompanyProfileService, Employee, ScheduleDraft, SchedulePlan, ScheduleRequest, ScheduleResult, SchedulingService,
  ServiceContext, Shift, ShiftSwapRequest, UnfilledShift, Weekday,
} from "../../contracts";
import { ServiceError } from "../../contracts/errors";
import { scheduleRequestSchema } from "../../contracts/schemas";
import type { SolverGeneration, SolverValidationResult } from "../../contracts/schedulingSchemas";
import { shiftSwapSchema, SwapRefusal } from "../../scheduling/swaps";
import { addDays, dateInTimezone, nextMonday, WEEKDAYS, weekdayOf } from "../../util/dates";
import type { DB } from "../db";
import { matchEmployee, type LocalDirectory } from "../localDirectory";
import { buildWeekShifts } from "../seeds";
import { DraftStore, draftKey } from "./draftStore";
import { checkSwap, planSwap } from "./shiftSwap";

interface Options {
  db: DB;
  directory: LocalDirectory;
  companyProfile: CompanyProfileService;
  api: SchedulingApi;
  clock: () => Date;
}

/** Local Action adapter. This layer owns canonical inputs and draft storage. */
export class LocalSchedulingService implements SchedulingService {
  private readonly drafts: DraftStore;

  constructor(private readonly options: Options) {
    this.drafts = new DraftStore(options.db, options.clock);
  }

  async getInputs(ctx: ServiceContext, period: Pick<ScheduleRequest, "weekStart" | "periodEnd">): Promise<SchedulePlan> {
    managerOnly(ctx);
    const { problem, shifts } = await this.load(ctx, period);
    return {
      companyId: ctx.companyId,
      weekStart: problem.period.startDate,
      periodEnd: problem.period.endDate,
      timezone: problem.timezone,
      employees: problem.employees.map((e) => ({ id: e.employeeId, name: e.name })),
      shifts,
    };
  }

  async generateSchedule(ctx: ServiceContext, rawRequest: ScheduleRequest): Promise<ScheduleResult> {
    managerOnly(ctx);
    const parsed = scheduleRequestSchema.safeParse(rawRequest);
    if (!parsed.success) throw new ServiceError("invalid_input", parsed.error.issues.map((i) => i.message).join(" · "));
    const request = parsed.data;
    // A custom roster or shift list is a preview unless the caller explicitly asks to save it
    // (the manager conversation saves drafts for a team described in a text message).
    const canSave = request.saveDraft === true ||
      (request.saveDraft !== false && request.employees === undefined && request.shifts === undefined);
    const key = canSave ? draftKey(ctx, request) : undefined;
    const previous = this.drafts.replay(ctx.companyId, key);
    if (previous) return previous;

    const { problem, shifts, notes } = await this.load(ctx, request);
    const response = await this.options.api.generate(ctx, problem);
    const result = translate(problem, shifts, response, notes);
    if (canSave && response.draftStatus !== "none") {
      return this.drafts.save(ctx.companyId, { request, problem, assignments: response.assignments }, result, key);
    }
    return result;
  }

  async listDrafts(ctx: ServiceContext, limit = 10): Promise<ScheduleDraft[]> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
      throw new ServiceError("invalid_input", "Draft limit must be between 1 and 100.");
    }
    return this.drafts.list(ctx.companyId, limit);
  }

  async getDraft(ctx: ServiceContext, scheduleId?: number): Promise<ScheduleDraft | null> {
    return this.drafts.get(ctx.companyId, scheduleId)?.draft ?? null;
  }

  async validateDraft(ctx: ServiceContext, scheduleId?: number): Promise<SolverValidationResult> {
    managerOnly(ctx);
    const saved = this.drafts.get(ctx.companyId, scheduleId);
    if (!saved) throw new ServiceError("not_found", "No matching schedule draft for this company.");
    if (saved.source?.problem.companyId !== ctx.companyId) {
      throw new ServiceError("invalid_input", "This draft has no CP-SAT input snapshot. Generate a new draft to check it.");
    }
    return this.options.api.validate(ctx, saved.source.problem, saved.source.assignments);
  }

  async swapShifts(ctx: ServiceContext, request: ShiftSwapRequest): Promise<ScheduleResult> {
    managerOnly(ctx);
    const pair = shiftSwapSchema.safeParse(request);
    if (!pair.success) throw new SwapRefusal("Give two employees, valid calendar dates or weekdays, and optional HH:MM start times.");
    const requestedBy = ctx.actor.userId;
    const key = draftKey(ctx, { swap: pair.data, requestedBy });
    const replay = this.drafts.replay(ctx.companyId, key);
    if (replay) return replay;
    const saved = this.drafts.get(ctx.companyId);
    if (!saved) throw new SwapRefusal("There’s no saved schedule for this company. Generate a draft first.");
    const { draft, source } = saved;
    if (source?.problem.companyId !== ctx.companyId || source.request.employees ||
        !draft.result.feasible || draft.result.draftStatus !== "complete" || !draft.result.validation?.valid || !draft.result.validation.complete) {
      throw new SwapRefusal("I need a complete, verified draft for the company roster. Generate a fresh schedule first.");
    }
    const { api, db, clock, directory } = this.options;
    const plan = planSwap(draft, source, pair.data, clock());
    plan.checkFuture(clock());
    const started = performance.now();
    const verified = await api.validate(ctx, source.problem, plan.assignments);
    const durationMs = Math.round(performance.now() - started);
    const shiftMinutes = checkSwap(draft, plan.assignments, verified.validation);

    // Rebuild the exact original period against current policy after validation. A
    // newly approved absence or change to the source roster needs a fresh draft.
    const revision = () => JSON.stringify([
      directory.roster(ctx.companyId),
      db.prepare("SELECT version FROM company_profiles WHERE company_id = ?").get(ctx.companyId),
    ]);
    const before = revision();
    const live = await this.load(ctx, {
      ...source.request, weekStart: source.problem.period.startDate, periodEnd: source.problem.period.endDate,
    });
    if (JSON.stringify(live.problem) !== JSON.stringify(source.problem)) {
      throw new SwapRefusal("Roster, availability or scheduling rules changed. Generate a fresh draft first.");
    }
    // Reuse the normal checked result projection. Validation performed no search,
    // so the source draft's optimization score and solver stats no longer apply.
    const result = translate(source.problem, live.shifts, {
      ...verified, solverStatus: "feasible", draftStatus: "complete", assignments: plan.assignments,
      shiftMinutes, diagnostics: [], optimization: null,
      stats: { fullStatus: "VALIDATED", diagnosticStatus: null, branches: 0, durationMs },
    }, live.notes);
    result.message = `Verified swap from draft #${draft.id}. ${plan.description}`;

    return db.transaction(() => {
      const repeated = this.drafts.replay(ctx.companyId, key);
      if (repeated) return repeated;
      if (JSON.stringify(this.drafts.get(ctx.companyId)) !== JSON.stringify(saved) || revision() !== before) {
        throw new SwapRefusal("The schedule changed during validation. Review the latest draft first.");
      }
      plan.checkFuture(clock());
      return this.drafts.save(ctx.companyId, {
        ...source, assignments: plan.assignments, swap: { parentDraftId: draft.id, requestedBy },
      }, result, key);
    }).immediate();
  }

  private async load(ctx: ServiceContext, request: ScheduleRequest) {
    const { directory, companyProfile, clock } = this.options;
    const roster = directory.roster(ctx.companyId);
    const employees = request.employees ?? roster?.employees;
    if (!employees?.length || (request.shifts === undefined && !roster?.shiftTemplates.length)) {
      throw new ServiceError(
        "not_found", "The company needs a stored employee roster and shift templates before a schedule can be generated.",
      );
    }
    const profile = await companyProfile.getCompanyProfile(ctx);
    if (!profile || profile.companyId !== ctx.companyId || (!profile.operatingHours.length && request.shifts === undefined)) {
      throw new ServiceError("not_found", "The company needs a scheduling timezone and operating hours on file.");
    }
    const firstShift = request.shifts?.map((shift) => shift.date).sort()[0];
    const weekStart = request.weekStart ?? firstShift ?? nextMonday(dateInTimezone(clock(), profile.timezone));
    const periodEnd = request.periodEnd ?? addDays(weekStart, 6);
    if (periodEnd < weekStart || periodEnd > addDays(weekStart, 27)) {
      throw new ServiceError("invalid_input", "Choose a scheduling period of 1 to 28 days.");
    }
    const shifts = request.shifts ?? buildWeekShifts(roster!.shiftTemplates, weekStart, periodEnd);
    if (!shifts.length) throw new ServiceError("not_found", "There are no shifts in the selected scheduling period.");
    const adjustedShifts = adjustCoverage(shifts, request.coverageOverrides ?? []);
    const notes: string[] = [];
    const absences = collectChanges(employees, (request.unavailability ?? []).map(({ weekday, date, ...item }) => ({
      ...item, date: date ?? dateForWeekday(weekday!, weekStart, periodEnd),
    })), weekStart, periodEnd, (name, w) => {
      notes.push(`${name} unavailable on ${w.date}${w.start || w.end ? ` (${w.start ?? "00:00"}–${w.end ?? "24:00"})` : " (all day)"}.`);
    });
    const limits = collectChanges(employees, (request.availabilityLimits ?? []).map(({ weekday, date, ...item }) => ({
      ...item, date: date ?? (weekday ? dateForWeekday(weekday, weekStart, periodEnd) : undefined),
    })), weekStart, periodEnd, (name, w) => {
      notes.push(`${name} can work ${w.start ?? "00:00"}–${w.end ?? "24:00"} ${w.date ? `on ${w.date}` : "during this period"}.`);
    });
    const preferences = collectPreferences(employees, request.preferences ?? [], weekStart, periodEnd, notes);
    const problem: SolverProblem = {
      companyId: ctx.companyId,
      timezone: profile.timezone,
      period: { startDate: weekStart, endDate: periodEnd },
      operatingHours: profile.operatingHours,
      employees: employees.map((e) => ({
        employeeId: e.id, name: e.name, roles: [...(e.role ? [e.role] : []), ...(e.qualifiedRoles ?? [])],
        skills: e.skills, maxWeeklyHours: e.maxHours, minPreferredHours: e.minPreferredHours,
        availability: e.availability, approvedTimeOff: e.approvedTimeOff,
        preferredShifts: mergeWindows(e.preferredShifts, preferences.get(e.id)?.prefers),
        undesiredShifts: mergeWindows(e.undesiredShifts, preferences.get(e.id)?.avoids),
        unavailability: absences.get(e.id), availabilityLimits: limits.get(e.id),
      })),
      shifts: adjustedShifts.map(({ id, requiredRoles, ...shift }) => ({ ...shift, shiftId: id, requirements: requiredRoles })),
      // Company staffing limits describe the stored roster, not a one-off custom team.
      constraints: request.employees ? undefined : roster?.schedulingConstraints,
    };
    return { problem, shifts: adjustedShifts, notes };
  }
}

function managerOnly(ctx: ServiceContext) {
  if (ctx.actor.role !== "manager") throw new ServiceError("permission_denied", "This scheduling action requires a manager.");
}

function dateForWeekday(day: Weekday, start: string, end: string): string {
  const offset = (WEEKDAYS.indexOf(day) - WEEKDAYS.indexOf(weekdayOf(start)) + 7) % 7;
  const date = addDays(start, offset);
  if (date > end) throw new ServiceError("invalid_input", `The selected period has no ${day}.`);
  if (addDays(date, 7) <= end) {
    throw new ServiceError("invalid_input", `There is more than one ${day} in this period. Which date did you mean?`);
  }
  return date;
}

function collectChanges<T extends { employee: string; date?: string }>(
  employees: Employee[], changes: T[], start: string, end: string, describe: (name: string, window: Omit<T, "employee">) => void,
) {
  const byEmployee = new Map<string, Omit<T, "employee">[]>();
  for (const { employee, ...window } of changes) {
    const match = matchEmployee(employees, employee);
    if (match.status === "ambiguous") {
      throw new ServiceError("invalid_input", `Which employee did you mean by "${employee}"? ${match.candidates.map((e) => e.name).join(", ")}.`);
    }
    if (match.status !== "matched") throw new ServiceError("invalid_input", `No employee named "${employee}" at this company. Confirm the employee name.`);
    if (window.date && (window.date < start || window.date > end)) {
      throw new ServiceError("invalid_input", `${window.date} is outside the scheduled week or period (${start} to ${end}).`);
    }
    const list = byEmployee.get(match.employee.id) ?? [];
    list.push(window);
    byEmployee.set(match.employee.id, list);
    describe(match.employee.name, window);
  }
  return byEmployee;
}

/** Max recurring windows per employee accepted by the solver (models.py WeeklyWindow lists). */
const MAX_WEEKLY_WINDOWS = 56;

/**
 * Soft per-draft preferences → recurring solver windows. A date maps to its weekday, a weekday maps directly,
 * and neither means every weekday in the period. Missing times default to the whole local day (00:00–24:00).
 * Names resolve within this company's roster exactly like unavailability.
 */
function collectPreferences(
  employees: Employee[], preferences: NonNullable<ScheduleRequest["preferences"]>, start: string, end: string, notes: string[],
) {
  const periodDays: Weekday[] = [];
  for (let d = start; d <= end && periodDays.length < 7; d = addDays(d, 1)) periodDays.push(weekdayOf(d));
  const byEmployee = new Map<string, { prefers: AvailabilityWindow[]; avoids: AvailabilityWindow[] }>();
  for (const { employee, kind, date, weekday, ...time } of preferences) {
    const match = matchEmployee(employees, employee);
    if (match.status === "ambiguous") {
      throw new ServiceError("invalid_input", `Which employee did you mean by "${employee}"? ${match.candidates.map((e) => e.name).join(", ")}.`);
    }
    if (match.status !== "matched") throw new ServiceError("invalid_input", `No employee named "${employee}" at this company. Confirm the employee name.`);
    if (date && (date < start || date > end)) {
      throw new ServiceError("invalid_input", `${date} is outside the scheduled week or period (${start} to ${end}).`);
    }
    if (weekday && !periodDays.includes(weekday)) throw new ServiceError("invalid_input", `The selected period has no ${weekday}.`);
    const days = date ? [weekdayOf(date)] : weekday ? [weekday] : periodDays;
    const window = { start: time.start ?? "00:00", end: time.end ?? "24:00" };
    const entry = byEmployee.get(match.employee.id) ?? { prefers: [], avoids: [] };
    entry[kind === "prefers" ? "prefers" : "avoids"].push(...days.map((day) => ({ day, ...window })));
    byEmployee.set(match.employee.id, entry);
    const when = date ? `on ${date}` : weekday ? `on ${weekday}` : "every day of this period";
    notes.push(`${match.employee.name} ${kind === "prefers" ? "prefers" : "would rather not work"} ` +
      `${window.start}–${window.end} ${when} (soft preference).`);
  }
  return byEmployee;
}

function mergeWindows(base: AvailabilityWindow[] | undefined, extra: AvailabilityWindow[] | undefined) {
  if (!extra?.length) return base;
  const merged = [...(base ?? [])];
  for (const w of extra) {
    if (!merged.some((m) => m.day === w.day && m.start === w.start && m.end === w.end)) merged.push(w);
  }
  if (merged.length > MAX_WEEKLY_WINDOWS) {
    throw new ServiceError("invalid_input", `Too many shift preferences for one employee (maximum ${MAX_WEEKLY_WINDOWS}).`);
  }
  return merged;
}

function adjustCoverage(shifts: Shift[], overrides: NonNullable<ScheduleRequest["coverageOverrides"]>): Shift[] {
  const counts = new Map<string, number>();
  for (const change of overrides) {
    const shift = shifts.find((s) => s.id === change.shiftId);
    if (!shift) throw new ServiceError("invalid_input", `Unknown shift "${change.shiftId}" in the selected period.`);
    if (counts.has(shift.id)) throw new ServiceError("invalid_input", `Coverage was specified twice for "${shift.id}".`);
    if (change.requiredEmployees < (shift.requiredRoles ?? []).reduce((sum, role) => sum + role.count, 0)) {
      throw new ServiceError("invalid_input", `Coverage for "${shift.id}" cannot be lower than its required role positions.`);
    }
    counts.set(shift.id, change.requiredEmployees);
  }
  return shifts.map((shift) => ({ ...shift, requiredEmployees: counts.get(shift.id) ?? shift.requiredEmployees }));
}

function translate(problem: SolverProblem, shifts: Shift[], r: SolverGeneration, notes: string[]): ScheduleResult {
  const byEmployee = new Map(problem.employees.map((e) => [e.employeeId, e]));
  const minutesByShift = new Map(r.shiftMinutes.map((s) => [s.shiftId, s.minutes]));
  const canonicalIds = new Set(shifts.map((shift) => shift.id));
  const byShift = new Map<string, string[]>();
  const badResult = () => new ServiceError("unavailable", "The scheduling API returned inconsistent assignments or identifiers.");
  for (const a of r.assignments) {
    const employees = byShift.get(a.shiftId) ?? [];
    if (!canonicalIds.has(a.shiftId) || !byEmployee.has(a.employeeId) || employees.includes(a.employeeId)) throw badResult();
    employees.push(a.employeeId);
    byShift.set(a.shiftId, employees);
  }
  const unfilledShifts: UnfilledShift[] = [];
  const assignments = shifts.map((shift) => {
    const employeeIds = byShift.get(shift.id) ?? [];
    const minutes = minutesByShift.get(shift.id);
    if (!minutes || employeeIds.length > shift.requiredEmployees ||
        (r.draftStatus === "complete" && employeeIds.length !== shift.requiredEmployees)) throw badResult();
    if (employeeIds.length < shift.requiredEmployees) {
      const missingRoles = r.validation.unfilledRequirements.flatMap((item) => {
        if (item.shiftId !== shift.id || item.requirementIndex === null) return [];
        const role = shift.requiredRoles?.[item.requirementIndex];
        if (!role) throw badResult();
        const label = role.skills?.length ? `${role.role} (${role.skills.join(", ")})` : role.role;
        return [{ role: label, required: item.required, assigned: item.assigned }];
      });
      unfilledShifts.push({
        shiftId: shift.id, date: shift.date, label: shift.label, start: shift.start, end: shift.end,
        required: shift.requiredEmployees, assigned: employeeIds.length, missingRoles,
        reason: r.diagnostics.find((d) => d.shiftId === shift.id)?.message ?? "No verified coverage for these positions.",
      });
    }
    return {
      shiftId: shift.id, date: shift.date, weekday: weekdayOf(shift.date), start: shift.start, end: shift.end,
      label: shift.label, requiredEmployees: shift.requiredEmployees, requiredRoles: shift.requiredRoles,
      hours: minutes / 60, employeeIds, employeeNames: employeeIds.map((id) => byEmployee.get(id)!.name),
    };
  });
  const expectedMinutes = assignments.reduce((sum, shift) => sum + minutesByShift.get(shift.shiftId)! * shift.employeeIds.length, 0);
  if (r.validation.totalScheduledMinutes !== expectedMinutes) throw badResult();
  const messages = {
    feasible: "The solver covered every required position and verified the assignments.",
    infeasible: r.draftStatus === "incomplete"
      ? "Full coverage is impossible with these constraints. The solver returned an incomplete draft."
      : "Full coverage is impossible with these constraints. The diagnostic search returned no draft.",
    timeout: "The solver reached its time limit without establishing whether full coverage is possible.",
    error: "The scheduling solver failed to produce a verified draft.",
  };
  return {
    companyId: problem.companyId, weekStart: problem.period.startDate, periodEnd: problem.period.endDate,
    timezone: problem.timezone, status: r.solverStatus, feasible: r.solverStatus === "feasible", message: messages[r.solverStatus],
    draftStatus: r.draftStatus, diagnostics: r.diagnostics, validation: r.validation, optimization: r.optimization,
    assignments, unfilledShifts, totalHours: r.validation.totalScheduledMinutes / 60,
    requiredHours: assignments.reduce((sum, a) => sum + minutesByShift.get(a.shiftId)! * a.requiredEmployees, 0) / 60,
    hoursByEmployee: r.validation.minutesByEmployee.map((h) => {
      const employee = byEmployee.get(h.employeeId);
      if (!employee) throw badResult();
      return { employeeId: h.employeeId, name: employee.name, hours: h.minutes / 60, maxHours: employee.maxWeeklyHours };
    }),
    notes,
    stats: {
      employees: problem.employees.length, shifts: shifts.length, slots: shifts.reduce((sum, s) => sum + s.requiredEmployees, 0),
      nodesExplored: r.stats.branches, searchComplete: ["OPTIMAL", "INFEASIBLE"].includes(r.stats.fullStatus),
      durationMs: r.stats.durationMs,
    },
  };
}

import { z } from "zod";
import { dateSchema, endTimeSchema, shiftSchema, timeSchema, weekdaySchema } from "./schemas";

export const periodSchema = z.object({ startDate: dateSchema, endDate: dateSchema });
const id = z.string().min(1);
const count = z.number().int().nonnegative();

export const solverAssignmentSchema = z.strictObject({
  shiftId: id,
  employeeId: id,
  requirementIndex: count.nullable(),
});

const issueSchema = z.object({
  code: id,
  message: id,
  shiftId: id.nullish(),
  employeeId: id.nullish(),
});

export const scheduleCheckSchema = z.object({
  valid: z.boolean(),
  complete: z.boolean(),
  constraintViolations: z.array(issueSchema),
  unfilledRequirements: z.array(z.object({
    shiftId: id,
    requirementIndex: count.nullable(),
    required: count,
    assigned: count,
    eligible: count,
  })),
  totalScheduledMinutes: count,
  minutesByEmployee: z.array(z.object({
    employeeId: id,
    minutes: count,
    weeks: z.array(z.object({ weekStart: dateSchema, minutes: count })),
  })),
});

const optimizationSchema = z.object({
  score: count,
  optimal: z.boolean(),
  components: z.object({
    fairness: count,
    preferredHours: count,
    shiftPreferences: count,
    undesirableShifts: count,
    fragmentation: count,
  }),
});

export const solverValidationSchema = z.object({
  companyId: id,
  period: periodSchema,
  validation: scheduleCheckSchema,
});

const solverStatus = z.enum(["feasible", "infeasible", "timeout", "error"]);
const draftStatus = z.enum(["complete", "incomplete", "none"]);

export const solverGenerationSchema = solverValidationSchema.extend({
  solverStatus,
  draftStatus,
  assignments: z.array(solverAssignmentSchema).max(500),
  shiftMinutes: z.array(z.object({ shiftId: id, minutes: count.positive() })).max(160),
  diagnostics: z.array(issueSchema),
  optimization: optimizationSchema.nullable(),
  stats: z.object({
    durationMs: z.number().nonnegative(),
    fullStatus: id,
    diagnosticStatus: id.nullable(),
    branches: count,
  }),
}).superRefine((r, ctx) => {
  if (!r.validation.valid ||
      (r.solverStatus === "feasible") !== r.validation.complete ||
      (r.draftStatus === "complete") !== r.validation.complete ||
      (r.draftStatus === "incomplete" && r.solverStatus !== "infeasible") ||
      (r.draftStatus === "none" && r.assignments.length > 0)) {
    ctx.addIssue({ code: "custom", message: "Inconsistent solver status or validation result" });
  }
});

const shiftResult = z.object({
  shiftId: id,
  date: dateSchema,
  weekday: weekdaySchema,
  start: timeSchema,
  end: endTimeSchema,
  label: z.string().optional(),
  hours: z.number().nonnegative(),
  requiredEmployees: count,
  requiredRoles: z.array(z.object({ role: id, count, skills: z.array(id).optional() })).optional(),
  employeeIds: z.array(id),
  employeeNames: z.array(id),
});

export const scheduleResultSchema = z.object({
  status: z.enum(["feasible", "infeasible", "timeout", "error", "search_limit_reached", "too_large"]),
  feasible: z.boolean(),
  message: id,
  companyId: id.optional(),
  weekStart: dateSchema.optional(),
  periodEnd: dateSchema.optional(),
  timezone: id.optional(),
  draftId: count.optional(),
  draftStatus: draftStatus.optional(),
  validation: scheduleCheckSchema.optional(),
  diagnostics: z.array(issueSchema).optional(),
  optimization: optimizationSchema.nullable().optional(),
  assignments: z.array(shiftResult),
  totalHours: z.number().nonnegative(),
  requiredHours: z.number().nonnegative(),
  hoursByEmployee: z.array(z.object({
    employeeId: id, name: id, hours: z.number().nonnegative(), maxHours: z.number().nonnegative(),
  })),
  unfilledShifts: z.array(z.object({
    shiftId: id, date: dateSchema, start: timeSchema, end: endTimeSchema,
    label: z.string().optional(), required: count, assigned: count, reason: id,
    missingRoles: z.array(z.object({ role: id, required: count, assigned: count })).optional(),
  })),
  notes: z.array(id).optional(),
  stats: z.object({
    employees: count, shifts: count, slots: count, nodesExplored: count,
    searchComplete: z.boolean(), durationMs: z.number().nonnegative(),
  }),
}).refine((r) => r.feasible === (r.status === "feasible"), "Schedule status contradicts feasibility");

export const scheduleDraftSchema = z.object({
  id: count,
  companyId: id,
  status: z.literal("draft"),
  weekStart: dateSchema.nullable(),
  createdAt: z.string(),
  result: scheduleResultSchema,
});

export const schedulePlanSchema = z.object({
  companyId: id, weekStart: dateSchema, periodEnd: dateSchema, timezone: id,
  employees: z.array(z.object({ id, name: id })),
  shifts: z.array(shiftSchema),
});

export type SolverGeneration = z.infer<typeof solverGenerationSchema>;
export type SolverAssignment = z.infer<typeof solverAssignmentSchema>;
export type SolverValidationResult = z.infer<typeof solverValidationSchema>;
export type ScheduleCheck = z.infer<typeof scheduleCheckSchema>;
export type SolverIssue = z.infer<typeof issueSchema>;
export type SolverOptimization = z.infer<typeof optimizationSchema>;

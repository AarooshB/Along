/**
 * Zod schemas for the contract types. Used to validate LLM tool arguments,
 * direct playground calls, seed files and dashboard edits.
 *
 * The `_SchemaChecks` assertions at the bottom make TypeScript fail if a schema
 * drifts from the interface in ./index.ts.
 */
import { z } from "zod";
import type {
  Actor,
  AvailabilityWindow,
  CompanyProfile,
  CompanyProfilePatch,
  CreateTicketInput,
  CreateTicketResult,
  DateUnavailability,
  Employee,
  ListTicketsInput,
  SchedulePreference,
  ScheduleRequest,
  Shift,
  Ticket,
} from "./index";
import { isValidDate, isValidTimezone, TIME_RE } from "../util/dates";

export const weekdaySchema = z.enum([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
]);

export const timeSchema = z.string().regex(TIME_RE, "Expected 24h time HH:MM, e.g. 09:00");
export const endTimeSchema = z
  .string()
  .regex(/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/, "Expected 24h time HH:MM, e.g. 17:00");
export const dateSchema = z
  .string()
  .refine(isValidDate, "Expected a calendar date in YYYY-MM-DD format");
export const timezoneSchema = z
  .string()
  .min(1)
  .refine(isValidTimezone, "Expected an IANA timezone such as America/New_York");

// ───────────── Identity ─────────────

export const roleSchema = z.enum(["manager", "employee"]);

export const actorSchema = z.object({
  userId: z.string().min(1),
  companyId: z.string().min(1),
  role: roleSchema,
  displayName: z.string().min(1),
  employeeId: z.string().min(1).optional(),
});

// ───────────── Company profile ─────────────

export const operatingHoursEntrySchema = z
  .object({ day: weekdaySchema, open: timeSchema.nullable(), close: endTimeSchema.nullable() })
  .refine((h) => (h.open === null) === (h.close === null), "open and close must both be set, or both null (closed)");

export const companyLocationSchema = z.object({
  name: z.string().trim().min(1),
  address: z.string().trim().min(1),
  phone: z.string().trim().min(1).nullable().optional(),
});

const topicSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .transform((s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, ""));

export const companyPolicySchema = z.object({
  topic: topicSchema,
  title: z.string().trim().min(1).max(120),
  details: z.string().trim().min(1).max(4000),
});

export const businessInfoItemSchema = z.object({
  topic: topicSchema,
  details: z.string().trim().min(1).max(4000),
});

export const companyIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "companyId: lowercase letters, digits and dashes");

export const companyProfileSchema = z.object({
  companyId: companyIdSchema,
  dataClassification: z.enum(["fictional_demo", "customer_supplied"]),
  businessName: z.string().trim().min(1).max(200),
  businessType: z.string().trim().min(1).max(200).nullable(),
  description: z.string().trim().min(1).max(4000).nullable(),
  timezone: timezoneSchema,
  operatingHours: z.array(operatingHoursEntrySchema).refine(
    (hours) => new Set(hours.map((h) => h.day)).size === hours.length,
    "Each day may appear at most once",
  ),
  locations: z.array(companyLocationSchema),
  companyPolicies: z.array(companyPolicySchema),
  relevantBusinessInformation: z.array(businessInfoItemSchema),
  updatedAt: z.string().optional(),
});

export const companyProfilePatchSchema = z
  .object({
    businessName: z.string().trim().min(1).max(200).optional().describe("Business name, exactly as the user stated it"),
    businessType: z.string().trim().min(1).max(200).optional().describe("Kind of business, as the user stated it"),
    description: z.string().trim().min(1).max(4000).optional().describe("Short description the user gave"),
    timezone: timezoneSchema.optional().describe("IANA timezone, e.g. America/Chicago"),
    operatingHours: z
      .array(operatingHoursEntrySchema)
      .optional()
      .describe("Only the days the user gave hours for. open/close are HH:MM 24h; null for closed days."),
    locations: z.array(companyLocationSchema).optional().describe("Replaces the location list"),
    companyPolicies: z
      .array(companyPolicySchema)
      .optional()
      .describe("Policies the user stated. Upserted by topic (e.g. 'refunds')."),
    relevantBusinessInformation: z
      .array(businessInfoItemSchema)
      .optional()
      .describe("Other facts the user stated (e.g. parking, payment methods). Upserted by topic."),
  })
  .refine((p) => Object.values(p).some((v) => v !== undefined), "Provide at least one field to update");

// ───────────── Roster & scheduling ─────────────

export const availabilitySchema = z.object({
  day: weekdaySchema,
  start: timeSchema,
  end: endTimeSchema,
});

export const dateWindowSchema = z.object({
  date: dateSchema,
  start: timeSchema.optional(),
  end: endTimeSchema.optional(),
}).refine((w) => (w.start ?? "00:00") !== (w.end ?? "24:00"), "Window start and end must differ");

const qualifications = z.array(z.string().trim().min(1).max(160)).max(30);
export const employeeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().optional(),
  qualifiedRoles: z.array(z.string().min(1)).optional(),
  maxHours: z.number().min(0).max(168),
  availability: z.array(availabilitySchema).max(56),
  skills: qualifications.optional(),
  minPreferredHours: z.number().min(0).max(168).optional(),
  approvedTimeOff: z.array(dateWindowSchema).max(100).optional(),
  preferredShifts: z.array(availabilitySchema).max(56).optional(),
  undesiredShifts: z.array(availabilitySchema).max(56).optional(),
}).refine((e) => (e.minPreferredHours ?? 0) <= e.maxHours, "Preferred minimum hours cannot exceed maximum hours");

export const roleRequirementSchema = z.object({
  role: z.string().trim().min(1),
  count: z.number().int().min(1).max(50),
  skills: qualifications.optional(),
});

export const shiftSchema = z
  .object({
    id: z.string().min(1),
    date: dateSchema,
    start: timeSchema,
    end: endTimeSchema,
    requiredEmployees: z.number().int().min(1).max(50),
    requiredRoles: z.array(roleRequirementSchema).max(20).optional(),
    requiredSkills: qualifications.optional(),
    priority: z.number().int().min(1).max(10).optional(),
    label: z.string().optional(),
  })
  .refine(
    (s) => (s.requiredRoles ?? []).reduce((n, r) => n + r.count, 0) <= s.requiredEmployees,
    "requiredRoles counts cannot exceed requiredEmployees",
  );

const employeeName = z.string().trim().min(1).max(160).describe("Employee name exactly as the user said it");
export const dateUnavailabilitySchema = z.strictObject({
  employee: employeeName,
  date: dateSchema.optional().describe("Exact date if the user specified a date. For named weekdays use weekday."),
  weekday: weekdaySchema.optional().describe("Named weekday within the requested period, e.g. friday."),
  start: timeSchema.optional().describe("Start of absence, if given"),
  end: endTimeSchema.optional().describe("End of absence, if given"),
}).refine((w) => (w.date === undefined) !== (w.weekday === undefined), "Provide either date or weekday")
  .refine((w) => (w.start ?? "00:00") !== (w.end ?? "24:00"), "Window start and end must differ");

const availabilityLimitSchema = z.strictObject({
  employee: employeeName,
  date: dateSchema.optional().describe("Use only for an explicit date. Omit if the limit applies every day."),
  weekday: weekdaySchema.optional().describe("Named weekday if the limit applies on that day only."),
  start: timeSchema.optional().describe("Earliest allowed time, HH:MM"),
  end: endTimeSchema.optional().describe("Latest allowed time, HH:MM. For mornings only, use 12:00."),
}).refine(
  (w) => (w.start !== undefined || w.end !== undefined) && (w.start ?? "00:00") < (w.end ?? "24:00"),
  "Provide at least one time boundary, with start before end",
).refine((w) => !w.date || !w.weekday, "Use date or weekday, not both");

/** Soft per-draft preference (direct/dashboard input only; never exposed to the model). */
export const schedulePreferenceSchema = z.strictObject({
  employee: employeeName,
  kind: z.enum(["prefers", "avoids"]).describe("prefers = would like these hours; avoids = would rather not work them"),
  date: dateSchema.optional().describe("A date in the period; mapped to that weekday for this draft."),
  weekday: weekdaySchema.optional().describe("Weekday in the period. Omit date and weekday for every day."),
  start: timeSchema.optional(),
  end: endTimeSchema.optional(),
}).refine((w) => !w.date || !w.weekday, "Use date or weekday, not both")
  .refine((w) => (w.start ?? "00:00") !== (w.end ?? "24:00"), "Window start and end must differ");

const weekStartField = dateSchema.optional().describe("First date to schedule, YYYY-MM-DD. Omit for next Monday.");
const periodEndField = dateSchema.optional().describe("Inclusive last date, YYYY-MM-DD. Omit for a seven-day week.");

export const schedulePeriodSchema = z.strictObject({ weekStart: weekStartField, periodEnd: periodEndField });

/** Models only supply intent and the changes the user asked for. */
export const agentScheduleRequestSchema = schedulePeriodSchema.extend({
  unavailability: z.array(dateUnavailabilitySchema).max(100).optional()
    .describe('Times the employee CANNOT work. Example: "Alex is off Tuesday" = employee Alex, weekday tuesday. For a partial absence between two times include both start and end.'),
  availabilityLimits: z.array(availabilityLimitSchema).max(100).optional()
    .describe('Times the employee CAN work. "Only mornings" = end 12:00. "Only after 4 pm Monday" = weekday monday, start 16:00. Use this field alone for allowed hours.'),
});

export const scheduleRequestSchema = agentScheduleRequestSchema.extend({
  employees: z.array(employeeSchema).max(75).optional().describe("Custom roster for a one-off preview."),
  shifts: z.array(shiftSchema).max(160).optional().describe("Custom shifts for a one-off preview."),
  coverageOverrides: z.array(z.strictObject({
    shiftId: z.string().min(1).max(160),
    requiredEmployees: z.number().int().min(1).max(50),
  })).max(160).optional().describe("Adjust the headcount of known shifts for this draft."),
  preferences: z.array(schedulePreferenceSchema).max(100).optional()
    .describe("Soft shift preferences for this draft only (scored by the solver, never a hard rule)."),
  saveDraft: z.boolean().optional().describe("Save a verified company schedule as a draft (default true)."),
});

export const scheduleIdSchema = z.strictObject({
  scheduleId: z.number().int().positive().optional().describe("Draft number. Omit to use the current company's latest draft."),
});

// ───────────── Tickets ─────────────

export const ticketStatusSchema = z.enum(["open", "in_progress", "done"]);

export const createTicketSchema = z.object({
  title: z
    .string()
    .trim()
    .min(3, "Title must be at least 3 characters")
    .max(200)
    .describe("Short task title taken from what the user asked for. Never make one up."),
  description: z.string().trim().max(2000).optional().describe("Longer details about the task"),
  assignee: z
    .string()
    .trim()
    .min(1, "Assignee is required")
    .max(100)
    .describe("Who should do the task, exactly as the user said it: a person's name or a role. Never guess."),
  dueDate: dateSchema
    .nullable()
    .optional()
    .describe("Due date as YYYY-MM-DD. Convert relative dates like 'Friday' using the date list."),
  dueTime: timeSchema
    .nullable()
    .optional()
    .describe("Due time HH:MM (24h, company timezone), only if the user gave or implied a time."),
  status: ticketStatusSchema.optional().describe("Defaults to 'open'"),
});

export const updateTicketSchema = z
  .object({
    ticketId: z.coerce.number().int().min(1).describe("The ticket number, e.g. 3 for ticket #3"),
    title: z.string().trim().min(3).max(200).optional().describe("New title, in the user's words (rename)"),
    status: ticketStatusSchema.optional().describe("New status"),
    assignee: z.string().trim().min(1).max(100).optional().describe("New assignee (name or role)"),
    dueDate: dateSchema.nullable().optional().describe("New due date YYYY-MM-DD"),
    dueTime: timeSchema.nullable().optional().describe("New due time HH:MM"),
  })
  .refine(
    (u) => u.title !== undefined || u.status !== undefined || u.assignee !== undefined || u.dueDate !== undefined || u.dueTime !== undefined,
    "Provide at least one field to change (title, status, assignee, dueDate or dueTime)",
  );

export const listTicketsSchema = z.object({
  status: ticketStatusSchema.optional().describe("Only tickets with this status"),
  assignee: z.string().trim().min(1).optional().describe("Only tickets for this assignee (case-insensitive)"),
  limit: z.number().int().min(1).max(100).optional().describe("Max tickets to return (default 20)"),
});

export const ticketSchema = z.object({
  id: z.number().int().positive(),
  companyId: companyIdSchema,
  title: z.string(),
  description: z.string(),
  assignee: z.string(),
  assigneeEmployeeId: z.string().nullable(),
  dueDate: dateSchema.nullable(),
  dueTime: timeSchema.nullable(),
  status: ticketStatusSchema,
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const createTicketResultSchema = z.object({
  ticket: ticketSchema,
  deduplicated: z.boolean(),
});

// ── Compile-time drift checks: each schema's output must be assignable to its contract type.
type Assert<T extends true> = T;
type Extends<A, B> = A extends B ? true : false;
export type _SchemaChecks = [
  Assert<Extends<z.infer<typeof actorSchema>, Actor>>,
  Assert<Extends<z.infer<typeof availabilitySchema>, AvailabilityWindow>>,
  Assert<Extends<z.infer<typeof employeeSchema>, Employee>>,
  Assert<Extends<z.infer<typeof shiftSchema>, Shift>>,
  Assert<Extends<z.infer<typeof dateUnavailabilitySchema>, DateUnavailability>>,
  Assert<Extends<z.infer<typeof schedulePreferenceSchema>, SchedulePreference>>,
  Assert<Extends<z.infer<typeof scheduleRequestSchema>, ScheduleRequest>>,
  Assert<Extends<z.infer<typeof agentScheduleRequestSchema>, ScheduleRequest>>,
  Assert<Extends<z.infer<typeof createTicketSchema>, CreateTicketInput>>,
  Assert<Extends<z.infer<typeof listTicketsSchema>, ListTicketsInput>>,
  Assert<Extends<z.infer<typeof ticketSchema>, Ticket>>,
  Assert<Extends<z.infer<typeof createTicketResultSchema>, CreateTicketResult>>,
  Assert<Extends<z.infer<typeof companyProfileSchema>, CompanyProfile>>,
  Assert<Extends<z.infer<typeof companyProfilePatchSchema>, CompanyProfilePatch>>,
];

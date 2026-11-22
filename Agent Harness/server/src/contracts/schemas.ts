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
  DateUnavailability,
  Employee,
  ListTicketsInput,
  ScheduleRequest,
  Shift,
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
const endTime = z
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
  .object({ day: weekdaySchema, open: timeSchema.nullable(), close: endTime.nullable() })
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
  end: endTime,
});

export const employeeSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().optional(),
  qualifiedRoles: z.array(z.string().min(1)).optional(),
  maxHours: z.number().min(0).max(168),
  availability: z.array(availabilitySchema),
});

export const roleRequirementSchema = z.object({
  role: z.string().trim().min(1),
  count: z.number().int().min(1).max(50),
});

export const shiftSchema = z
  .object({
    id: z.string().min(1),
    date: dateSchema,
    start: timeSchema,
    end: endTime,
    requiredEmployees: z.number().int().min(1).max(50),
    requiredRoles: z.array(roleRequirementSchema).optional(),
    label: z.string().optional(),
  })
  .refine(
    (s) => (s.requiredRoles ?? []).reduce((n, r) => n + r.count, 0) <= s.requiredEmployees,
    "requiredRoles counts cannot exceed requiredEmployees",
  );

export const dateUnavailabilitySchema = z.object({
  employee: z.string().trim().min(1).describe("Employee name (or id) exactly as the user said it"),
  date: dateSchema.describe("YYYY-MM-DD"),
  start: timeSchema.optional().describe("Only if the user gave a time window"),
  end: endTime.optional(),
});

const weekStartField = dateSchema
  .optional()
  .describe("Monday of the week to schedule, YYYY-MM-DD. Omit for next week.");

const unavailabilityField = z
  .array(dateUnavailabilitySchema)
  .optional()
  .describe("One-off absences the user mentioned, e.g. 'Alex is out Tuesday'. Omit if none.");

/** What the MODEL may send: no roster, no shifts (those come from stored company data). */
export const agentScheduleRequestSchema = z.object({
  weekStart: weekStartField,
  unavailability: unavailabilityField,
});

/** What direct (dashboard / integration) calls may send. */
export const scheduleRequestSchema = z.object({
  weekStart: weekStartField,
  employees: z.array(employeeSchema).optional().describe("Employees to schedule. Omit to use the stored roster."),
  shifts: z.array(shiftSchema).optional().describe("Shifts to staff. Omit to use the standard weekly shifts."),
  unavailability: unavailabilityField,
  saveDraft: z.boolean().optional().describe("Save a feasible schedule as a draft (default true)."),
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
    status: ticketStatusSchema.optional().describe("New status"),
    assignee: z.string().trim().min(1).max(100).optional().describe("New assignee (name or role)"),
    dueDate: dateSchema.nullable().optional().describe("New due date YYYY-MM-DD"),
    dueTime: timeSchema.nullable().optional().describe("New due time HH:MM"),
  })
  .refine(
    (u) => u.status !== undefined || u.assignee !== undefined || u.dueDate !== undefined || u.dueTime !== undefined,
    "Provide at least one field to change (status, assignee, dueDate or dueTime)",
  );

export const listTicketsSchema = z.object({
  status: ticketStatusSchema.optional().describe("Only tickets with this status"),
  assignee: z.string().trim().min(1).optional().describe("Only tickets for this assignee (case-insensitive)"),
  limit: z.number().int().min(1).max(100).optional().describe("Max tickets to return (default 20)"),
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
  Assert<Extends<z.infer<typeof scheduleRequestSchema>, ScheduleRequest>>,
  Assert<Extends<z.infer<typeof agentScheduleRequestSchema>, ScheduleRequest>>,
  Assert<Extends<z.infer<typeof createTicketSchema>, CreateTicketInput>>,
  Assert<Extends<z.infer<typeof listTicketsSchema>, ListTicketsInput>>,
  Assert<Extends<z.infer<typeof companyProfileSchema>, CompanyProfile>>,
  Assert<Extends<z.infer<typeof companyProfilePatchSchema>, CompanyProfilePatch>>,
];
